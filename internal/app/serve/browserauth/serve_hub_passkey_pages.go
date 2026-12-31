package browserauth

import (
	"net/http"

	"github.com/term-llm/term-llm/internal/app/serve/mcpweb"
	"github.com/term-llm/term-llm/internal/passkeyauth"
)

func (s *Handler) hasGrantSession(r *http.Request, grants *passkeyauth.Grants, cookieName string) bool {
	if grants == nil {
		return false
	}
	cookie, err := r.Cookie(s.cookieName(cookieName))
	if err != nil {
		return false
	}
	_, err = grants.Authenticate(cookie.Value)
	return err == nil
}

func (s *Handler) bootstrapAvailable(r *http.Request) bool {
	return s.passkey != nil && s.passkey.Store.CredentialCount() == 0 && (s.passkey.Bootstrap.Enabled() || s.hasGrantSession(r, s.passkey.Bootstrap, BootstrapCookieName))
}

func (s *Handler) recoveryAvailable(r *http.Request) bool {
	return s.passkey != nil && s.passkey.Store.CredentialCount() > 0 && s.passkey.Recovery != nil && (s.passkey.Recovery.Enabled() || s.hasGrantSession(r, s.passkey.Recovery, RecoveryCookieName))
}

func (s *Handler) handlePasskeyPage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	appName, operatorName := "Hub", "Hub administrator"
	if s.web {
		appName, operatorName = "term-llm", "your Web UI"
	}
	page := &PasskeyPageConfig{
		Mode:        "login",
		Title:       "Sign in",
		Heading:     "Sign in to " + appName,
		Description: "Use an enrolled passkey to continue.",
		Button:      "Sign in with a passkey",
		Origin:      s.passkey.Endpoint.Origin,
	}
	switch r.URL.Path {
	case "/auth/setup":
		if !s.bootstrapAvailable(r) {
			http.NotFound(w, r)
			return
		}
		page.Mode = "setup"
		page.Title = "Set up passkey"
		page.Heading = "Set up " + operatorName
		page.Description = "Enter the one-time code shown by the " + appName + " process, then create your first passkey."
		page.Button = "Verify and create passkey"
		page.NeedsCode = true
		page.NeedsName = true
		page.DefaultName = passkeyauth.DefaultCredentialName
	case "/auth/recover":
		if !s.recoveryAvailable(r) {
			http.NotFound(w, r)
			return
		}
		page.Mode = "recover"
		page.Title = "Recover access"
		page.Heading = "Add a recovery passkey"
		page.Description = "Enter the short-lived recovery secret configured on the " + appName + " host."
		page.Button = "Verify and add passkey"
		page.NeedsCode = true
		page.NeedsName = true
		page.DefaultName = "Recovery passkey"
	case "/auth/login":
		if s.bootstrapAvailable(r) {
			http.Redirect(w, r, s.publicPath("/auth/setup"), http.StatusSeeOther)
			return
		}
		if !s.web {
			if principal, ok := s.AuthenticateRequest(r); ok && principal.SessionID != "" {
				raw := r.URL.Query().Get("return")
				target := mcpweb.HubOAuthReturnPath(s.basePath, s.passkey.Endpoint.SafeReturnPath(raw), raw)
				http.Redirect(w, r, target, http.StatusSeeOther)
				return
			}
		}
	default:
		http.NotFound(w, r)
		return
	}
	s.writeHubShell(w, r, http.StatusOK, page.Title+" - term-llm", PageConfig{
		Page:        "passkey-auth",
		AuthMode:    "passkey",
		BasePath:    s.basePath,
		PasskeyAuth: true,
		FormAction:  s.publicPath(r.URL.EscapedPath()),
		Passkey:     page,
	})
}
