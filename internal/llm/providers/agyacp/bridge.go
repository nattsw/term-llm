package agyacp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/term-llm/term-llm/internal/llm/core"
	"github.com/term-llm/term-llm/internal/llm/providers/mcpcontent"
	"github.com/term-llm/term-llm/internal/mcphttp"
)

// bridgeServerName is the mcp_config.json name of the term-llm tool bridge.
const bridgeServerName = "term-llm"

// bridgeToolName returns the term-llm bridge tool an agy tool call targets.
// agy names always-load MCP tools mcp_<server>_<tool> and reaches lazily
// loaded ones through its call_mcp_tool built-in.
func bridgeToolName(name string, rawInput json.RawMessage) (string, bool) {
	if tool, ok := strings.CutPrefix(name, "mcp_"+bridgeServerName+"_"); ok {
		return tool, true
	}
	if name != "call_mcp_tool" {
		return "", false
	}
	var input struct {
		ServerName string
		ToolName   string
	}
	if json.Unmarshal(rawInput, &input) != nil || input.ServerName != bridgeServerName || input.ToolName == "" {
		return "", false
	}
	return input.ToolName, true
}

func (p *Provider) prepareBridge(req core.Request) error {
	data, err := json.Marshal(req.Tools)
	if err != nil {
		return err
	}
	fingerprint := digest(data)
	if (p.bridge != nil || p.noTools) && p.fingerprint == fingerprint && p.bridgeDir == p.state.SessionDir {
		return nil
	}
	p.stopProcess()
	if p.bridge != nil {
		ctx, cancel := context.WithTimeout(context.Background(), stopTimeout)
		_ = p.bridge.Stop(ctx)
		cancel()
		p.bridge = nil
	}
	p.fingerprint = fingerprint
	// Even tool-free normal sessions expose read_spill for oversized prompts.
	// Ephemeral and tool-free helper requests explicitly require an entirely empty mcpServers config.
	if req.Ephemeral || p.noTools {
		if err := writeConfig(p.state.SessionDir, "", ""); err != nil {
			return err
		}
		p.bridgeDir = p.state.SessionDir
		return nil
	}
	specs := make([]mcphttp.ToolSpec, 0, len(req.Tools)+1)
	for _, tool := range req.Tools {
		if tool.Name == "read_spill" {
			return fmt.Errorf("read_spill is reserved by agy-bin safe mode")
		}
		if kind, _ := tool.Schema["type"].(string); kind != "object" {
			return fmt.Errorf("tool %q requires object input schema", tool.Name)
		}
		spec := mcphttp.ToolSpec{Name: tool.Name, Description: tool.Description, Schema: tool.Schema}
		// agy drops the largest always-load definitions once they pass its
		// tool budget, so only tools term-llm did not mark deferrable are eager.
		if !tool.DeferLoading {
			spec.Meta = map[string]any{"antigravity/alwaysLoad": true}
		}
		specs = append(specs, spec)
	}
	specs = append(specs, mcphttp.ToolSpec{Name: "read_spill", Description: "Read the full session-scoped output or prompt attachment named by a spill marker. Offset is a UTF-8 byte offset; use the returned next offset.", Schema: map[string]any{"type": "object", "properties": map[string]any{"id": map[string]any{"type": "string"}, "offset": map[string]any{"type": "integer", "minimum": 0}}, "required": []string{"id", "offset"}}, Meta: map[string]any{"antigravity/alwaysLoad": true}})
	bridge := mcphttp.NewServer(p.executeTool)
	url, token, err := bridge.Start(context.Background(), specs)
	if err != nil {
		return err
	}
	if err := writeConfig(p.state.SessionDir, url, token); err != nil {
		ctx, cancel := context.WithTimeout(context.Background(), stopTimeout)
		defer cancel()
		_ = bridge.Stop(ctx)
		return err
	}
	p.bridge = bridge
	p.bridgeDir = p.state.SessionDir
	return nil
}
func (p *Provider) executeTool(ctx context.Context, name string, args json.RawMessage) (mcphttp.ToolResult, error) {
	p.mu.Lock()
	t := p.active
	meta := mcphttp.ToolRequestMeta(ctx)
	conversation, _ := meta["antigravity.google/conversation_id"].(string)
	if t == nil || t.ctx.Err() != nil || conversation == "" || conversation != t.sessionID || t.inlineCancelled {
		p.mu.Unlock()
		return mcphttp.ToolResult{}, fmt.Errorf("agy MCP call rejected: inactive conversation")
	}
	id := ""
	for _, pending := range t.queue {
		if t.permissions[pending] == name && !t.seen[pending] {
			id = pending
			t.seen[pending] = true
			break
		}
	}
	if id == "" {
		p.mu.Unlock()
		return mcphttp.ToolResult{}, fmt.Errorf("agy MCP call rejected: no matching permission for %q", name)
	}
	if t.running == nil {
		t.running = map[string]bool{}
	}
	t.running[id] = true
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(t.running, id)
		if t.pendingResults == nil {
			t.pendingResults = map[string]bool{}
		}
		t.pendingResults[id] = true
		if p.flush.Swap(false) {
			t.flushID = id
		}
		p.mu.Unlock()
	}()
	trace(t.req, "MCP tools/call "+name)
	callCtx, callCancel := context.WithCancel(t.ctx)
	defer callCancel()
	stop := context.AfterFunc(ctx, callCancel)
	defer stop()
	if name == "read_spill" {
		var request struct {
			ID     string `json:"id"`
			Offset int    `json:"offset"`
		}
		var content string
		err := json.Unmarshal(args, &request)
		if err == nil {
			content, err = readSpill(t.sessionDir, request.ID, request.Offset, p.outputBudget.LoadAsInt())
		}
		status := core.ToolActivityCompleted
		if err != nil {
			status = core.ToolActivityFailed
		}
		_ = t.send.WithContext(callCtx).Send(core.Event{Type: core.EventToolActivity, ToolActivity: &core.ToolActivity{ID: id, Name: "read_spill", Status: status}})
		return mcphttp.ToolResult{Content: content}, err
	}
	// Route execution through the engine rather than calling an unrestricted
	// callback here: engine approval, snapshots, tool events and abort remain owned
	// by the engine's actual-completion supervisor.
	response := make(chan core.ToolExecutionResponse, 1)
	event := core.Event{Type: core.EventToolCall, ToolCallID: id, ToolName: name, Tool: &core.ToolCall{ID: id, Name: name, Arguments: args}, ToolResponse: response, ToolContext: callCtx}
	if err := t.send.WithContext(callCtx).Send(event); err != nil {
		return mcphttp.ToolResult{}, err
	}
	var result core.ToolExecutionResponse
	select {
	case result = <-response:
	case <-t.ctx.Done():
		return mcphttp.ToolResult{}, t.ctx.Err()
	case <-ctx.Done():
		return mcphttp.ToolResult{}, ctx.Err()
	}
	if result.Err != nil {
		return p.formatResult(toolErrorOutput(result.Result, result.Err), t.sessionDir)
	}
	return p.formatResult(result.Result, t.sessionDir)
}

// formatResult keeps the tool's text/image order when the text fits the output
// budget. Spilled text cannot be split around images, so it leads them instead.
func (p *Provider) formatResult(output core.ToolOutput, sessionDir string) (mcphttp.ToolResult, error) {
	parts := mcpcontent.Parts(output.ContentParts, output.Content)
	text := output.Content
	if joined := mcpcontent.Text(parts); joined != "" {
		text = joined
	}
	content, err := budgetText(sessionDir, text, p.outputBudget.LoadAsInt())
	if err != nil {
		return mcphttp.ToolResult{}, err
	}
	result := mcphttp.ToolResult{Content: content, IsError: output.IsError || output.TimedOut}
	if !mcpcontent.HasImage(parts) {
		return result, nil
	}
	if content == text {
		result.Parts = parts
		return result, nil
	}
	result.Parts = []mcphttp.ContentPart{{Type: mcphttp.ContentPartText, Text: content}}
	for _, part := range parts {
		if part.Type == mcphttp.ContentPartImage {
			result.Parts = append(result.Parts, part)
		}
	}
	return result, nil
}

func toolErrorOutput(original core.ToolOutput, err error) core.ToolOutput {
	output := original
	output.IsError = true
	if len(output.ContentParts) > 0 {
		hasText := false
		for _, part := range output.ContentParts {
			hasText = hasText || part.Type == core.ToolContentPartText
		}
		if !hasText && output.Content != "" {
			output.ContentParts = append([]core.ToolContentPart{{Type: core.ToolContentPartText, Text: output.Content}}, output.ContentParts...)
		}
		output.ContentParts = append(output.ContentParts, core.ToolContentPart{Type: core.ToolContentPartText, Text: err.Error()})
	}
	if output.Content != "" {
		output.Content += "\n"
	}
	output.Content += err.Error()
	return output
}
