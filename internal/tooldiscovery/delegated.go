package tooldiscovery

import (
	"fmt"
	"strings"

	"github.com/term-llm/term-llm/internal/llm/core"
	"github.com/term-llm/term-llm/internal/mcp"
	"github.com/term-llm/term-llm/internal/providerspec"
)

// delegatedDeferral reports whether a fixed CLI bridge should receive
// DeferLoading hints. The bridge still gets every authorised schema, because
// its client runs the tool loop and cannot ask term-llm for more mid-turn, but
// past the auto threshold a client with its own tool search may hide them.
func (p *Planner) delegatedDeferral(provider core.Provider, strategy Strategy, authorisedMCPCount int) bool {
	if strategy != StrategyDelegated || provider == nil {
		return false
	}
	spec, ok := providerspec.Lookup(strings.ToLower(strings.TrimSpace(provider.Credential())))
	return ok && spec.BridgeDefersTools && ResolveMode(p.mode, p.threshold, authorisedMCPCount, false) == ModeDeferred
}

// markDeferLoading flags the MCP specs that the provider may defer and moves
// them from pinned to deferred in the diagnostics. Tools pinned by always_load,
// an explicit allow-list or a forced tool choice stay loaded. The specs are
// per-request copies, so setting the flag does not touch the catalogue.
func markDeferLoading(selection *toolSurfaceSelection, authorized map[string]mcp.CatalogTool, deferral bool, always, explicit map[string]bool, forced string) {
	if !deferral {
		return
	}
	servers := make(map[string]*core.ToolDiscoveryServerDiagnostic, len(selection.serverDetails))
	for i := range selection.serverDetails {
		servers[selection.serverDetails[i].Name] = &selection.serverDetails[i]
	}
	for i := range selection.activeSpecs {
		spec := &selection.activeSpecs[i]
		if always[spec.Name] || explicit[spec.Name] || spec.Name == forced {
			continue
		}
		spec.DeferLoading = true
		tool := authorized[spec.Name]
		selection.pinnedCount--
		selection.pinnedTokens -= tool.EstimatedTokens
		selection.deferredCount++
		selection.deferredTokens += tool.EstimatedTokens
		if server := servers[tool.Server]; server != nil {
			server.Pinned--
			server.Deferred++
		}
	}
}

// selectionReason explains the resolved surface for diagnostics.
func (p *Planner) selectionReason(resolved Mode, delegatedDeferral bool, authorisedMCPCount int) string {
	if p.mode != ModeAuto {
		return fmt.Sprintf("%d authorised MCP tools", authorisedMCPCount)
	}
	if resolved == ModeDeferred || delegatedDeferral {
		return fmt.Sprintf("%d MCP tools exceed configured threshold %d", authorisedMCPCount, p.threshold)
	}
	return fmt.Sprintf("%d MCP tools are at or below configured threshold %d", authorisedMCPCount, p.threshold)
}
