// Events, semantic memory, redstone, coordination, connection, permission, location and cancel tools.
// Moved from mcp-server.ts (Gorev 16).
import { z } from 'zod'
import { compileBooleanExpression } from '../redstone-synthesis.js'
import { isPermanentStop } from '../kick-policy.js'
import { countSwallowed, swallowedCounts } from '../mcp-log.js'
import { GRANT_RULE, pluginGrantDenial } from '../plugin-mode.js'
import { applyGrantLimits, grantLimitsFromEnv } from '../block-protection.js'
import { jsonResult } from './util.js'
import { fairEventView } from '../fairplay.js'
import { stopJobAndSkills } from './lifecycle.js'
import type { McpContext } from './context.js'

export function registerMemoryTools(ctx: McpContext) {
  ctx.registerTool('recent_events', {
    description: 'Read historical persistent events. Default view suppresses old distant passive-mob/fish lifecycle churn and natural grass/dirt noise while preserving the raw journal; pass type=... for an explicit raw event-type query. Use quick_status/query_* when current state matters.',
    inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional().describe('Default 20 in fast profile, 100 otherwise.'), type: z.string().optional() })
  }, async ({ limit, type }) => {
    // Pull buffered body events (attacks, kicks, policy refusals) into memory first.
    try { await ctx.refresh() } catch {
      try { const pending = await ctx.body.getEvents(ctx.lastEventAt); if (pending.length) { ctx.memory.appendEventsWithLifecycle(pending); ctx.lastEventAt = Math.max(ctx.lastEventAt, ...pending.map((event) => event.at)) } } catch (error) { countSwallowed('recent_events.getEvents', error) }
    }
    // A06-6: chat/whisper text is marked untrusted and cut to 200 characters.
    // A27(1): an event the player could not see keeps no position (heard direction only) or is left out.
    const events = ctx.memory.recentEventsForReasoning(limit ?? (ctx.compactStatus ? 20 : 100), type, { friends: ctx.serverProfile.friends })
      .map((event) => fairEventView(event)).filter((event): event is NonNullable<typeof event> => Boolean(event))
    return jsonResult({ events: ctx.resultView(events) }, ctx.mirrorMode)
  })

  ctx.registerTool('semantic_upsert', {
    description: 'Persist server rules, wiki/mod notes, learned facts or operator knowledge into full-text semantic memory.',
    inputSchema: z.object({ id: z.string().min(1).max(256), title: z.string().min(1).max(512), content: z.string().min(1).max(200_000), source: z.string().max(2048).optional() })
  }, async (document) => {
    ctx.memory.upsertSemanticDocument(document)
    return jsonResult({ ok: true, id: document.id }, ctx.mirrorMode)
  })

  ctx.registerTool('semantic_search', {
    description: 'Search remembered rules/docs/facts. Use live Minecraft query tools for current world state.',
    inputSchema: z.object({ query: z.string().min(1).max(2000), limit: z.number().int().min(1).max(50).default(8) })
  }, async ({ query, limit }) => jsonResult({ results: ctx.memory.searchSemantic(query, limit) }, ctx.mirrorMode))

  ctx.registerTool('redstone_synthesize', {
    description: 'Compile a Boolean expression using ! & | ^ into a NAND-only netlist and return its exhaustively verified truth table.',
    inputSchema: z.object({ expression: z.string().min(1).max(256) })
  }, async ({ expression }) => jsonResult({ synthesis: compileBooleanExpression(expression) }, ctx.mirrorMode))

  ctx.registerTool('coordination_create_task', {
    description: 'Create or update a shared multi-agent task in the persistent coordination queue.',
    inputSchema: z.object({ id: z.string().min(1).max(256), objective: z.string().min(1).max(4000), payload: z.record(z.string(), z.unknown()).default({}) })
  }, async (input) => jsonResult({ task: ctx.memory.createCoordinationTask(input) }, ctx.mirrorMode))

  ctx.registerTool('coordination_claim_task', {
    description: 'Atomically claim the oldest available shared task with a renewable lease.',
    inputSchema: z.object({ agentId: z.string().min(1).max(128), leaseMs: z.number().int().min(5000).max(3_600_000).default(60_000) })
  }, async ({ agentId, leaseMs }) => jsonResult({ task: ctx.memory.claimCoordinationTask(agentId, leaseMs) ?? null }, ctx.mirrorMode))

  ctx.registerTool('coordination_list_tasks', {
    description: 'List shared multi-agent coordination tasks.',
    inputSchema: z.object({ status: z.enum(['pending', 'leased', 'completed', 'failed']).optional(), limit: z.number().int().min(1).max(500).default(100) })
  }, async ({ status, limit }) => jsonResult({ tasks: ctx.memory.listCoordinationTasks(status, limit) }, ctx.mirrorMode))

  ctx.registerTool('connection_status', {
    description: 'Connection state of the Minecraft body: connected, reconnecting (with backoff) or stopped_* (stopped_duplicate_login = someone else logged in with the shared account; stopped_banned / stopped_anticheat / stopped_selfquit (the bot logged out itself before an anti-cheat kick) / stopped_kicked / stopped_version / stopped_auth_required). Stopped states never reconnect by themselves; tell the supervisor/humans.',
    inputSchema: z.object({})
  }, async () => jsonResult({
    state: ctx.rawBody.getConnectionState() === 'connected' ? 'connected' : ctx.connectionState,
    profile: ctx.serverProfile.name,
    version: ctx.runtimeVersion,
    lastIssue: ctx.lastConnectionIssue ?? null,
    nextReconnectAt: ctx.nextReconnectAt ?? null,
    reconnectAttemptsLastHour: ctx.reconnectPolicy.attemptsInWindow(Date.now()),
    persisted: { file: ctx.stateFile, enforced: ctx.enforceStateFile, permanent: isPermanentStop(ctx.stateStore.snapshot()?.state), loginsLastHour: ctx.stateStore.loginAttempts().length, maxPerHour: ctx.loginsPerHour },
    patches: ctx.patchStatus ? (ctx.patchStatus.ok ? 'ok' : ctx.patchStatus.problems) : 'unchecked',
    swallowed: swallowedCounts(),
    guards: ctx.rawBody.strictGuardStatus() ?? null,
    protection: { enabled: ctx.protection.enabled, ownedBlocks: ctx.protection.ownedCount(), permissions: ctx.protection.permissions().length, protectedCenters: ctx.protectedCenters.length }
  }, ctx.mirrorMode))

  // Gorev 20 (permissions.grant): the supervisor may narrow the limits through MCMATE_GRANT_LIMITS (read once at start).
  const grantLimits = grantLimitsFromEnv()
  const longest = Math.max(grantLimits.maxMinutes, grantLimits.maxLongMinutes)
  ctx.registerTool('grant_permission', {
    description: `Record an explicit permission so the bot may open a container or break/build in an area that is not its own. ${GRANT_RULE} grantedBy must be the Minecraft name of the person who asked. One request covers one spot: a retry uses the same x,y,z and dimension; another spot needs a new request. Never for a guest (misafir), a stranger or on your own initiative. kind=container: one chest/barrel/furnace at x,y,z. kind=area: a sphere (radius 1..${grantLimits.maxRadius}, default ${Math.min(8, grantLimits.maxRadius)}) where breaking/placing/opening is allowed. expiresInMinutes defaults to ${grantLimits.defaultMinutes} (max ${grantLimits.maxMinutes}${longest > grantLimits.maxMinutes ? `; the owner up to ${longest}` : ''}).`,
    inputSchema: z.object({
      kind: z.enum(['container', 'area']),
      x: z.number().int(), y: z.number().int(), z: z.number().int(),
      radius: z.number().min(1).max(grantLimits.maxRadius).optional(),
      dimension: z.string().max(64).optional().describe('Default: current dimension.'),
      grantedBy: z.string().min(3).max(16),
      expiresInMinutes: z.number().int().min(1).max(longest).optional().describe(`Default ${grantLimits.defaultMinutes} minutes.`),
      note: z.string().max(200).optional()
    })
  }, async (input) => {
    // Gorev 20 A18(3) / Görev 31: plugin mode has no supervisor check; the supervisor's rule is enforced here
    // (granters list, a channel request of the last 5 minutes, one spot per request). No guard: the supervisor decides.
    const denied = pluginGrantDenial(ctx.pluginGuard, input)
    if (denied) return jsonResult({ ok: false, permission: null, ...denied }, ctx.mirrorMode)
    const limited = applyGrantLimits(grantLimits, input)
    if (!limited.ok) return jsonResult({ ok: false, permission: null, code: 'PERMISSION_DENIED', message: limited.message }, ctx.mirrorMode)
    let dimension = input.dimension
    if (!dimension) { try { dimension = ctx.rawBody.quickStatus().dimension } catch { dimension = 'overworld' } }
    // Görev 33 (D01): plugin mode records which message gave the permission (hub event id and channel).
    const request = ctx.pluginGuard?.grantRequestOf(input.grantedBy)
    const from = request && request.eventId !== undefined ? `request #${request.eventId}${request.channel ? ` via ${request.channel}` : ''}${request.place ? ` at ${request.place.name}` : ''}` : ''
    const note = from ? [input.note, from].filter(Boolean).join(' · ').slice(0, 200) : input.note
    try {
      const permission = ctx.protection.grant({
        kind: input.kind, x: input.x, y: input.y, z: input.z, radius: limited.radius, dimension,
        grantedBy: input.grantedBy, expiresAt: Date.now() + limited.minutes * 60_000, note
      })
      ctx.rawBody.emitSystemEvent('permission_granted', permission.grantedBy, { id: permission.id, kind: permission.kind, x: permission.x, y: permission.y, z: permission.z, radius: permission.radius, dimension: permission.dimension })
      return jsonResult({ ok: true, permission }, ctx.mirrorMode)
    } catch (error) {
      return jsonResult({ ok: false, permission: null, code: 'PERMISSION_DENIED', message: error instanceof Error ? error.message : String(error) }, ctx.mirrorMode)
    }
  })

  ctx.registerTool('revoke_permission', {
    description: 'Remove a permission by id (when a friend withdraws it or the job is done).',
    inputSchema: z.object({ id: z.string().min(1).max(128) })
  }, async ({ id }) => {
    const ok = ctx.protection.revoke(id)
    if (ok) ctx.rawBody.emitSystemEvent('permission_revoked', id)
    return jsonResult({ ok }, ctx.mirrorMode)
  })

  ctx.registerTool('list_permissions', {
    description: 'List active container/area permissions granted by friends.',
    inputSchema: z.object({})
  }, async () => jsonResult({ permissions: ctx.protection.permissions() }, ctx.mirrorMode))

  ctx.registerTool('mark_location', {
    description: 'Remember a named place in persistent SQLite memory (base, chest, farm, portal or other poi). Same name in the same dimension updates it. Use find_location to look places up instead of keeping coordinates in notes.',
    inputSchema: z.object({
      name: z.string().min(1).max(80),
      kind: z.enum(['base', 'chest', 'farm', 'portal', 'poi']),
      x: z.number(), y: z.number(), z: z.number(),
      dimension: z.string().max(64).optional().describe('Default: current dimension.'),
      owner: z.string().max(32).optional(),
      note: z.string().max(300).optional()
    })
  }, async (input) => {
    let dimension = input.dimension
    if (!dimension) { try { dimension = ctx.rawBody.quickStatus().dimension } catch { dimension = 'overworld' } }
    const location = ctx.memory.markLocation({ ...input, dimension })
    return jsonResult({ ok: true, location }, ctx.mirrorMode)
  })

  ctx.registerTool('find_location', {
    description: 'Search remembered named places (Turkish-aware: "sandık" = "sandik", prefixes match). Empty-ish query lists places.',
    inputSchema: z.object({ query: z.string().max(200), limit: z.number().int().min(1).max(50).default(10) })
  }, async ({ query, limit }) => jsonResult({ query, locations: ctx.memory.findLocations(query, limit) }, ctx.mirrorMode))

  ctx.registerTool('export_locations_markdown', {
    description: 'Return all remembered places as a Markdown document (the supervisor writes it to yerler.md). Read-only.',
    inputSchema: z.object({ title: z.string().max(80).optional() })
  }, async ({ title }) => {
    const markdown = ctx.memory.exportLocationsMarkdown(title ?? 'Yerler')
    return jsonResult({ markdown, count: ctx.memory.listLocations(undefined, 5000).length }, ctx.mirrorMode)
  })

  ctx.registerTool('cancel_action', {
    description: 'Immediately stop pathfinding/combat action currently controlled by the body.',
    inputSchema: z.object({ reason: z.string().optional() })
  }, async ({ reason }) => {
    // Görev 31 M2: the background job and every foreground skill's AbortController, then the current primitive.
    await stopJobAndSkills(ctx, reason ?? 'cancel_action')
    await ctx.body.cancelCurrentAction(reason)
    return jsonResult({ ok: true }, ctx.mirrorMode)
  })
}
