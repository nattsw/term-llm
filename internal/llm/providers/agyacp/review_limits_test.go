package agyacp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/term-llm/term-llm/internal/llm/core"
	"github.com/term-llm/term-llm/internal/llm/core/stream"
	"github.com/term-llm/term-llm/internal/llm/providers/mcpcontent"
	"github.com/term-llm/term-llm/internal/mcphttp"
)

func TestReviewProviderEnvRefusesOverridesButKeepsAmbientNetwork(t *testing.T) {
	p := fixtureProvider(t)
	_ = p
	names := []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_OPTIONS", "ANTIGRAVITY_ENDPOINT"}
	for _, name := range names {
		for _, key := range []string{name, strings.ToLower(name)} {
			if _, err := New("", map[string]string{key: "override"}); err == nil {
				t.Fatalf("accepted %s", key)
			}
		}
	}
	t.Setenv("https_proxy", "http://user-network.invalid:8080")
	env, err := inferenceEnv(nil)
	if err != nil || !strings.Contains(strings.Join(env, "\n"), "https_proxy=http://user-network.invalid:8080") {
		t.Fatalf("ambient proxy changed: %v", err)
	}
}
func TestInferenceEnvRefusesWindowsHomeOverrides(t *testing.T) {
	for _, key := range []string{"USERPROFILE", "UserProfile", "HOMEDRIVE", "homedrive", "HOMEPATH", "homePath"} {
		if _, err := inferenceEnv(map[string]string{key: "override"}); err == nil || !strings.Contains(err.Error(), key) {
			t.Errorf("inferenceEnv did not reject %s: %v", key, err)
		}
	}
}

func TestReplaceHomeEnv(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home")
	env := []string{"HOME=real", "home=other", "UserProfile=real", "USERPROFILE=other", "HomeDrive=C:", "HOMEPATH=real", "HOME_BACKUP=keep", "UNRELATED=a=b"}
	for _, tc := range []struct {
		goos string
		want []string
	}{
		{"windows", []string{"HOME_BACKUP=keep", "UNRELATED=a=b", "HOME=" + home, "USERPROFILE=" + home}},
		{"linux", append(slices.Clone(env[1:]), "HOME="+home)},
	} {
		t.Run(tc.goos, func(t *testing.T) {
			if got := replaceHomeEnv(env, home, tc.goos); !slices.Equal(got, tc.want) {
				t.Fatalf("replaceHomeEnv = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestReviewSpillBoundedReadInvalidUTF8Progress(t *testing.T) {
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	if err := p.newSessionDir(); err != nil {
		t.Fatal(err)
	}
	id, err := p.spill(string(bytes.Repeat([]byte{0x80}, 10000)))
	if err != nil {
		t.Fatal(err)
	}
	offset := 0
	for offset < 10000 {
		out, err := p.readSpill(id, offset)
		if err != nil {
			t.Fatal(err)
		}
		if !utf8.ValidString(out) || len(out) > resultBudget {
			t.Fatal("invalid output budget")
		}
		at := strings.LastIndex(out, "next offset=")
		next, _ := strconv.Atoi(strings.Fields(out[at+12:])[0])
		if next <= offset {
			t.Fatal("read_spill made no forward progress")
		}
		offset = next
	}
	// A sparse multi-gigabyte store entry must not be read wholesale for one chunk.
	path := filepath.Join(p.state.SessionDir, "spills", id)
	file, err := os.OpenFile(path, os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(2 << 30); err != nil {
		t.Fatal(err)
	}
	file.Close()
	out, err := p.readSpill(id, 0)
	if err != nil || len(out) > resultBudget {
		t.Fatalf("bounded read: %v", err)
	}
}
func TestReviewPromptIsSpilledOnceAcrossTextBlocks(t *testing.T) {
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	if err := p.newSessionDir(); err != nil {
		t.Fatal(err)
	}
	req := request(strings.Repeat("a", 110000))
	req.Messages[1].Parts = append(req.Messages[1].Parts, core.Part{Type: core.PartImage, ImageData: &core.ToolImageData{MediaType: "image/png", Base64: "AAAA"}}, core.Part{Type: core.PartText, Text: strings.Repeat("b", 110000)})
	blocks, err := p.promptBlocks(req)
	if err != nil {
		t.Fatal(err)
	}
	size := 0
	for _, block := range blocks {
		size += len(block.Text)
	}
	if size > promptBudget {
		t.Fatal(size)
	}
	entries, err := os.ReadDir(filepath.Join(p.state.SessionDir, "spills"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("double-spilled: %d %v", len(entries), err)
	}
}
func TestReviewImageOnlyToolPartsPreserveCaption(t *testing.T) {
	p := fixtureProvider(t)
	result, err := p.formatResult(core.ToolOutput{Content: "caption", ContentParts: []core.ToolContentPart{{Type: core.ToolContentPartImageData, ImageData: &core.ToolImageData{MediaType: "image/png", Base64: "AAAA"}}}}, t.TempDir())
	if err != nil || len(result.Parts) != 2 || result.Parts[0].Text != "caption" {
		t.Fatalf("%+v %v", result, err)
	}
}
func TestFormatResultKeepsToolPartOrder(t *testing.T) {
	p := fixtureProvider(t)
	output := core.ToolOutput{ContentParts: []core.ToolContentPart{
		{Type: core.ToolContentPartText, Text: "Metadata."},
		{Type: core.ToolContentPartText, Text: "Frame at 0 ms."},
		{Type: core.ToolContentPartImageData, ImageData: &core.ToolImageData{MediaType: "image/jpeg", Base64: "YQ=="}},
		{Type: core.ToolContentPartText, Text: "Frame at 500 ms."},
		{Type: core.ToolContentPartImageData, ImageData: &core.ToolImageData{MediaType: "image/jpeg", Base64: "not base64"}},
		{Type: core.ToolContentPartImageData, ImageData: &core.ToolImageData{MediaType: "image/jpeg", Base64: "Yg=="}},
		{Type: core.ToolContentPartAudioData, AudioData: &core.ToolAudioData{MediaType: "audio/wav", Base64: "ZA=="}},
	}}
	result, err := p.formatResult(output, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, part := range result.Parts {
		if part.Type == mcphttp.ContentPartImage {
			got = append(got, "image:"+string(part.Data))
		} else {
			got = append(got, part.Text)
		}
	}
	want := []string{"Metadata.\nFrame at 0 ms.", "image:a", "Frame at 500 ms.", "image:b", core.AudioUnsupportedNotice}
	if !slices.Equal(got, want) {
		t.Fatalf("Parts = %q, want %q", got, want)
	}
	if !strings.HasSuffix(result.Content, core.AudioUnsupportedNotice) {
		t.Fatalf("Content = %q, want audio notice", result.Content)
	}

	p.outputBudget.Store(200)
	output.ContentParts[0].Text = strings.Repeat("x", 1000)
	result, err = p.formatResult(output, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Parts) != 3 || result.Parts[0].Text != result.Content || !strings.Contains(result.Content, "read_spill") ||
		result.Parts[1].Type != mcphttp.ContentPartImage || result.Parts[2].Type != mcphttp.ContentPartImage {
		t.Fatalf("spilled Parts = %+v, want budgeted text then images", result.Parts)
	}
}

func setupBridge(t *testing.T) (*Provider, *handler) {
	t.Helper()
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	if err := p.newSessionDir(); err != nil {
		t.Fatal(err)
	}
	req := request("bridge")
	req.Tools = []core.ToolSpec{{Name: "echo", Schema: map[string]any{"type": "object"}}}
	if err := p.prepareBridge(req); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.active = &turn{req: req, sessionID: "bridge-session", sessionDir: p.state.SessionDir, ctx: ctx, cancelTools: cancel, send: stream.NewSender(ctx, make(chan core.Event, 16)), registered: map[string]bool{"echo": true, "read_spill": true}, permissions: map[string]string{}, seen: map[string]bool{}, running: map[string]bool{}, cancelSignal: make(chan struct{}, 1)}
	return p, &handler{provider: p}
}
func grantBridge(t *testing.T, h *handler, name, id string) {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{"sessionId": "bridge-session", "toolCall": map[string]string{"name": "mcp_term-llm_" + name, "toolCallId": id}, "options": []map[string]string{{"optionId": "yes", "kind": "allow_once"}}})
	_, rpcErr := h.HandleRequest(context.Background(), "session/request_permission", raw)
	if rpcErr != nil {
		t.Fatal(rpcErr)
	}
}
func callBridge(t *testing.T, p *Provider, name string, args, meta any) string {
	t.Helper()
	return bridgeRPC(t, p, "tools/call", map[string]any{"name": name, "arguments": args, "_meta": meta})
}

// bridgeRPC posts one JSON-RPC request to the bridge named in mcp_config.json.
func bridgeRPC(t *testing.T, p *Provider, method string, params any) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(p.state.SessionDir, "config", "mcp_config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Servers map[string]struct {
			URL     string            `json:"serverUrl"`
			Headers map[string]string `json:"headers"`
		} `json:"mcpServers"`
	}
	_ = json.Unmarshal(data, &config)
	server := config.Servers["term-llm"]
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	request, _ := http.NewRequest("POST", server.URL, bytes.NewReader(body))
	request.Header.Set("Accept", "application/json, text/event-stream")
	request.Header.Set("Content-Type", "application/json")
	for k, v := range server.Headers {
		request.Header.Set(k, v)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	output, _ := io.ReadAll(response.Body)
	return string(output)
}
func TestReviewBridgeConversationPermissionAndReadSpillFlush(t *testing.T) {
	p, h := setupBridge(t)
	id, err := p.spill("full spill text")
	if err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"id": id, "offset": 0}
	for _, meta := range []any{map[string]any{}, map[string]any{"antigravity.google/conversation_id": "wrong"}} {
		if out := callBridge(t, p, "read_spill", args, meta); !strings.Contains(out, "inactive conversation") {
			t.Fatal(out)
		}
	}
	meta := map[string]any{"antigravity.google/conversation_id": "bridge-session"}
	if out := callBridge(t, p, "read_spill", args, meta); !strings.Contains(out, "no matching permission") {
		t.Fatal(out)
	}
	events := make(chan core.Event, 3)
	p.active.send = stream.NewSender(p.active.ctx, events)
	grantBridge(t, h, "read_spill", "read-1")
	p.RequestInlineFlush()
	if out := callBridge(t, p, "read_spill", args, meta); !strings.Contains(out, "full spill text") {
		t.Fatal(out)
	}
	p.mu.Lock()
	flushID := p.active.flushID
	p.mu.Unlock()
	if flushID != "read-1" {
		t.Fatal("read_spill ignored inline flush")
	}
	grantBridge(t, h, "read_spill", "read-2")
	if out := callBridge(t, p, "read_spill", map[string]any{"id": strings.Repeat("0", 64), "offset": 0}, meta); !strings.Contains(out, "read session spill") {
		t.Fatal(out)
	}
	grantBridge(t, h, "read_spill", "read-malformed")
	if out := callBridge(t, p, "read_spill", map[string]any{"id": 123}, meta); !strings.Contains(out, `"isError":true`) || !strings.Contains(out, "json: cannot unmarshal number") {
		t.Fatal(out)
	}
	for _, want := range []struct{ id, status string }{
		{"read-1", core.ToolActivityCompleted},
		{"read-2", core.ToolActivityFailed},
		{"read-malformed", core.ToolActivityFailed},
	} {
		select {
		case event := <-events:
			if a := event.ToolActivity; event.Type != core.EventToolActivity || a == nil || a.ID != want.id || a.Name != "read_spill" || a.Status != want.status {
				t.Fatalf("read_spill activity = %+v, want %s %s", a, want.id, want.status)
			}
		default:
			t.Fatalf("missing %s activity", want.id)
		}
	}
}
func TestReviewOwnerlessGCAndMissingCLIWarning(t *testing.T) {
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(p.root, "sessions", "old-ephemeral")
	if err := privateDir(dir); err != nil {
		t.Fatal(err)
	}
	state := providerState{Format: "acp", SessionID: "gone-native", SessionDir: dir}
	data, _ := json.Marshal(state)
	if err := os.WriteFile(filepath.Join(dir, "term-llm-state.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * ownerlessRetention)
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
	p.auxiliary = func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		return exec.CommandContext(ctx, "definitely-not-an-installed-agy")
	}
	p.gcOwnerless(context.Background())
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("GC retained ownerless directory after missing CLI")
	}
	if _, err := os.Stat(filepath.Join(p.root, "locks", "gone-native.lock")); !os.IsNotExist(err) {
		t.Fatal("GC retained lock file")
	}
}

func TestReviewToolErrorsKeepImagesAndTextWithoutLeadingNewline(t *testing.T) {
	p := fixtureProvider(t)
	image := core.ToolContentPart{Type: core.ToolContentPartImageData, ImageData: &core.ToolImageData{MediaType: "image/png", Base64: "AAAA"}}
	for _, original := range []core.ToolOutput{{}, {Content: "caption", ContentParts: []core.ToolContentPart{image}}, {ContentParts: []core.ToolContentPart{{Type: core.ToolContentPartText, Text: "part text"}, image}}} {
		result, err := p.formatResult(toolErrorOutput(original, fmt.Errorf("tool failed")), t.TempDir())
		if err != nil || !result.IsError || strings.HasPrefix(result.Content, "\n") || !strings.Contains(result.Content, "tool failed") {
			t.Fatalf("%+v %v", result, err)
		}
		if len(original.ContentParts) > 0 {
			if !mcpcontent.HasImage(result.Parts) || !strings.Contains(mcpcontent.Text(result.Parts), "tool failed") {
				t.Fatalf("image or error text lost: %+v", result.Parts)
			}
		}
		if original.Content != "" && !strings.Contains(result.Content, original.Content) {
			t.Fatal("caption lost")
		}
	}
}
