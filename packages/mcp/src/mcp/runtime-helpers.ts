// Failure ledger key, skill schema cache and the observe/refresh path. Moved from mcp-server.ts (Gorev 16).
import { skillParamsJsonSchema } from './json-schema.js'
import { FailureLedger } from '../mcp-guards.js'
import { stableJson } from './util.js'
import { countSwallowed } from '../mcp-log.js'
import type { WorldEvent } from '../contracts.js'
import type { McpContext } from './context.js'

export function createRuntimeHelpers(ctx: McpContext) {
  const failureLedger = new FailureLedger()
  const failureKey = (skillId: string, params: Record<string, unknown>, status: ReturnType<typeof ctx.rawBody.quickStatus>): string => {
    const environment = {
      sessionInstanceId: status.sessionInstanceId,
      dimension: status.dimension,
      cell: {
        x: Math.floor(status.position.x / 2),
        y: Math.floor(status.position.y / 2),
        z: Math.floor(status.position.z / 2)
      },
      localBlocks: status.localBlocks,
      verticalClearanceUp: status.mobility.verticalClearanceUp,
      scaffoldItems: status.mobility.scaffoldItems,
      visibleHostiles: status.nearby.visibleHostiles.slice(0, 4).map((entity) => ({
        id: entity.id,
        x: Math.floor(entity.position.x),
        y: Math.floor(entity.position.y),
        z: Math.floor(entity.position.z)
      }))
    }
    return `${skillId}|${stableJson(params)}|${stableJson(environment)}`
  }
  const skillSchemaCache = new Map<string, unknown>()
  const skillParamSchema = (skillId: string, version: number): unknown => {
    const cacheKey = `${skillId}@${version}`
    const cached = skillSchemaCache.get(cacheKey)
    if (cached) return cached
    const schema = skillParamsJsonSchema(ctx.registry.get(skillId).params)
    skillSchemaCache.set(cacheKey, schema)
    return schema
  }

  // Query one millisecond back so events created in the same millisecond as
  // the previous cursor cannot be missed, then filter the already-persisted
  // ids at that timestamp. This avoids a duplicate SQLite transaction on
  // every routine refresh when no genuinely new event exists.
  // Gorev 20 A9: shared by refresh and the immediate death write below, one at a time (same cursor, no duplicates).
  let persistChain: Promise<unknown> = Promise.resolve()
  const persistPendingEvents = (): Promise<{ events: WorldEvent[]; readMs: number }> => {
    const run = async (): Promise<{ events: WorldEvent[]; readMs: number }> => {
      const started = ctx.metricsEnabled ? performance.now() : 0
      const fetchedEvents = await ctx.body.getEvents(ctx.lastEventAt > 0 ? ctx.lastEventAt - 1 : 0)
      const events = fetchedEvents.filter((event) => event.at > ctx.lastEventAt || (event.at === ctx.lastEventAt && !ctx.lastEventIdsAt.has(event.id)))
      const readMs = ctx.metricsEnabled ? performance.now() - started : 0
      if (events.length) {
        ctx.world.ingestEvents(events)
        ctx.memory.appendEventsWithLifecycle(events)
        const nextEventAt = Math.max(ctx.lastEventAt, ...events.map((e) => e.at))
        const idsAtCursor = nextEventAt === ctx.lastEventAt ? new Set(ctx.lastEventIdsAt) : new Set<string>()
        for (const event of events) if (event.at === nextEventAt) idsAtCursor.add(event.id)
        ctx.lastEventAt = nextEventAt
        ctx.lastEventIdsAt = idsAtCursor
      }
      return { events, readMs }
    }
    const next = persistChain.then(run, run)
    persistChain = next.catch(() => undefined)
    return next
  }

  // Gorev 20 A9: survival.last_death was only written by observe_summary/recent_events (refresh); recover_last_death
  // run before either read the previous session's death. Death, respawn and kick are written at once now.
  // Old: MCAI_DEATH_PERSIST_LEGACY=1.
  if (process.env.MCAI_DEATH_PERSIST_LEGACY !== '1') {
    ctx.rawBody?.onEvent?.((event: WorldEvent) => {
      if (!((event.type === 'death' || event.type === 'respawn') && event.subject === 'self') && event.type !== 'kicked') return
      void persistPendingEvents().catch((error) => countSwallowed('lifecycle.persistEvents', error))
    })
  }
  // Gorev 20 A29(2e): the previous life's attacker list and fight permits end with the death.
  ctx.rawBody?.onLifecycle?.((event: { type: string }) => {
    if (event.type === 'death') { try { ctx.selfDefense?.resetOnDeath?.() } catch { /* best effort */ } }
  })

  const refresh = async () => {
    // Only concurrent callers share an in-flight refresh. Sequential calls
    // still obtain fresh game state; there is intentionally no TTL cache.
    if (ctx.refreshInFlight) return ctx.refreshInFlight
    ctx.refreshInFlight = (async () => {
      const refreshStarted = ctx.metricsEnabled ? performance.now() : 0
      // MCP summary refresh is for strategic context, not skill verification.
      // Keep the full 512-block observation for SkillRunner before/after checks,
      // while avoiding that cost for routine summary refreshes.
      const observation = await ctx.rawBody.observeCompact(192)
      const afterObserve = ctx.metricsEnabled ? performance.now() : 0
      ctx.world.ingestObservation(observation)
      const afterIngest = ctx.metricsEnabled ? performance.now() : 0
      for (const poi of ctx.world.drainDirtyPois()) ctx.memory.upsertPoi(poi)
      const afterPoi = ctx.metricsEnabled ? performance.now() : 0
      const { events, readMs } = await persistPendingEvents()
      const afterEventsRead = afterPoi + readMs
      if (ctx.metricsEnabled) {
        const ended = performance.now()
        console.error(`[mcp-refresh] observe=${(afterObserve - refreshStarted).toFixed(1)}ms ingest=${(afterIngest - afterObserve).toFixed(1)}ms poi=${(afterPoi - afterIngest).toFixed(1)}ms eventRead=${(afterEventsRead - afterPoi).toFixed(1)}ms eventPersist=${(ended - afterEventsRead).toFixed(1)}ms newEvents=${events.length}`)
      }
      return observation
    })()
    try {
      return await ctx.refreshInFlight
    } finally {
      ctx.refreshInFlight = undefined
    }
  }
  return { failureKey, failureLedger, refresh, skillParamSchema }
}
