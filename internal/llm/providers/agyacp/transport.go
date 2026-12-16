package agyacp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/term-llm/term-llm/internal/acp"
	"github.com/term-llm/term-llm/internal/llm/core"
	"github.com/term-llm/term-llm/internal/llm/core/stream"
	"github.com/term-llm/term-llm/internal/runtimeoutput"
)

type acpContent = acp.ContentBlock
type turn struct {
	send                            stream.Sender
	ctx                             context.Context
	cancelTools                     context.CancelFunc
	req                             core.Request
	proc                            *process
	sessionID, sessionDir           string
	text                            strings.Builder
	registered                      map[string]bool
	permissions                     map[string]string
	queue                           []string
	nativeCalls                     map[string]*core.ToolActivity
	seen                            map[string]bool
	running                         map[string]bool
	pendingResults                  map[string]bool
	hadToolCalls                    bool
	flushID                         string
	promptWritten, interruptPending bool
	flushOnUpdate                   bool
	inlineCancelled, dirtyBoundary  bool
	toolViolation                   bool
	cancelSignal                    chan struct{}
}
type handler struct {
	provider *Provider
	process  *process
}

func (h *handler) HandleRequest(ctx context.Context, method string, params json.RawMessage) (any, *acp.RPCError) {
	if method != "session/request_permission" {
		return nil, acp.MethodNotFound(method)
	}
	var req struct {
		SessionID string `json:"sessionId"`
		ToolCall  struct {
			ToolCallID string          `json:"toolCallId"`
			Name       string          `json:"name"`
			RawInput   json.RawMessage `json:"rawInput"`
		} `json:"toolCall"`
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	if json.Unmarshal(params, &req) != nil {
		return nil, &acp.RPCError{Code: -32602, Message: "invalid permission request"}
	}
	p := h.provider
	p.mu.Lock()
	defer p.mu.Unlock()
	t := p.active
	name, bridged := bridgeToolName(req.ToolCall.Name, req.ToolCall.RawInput)
	allow := t != nil && !t.req.Ephemeral && !p.noTools && t.sessionID != "" && req.SessionID == t.sessionID && t.ctx.Err() == nil && !t.inlineCancelled && req.ToolCall.ToolCallID != "" && bridged && t.registered[name]
	selected := ""
	preferred := "reject_once"
	if allow {
		preferred = "allow_once"
	}
	for _, option := range req.Options {
		if option.Kind == preferred {
			selected = option.OptionID
			break
		}
	}
	if !allow && selected == "" {
		for _, option := range req.Options {
			if strings.HasPrefix(option.Kind, "reject") {
				selected = option.OptionID
				break
			}
		}
	}
	if allow && selected != "" {
		id := req.ToolCall.ToolCallID
		t.permissions[id] = name
		t.queue = append(t.queue, id)
		t.hadToolCalls = true
	}
	outcome := map[string]string{"outcome": "cancelled"}
	if selected != "" {
		outcome = map[string]string{"outcome": "selected", "optionId": selected}
	}
	return map[string]any{"outcome": outcome}, nil
}

type sessionUpdate struct {
	Kind       string          `json:"sessionUpdate"`
	Content    json.RawMessage `json:"content"`
	ToolCallID string          `json:"toolCallId"`
	Status     string          `json:"status"`
	Title      string          `json:"title"`
	Name       string          `json:"name"`
	RawInput   json.RawMessage `json:"rawInput"`
	RawOutput  json.RawMessage `json:"rawOutput"`
	Used       int             `json:"used"`
	Size       int             `json:"size"`
}

func (u sessionUpdate) contentBlock() acp.ContentBlock {
	var block acp.ContentBlock
	_ = json.Unmarshal(u.Content, &block)
	return block
}

func (h *handler) HandleNotification(ctx context.Context, method string, params json.RawMessage) {
	if method != "session/update" {
		return
	}
	var notice struct {
		SessionID string        `json:"sessionId"`
		Update    sessionUpdate `json:"update"`
	}
	if json.Unmarshal(params, &notice) != nil {
		return
	}
	p := h.provider
	p.mu.Lock()
	t := p.active
	if t == nil || t.sessionID == "" || t.sessionID != notice.SessionID {
		p.mu.Unlock()
		return
	}
	events, cancelNative, truncated := p.updateTurn(t, notice.Update)
	sessionID := t.sessionID
	p.mu.Unlock()
	// Never hold provider state while delivering events or writing ACP frames.
	if cancelNative && h.process != nil {
		go cancelSession(h.process, sessionID)
	}
	if truncated {
		runtimeoutput.Warn("agy ACP reported truncated tool output; reducing the bridge byte budget", "budget", 4000)
	}
	for _, event := range events {
		_ = t.send.Send(event)
	}
}
func (p *Provider) updateTurn(t *turn, u sessionUpdate) ([]core.Event, bool, bool) {
	switch u.Kind {
	case "agent_message_chunk":
		text := u.contentBlock().Text
		t.text.WriteString(text)
		return []core.Event{{Type: core.EventTextDelta, Text: text}}, false, false
	case "agent_thought_chunk":
		return []core.Event{{Type: core.EventReasoningDelta, Text: u.contentBlock().Text, ReasoningKind: core.ReasoningKindRaw}}, false, false
	case "usage_update":
		return []core.Event{{Type: core.EventContextUsage, Context: &core.ContextUsage{UsedTokens: u.Used, Window: u.Size}}}, false, false
	case "tool_call":
		t.hadToolCalls = true
		if _, bridged := bridgeToolName(u.Name, u.RawInput); u.Name != "" && !bridged {
			if t.nativeCalls == nil {
				t.nativeCalls = map[string]*core.ToolActivity{}
			}
			t.nativeCalls[u.ToolCallID] = &core.ToolActivity{ID: u.ToolCallID, Name: u.Name, Info: u.Title, Arguments: u.RawInput}
		}
	case "tool_call_update":
		return p.updateTool(t, u)
	}
	return nil, false, false
}
func (p *Provider) updateTool(t *turn, u sessionUpdate) (events []core.Event, cancelNative, truncated bool) {
	if (p.noTools || t.req.Ephemeral) && (u.Status == "in_progress" || u.Status == "completed") {
		t.toolViolation = true
		t.dirtyBoundary = true
		if !t.inlineCancelled {
			t.inlineCancelled = true
			cancelNative = true
			select {
			case t.cancelSignal <- struct{}{}:
			default:
			}
		}
		return nil, cancelNative, false
	}
	terminal := u.Status == "completed" || u.Status == "failed" || u.Status == "cancelled"
	if terminal && u.ToolCallID != "" {
		if t.seen == nil {
			t.seen = map[string]bool{}
		}
		t.seen[u.ToolCallID] = true
		delete(t.pendingResults, u.ToolCallID)
	}
	if activity := t.nativeCalls[u.ToolCallID]; activity != nil && terminal {
		activity.Status = u.Status
		events = append(events, core.Event{Type: core.EventToolActivity, ToolActivity: activity})
		delete(t.nativeCalls, u.ToolCallID)
	}
	if terminal && (agyTruncated(u.RawOutput) || agyTruncated(u.Content)) && p.outputBudget.Load() > 4000 {
		p.outputBudget.Store(4000)
		truncated = true
	}
	flushMatch := (t.flushID != "" && u.ToolCallID == t.flushID) ||
		(t.flushOnUpdate && len(t.running) == 0 && len(t.pendingResults) == 0 && len(t.nativeCalls) == 0)
	if flushMatch && terminal && !t.inlineCancelled {
		p.flush.Store(false)
		t.flushOnUpdate = false
		t.inlineCancelled = true
		cancelNative = true
		if len(t.running) > 0 {
			t.dirtyBoundary = true
			t.cancelTools()
		}
		select {
		case t.cancelSignal <- struct{}{}:
		default:
		}
	}
	return
}
func agyTruncated(raw json.RawMessage) bool {
	text := string(raw)
	return strings.Contains(text, "The tool's output was truncated due to being too long") || strings.Contains(text, "The output was large and was saved to: file://")
}

// A context alone cannot interrupt a blocked pipe write. The watchdog closes
// the owned transport at the deadline, without holding provider state locks.
func cancelSession(proc *process, id string) {
	ctx, cancel := context.WithTimeout(context.Background(), stopTimeout)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = proc.stdin.Close(); _ = proc.owned.Close() })
	defer stop()
	_ = proc.client.CancelSession(ctx, id)
}

func (p *Provider) tryImmediateInterrupt() {
	p.mu.Lock()
	t := p.active
	if t == nil || t.inlineCancelled {
		p.mu.Unlock()
		return
	}
	if !t.promptWritten {
		t.interruptPending = true
		p.mu.Unlock()
		return
	}
	proc, sessionID := p.claimImmediateInterruptLocked(t)
	p.mu.Unlock()
	if proc != nil {
		go cancelSession(proc, sessionID)
	}
}

func (p *Provider) claimImmediateInterruptLocked(t *turn) (*process, string) {
	if t.inlineCancelled || len(t.running) > 0 {
		return nil, ""
	}
	if len(t.pendingResults) > 0 || len(t.nativeCalls) > 0 {
		t.flushOnUpdate = true
		return nil, ""
	}
	if t.proc == nil || t.sessionID == "" {
		return nil, ""
	}
	p.flush.Store(false)
	t.interruptPending = false
	t.inlineCancelled = true
	select {
	case t.cancelSignal <- struct{}{}:
	default:
	}
	return t.proc, t.sessionID
}

func (p *Provider) prompt(ctx context.Context, proc *process, t *turn, blocks []acp.ContentBlock) (acp.PromptResponse, error) {
	type result struct {
		response acp.PromptResponse
		err      error
	}
	sessionID := t.sessionID
	done := make(chan result, 1)
	written := make(chan struct{})
	promptCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		var response acp.PromptResponse
		err := proc.conn.CallAfterWrite(promptCtx, "session/prompt", acp.PromptRequest{SessionID: sessionID, Prompt: blocks}, &response, func() { close(written) })
		done <- result{response, err}
	}()
	select {
	case result := <-done:
		if result.err != nil {
			if err := p.settleUnwrittenPrompt(t.req.SessionID, written); err != nil {
				return acp.PromptResponse{}, err
			}
		}
		return result.response, result.err
	case <-written:
		var interruptProc *process
		var interruptSession string
		p.mu.Lock()
		t.promptWritten = true
		if t.interruptPending {
			interruptProc, interruptSession = p.claimImmediateInterruptLocked(t)
		}
		p.mu.Unlock()
		if interruptProc != nil {
			go cancelSession(interruptProc, interruptSession)
		}
	case <-ctx.Done():
		cancel()
		p.stopProcess()
		// The completed write and cancellation may have raced in the select.
		// Join the writer before deciding that no prompt reached the agent.
		<-done
		if err := p.settleUnwrittenPrompt(t.req.SessionID, written); err != nil {
			return acp.PromptResponse{}, err
		}
		return acp.PromptResponse{}, ctx.Err()
	}
	var settle <-chan time.Time
	aborted := false
	abort := ctx.Done()
	flush := t.cancelSignal
	for {
		select {
		case result := <-done:
			if result.err != nil {
				return result.response, result.err
			}
			if aborted {
				return result.response, ctx.Err()
			}
			p.mu.Lock()
			inlineCancelled := t.inlineCancelled
			p.mu.Unlock()
			if (settle != nil || inlineCancelled) && result.response.StopReason != "cancelled" && result.response.StopReason != "end_turn" {
				return result.response, fmt.Errorf("agy ACP inline cancellation did not settle cleanly")
			}
			return result.response, nil
		case <-abort:
			aborted = true
			abort = nil
			t.cancelTools()
			settle = p.timers.After(stopTimeout)
			go cancelSession(proc, sessionID)
		case <-flush:
			flush = nil
			settle = p.timers.After(stopTimeout)
		case <-settle:
			p.mu.Lock()
			t.dirtyBoundary = true
			p.mu.Unlock()
			p.stopProcess()
			if aborted {
				return acp.PromptResponse{}, ctx.Err()
			}
			runtimeoutput.Warn("agy ACP inline cancellation timed out; process stopped for resume")
			return acp.PromptResponse{StopReason: "cancelled"}, nil
		}
	}
}
func (p *Provider) settleUnwrittenPrompt(owner string, written <-chan struct{}) error {
	select {
	case <-written: // Unknown boundary: keep the crash fence.
		return nil
	default:
		// A failed write can precede process exit. Don't give a retry the broken transport.
		p.stopProcess()
		if err := p.clearInFlight(owner); err != nil {
			return fmt.Errorf("persist unwritten prompt: %w", err)
		}
		return nil
	}
}

func emitUsage(send stream.Sender, raw json.RawMessage) {
	var usage struct {
		Input      int `json:"inputTokens"`
		Output     int `json:"outputTokens"`
		CacheRead  int `json:"cachedReadTokens"`
		CacheWrite int `json:"cachedWriteTokens"`
		Thought    int `json:"thoughtTokens"`
		Total      int `json:"totalTokens"`
	}
	if json.Unmarshal(raw, &usage) != nil {
		return
	}
	_ = send.Send(core.Event{Type: core.EventUsage, Use: &core.Usage{InputTokens: usage.Input, OutputTokens: usage.Output, CachedInputTokens: usage.CacheRead, CacheWriteTokens: usage.CacheWrite, ReasoningTokens: usage.Thought, ProviderTotalTokens: usage.Total}})
}
