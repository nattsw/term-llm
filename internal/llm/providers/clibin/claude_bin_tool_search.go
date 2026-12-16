package clibin

import (
	"slices"
	"strings"

	"github.com/term-llm/term-llm/internal/llm/core"
)

const (
	claudeToolSearchEnv = "ENABLE_TOOL_SEARCH"
	// claudeToolSearchTool is the only Claude Code built-in claude-bin enables.
	// It loads deferred MCP schemas and has no other effect.
	claudeToolSearchTool = "ToolSearch"
)

// claudeBuiltinTools is the --tools value for a request. Claude Code defers
// MCP tools only while ToolSearch is enabled, so it is enabled only when
// term-llm marked at least one tool DeferLoading.
func claudeBuiltinTools(tools []core.ToolSpec) string {
	if slices.ContainsFunc(tools, func(tool core.ToolSpec) bool { return tool.DeferLoading }) {
		return claudeToolSearchTool
	}
	return ""
}

// claudeToolSearchEnvValue is "true" when args enable ToolSearch. "true"
// rather than auto also keeps tool search on behind the credential proxy,
// whose base URL Claude Code does not treat as first-party.
func claudeToolSearchEnvValue(args []string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--tools" && args[i+1] == claudeToolSearchTool {
			return "true"
		}
	}
	return "false"
}

// withClaudeToolSearchEnv sets the final ENABLE_TOOL_SEARCH value for a launch.
func withClaudeToolSearchEnv(env, args []string) []string {
	prefix := claudeToolSearchEnv + "="
	out := slices.DeleteFunc(env, func(entry string) bool { return strings.HasPrefix(entry, prefix) })
	return append(out, prefix+claudeToolSearchEnvValue(args))
}
