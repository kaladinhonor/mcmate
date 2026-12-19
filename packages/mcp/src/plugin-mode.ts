// Plugin mode (Gorev 15): a coding-agent harness (Claude Code, Codex, OpenCode, Gemini/Antigravity CLI,
// Cursor) talks to this MCP server directly, without the mcmate supervisor. The supervisor features the
// harness lacks move in here, all behind MCMATE_PLUGIN_MODE=1 so the supervisor setup is unchanged:
//   - memory tools on the supervisor's notes folder (plugin-notes.ts),
//   - instructions/prompts/guide for personality, rules and how to play,
//   - an event queue (game events, chat, voice) read with wait_for_events and optionally pushed as
//     Claude Code channel notifications,
//   - guards: hourly tool-call/action budgets, a session time limit, and a stop state (self-quit,
//     permanent connection stop, a verified friend's "stop") that refuses action tools.
// Pure logic here; mcp-server.ts wires it to the body and the MCP server.

// The code lives in plugin-mode-config.ts, plugin-mode-events.ts, plugin-mode-guard.ts and plugin-mode-text.ts;
// this file keeps the old import path and re-exports every name.
export {
  PLUGIN_DEFAULT_MAX_TOOL_CALLS_PER_HOUR, harnessClassFromEnv, pluginModeFromEnv, pluginPolicyWarnings,
  GUI_LOCKED_SKILL_TAILS, PLUGIN_GUI_WINDOW_MS, pluginGuiLockActive, lockedGuiSkills,
  PASSIVE_TOOLS, guardToolName, PLUGIN_TOOL_NAMES, IDLE_TOOLS, isActionTool
} from './plugin-mode-config.js'
export type { PluginModeConfig } from './plugin-mode-config.js'
export { EventQueue, isStopRequest, isResumeRequest } from './plugin-mode-events.js'
export type { QueuedSource, QueuedEvent, QueueInput } from './plugin-mode-events.js'
export { PluginGuard, PLUGIN_GRANT_WINDOW_MS, GRANT_RULE, pluginGrantDenial, isGreeting, opensGrantWindow } from './plugin-mode-guard.js'
export type { StopSource, StopState, GuardDecision } from './plugin-mode-guard.js'
export {
  SessionStats, describeReflex, reflexPriority, describeGameEvent, LOOP_PROMPTS, buildPluginInstructions,
  PLUGIN_RULES, PLUGIN_PLAY, pluginPlay, buildPlayGuide
} from './plugin-mode-text.js'
export type { ReflexReport } from './plugin-mode-text.js'
