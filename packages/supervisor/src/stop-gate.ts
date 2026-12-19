// Stop gate (Task 26 C13). A verified "stop" cancels the running job without a model turn; the model turn that was
// open at that moment used to stay free to call the same action again ("Stopped." was said, the bot went on).
// The gate closes when a verified stop arrives and refuses action tools in the PreToolUse hook (the one chain the
// SDK, gateway and harness players all run) until that turn has ended or a new verified request arrives.
// Observation, chat, notes and the tools that stop things stay available, so the model can still answer and wind down.
//
// The gate looks at the tool NAME only; it does not depend on the shape of a run_skill input.
// Görev 31: the gate is always on. The old switch MCMATE_STOP_GATE=0 (no gate) was removed and is ignored.

const MINECRAFT_PREFIX = 'mcp__minecraft__'
const BOT_PREFIX = 'mcp__bot__'
const DISCORD_PREFIX = 'mcp__discord__'

/**
 * Tools that stay available while the gate is closed. Everything else is refused (an unknown or new tool counts as
 * an action). The minecraft list is the MCP server's passive-tool list (minecraft-agent-mcp/src/plugin-mode-config.ts
 * PASSIVE_TOOLS) cut to the tools the supervisor offers its model at all (permissions.ts MINECRAFT_TOOL_NAMES):
 * tools that move the bot or open a container (run_skill, inspect_container, inspect_villager) and tools that write
 * lasting state (mark_location, grant_permission, minecraft_library_add) are actions; cancel_action and
 * revoke_permission only stop or take away.
 * Görev 31 M6, intended difference: eight passive MCP tools (registry_snapshot, list_skills, learning_status,
 * capability_status, last_death, list_projects, redstone_synthesize, coordination_list_tasks) are not here because
 * the supervisor never offers them (they are refused with or without a stop); the plugin-mode tools have no
 * supervisor counterpart. Contract test: tools/test/g31-dur-lists.test.mjs.
 */
export const STOP_GATE_FREE_TOOLS: ReadonlySet<string> = new Set([
  ...[
    'cancel_action',
    'catalog_search',
    'connection_status',
    'export_locations_markdown',
    'find_location',
    'knowledge_obtain',
    'list_permissions',
    'minecraft_lookup',
    'observe_summary',
    'query_blocks',
    'query_containers',
    'query_entities',
    'query_inventory',
    'query_locations',
    'quick_status',
    'recent_events',
    'revoke_permission',
    'semantic_search',
  ].map((t) => `${MINECRAFT_PREFIX}${t}`),
  // Bot tools: talking, notes, reading a plan and dropping a build. Not schematic_build (starts or resumes a build) and
  // not ask_advisor (starts a paid advisor call whose plan asks for new actions).
  ...['say', 'notes_context', 'notes_read', 'notes_edit', 'notes_create', 'schematic_info', 'schematic_cancel'].map((t) => `${BOT_PREFIX}${t}`),
  ...['get_messages', 'send_message'].map((t) => `${DISCORD_PREFIX}${t}`),
])

/** Görev 31: always true; MCMATE_STOP_GATE=0 no longer turns the gate off (the argument is ignored). */
export function stopGateEnabled(_env?: NodeJS.ProcessEnv): boolean {
  return true
}

/** The verified stop that closed the gate. */
export interface StopGateStop {
  /** When the stop was received (same clock as the events' receivedAt). */
  at: number
  eventId: string
  /** Who said stop (shown to the model). */
  by: string
  source: string
}

/** An event handed to the model, as the gate needs to see it. */
export interface StopGateEvent {
  id: string
  receivedAt: number
  /** The event opens a model turn (not a context-only note). */
  opensTurn: boolean
  /** A model turn was already open when the event was handed over. */
  turnOpen: boolean
  /**
   * A verified human whose role may command the bot asked for something. A greeting, another "stop" and "leave the
   * game" are not requests (the supervisor decides: events.ts stopGateRequest).
   */
  verifiedCommand: boolean
}

export type StopGateOpenReason = 'turn_ended' | 'new_turn' | 'new_request'

export class StopGate {
  private stop: StopGateStop | undefined
  private lastActionAt = 0

  /** Görev 31: the environment argument is kept for callers and ignored (the gate can no longer be switched off). */
  constructor(_env?: () => NodeJS.ProcessEnv) {}

  /** Always true (Görev 31). */
  get enabled(): boolean {
    return true
  }

  /** The stop that holds the gate closed, or undefined when it is open. */
  get closedBy(): StopGateStop | undefined {
    return this.stop
  }

  /** A verified stop arrived. The gate is now closed; returns true (kept for callers that checked a disabled gate). */
  close(stop: StopGateStop): boolean {
    this.stop = { ...stop }
    return true
  }

  /** The model turn ended (result, or the turn was closed after a crash). Returns the reason when this opened the gate. */
  turnEnded(): StopGateOpenReason | undefined {
    return this.open('turn_ended')
  }

  /**
   * An event was handed to the model. The gate opens when
   *  - a verified person who may command the bot asked for something AFTER the stop (also inside the open turn;
   *    a greeting or a repeated stop is not a request and leaves the gate closed), or
   *  - an event other than the stop itself opens a new turn while no turn is open.
   * The stop event itself (its context note) and events delivered into the still open turn do not open it.
   */
  eventGiven(ev: StopGateEvent): StopGateOpenReason | undefined {
    const stop = this.stop
    if (!stop || !ev.opensTurn || ev.id === stop.eventId) return undefined
    if (ev.verifiedCommand && ev.receivedAt > stop.at) return this.open('new_request')
    if (!ev.turnOpen) return this.open('new_turn')
    return undefined
  }

  /** Refusal text for `tool` while the gate is closed; null when the call may go on to the other locks. */
  refusal(tool: string): string | null {
    const stop = this.closedBy
    if (!stop || STOP_GATE_FREE_TOOLS.has(tool)) return null
    return `${stop.by} said stop: the running job was cancelled and no new action may start in this turn (${tool} refused). Do not retry; finish the turn briefly. Observation, chat and cancel tools still work. Actions are available again with the next request.`
  }

  /** An action tool passed the permission chain (used to re-send the cancel for a call that was already on its way). */
  noteActionAllowed(at = Date.now()): void {
    this.lastActionAt = at
  }

  actionAllowedWithin(windowMs: number, now = Date.now()): boolean {
    return this.lastActionAt > 0 && now - this.lastActionAt <= windowMs && now >= this.lastActionAt
  }

  private open(reason: StopGateOpenReason): StopGateOpenReason | undefined {
    if (!this.stop) return undefined
    this.stop = undefined
    return reason
  }
}
