package agyacp

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/term-llm/term-llm/internal/acp"
	"github.com/term-llm/term-llm/internal/llm/core"
	"github.com/term-llm/term-llm/internal/llm/core/stream"
)

func fixtureProvider(t *testing.T) *Provider {
	t.Helper()
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	t.Setenv("TERM_LLM_AGY_PROXY_ROOT", "")
	t.Setenv("TERM_LLM_CLI_WIRE_TRACE", "")
	t.Setenv("TERM_LLM_AGY_TEST_LOG", filepath.Join(t.TempDir(), "agent.jsonl"))
	p, err := New("gemini-4-neon-high", nil)
	if err != nil {
		t.Fatal(err)
	}
	p.command = func(_ string, args ...string) *exec.Cmd {
		return exec.Command(os.Args[0], append([]string{"-test.run=^TestACPHelper$", "--", "--agy-fixture"}, args...)...)
	}
	p.auxiliary = func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		return exec.CommandContext(ctx, os.Args[0], append([]string{"-test.run=^TestACPHelper$", "--", "--agy-fixture"}, args...)...)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p
}
func user(text string) core.Message {
	return core.Message{Role: core.RoleUser, Parts: []core.Part{{Type: core.PartText, Text: text}}}
}
func request(text string) core.Request {
	return core.Request{SessionID: "owner", WorkingDir: "/synthetic/private-workspace", Messages: []core.Message{{Role: core.RoleSystem, Parts: []core.Part{{Type: core.PartText, Text: "System heading\n```code```"}}}, user(text)}}
}
func drain(t *testing.T, p *Provider, req core.Request, output string) ([]core.Event, error) {
	t.Helper()
	s, err := p.Stream(context.Background(), req)
	if err != nil {
		return nil, err
	}
	defer s.Close()
	var events []core.Event
	for {
		event, err := s.Recv()
		if errors.Is(err, io.EOF) {
			return events, nil
		}
		if err != nil {
			return events, err
		}
		if event.Type == core.EventError {
			return events, event.Err
		}
		events = append(events, event)
		if event.ToolResponse != nil {
			event.ToolResponse <- core.ToolExecutionResponse{Result: core.TextOutput(output)}
		}
	}
}
func logText(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(os.Getenv("TERM_LLM_AGY_TEST_LOG"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}
func TestSafeProcessResumeAndGuards(t *testing.T) {
	p := fixtureProvider(t)
	t.Setenv("SSH_CLIENT", "inherited-ssh")
	req := request("first turn")
	events, err := drain(t, p, req, "")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, event := range events {
		if event.Type == core.EventContextUsage && event.Context.Window == 1048576 {
			found = true
		}
	}
	if !found {
		t.Fatal("missing context meter")
	}
	state, ok := p.ExportProviderState()
	if !ok {
		t.Fatal("missing state")
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	q, err := New(p.model, nil)
	if err != nil {
		t.Fatal(err)
	}
	q.command = p.command
	t.Cleanup(func() { _ = q.Close() })
	if err := q.ImportProviderState(state); err != nil {
		t.Fatal(err)
	}
	req.Messages = append(req.Messages, core.Message{Role: core.RoleAssistant, Parts: []core.Part{{Type: core.PartText, Text: "fixture answer"}}}, user("second turn"))
	events, err = drain(t, q, req, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if strings.Contains(event.Text, "MUST NOT REPLAY") {
			t.Fatal("resume replay was forwarded")
		}
	}
	text := logText(t)
	if !strings.Contains(text, `"method":"session/resume"`) {
		t.Fatal(text)
	}
	for _, line := range strings.Split(text, "\n") {
		if line == "" {
			continue
		}
		var record struct {
			Method string                     `json:"method"`
			Params map[string]json.RawMessage `json:"params"`
		}
		if json.Unmarshal([]byte(line), &record) != nil {
			t.Fatal(line)
		}
		switch record.Method {
		case "launch":
			var args []string
			_ = json.Unmarshal(record.Params["args"], &args)
			if len(args) != 7 || args[0] != "acp" || args[1] != "--agent" || args[2] != "term-llm" || args[3] != "--gemini-dir" || args[5] != "--app-data-dir" {
				t.Fatalf("argv: %v", args)
			}
			if strings.Contains(string(record.Params["cwd"]), "private-workspace") || string(record.Params["SSH_CLIENT"]) != `""` {
				t.Fatal(line)
			}
			if string(record.Params["HOME"]) != fmtJSON(os.Getenv("HOME")) {
				t.Fatal("HOME changed")
			}
		case "session/new", "session/resume", "session/load":
			if !strings.Contains(string(record.Params["_meta"]), "System heading") || !strings.Contains(string(record.Params["_meta"]), "private-workspace") {
				t.Fatal("append not resent")
			}
			if string(record.Params["mcpServers"]) != "[]" || record.Params["additionalDirectories"] != nil {
				t.Fatal(line)
			}
		}
	}
}
func fmtJSON(v string) string { data, _ := json.Marshal(v); return string(data) }
func TestToolBudgetAndInlineFlush(t *testing.T) {
	p := fixtureProvider(t)
	t.Setenv("TERM_LLM_AGY_TEST_FLUSH", "1")
	req := request("call tool")
	req.Tools = []core.ToolSpec{{Name: "echo", Schema: map[string]any{"type": "object"}}}
	p.RequestInlineFlush()
	events, err := drain(t, p, req, strings.Repeat("é", 10000))
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	cancelled := false
	for _, event := range events {
		if event.Tool != nil {
			count++
		}
		if event.Type == core.EventDone && event.TerminationReason == "cancelled" {
			cancelled = true
		}
	}
	if count != 1 || !cancelled {
		t.Fatalf("calls=%d cancelled=%v", count, cancelled)
	}
	text := logText(t)
	if !strings.Contains(text, "read_spill") || !strings.Contains(text, `"method":"session/cancel"`) {
		t.Fatal(text)
	}
	if p.state.InFlight {
		t.Fatal("completed flush must be resumable")
	}
}
func TestAbortCancelsNativePrompt(t *testing.T) {
	p := fixtureProvider(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s, err := p.Stream(ctx, request("wait for abort"))
	if err != nil {
		t.Fatal(err)
	}
	for {
		event, err := s.Recv()
		if err != nil {
			t.Fatal(err)
		}
		if event.Type == core.EventTextDelta {
			break
		}
	}
	// The fixture can emit text before the provider observes the completed
	// write. Wait for the in-flight path, not the early process-stop path.
	waitProviderState(t, p, func(turn *turn, _ providerState) bool {
		return turn != nil && turn.promptWritten
	})
	cancel()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logText(t), `"method":"session/cancel"`) {
		t.Fatal("missing cancel")
	}
	if !p.state.InFlight {
		t.Fatal("aborted turn must replay")
	}
}
func TestAuthRequiredGuidance(t *testing.T) {
	p := fixtureProvider(t)
	t.Setenv("TERM_LLM_AGY_TEST_AUTH", "1")
	_, err := drain(t, p, request("hello"), "")
	if err == nil || !strings.Contains(err.Error(), "term-llm agy-login") {
		t.Fatalf("error: %v", err)
	}
}
func TestSpillUTF8AndIsolation(t *testing.T) {
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	if err := p.newSessionDir(); err != nil {
		t.Fatal(err)
	}
	full := strings.Repeat("你好🙂", 2000)
	bounded, err := p.budgetText(full, resultBudget)
	if err != nil {
		t.Fatal(err)
	}
	if len(bounded) > 9000 || !utf8.ValidString(bounded) || !strings.Contains(bounded, "read_spill") {
		t.Fatal("invalid bounded output")
	}
	id := digest([]byte(full))
	var got strings.Builder
	offset := 0
	for offset < len(full) {
		part, err := p.readSpill(id, offset)
		if err != nil {
			t.Fatal(err)
		}
		chunk := strings.Split(part, "\n[read_spill")[0]
		got.WriteString(chunk)
		offset += len(chunk)
	}
	if got.String() != full {
		t.Fatal("spill lost bytes")
	}
	if _, err := p.readSpill("../credentials", 0); err == nil {
		t.Fatal("accepted path")
	}
	prompt, err := p.budgetPrompt(strings.Repeat("x", 200000))
	if err != nil || len(prompt) > promptBudget || !strings.Contains(prompt, "read_spill") {
		t.Fatalf("prompt budget: %v", err)
	}
}
func TestTranscriptIdentityIncludesImagesAndArguments(t *testing.T) {
	original := []core.Message{{Role: core.RoleUser, Parts: []core.Part{{Type: core.PartImage, ImageData: &core.ToolImageData{MediaType: "image/png", Base64: "AAAA"}}, {Type: core.PartToolCall, ToolCall: &core.ToolCall{ID: "call", Name: "echo", Arguments: json.RawMessage(`{"a":1}`)}}}}}
	before := transcriptID(original)
	original[0].Parts[0].ImageData.Base64 = "BBBB"
	if transcriptID(original) == before {
		t.Fatal("image bytes ignored")
	}
	before = transcriptID(original)
	original[0].Parts[0].ImageData.MediaType = "image/jpeg"
	if transcriptID(original) == before {
		t.Fatal("MIME ignored")
	}
	before = transcriptID(original)
	original[0].Parts[1].ToolCall.Arguments = json.RawMessage(`{"a":2}`)
	if transcriptID(original) == before {
		t.Fatal("arguments ignored")
	}
}
func TestPermissionAllowlist(t *testing.T) {
	p := fixtureProvider(t)
	p.active = &turn{sessionID: "safe", ctx: context.Background(), registered: map[string]bool{"echo": true, "read_spill": true}, permissions: map[string]string{}}
	h := &handler{provider: p}
	lazy := func(server, tool string) map[string]any {
		return map[string]any{"name": "call_mcp_tool", "rawInput": map[string]any{"ServerName": server, "ToolName": tool, "Arguments": map[string]any{}}}
	}
	for _, tc := range []struct {
		toolCall map[string]any
		allowed  bool
	}{
		{map[string]any{"name": "mcp_term-llm_echo"}, true},
		{lazy("term-llm", "echo"), true},
		{map[string]any{"name": "run_command"}, false},
		{map[string]any{"name": "mcp_other_echo"}, false},
		{map[string]any{"name": "list_resources"}, false},
		{lazy("other", "echo"), false},
		{lazy("term-llm", "unregistered"), false},
	} {
		tc.toolCall["toolCallId"] = "call"
		params, _ := json.Marshal(map[string]any{"sessionId": "safe", "toolCall": tc.toolCall, "options": []map[string]string{{"optionId": "yes", "kind": "allow_once"}, {"optionId": "no", "kind": "reject_once"}}})
		result, rpcErr := h.HandleRequest(context.Background(), "session/request_permission", params)
		if rpcErr != nil {
			t.Fatal(rpcErr)
		}
		data, _ := json.Marshal(result)
		if allowed := strings.Contains(string(data), `"optionId":"yes"`); allowed != tc.allowed {
			t.Fatalf("%v: %s", tc.toolCall, data)
		}
	}
	p.active = nil
}
func TestEnvironmentRefusesInterception(t *testing.T) {
	for _, key := range []string{"TERM_LLM_AGY_PROXY_ROOT", "TERM_LLM_CLI_WIRE_TRACE"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, "")
			_, err := New("", map[string]string{key: "bound"})
			if err == nil || !strings.Contains(err.Error(), key) {
				t.Fatalf("%v", err)
			}
		})
	}
	for _, key := range []string{"HOME", "SSH_CLIENT", "GEMINI_CLI_HOME", "AGY_CONFIG_DIR", "XDG_CONFIG_HOME"} {
		if _, err := New("", map[string]string{key: "bad"}); err == nil {
			t.Fatalf("accepted %s", key)
		}
	}
}
func TestCapabilitiesRequired(t *testing.T) {
	var response acp.InitializeResponse
	if err := json.Unmarshal(initializeFixture, &response); err != nil {
		t.Fatal(err)
	}
	if err := checkCapabilities(response); err != nil {
		t.Fatal(err)
	}
	response.AgentCapabilities.PromptCapabilities.Image = false
	if checkCapabilities(response) == nil {
		t.Fatal("missing feature accepted")
	}
}

func TestProfileAndLoginOperatingContract(t *testing.T) {
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	if err := p.newSessionDir(); err != nil {
		t.Fatal(err)
	}
	if err := writeConfig(p.state.SessionDir, "http://127.0.0.1:12345/mcp", "synthetic-bridge-token"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(p.state.SessionDir, "config", "mcp_config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"timeoutSeconds":86400`) {
		t.Fatal("timeout not lifted")
	}
	agent, err := os.ReadFile(filepath.Join(p.state.SessionDir, "config", "agents", "term-llm.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, required := range []string{"excludeDefaultComponents: false", "inheritCustomizations: false", "tools: []"} {
		if !strings.Contains(string(agent), required) {
			t.Fatalf("missing %s", required)
		}
	}
	command, err := LoginCommand(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"agy", "acp", "--login", "--gemini-dir", filepath.Join(p.root, "home", ".gemini")}
	if strings.Join(command.Args, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("login argv: %v", command.Args)
	}
	env := strings.Join(command.Env, "\n")
	if !strings.Contains(env, "HOME="+os.Getenv("HOME")) {
		t.Fatal("login HOME overridden")
	}
	if command.Dir != filepath.Join(p.root, "neutral") {
		t.Fatal("login cwd")
	}
}

func TestAgentNoticeErrorMapping(t *testing.T) {
	for _, text := range []string{"Quota exceeded", "You have exhausted your quota for this model", "You have reached the quota limit for this model", "RESOURCE_EXHAUSTED: capacity unavailable"} {
		var rate *core.RateLimitError
		if err := agentTextError(text); !errors.As(err, &rate) {
			t.Fatalf("notice %q: %v", text, err)
		}
	}
	if err := agentTextError("This service has been disabled for violation of the Terms of Service"); err == nil {
		t.Fatal("ToS-disabled notice accepted")
	}
	if err := agentTextError("ordinary assistant answer"); err != nil {
		t.Fatal(err)
	}
}

func TestDeletingLegacySessionDoesNotValidateSafeMode(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	t.Setenv("TERM_LLM_CLI_WIRE_TRACE", "enabled-for-legacy")
	if err := DeleteSession(context.Background(), "legacy-owner"); err != nil {
		t.Fatal(err)
	}
}

func TestNativeActivityIsDisplayOnly(t *testing.T) {
	p := fixtureProvider(t)
	events := make(chan core.Event, 1)
	p.active = &turn{sessionID: "safe", ctx: context.Background(), send: stream.NewSender(context.Background(), events)}
	h := &handler{provider: p}
	h.HandleNotification(context.Background(), "session/update", json.RawMessage(`{"sessionId":"safe","update":{"sessionUpdate":"tool_call","toolCallId":"native-1","name":"manage_task","rawInput":{"task":"synthetic"}}}`))
	h.HandleNotification(context.Background(), "session/update", json.RawMessage(`{"sessionId":"safe","update":{"sessionUpdate":"tool_call_update","toolCallId":"native-1","status":"completed"}}`))
	select {
	case event := <-events:
		if event.Type != core.EventToolActivity || event.ToolActivity.Name != "manage_task" || event.ToolResponse != nil {
			t.Fatalf("%+v", event)
		}
	default:
		t.Fatal("native activity missing")
	}
	p.active = nil
}

func TestModelAndUsageUseOfficialProfileCommands(t *testing.T) {
	p := fixtureProvider(t)
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	if _, err := p.ListModels(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := p.ReadUsage(context.Background()); err != nil {
		t.Fatal(err)
	}
	text := logText(t)
	if !strings.Contains(text, `"args":["models"]`) || !strings.Contains(text, `"args":["usage","--json"]`) {
		t.Fatal(text)
	}
	want := os.Getenv("HOME")
	if runtime.GOOS != "darwin" {
		want = filepath.Join(p.root, "home")
	}
	for _, line := range strings.Split(text, "\n") {
		if line == "" {
			continue
		}
		var entry struct {
			Method string `json:"method"`
			Params struct {
				Home string `json:"HOME"`
			} `json:"params"`
		}
		if json.Unmarshal([]byte(line), &entry) != nil {
			t.Fatal(line)
		}
		if entry.Method == "launch" && entry.Params.Home != want {
			t.Fatalf("auxiliary HOME=%s want %s", entry.Params.Home, want)
		}
	}
}
