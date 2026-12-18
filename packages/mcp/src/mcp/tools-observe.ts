// Observation/query tools (observe_summary ... inspect_villager). Moved from mcp-server.ts (Gorev 16).
import { compactReflex, compactSupervisor, roundDeep } from '../status-compact.js'
import { z } from 'zod'
import { evaluateReflex, evaluateQuickReflex } from '../reflexes.js'
import { slimQueryBlocks } from '../tool-output.js'
import { jsonResult } from './util.js'
import { fairReflexView, fairStatusView } from '../fairplay.js'
import type { McpContext } from './context.js'

export function registerObserveTools(ctx: McpContext) {
  ctx.registerTool('observe_summary', {
    description: 'Refresh live Minecraft state and return a compact structured summary plus reflex status.',
    inputSchema: z.object({})
  }, async () => {
    const observation = await ctx.refresh()
    return jsonResult({ summary: ctx.world.summary(), reflex: evaluateReflex(observation) }, ctx.mirrorMode)
  })

  ctx.registerTool('quick_status', {
    description: 'Very cheap live heartbeat from Mineflayer cached state. Returns current position/vitals, compact inventory/equipment/durability, local blocks, nearby entities and mobility hints including verticalClearanceUp, carried scaffold items, canPillarUp and upwardOptions. Use frequently between independent actions when the last live state may be stale.',
    inputSchema: z.object({
      verbose: z.boolean().optional().describe('Return the full uncompressed heartbeat (slots, velocity, entity positions). Default false in fast profile.'),
      waitJobSec: z.number().min(0).max(45).optional().describe('While a background job is running, block up to this many seconds and return as soon as it ends, health drops by 2+, or a retreat/escape reflex fires. Capped at 25s so a code-mode script returns before its ~30s yield. Replaces sleep + quick_status polling with one call.')
    })
  }, async (input) => {
    const waitMs = Math.round(Math.min(input?.waitJobSec ?? 0, 25) * 1000)
    let waited: Record<string, unknown> | undefined
    if (waitMs > 0 && ctx.backgroundJob?.state === 'running') {
      const job = ctx.backgroundJob
      const startedAt = Date.now()
      const startHealth = ctx.rawBody.quickStatus().health
      let wake = 'timeout'
      while (Date.now() - startedAt < waitMs) {
        if (job.state !== 'running') { wake = 'job_ended'; break }
        const now = ctx.rawBody.quickStatus()
        if (now.lifeState !== 'alive') { wake = 'not_alive'; break }
        if (now.health <= startHealth - 2) { wake = 'health_drop'; break }
        const reflex = evaluateQuickReflex(now, undefined, undefined, ctx.retreatSkipIds())
        if (reflex.priority >= 90 && (reflex.type === 'retreat' || reflex.type === 'escape_water' || reflex.type === 'escape_hazard')) { wake = `reflex_${reflex.type}`; break }
        await Promise.race([job.finished, new Promise((resolve) => setTimeout(resolve, 500))])
      }
      if (wake === 'timeout' && job.state !== 'running') wake = 'job_ended'
      waited = { waitedSec: Math.round((Date.now() - startedAt) / 100) / 10, wake }
    }
    const status = ctx.rawBody.quickStatus()
    const compact = ctx.compactStatus && input?.verbose !== true
    return jsonResult({
      // quick_status is the explicit request for state: always the full state (events: only new ones).
      status: compact ? (ctx.slimOutput ? ctx.statusDelta.full(ctx.compactWithStore(status)) : ctx.compactWithStore(status)) : fairStatusView(status),
      // A27(4): the decision uses the raw state (safety); its text for the model hides a hidden threat's exact range/id.
      reflex: compact ? compactReflex(fairReflexView(evaluateQuickReflex(status, undefined, undefined, ctx.retreatSkipIds()), status)) : fairReflexView(evaluateQuickReflex(status, undefined, undefined, ctx.retreatSkipIds()), status),
      reflexSupervisor: compact ? compactSupervisor(ctx.reflexSupervisorView()) : ctx.reflexSupervisorView(),
      job: ctx.jobView(),
      ...(waited ? { waited } : {})
    }, ctx.mirrorMode)
  })

  ctx.registerTool('query_blocks', {
    description: 'Query live blocks. visibleOnly defaults true; keep it true for human-equivalent action planning.',
    inputSchema: z.object({
      names: z.array(z.string()).optional(),
      radius: z.number().min(1).max(128).default(32),
      visibleOnly: z.boolean().default(true),
      limit: z.number().int().min(1).max(1024).default(128)
    })
  }, async (input) => {
    const before = ctx.rawBody.quickStatus()
    const blocks = await ctx.body.queryBlocks(input)
    const after = ctx.rawBody.quickStatus()
    const value = {
      sampledAt: after.sampledAt,
      origin: before.position,
      sessionInstanceId: after.sessionInstanceId,
      stateRevision: after.stateRevision,
      stateChangedDuringQuery: before.sessionInstanceId !== after.sessionInstanceId || before.stateRevision !== after.stateRevision,
      blocks
    }
    return jsonResult(ctx.slimOutput ? slimQueryBlocks(roundDeep(value)) : value, ctx.mirrorMode)
  })

  ctx.registerTool('query_entities', {
    description: 'Query tracked entities with coordinates/visibility/threat. Non-visible entries are context, not valid through-wall targets.',
    inputSchema: z.object({
      names: z.array(z.string()).optional(),
      radius: z.number().min(1).max(128).default(64),
      visibleOnly: z.boolean().default(true),
      hostileOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(512).default(128)
    })
  }, async (input) => {
    const before = ctx.rawBody.quickStatus()
    const entities = await ctx.body.queryEntities(input)
    const after = ctx.rawBody.quickStatus()
    return jsonResult({
      sampledAt: after.sampledAt,
      origin: before.position,
      sessionInstanceId: after.sessionInstanceId,
      stateRevision: after.stateRevision,
      stateChangedDuringQuery: before.sessionInstanceId !== after.sessionInstanceId || before.stateRevision !== after.stateRevision,
      entities
    }, ctx.mirrorMode)
  })

  ctx.registerTool('query_inventory', {
    description: 'Return exact live inventory/equipment with durability. quick_status already carries a compact copy.',
    inputSchema: z.object({})
  }, async () => {
    const status = ctx.rawBody.quickStatus()
    return jsonResult({
      ...ctx.rawBody.inventorySnapshot(),
      sampledAt: status.sampledAt,
      sessionInstanceId: status.sessionInstanceId,
      stateRevision: status.stateRevision
    }, ctx.mirrorMode)
  })

  ctx.registerTool('registry_snapshot', {
    description: 'Return runtime block/item/entity registry names, including modded entries exposed by the connected client registry.',
    inputSchema: z.object({})
  }, async () => jsonResult({ registry: ctx.rawBody.registrySnapshot() }, ctx.mirrorMode))

  ctx.registerTool('send_custom_payload', {
    description: 'Send a known plugin/mod custom-payload channel. Disabled by default policy and intended only for explicitly configured protocols.',
    inputSchema: z.object({ channel: z.string().min(1).max(256), dataBase64: z.string().max(100_000) })
  }, async ({ channel, dataBase64 }) => jsonResult({ result: await ctx.body.executePrimitive({ type: 'custom_payload', channel, dataBase64 }) }, ctx.mirrorMode))

  ctx.registerTool('inspect_container', {
    description: 'Open and inspect a reachable visible container, returning structured slot contents.',
    inputSchema: z.object({ x: z.number(), y: z.number(), z: z.number() })
  }, async ({ x, y, z }) => {
    const container = await ctx.body.inspectContainer({ x, y, z })
    ctx.memory.upsertContainer(container)
    return jsonResult({ container }, ctx.mirrorMode)
  })

  ctx.registerTool('query_containers', {
    description: 'Query remembered container locations/last-seen contents; may be stale. Use inspect_container for live confirmation.',
    inputSchema: z.object({ item: z.string().optional(), limit: z.number().int().min(1).max(500).default(100) })
  }, async ({ item, limit }) => jsonResult({ containers: ctx.memory.listContainers(item, limit) }, ctx.mirrorMode))

  ctx.registerTool('inspect_villager', {
    description: 'Open a reachable villager trading UI and return all currently offered trades as structured data.',
    inputSchema: z.object({ entityId: z.number().int() })
  }, async ({ entityId }) => jsonResult({ villager: await ctx.body.inspectVillager(entityId) }, ctx.mirrorMode))
}
