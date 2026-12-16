package agyacp

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/term-llm/term-llm/internal/llm/core"
	"github.com/term-llm/term-llm/internal/llm/core/stream"
)

func TestDeferredToolLoadsLazilyAndRunsThroughCallMCPTool(t *testing.T) {
	p := fixtureProvider(t)
	if err := prepareRoot(p.root); err != nil {
		t.Fatal(err)
	}
	if err := p.newSessionDir(); err != nil {
		t.Fatal(err)
	}
	req := request("lazy")
	req.Tools = []core.ToolSpec{
		{Name: "shell", Schema: map[string]any{"type": "object"}},
		{Name: "github__list_issues", Schema: map[string]any{"type": "object"}, DeferLoading: true},
	}
	if err := p.prepareBridge(req); err != nil {
		t.Fatal(err)
	}
	alwaysLoad := map[string]bool{}
	for _, tool := range listBridgeTools(t, p) {
		alwaysLoad[tool.Name] = tool.Meta["antigravity/alwaysLoad"] == true
	}
	if !alwaysLoad["shell"] || !alwaysLoad["read_spill"] || alwaysLoad["github__list_issues"] || len(alwaysLoad) != 3 {
		t.Fatalf("alwaysLoad = %v, want it on every tool except the deferred one", alwaysLoad)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan core.Event, 1)
	p.active = &turn{req: req, sessionID: "bridge-session", sessionDir: p.state.SessionDir, ctx: ctx, cancelTools: cancel, send: stream.NewSender(ctx, events), registered: map[string]bool{"shell": true, "github__list_issues": true, "read_spill": true}, permissions: map[string]string{}, seen: map[string]bool{}, running: map[string]bool{}, cancelSignal: make(chan struct{}, 1)}
	toolCall := map[string]any{"toolCallId": "lazy", "name": "call_mcp_tool", "rawInput": map[string]any{"ServerName": "term-llm", "ToolName": "github__list_issues", "Arguments": map[string]any{}}}
	update, _ := json.Marshal(map[string]any{"sessionUpdate": "tool_call", "toolCallId": "lazy", "name": "call_mcp_tool", "rawInput": toolCall["rawInput"]})
	var notice sessionUpdate
	if err := json.Unmarshal(update, &notice); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	p.updateTurn(p.active, notice)
	native := len(p.active.nativeCalls)
	p.mu.Unlock()
	if native != 0 {
		t.Fatal("call_mcp_tool for the term-llm bridge was tracked as an agy-native tool")
	}
	h := &handler{provider: p}
	permission, _ := json.Marshal(map[string]any{"sessionId": "bridge-session", "toolCall": toolCall, "options": []map[string]string{{"optionId": "yes", "kind": "allow_once"}}})
	if _, rpcErr := h.HandleRequest(context.Background(), "session/request_permission", permission); rpcErr != nil {
		t.Fatal(rpcErr)
	}
	result := make(chan string, 1)
	go func() {
		result <- callBridge(t, p, "github__list_issues", map[string]any{}, map[string]any{"antigravity.google/conversation_id": "bridge-session"})
	}()
	select {
	case event := <-events:
		if event.ToolCallID != "lazy" || event.ToolName != "github__list_issues" {
			t.Errorf("engine tool call = %q %q", event.ToolCallID, event.ToolName)
		}
		event.ToolResponse <- core.ToolExecutionResponse{Result: core.TextOutput("listed")}
	case <-time.After(time.Second):
		t.Fatal("lazily loaded tool call did not reach the engine")
	}
	if out := <-result; !strings.Contains(out, "listed") {
		t.Fatalf("bridge result = %s", out)
	}
}

type listedBridgeTool struct {
	Name string         `json:"name"`
	Meta map[string]any `json:"_meta"`
}

func listBridgeTools(t *testing.T, p *Provider) []listedBridgeTool {
	t.Helper()
	output := bridgeRPC(t, p, "tools/list", map[string]any{})
	payload := output
	// streamable HTTP may wrap the JSON-RPC reply in an SSE data line
	for _, line := range strings.Split(output, "\n") {
		if data, ok := strings.CutPrefix(line, "data: "); ok {
			payload = data
		}
	}
	var reply struct {
		Result struct {
			Tools []listedBridgeTool `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(payload), &reply); err != nil {
		t.Fatalf("tools/list reply %s: %v", output, err)
	}
	return reply.Result.Tools
}
