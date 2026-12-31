package hubhost

import (
	"fmt"
	"html"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/term-llm/term-llm/internal/app/serve/browserauth"
	apphub "github.com/term-llm/term-llm/internal/app/serve/hub"
	appserver "github.com/term-llm/term-llm/internal/app/serve/server"
	"github.com/term-llm/term-llm/internal/hub"
	"github.com/term-llm/term-llm/internal/passkeyauth"
	"github.com/term-llm/term-llm/internal/testutil/must"
	"github.com/term-llm/term-llm/internal/testutil/webtest"
)

func configureTestPasskeyHub(t *testing.T, s *hubServer, base string) *hubServer {
	t.Helper()
	raw := "http://localhost:8090" + base + "/"
	endpoint, err := passkeyauth.ParseEndpoint(passkeyauth.EndpointOptions{PublicURL: raw, BasePath: base, BasePathExplicit: true})
	must.NoErr(t, err)
	authDir := filepath.Join(t.TempDir(), "auth")
	must.NoErr(t, os.Mkdir(authDir, 0o700))
	store, err := passkeyauth.OpenStore(passkeyauth.StoreOptions{
		Path:      filepath.Join(authDir, "auth.json"),
		RPID:      endpoint.RPID,
		UserName:  browserauth.HubUserName,
		WriteFile: os.WriteFile,
	})
	must.NoErr(t, err)
	sessions, err := passkeyauth.OpenSessions(passkeyauth.SessionsOptions{
		Path:            filepath.Join(authDir, "sessions.json"),
		RPID:            endpoint.RPID,
		UserID:          store.User().ID,
		ValidCredential: func(string) bool { return true },
		WriteFile:       os.WriteFile,
	})
	must.NoErr(t, err)
	t.Cleanup(func() { _ = sessions.Close() })
	bootstrap, err := passkeyauth.NewGrants(passkeyauth.GrantBootstrap, []byte("abcdefghijklmnopqrst"), nil, nil)
	must.NoErr(t, err)
	recovery, _ := passkeyauth.NewGrants(passkeyauth.GrantRecovery, nil, nil, nil)
	runtime, err := browserauth.NewRuntime(endpoint, store, sessions, bootstrap, recovery, nil, browserauth.HubRPDisplayName)
	must.NoErr(t, err)
	s.requireAuth = true
	s.authMode = "passkey"
	s.basePath = base
	s.passkey = runtime
	return s
}

func newTestPasskeyHub(t *testing.T, base string) *hubServer {
	return configureTestPasskeyHub(t, newHubServer(hub.NewRegistry(), nil), base)
}

func TestHubPasskeyUnauthorizedBehaviorAndBasePath(t *testing.T) {
	s := newTestPasskeyHub(t, "/hub")
	h := s.handler()
	api := httptest.NewRequest(http.MethodGet, "http://backend/hub/api/auth/session", nil)
	w := webtest.Serve(h.ServeHTTP, api)
	webtest.Status(t, w, http.StatusUnauthorized, "session api")
	api = httptest.NewRequest(http.MethodGet, "http://backend/hub/api/auth/login/unregistered", nil)
	w = webtest.Serve(h.ServeHTTP, api)
	webtest.Status(t, w, http.StatusUnauthorized, "unregistered auth route bypassed middleware")
	api = httptest.NewRequest(http.MethodGet, "http://backend/hub/api/nodes", nil)
	w = webtest.Serve(h.ServeHTTP, api)
	webtest.Status(t, w, http.StatusUnauthorized, "api")
	w = webtest.Serve(h.ServeHTTP, httptest.NewRequest(http.MethodGet, "http://backend/hub/node/x/api", nil))
	if w.Code != 401 || w.Header().Get("X-Term-LLM-Login-URL") != "/hub/auth/login" || !strings.Contains(w.Body.String(), "hub_auth_required") {
		t.Fatalf("node=%d header=%q body=%s", w.Code, w.Header().Get("X-Term-LLM-Login-URL"), w.Body.String())
	}
	nav := httptest.NewRequest(http.MethodGet, "http://backend/hub/", nil)
	nav.Header.Set("Accept", "text/html")
	w = webtest.Serve(h.ServeHTTP, nav)
	if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/hub/auth/setup" {
		t.Fatalf("nav=%d %q", w.Code, w.Header().Get("Location"))
	}
	for _, path := range []string{"/hub/api/connect", "/hub/api/register-node"} {
		method := http.MethodGet
		if strings.Contains(path, "register-node") {
			method = http.MethodPost
		}
		response := webtest.Serve(h.ServeHTTP, httptest.NewRequest(method, "http://backend"+path, nil))
		if strings.Contains(response.Body.String(), "Hub passkey authentication") {
			t.Fatalf("machine-auth route %s was intercepted by operator auth: %s", path, response.Body.String())
		}
	}
	// Once setup is unavailable, login intents retain safe paths but strip legacy bearer query values.
	s.passkey.Bootstrap, _ = passkeyauth.NewGrants(passkeyauth.GrantBootstrap, nil, nil, nil)
	secretNav := httptest.NewRequest(http.MethodGet, "http://backend/hub/node/alpha/?token=supersecret&safe=1", nil)
	secretNav.Header.Set("Accept", "text/html")
	w = webtest.Serve(h.ServeHTTP, secretNav)
	location := w.Header().Get("Location")
	if w.Code != http.StatusSeeOther || strings.Contains(location, "supersecret") || strings.Contains(location, "token") {
		t.Fatalf("secret navigation redirect=%d %q", w.Code, location)
	}
}

func TestHubPasskeyOnlyStandaloneAssetsArePublic(t *testing.T) {
	s := newTestPasskeyHub(t, "/hub")
	handler := s.handler()
	for _, path := range []string{"/hub/dist/hub.js", "/hub/dist/hub.css"} {
		recorder := webtest.Serve(handler.ServeHTTP, httptest.NewRequest(http.MethodGet, "http://backend"+path, nil))
		if recorder.Code != http.StatusOK || recorder.Body.Len() == 0 {
			t.Errorf("public asset %s status=%d bytes=%d", path, recorder.Code, recorder.Body.Len())
		}
	}
	for _, path := range []string{"/hub/" + uiBuildAsset(t, "dist/app.js"), "/hub/" + uiBuildAsset(t, "dist/chunks/vendor.js"), "/hub/dist/hub.js.map", "/hub/api/nodes"} {
		recorder := webtest.Serve(handler.ServeHTTP, httptest.NewRequest(http.MethodGet, "http://backend"+path, nil))
		if recorder.Code != http.StatusUnauthorized {
			t.Errorf("protected path %s status=%d, want 401", path, recorder.Code)
		}
	}
}

func TestHubPasskeyLoginReturnsSignedInBrowserToWidget(t *testing.T) {
	s := newTestPasskeyHub(t, "/hub")
	_, credential := hubTestAssertionCredential(t)
	saved, err := s.passkey.Store.CommitFirstCredential(credential, "Local key")
	must.NoErr(t, err)
	issued, err := s.passkey.Sessions.Create(saved.RecordID)
	must.NoErr(t, err)
	req := httptest.NewRequest(http.MethodGet, "/hub/auth/login?return=%2Fhub%2Fnode%2Fpr-review%2Fwidgets%2Fpr-watch%2F", nil)
	req.AddCookie(&http.Cookie{Name: browserauth.SessionCookieName, Value: issued.Token})
	w := webtest.Serve(s.handler().ServeHTTP, req)
	if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/hub/node/pr-review/widgets/pr-watch/" {
		t.Fatalf("status=%d location=%q", w.Code, w.Header().Get("Location"))
	}
}

func TestHubPasskeyExpiredSessionSignalsMountedLogin(t *testing.T) {
	s := newTestPasskeyHub(t, "/hub")
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	s.passkey.Sessions = passkeyauth.NewSessions(func() time.Time { return now }, nil)
	issued, err := s.passkey.Sessions.Create("credential")
	must.NoErr(t, err)
	now = now.Add(passkeyauth.SessionIdleLifetime + time.Second)
	req := httptest.NewRequest(http.MethodGet, "http://backend/hub/node/alpha/api", nil)
	req.AddCookie(&http.Cookie{Name: browserauth.SessionCookieName, Value: issued.Token})
	w := webtest.Serve(s.handler().ServeHTTP, req)
	if w.Code != http.StatusUnauthorized || w.Header().Get("X-Term-LLM-Login-URL") != "/hub/auth/login" || !strings.Contains(w.Body.String(), "hub_auth_required") {
		t.Fatalf("%d header=%q body=%s", w.Code, w.Header().Get("X-Term-LLM-Login-URL"), w.Body.String())
	}
}

func TestHubPasskeyAuthBodyLimit(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	body := `{"code":"` + strings.Repeat("x", browserauth.AuthBodyLimit) + `"}`
	req := webtest.JSON(http.MethodPost, "http://backend/api/auth/bootstrap/verify", body)
	req.Header.Set("Origin", "http://localhost:8090")
	w := webtest.Serve(s.handler().ServeHTTP, req)
	webtest.Status(t, w, http.StatusRequestEntityTooLarge)
}

func TestHubPasskeyStrictJSONContentType(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	h := s.handler()
	request := func(contentType, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://backend/api/auth/bootstrap/verify", strings.NewReader(body))
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Origin", "http://localhost:8090")
		w := webtest.Serve(h.ServeHTTP, req)
		return w
	}
	webtest.Status(t, request("application/jsonjunk", `{"code":"abcdefghijklmnopqrst"}`), http.StatusUnsupportedMediaType, "content type")
	webtest.Status(t, request("application/json", `{"code":"abcdefghijklmnopqrst","unknown":true}`), http.StatusBadRequest, "unknown field")
	if w := request("application/json; charset=utf-8", `{"code":"abcdefghijklmnopqrst"}`); w.Code != http.StatusOK {
		t.Fatalf("valid JSON after malformed=%d %s", w.Code, w.Body.String())
	}
}

func TestHubPasskeyBootstrapVerifyCookieSecurityAndOrigin(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	h := s.handler()
	req := webtest.JSON(http.MethodPost, "http://backend/api/auth/bootstrap/verify", `{"code":"abcdefghijklmnopqrst"}`)
	req.Header.Set("Origin", "http://localhost:8090")
	w := webtest.Serve(h.ServeHTTP, req)
	webtest.Status(t, w, 200)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("cookies=%v", cookies)
	}
	c := cookies[0]
	if c.Name != browserauth.BootstrapCookieName || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Secure {
		t.Fatalf("cookie=%+v", c)
	}
	refresh := httptest.NewRequest(http.MethodGet, "http://backend/auth/setup", nil)
	dataRequest := httptest.NewRequest(http.MethodGet, "http://backend/api/nodes", nil)
	dataRequest.AddCookie(c)
	dataResponse := webtest.Serve(h.ServeHTTP, dataRequest)
	webtest.Status(t, dataResponse, http.StatusUnauthorized, "bootstrap grant accessed Hub data")
	refresh.AddCookie(c)
	w = webtest.Serve(h.ServeHTTP, refresh)
	webtest.Status(t, w, http.StatusOK, "active bootstrap grant refresh")
	// The page must know its WebAuthn origin so the browser can leave aliases such as 127.0.0.1.
	if !strings.Contains(html.UnescapeString(w.Body.String()), `"origin":"http://localhost:8090"`) {
		t.Fatalf("auth page config lacks the passkey origin: %s", w.Body.String())
	}
	reuse := httptest.NewRequest(http.MethodPost, "http://backend/api/auth/bootstrap/verify", strings.NewReader(`{"code":""}`))
	reuse.Header.Set("Origin", "http://localhost:8090")
	reuse.Header.Set("Content-Type", "application/json")
	reuse.AddCookie(c)
	reuseResponse := webtest.Serve(h.ServeHTTP, reuse)
	webtest.Status(t, reuseResponse, http.StatusOK, "active grant could not resume")
	if strings.Contains(w.Body.String(), "abcdefghijklmnopqrst") {
		t.Fatal("bootstrap secret rendered in setup page")
	}
	wantCSP := "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
	if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Security-Policy") != wantCSP || w.Header().Get("X-Frame-Options") != "DENY" || w.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("auth page security headers=%v", w.Header())
	}
	if strings.Contains(w.Body.String(), "<style") || strings.Contains(w.Body.String(), "<script>") || strings.Contains(w.Body.String(), "<base") || strings.Contains(w.Body.String(), "rel=\"icon\"") {
		t.Fatalf("auth page contains inline or relative-base execution: %s", w.Body.String())
	}
	login := httptest.NewRequest(http.MethodGet, "http://backend/auth/login", nil)
	login.AddCookie(c)
	w = webtest.Serve(h.ServeHTTP, login)
	if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/auth/setup" {
		t.Fatalf("login redirect=%d %q", w.Code, w.Header().Get("Location"))
	}
	bad := webtest.JSON(http.MethodPost, "http://backend/api/auth/login/begin", `{}`)
	bad.Header.Set("Origin", "https://evil.test")
	w = webtest.Serve(h.ServeHTTP, bad)
	webtest.Status(t, w, http.StatusForbidden, "wrong origin")
}

func TestHubPasskeySessionCookieAttributes(t *testing.T) {
	s := newTestPasskeyHub(t, "/hub")
	s.passkey.Endpoint.Secure = true
	issued, err := s.passkey.Sessions.Create("cred")
	must.NoErr(t, err)
	w := httptest.NewRecorder()
	s.browserAuth().SetSessionCookie(w, issued)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatal(cookies)
	}
	c := cookies[0]
	if c.Name != browserauth.SessionCookieName || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Path != "/hub/" || c.MaxAge != 7*24*60*60 || c.Domain != "" {
		t.Fatalf("%+v", c)
	}
	if c.Value == "" || strings.Contains(c.Value, "cred") {
		t.Fatalf("non-opaque cookie %q", c.Value)
	}
	clear := httptest.NewRecorder()
	s.browserAuth().ClearCookie(clear, browserauth.SessionCookieName)
	cleared := clear.Result().Cookies()[0]
	if cleared.Name != c.Name || cleared.Path != c.Path || cleared.MaxAge >= 0 || !cleared.Expires.Before(time.Now()) || cleared.Secure != c.Secure || cleared.SameSite != c.SameSite {
		t.Fatalf("clear cookie mismatch: set=%+v clear=%+v", c, cleared)
	}
}

func TestHubPasskeySessionCookieFollowsConfiguredLifetime(t *testing.T) {
	s := newTestPasskeyHub(t, "/hub")
	lifetimes := passkeyauth.SessionLifetimes{Idle: 30 * 24 * time.Hour, Absolute: 90 * 24 * time.Hour}
	sessions, err := passkeyauth.OpenSessions(passkeyauth.SessionsOptions{
		Path: filepath.Join(t.TempDir(), "auth", "sessions.json"), RPID: "localhost", UserID: "user",
		ValidCredential: func(string) bool { return true }, Lifetimes: lifetimes,
	})
	must.NoErr(t, err)
	defer sessions.Close()
	s.passkey.Sessions = sessions
	issued, err := sessions.Create("cred")
	must.NoErr(t, err)
	w := httptest.NewRecorder()
	s.browserAuth().SetSessionCookie(w, issued)
	c := w.Result().Cookies()[0]
	if c.MaxAge != int(lifetimes.Absolute.Seconds()) || !c.Expires.Equal(issued.Info.AbsoluteExpiresAt.Truncate(time.Second)) {
		t.Fatalf("cookie lifetime does not match session: MaxAge=%d Expires=%s", c.MaxAge, c.Expires)
	}
}

func TestHubPasskeyConfiguredOriginBehindProxy(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	issued, err := s.passkey.Sessions.Create("cred")
	must.NoErr(t, err)
	req := httptest.NewRequest(http.MethodPost, "http://backend/api/auth/logout", strings.NewReader(`{}`))
	req.Host = "internal.service:8090"
	req.Header.Set("Origin", "http://localhost:8090")
	req.Header.Set("X-Forwarded-Host", "evil.example")
	req.Header.Set("X-Forwarded-Proto", "http")
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: browserauth.SessionCookieName, Value: issued.Token})
	w := webtest.Serve(s.handler().ServeHTTP, req)
	webtest.Status(t, w, http.StatusOK)
}

func TestHubPasskeyProxyStripsAllHubCredentials(t *testing.T) {
	var gotAuth, gotCookie string
	backendCalls := 0
	s := hubWithBackend(t, "/chat", func(w http.ResponseWriter, r *http.Request) {
		backendCalls++
		gotAuth = r.Header.Get("Authorization")
		gotCookie = r.Header.Get("Cookie")
		_, _ = w.Write([]byte("ok"))
	})
	configureTestPasskeyHub(t, s, "")
	issued, err := s.passkey.Sessions.Create("credential")
	must.NoErr(t, err)
	req := httptest.NewRequest(http.MethodGet, "http://backend/node/alpha/models", nil)
	req.Header.Set("Origin", "http://localhost:8090")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer browser-authorization")
	for _, cookie := range []*http.Cookie{{Name: browserauth.SessionCookieName, Value: issued.Token}, {Name: browserauth.BootstrapCookieName, Value: "bootstrap"}, {Name: browserauth.RecoveryCookieName, Value: "recovery"}, {Name: browserauth.LoginCeremonyCookieName, Value: "ceremony"}} {
		req.AddCookie(cookie)
	}
	w := webtest.Serve(s.handler().ServeHTTP, req)
	webtest.Status(t, w, http.StatusOK)
	if gotAuth != "Bearer tkn-123" || gotCookie != "" {
		t.Fatalf("backend auth=%q cookie=%q", gotAuth, gotCookie)
	}
	assertion := httptest.NewRequest(http.MethodPost, "http://backend/api/auth/login/finish", strings.NewReader(`{"id":"assertion"}`))
	assertion.Header.Set("Origin", "http://localhost:8090")
	assertion.Header.Set("Content-Type", "application/json")
	assertionResponse := webtest.Serve(s.handler().ServeHTTP, assertion)
	if assertionResponse.Code != http.StatusUnauthorized || backendCalls != 1 {
		t.Fatalf("assertion route status=%d backend calls=%d", assertionResponse.Code, backendCalls)
	}
}

func TestHubPasskeySessionAndExplicitBearerCompatibility(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	issued, err := s.passkey.Sessions.Create("cred")
	must.NoErr(t, err)
	h := s.handler()
	sessionRequest := httptest.NewRequest(http.MethodGet, "http://backend/api/auth/session", nil)
	sessionRequest.AddCookie(&http.Cookie{Name: browserauth.SessionCookieName, Value: issued.Token})
	sessionResponse := webtest.Serve(h.ServeHTTP, sessionRequest)
	if sessionResponse.Code != http.StatusOK || !strings.Contains(sessionResponse.Body.String(), browserauth.HubUserName) || !strings.Contains(sessionResponse.Body.String(), `"active_sessions":1`) {
		t.Fatalf("session response=%d %s", sessionResponse.Code, sessionResponse.Body.String())
	}
	for _, secret := range []string{issued.Token, "cred", issued.Info.ID} {
		if strings.Contains(sessionResponse.Body.String(), secret) {
			t.Fatalf("session response leaked %q: %s", secret, sessionResponse.Body.String())
		}
	}
	req := httptest.NewRequest(http.MethodGet, "http://backend/api/nodes", nil)
	req.AddCookie(&http.Cookie{Name: browserauth.SessionCookieName, Value: issued.Token})
	w := webtest.Serve(h.ServeHTTP, req)
	webtest.Status(t, w, 200, "session")
	s.token = "explicit"
	req = httptest.NewRequest(http.MethodGet, "http://backend/api/nodes", nil)
	req.Header.Set("Authorization", "Bearer explicit")
	w = webtest.Serve(h.ServeHTTP, req)
	webtest.Status(t, w, 200, "bearer")
	mutation := httptest.NewRequest(http.MethodPost, "http://backend/api/nodes/test", strings.NewReader(`{"url":"http://127.0.0.1:1/chat"}`))
	mutation.Header.Set("Authorization", "Bearer explicit")
	mutation.Header.Set("Content-Type", "application/json")
	w = webtest.Serve(h.ServeHTTP, mutation)
	if w.Code == http.StatusUnauthorized || w.Code == http.StatusForbidden {
		t.Fatalf("explicit bearer mutation rejected without browser Origin: %d %s", w.Code, w.Body.String())
	}
	management := httptest.NewRequest(http.MethodGet, "http://backend/api/auth/credentials", nil)
	management.Header.Set("Authorization", "Bearer explicit")
	w = webtest.Serve(h.ServeHTTP, management)
	webtest.Status(t, w, http.StatusUnauthorized, "bearer accessed browser credential management")
	req = httptest.NewRequest(http.MethodGet, "http://backend/api/nodes?token=explicit", nil)
	req.AddCookie(&http.Cookie{Name: apphub.AuthCookieName, Value: "explicit"})
	w = webtest.Serve(h.ServeHTTP, req)
	webtest.Status(t, w, 401, "legacy/query unexpectedly accepted")
	foundClear := false
	for _, c := range w.Result().Cookies() {
		if c.Name == apphub.AuthCookieName && c.MaxAge < 0 {
			foundClear = true
		}
	}
	if !foundClear {
		t.Fatal("legacy cookie not expired")
	}
}

func TestHubPasskeyRateLimitResponse(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	h := s.handler()
	for i := 0; i < 10; i++ {
		req := httptest.NewRequest(http.MethodPost, "http://backend/api/auth/bootstrap/verify", strings.NewReader(`{"code":"wrong-wrong-wrong-wrong"}`))
		req.RemoteAddr = "192.0.2.55:1234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "https://evil.example")
		w := webtest.Serve(h.ServeHTTP, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("wrong-origin request %d status=%d", i, w.Code)
		}
	}
	for i := 0; i < 6; i++ {
		req := httptest.NewRequest(http.MethodPost, "http://backend/api/auth/bootstrap/verify", strings.NewReader(`{"code":"wrong-wrong-wrong-wrong"}`))
		req.RemoteAddr = "192.0.2.55:1234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "http://localhost:8090")
		req.Header.Set("X-Forwarded-For", fmt.Sprintf("198.51.100.%d", i+1))
		w := webtest.Serve(h.ServeHTTP, req)
		if i < 5 && w.Code != http.StatusUnauthorized {
			t.Fatalf("request %d status=%d", i, w.Code)
		}
		if i == 5 && (w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" || w.Header().Get("Cache-Control") != "no-store") {
			t.Fatalf("rate response status=%d headers=%v", w.Code, w.Header())
		}
	}
}

func TestNewHubPasskeyRuntimeRequiresStateStores(t *testing.T) {
	s := newTestPasskeyHub(t, "")
	for name, args := range map[string]struct {
		store               *passkeyauth.Store
		sessions            *passkeyauth.Sessions
		bootstrap, recovery *passkeyauth.Grants
	}{
		"store":     {nil, s.passkey.Sessions, s.passkey.Bootstrap, s.passkey.Recovery},
		"sessions":  {s.passkey.Store, nil, s.passkey.Bootstrap, s.passkey.Recovery},
		"bootstrap": {s.passkey.Store, s.passkey.Sessions, nil, s.passkey.Recovery},
		"recovery":  {s.passkey.Store, s.passkey.Sessions, s.passkey.Bootstrap, nil},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := browserauth.NewRuntime(s.passkey.Endpoint, args.store, args.sessions, args.bootstrap, args.recovery, nil, browserauth.HubRPDisplayName); err == nil {
				t.Fatal("accepted incomplete passkey runtime state")
			}
		})
	}
}

func TestHubPasskeyBearerCompatibilitySummary(t *testing.T) {
	if got := hubPasskeyBearerCompatibilitySummary(appserver.TokenSourceFlag); got != "from --token" {
		t.Fatalf("flag summary = %q", got)
	}
	if got := hubPasskeyBearerCompatibilitySummary(appserver.TokenSourceEnv); got != "from TERM_LLM_HUB_TOKEN" {
		t.Fatalf("env summary = %q", got)
	}
	if got := hubPasskeyBearerCompatibilitySummary(appserver.TokenSourceNone); got != "" {
		t.Fatalf("disabled summary = %q", got)
	}
}

func TestResolveHubAuthMode(t *testing.T) {
	for _, mode := range []string{"bearer", "none", "passkey"} {
		if got, err := resolveHubAuthMode(mode); err != nil || got != mode {
			t.Fatalf("%s => %s %v", mode, got, err)
		}
	}
	if _, err := resolveHubAuthMode("invalid"); err == nil {
		t.Fatal("expected error")
	}
}
