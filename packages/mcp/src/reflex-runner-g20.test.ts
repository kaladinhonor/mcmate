// Gorev 20 A7, A8, A26(1)(2)(3), A38(2), C18: skill runner body wrapper, cancel waits for the slow Mineflayer call,
// consume is not restarted after a cancel, reflex order (vital hazard before a player threat), calm reflexes wait for
// a running skill, background job bookkeeping on disconnect and concurrent run_skill.
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { SkillRegistry, SkillRunner } from './skills.js'
import { cancelCurrentAction } from './body/primitives.js'
import { runUsePrimitive } from './body/primitives-use.js'
import { createReflexSupervisor } from './mcp/reflex-supervisor.js'
import { createBackgroundJobs } from './mcp/jobs.js'
import { SelfDefenseTracker } from './self-defense.js'
import { evaluateQuickReflex } from './reflexes.js'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ok = (extra: Record<string, unknown> = {}) => ({ ok: true, code: 'OK', message: 'ok', startedAt: 0, endedAt: 0, evidence: {}, retryable: false, ...extra }) as any

function withEnv<T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const old = process.env[name]
  if (value === undefined) delete process.env[name]; else process.env[name] = value
  return fn().finally(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
}

// ------------------------------------------------------------------ A7 --

test('A7: AbortSignal ile kosulan beceri ctx.body.deathZones gorur', async () => {
  const zones = { tag: 'DZ' }
  const body: any = {
    id: 'fake', deathZones: zones,
    async connect() {}, async disconnect() {}, async observe() { return { health: 20 } }, async getEvents() { return [] },
    async queryBlocks() { return [] }, async queryEntities() { return [] }, async inspectContainer() {}, async inspectVillager() {},
    async executePrimitive() { return ok() }, async cancelCurrentAction() {}
  }
  const registry = new SkillRegistry()
  let seen: unknown
  registry.register({ id: 'test.zones', version: 1, category: 't', description: '', params: z.object({}).loose(), async execute(ctx: any) { seen = ctx.body.deathZones; return ok() } } as any)
  const runner = new SkillRunner(registry, { body, world: { ingestObservation() {} } as any })
  await runner.run('test.zones', {}, { signal: new AbortController().signal })
  assert.equal(seen, zones, 'sinyalli kosuda olum bolgesi hafizasi kaybolmaz')
})

// ------------------------------------------------------------------ A8 --

test('A8: kesilen becerinin finally iptali refleksin yeni eylemini iptal etmez', async () => {
  const log: string[] = []
  let controller: AbortController | undefined
  let active: string | null = null
  let n = 0
  const body: any = {
    id: 'fake', async connect() {}, async disconnect() {}, async observe() { return { health: 20 } }, async getEvents() { return [] },
    async queryBlocks() { return [] }, async queryEntities() { return [] }, async inspectContainer() {}, async inspectVillager() {},
    async executePrimitive(action: any) {
      if (active) return { ...ok(), ok: false, code: 'ACTION_IN_PROGRESS' }
      const c = controller = new AbortController(); const id = `${action.type}#${++n}`; active = id
      try {
        await new Promise<void>((resolve, reject) => { const t = setTimeout(resolve, action.ms); c.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('x')) }, { once: true }) })
        log.push(`${id} OK`); return ok()
      } catch { log.push(`${id} ACTION_CANCELLED`); return { ...ok(), ok: false, code: 'ACTION_CANCELLED' } } finally { if (controller === c) controller = undefined; if (active === id) active = null }
    },
    async cancelCurrentAction(reason: string) { log.push(`cancel(${reason}) active=${active}`); controller?.abort(new Error(reason)) }
  }
  const registry = new SkillRegistry()
  registry.register({ id: 'work', version: 1, category: 't', description: '', params: z.object({}).loose(),
    async execute(ctx: any) { try { await ctx.body.executePrimitive({ type: 'dig', ms: 5000 }); await sleep(50); return ok() } finally { await ctx.body.cancelCurrentAction('work-finished') } } } as any)
  registry.register({ id: 'escape', version: 1, category: 't', description: '', params: z.object({}).loose(),
    async execute(ctx: any) { await ctx.body.observe(); return ctx.body.executePrimitive({ type: 'flee', ms: 200 }) } } as any)
  const runner = new SkillRunner(registry, { body, world: { ingestObservation() {} } as any })
  const ac = new AbortController()
  const work = runner.run('work', {}, { signal: ac.signal })
  await sleep(20)
  ac.abort(new Error('MCP_REFLEX_PREEMPTED'))
  await body.cancelCurrentAction('reflex:lava')
  const escape = await runner.run('escape', {})
  await work
  assert.equal(escape.code, 'OK', `kacis iptal edilmemeli: ${log.join(' | ')}`)
  assert.ok(!log.some((line) => line.startsWith('cancel(work-finished) active=flee')), log.join(' | '))
})

// ------------------------------------------------------------- A26(1) --

function cancelBody(unwindMs: number) {
  const calls: string[] = []
  const bot: any = {
    pathfinder: { stop() {}, setGoal() {} }, deactivateItem() { calls.push('deactivate') }, moveVehicle() {}, clearControlStates() {},
    stopDigging() {}, activateItem() {}
  }
  const controller = new AbortController()
  const body: any = {
    requireBot: () => bot, activeAction: { id: 'a', skillId: 'consume', startedAt: Date.now() }, actionController: controller,
    endFlight() {}, pushEvent() {}, melee: undefined
  }
  controller.signal.addEventListener('abort', () => { setTimeout(() => { body.activeAction = null; body.actionController = undefined }, unwindMs) }, { once: true })
  return { body, calls }
}

test('A26(1): cancelCurrentAction yavas Mineflayer cagrisinin cozulmesini (<=500 ms) bekler', async () => {
  const { body } = cancelBody(80)
  const started = Date.now()
  await cancelCurrentAction(body, 'reflex:lava')
  assert.equal(body.activeAction, null, 'iptal dondugunde eylem bitmis olmali (refleks ACTION_IN_PROGRESS almasin)')
  assert.ok(Date.now() - started < 450)
})

test('A26(1): cancelCurrentAction en cok ~500 ms bekler; MCAI_CANCEL_WAIT_LEGACY=1 hic beklemez', async () => {
  const stuck = cancelBody(5_000)
  const started = Date.now()
  await cancelCurrentAction(stuck.body, 'reflex:lava')
  const waited = Date.now() - started
  assert.ok(waited >= 400 && waited < 1_000, `bekleme ${waited} ms`)
  await withEnv('MCAI_CANCEL_WAIT_LEGACY', '1', async () => {
    const legacy = cancelBody(80)
    await cancelCurrentAction(legacy.body, 'reflex:lava')
    assert.notEqual(legacy.body.activeAction, null)
  })
})

function consumeFixture() {
  const events: string[] = []
  const item = { name: 'cooked_beef', type: 1, count: 3 }
  const bot: any = {
    registry: { foodsByName: { cooked_beef: { foodPoints: 8, saturation: 12.8 } } },
    inventory: { items: () => [item] }, food: 10, health: 8, entity: { effects: {} }, game: { gameMode: 'survival' },
    async equip() { events.push('equip') },
    consume() { events.push('consume'); return new Promise((_, reject) => setTimeout(() => reject(new Error('Promise timed out.')), 250)) },
    async waitForTicks() { await sleep(20) }
  }
  const body: any = {
    fail: (_s: number, code: string, message: string) => ({ ok: false, code, message }), hasEffect: () => false,
    throwIfAborted(signal: AbortSignal) { if (signal.aborted) throw signal.reason },
    abortError(signal: AbortSignal) { return signal.reason instanceof Error ? signal.reason : new Error('aborted') }
  }
  return { bot, body, events }
}

test('A26(1): yeme iptal edilince yeniden kusanip yeniden yemeye baslamaz, hemen biter', async () => {
  const { bot, body, events } = consumeFixture()
  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('reflex:lava')), 40)
  const started = Date.now()
  try { await runUsePrimitive(body, bot, { type: 'consume' } as any, Date.now(), ac.signal) } catch { /* abort */ }
  assert.equal(events.filter((e) => e === 'consume').length, 1, `iptalden sonra ikinci consume yok: ${events.join(',')}`)
  assert.ok(Date.now() - started < 200, 'iptal Mineflayer zaman asimini beklemez')
})

// ------------------------------------------------------- C18 / A26(2) --

function reflexCtx(status: any, extra: Record<string, unknown> = {}) {
  const calls: string[] = []
  const selfDefense = new SelfDefenseTracker({ windowMs: 10_000, friends: [] })
  const ctx: any = {
    reflexSupervisorEnabled: true, reflexSupervisorRunning: false, stopping: false, reflexSupervisorState: {}, activeMcpControllers: new Set(), selfDefense,
    rawBody: { quickStatus: () => status, loginQuietRemainingMs: () => 0, breakLoginQuiet: () => false, openSprintWindow() {}, emitSystemEvent() {}, lastDamageAt: () => 0 },
    body: {
      async cancelCurrentAction(reason: string) { calls.push(`cancel ${reason}`) },
      async executePrimitive(action: any) { calls.push(`primitive ${action.type}`); await sleep(60); return ok() }
    },
    runner: { async run(id: string, params: any) { calls.push(`skill ${id} ${JSON.stringify(params)}`); return ok() } },
    memory: { recordSkillRun() {} }, registry: { get: () => ({ version: 1 }) },
    defendSkipIds: () => new Set(), retreatSkipIds: () => new Set(), defendSuppressedBy: () => undefined, reflexBackoff: new Map(), lastReflexActionAt: 0,
    lastNightShelterAt: 0, nightShelterIntervalMs: 180_000, recordReflexOutcome: () => ({ until: 0 }), housekeeping: async () => { calls.push('housekeeping') },
    runningSkillIds: new Map(), backgroundJob: undefined, retreatLog: new Map(), retreatSkip: new Map(),
    ...extra
  }
  return { ctx, calls, selfDefense }
}

const lavaStatus = () => ({
  lifeState: 'alive', health: 14, food: 20, air: 300, inLava: true, inWater: false, onFire: true, position: { x: 0, y: 64, z: 0 },
  nearby: { visiblePlayers: [{ id: 7, name: 'Griefer', distance: 2, position: { x: 2, y: 64, z: 0 } }], visibleHostiles: [], trackedHostiles: [] },
  recentEvents: [], activeAction: null, deathSequence: 0, safeFoodCount: 3, dimension: 'overworld', skyLight: 15
})

test('C18: lavda + oyuncu vurdu -> once lavdan kacis (escape_danger hazard), flee degil', async () => {
  const { ctx, calls, selfDefense } = reflexCtx(lavaStatus())
  selfDefense.recordHit({ username: 'Griefer' } as any)
  const { reflexSupervisorTick } = createReflexSupervisor(ctx)
  await reflexSupervisorTick()
  assert.ok(calls.some((c) => c.startsWith('skill survival.escape_danger') && c.includes('hazard')), calls.join(' | '))
  assert.ok(!calls.includes('primitive flee'), calls.join(' | '))
  assert.equal(ctx.reflexSupervisorState.lastDecision?.type, 'escape_hazard', 'karar ve yurutulen ayni')
})

test('C18: MCAI_REFLEX_ORDER_LEGACY=1 eski sira (oyuncu kacisi once)', () => withEnv('MCAI_REFLEX_ORDER_LEGACY', '1', async () => {
  const { ctx, calls, selfDefense } = reflexCtx(lavaStatus())
  selfDefense.recordHit({ username: 'Griefer' } as any)
  const { reflexSupervisorTick } = createReflexSupervisor(ctx)
  await reflexSupervisorTick()
  assert.ok(calls.includes('primitive flee'), calls.join(' | '))
}))

test('C18: oyuncudan kacarken lava girilirse kacis kesilir (izleyici)', async () => {
  const status: any = { ...lavaStatus(), inLava: false, onFire: false }
  const { ctx, calls, selfDefense } = reflexCtx(status)
  ctx.body.executePrimitive = async (action: any) => {
    calls.push(`primitive ${action.type}`)
    const started = Date.now()
    while (Date.now() - started < 1_500 && !calls.some((c) => c.startsWith('cancel reflex:hazard'))) await sleep(20)
    return ok()
  }
  selfDefense.recordHit({ username: 'Griefer' } as any)
  const { reflexSupervisorTick } = createReflexSupervisor(ctx)
  setTimeout(() => { status.inLava = true }, 100)
  const started = Date.now()
  await reflexSupervisorTick()
  assert.ok(Date.now() - started < 1_200, `kacis lavda surmez (${Date.now() - started} ms): ${calls.join(' | ')}`)
})

const hungryStatus = () => ({
  lifeState: 'alive', health: 20, food: 2, air: 300, inLava: false, inWater: false, onFire: false, position: { x: 0, y: 64, z: 0 },
  nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [] }, recentEvents: [], activeAction: null, deathSequence: 0,
  safeFoodCount: 3, inventory: [{ name: 'bread', count: 3 }], dimension: 'overworld', skyLight: 15
})

test('A26(2): beceri koşarken (iki ilkel arasi) sakin yeme refleksi baslamaz; bosta cook:false ile yer', async () => {
  const decision = evaluateQuickReflex(hungryStatus() as any)
  assert.equal(decision.type, 'eat')
  assert.ok(decision.priority < 90, 'on-kesmesiz karar')
  const busy = reflexCtx(hungryStatus(), { runningSkillIds: new Map([['building.build_house', 1]]) })
  await createReflexSupervisor(busy.ctx).reflexSupervisorTick()
  assert.ok(!busy.calls.some((c) => c.startsWith('skill survival.eat')), busy.calls.join(' | '))
  const job = reflexCtx(hungryStatus(), { backgroundJob: { state: 'running' } })
  await createReflexSupervisor(job.ctx).reflexSupervisorTick()
  assert.ok(!job.calls.some((c) => c.startsWith('skill survival.eat')), job.calls.join(' | '))
  const idle = reflexCtx(hungryStatus())
  await createReflexSupervisor(idle.ctx).reflexSupervisorTick()
  assert.ok(idle.calls.includes('skill survival.eat {"cook":false}'), idle.calls.join(' | '))
})

test('A26(2): MCAI_REFLEX_BUSY_LEGACY=1 eski davranis (yalniz activeAction bakilir)', () => withEnv('MCAI_REFLEX_BUSY_LEGACY', '1', async () => {
  const busy = reflexCtx(hungryStatus(), { runningSkillIds: new Map([['building.build_house', 1]]) })
  await createReflexSupervisor(busy.ctx).reflexSupervisorTick()
  assert.ok(busy.calls.includes('skill survival.eat {}'), busy.calls.join(' | '))
}))

// ----------------------------------------------------- A26(3) / A38(2) --

function jobsCtx(extra: Record<string, unknown> = {}) {
  const ctx: any = {
    fastMode: true, stopping: false, reflexSupervisorRunning: false, runningSkillIds: new Map(), activeMcpControllers: new Set(),
    backgroundJob: undefined, eventPusher: { push() {} }, pluginQueue: undefined,
    body: { async cancelCurrentAction() {} },
    rawBody: { quickStatus: () => ({ position: { y: 64 }, deathSequence: 0, sessionInstanceId: 's', lifeState: 'alive', skyLight: 15 }), currentPrimitive: () => undefined, onLifecycle: () => () => {}, username: () => 'bot' },
    ...extra
  }
  Object.assign(ctx, createBackgroundJobs(ctx))
  return ctx
}

test('A26(3): bacaklar arasinda kopma isi interrupted yapar, stopBackgroundJob atmaz', async () => {
  let connected = true
  const rejections: unknown[] = []
  const onRejection = (error: unknown) => { rejections.push(error) }
  process.on('unhandledRejection', onRejection)
  try {
    const ctx = jobsCtx({
      rawBody: {
        currentPrimitive: () => null, onLifecycle: () => () => {}, username: () => 'bot',
        quickStatus() { if (!connected) throw new Error('Mineflayer body is not connected'); return { deathSequence: 0, sessionInstanceId: 's', lifeState: 'alive', position: { y: 64 } } }
      },
      async executeSkill() { await sleep(20); connected = false; return { result: { ok: true, code: 'TRAVEL_PROGRESS', message: 'leg', evidence: {} } } }
    })
    const job = ctx.startBackgroundJob('navigation.go_to', {}, 60_000)
    await sleep(200)
    assert.equal(job.state, 'interrupted', `durum ${job.state}`)
    assert.ok(job.endedAt, 'bitis zamani yazilir')
    connected = true
    await ctx.stopBackgroundJob('cancel_action')
    assert.equal(rejections.length, 0, `islenmemis ret yok: ${rejections.map(String).join(',')}`)
  } finally {
    process.off('unhandledRejection', onRejection)
  }
})

test('A38(2): yeni arka plan isi kosan isi durdurur; iki paralel run_skill sonrasi tek is kosar, iptalde hic kalmaz', async () => {
  const live = new Set<string>()
  const ctx = jobsCtx({
    executeSkill: async (skillId: string, _params: unknown, signal: AbortSignal) => {
      live.add(skillId)
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, 300); signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true }) })
      live.delete(skillId)
      return { result: { ok: true, code: 'TRAVEL_PROGRESS', message: '' } }
    },
    setbackHoldWait: async () => { await sleep(50) }
  })
  const runSkill = async (skillId: string) => { await ctx.stopBackgroundJob('superseded by a new run_skill call'); await ctx.setbackHoldWait(); return ctx.startBackgroundJob(skillId, {}, 5000) }
  const [a, b] = await Promise.all([runSkill('navigation.travel'), runSkill('resource.branch_mine')])
  await sleep(150)
  assert.equal([a, b].filter((job: any) => job.state === 'running').length, 1, `tek is kosar: a=${a.state} b=${b.state}`)
  await ctx.stopBackgroundJob('cancel_action')
  await sleep(100)
  assert.ok(a.state !== 'running' && b.state !== 'running', `yetim is yok: a=${a.state} b=${b.state}`)
  assert.equal(live.size, 0)
})
