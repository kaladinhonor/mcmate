// Görev 31 (A-DUR): a friend's "stop" and the fair-play view of reflex texts.
//  - M1: the plugin-mode stop rule is the voice bridge's rule (ses/src/stop.js); the corpus contract between the four
//    copies is tools/test/g31-dur-stop-rule.test.mjs. Here: the plugin-side cases that went wrong before.
//  - M2: every stop path (supervisor POST /cancel, a friend's stop in plugin mode, cancel_action) aborts the
//    AbortController of the skill running in the foreground, not only the background job and the current primitive.
//  - 7d: the reflex text that reaches the model (MCP_REFLEX_PREEMPTED abort reason, plugin-mode reflex event) goes
//    through the fair-play view: no exact distance of a hidden threat.
//  - Removed switch: MCMATE_PLUGIN_GUARD_STEPS_LEGACY is ignored.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { EventQueue, PluginGuard, guardToolName, isResumeRequest, isStopRequest } from './plugin-mode.js'
import { createSafeQuitAndStatus } from './mcp/lifecycle.js'
import { createPluginEvents, installPluginMode } from './mcp/plugin-wiring.js'
import { registerMemoryTools } from './mcp/tools-memory.js'
import { createReflexSupervisor } from './mcp/reflex-supervisor.js'
import { onReflexReport, type ReflexReport } from './reflex-reports.js'
import { fairReflexView } from './fairplay.js'
import { SelfDefenseTracker } from './self-defense.js'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ok = (extra: Record<string, unknown> = {}) => ({ ok: true, code: 'OK', message: 'ok', startedAt: 0, endedAt: 0, evidence: {}, retryable: false, ...extra }) as any

/**
 * A fake foreground skill: a build loop that places "blocks" until its signal is aborted (like house-skill.ts, which
 * only stops on signal.aborted). Resolves with the abort reason, or 'still running' after the wait.
 */
function fakeSkill(controllers: Set<AbortController>) {
  const controller = new AbortController()
  controllers.add(controller)
  let placed = 0
  const done = (async () => {
    while (!controller.signal.aborted && placed < 10_000) { placed++; await sleep(5) }
    controllers.delete(controller)
    return controller.signal.aborted ? String((controller.signal.reason as Error)?.message ?? controller.signal.reason) : 'still running'
  })()
  return { controller, done, placed: () => placed }
}

const settle = (p: Promise<string>, ms = 400) => Promise.race([p, sleep(ms).then(() => 'still running')])

// ------------------------------------------------------------------ M1 --

test('G31 M1: plugin stop rule = voice bridge rule (no "ağacı kes" stop, "iptal"/"yeter" stop, wake names)', () => {
  for (const s of ['ağacı kes', 'odun kes', 'bırak onu sandığa', 'orada dur', 'dur bakalım', 'durum ne', 'stopwatch time', 'keep playing'])
    assert.equal(isStopRequest(s), false, s)
  for (const s of ['iptal', 'iptal et', 'yeter', 'durun', 'dursana', 'dur', 'stop', 'Bot stop!', 'stop playing', 'halt', 'cancel', 'vazgeç'])
    assert.equal(isStopRequest(s), true, s)
  assert.equal(isStopRequest('McmateBot, durdur', ['McmateBot']), true)
  assert.equal(isStopRequest('McmateBot, durdur'), false, 'an unknown name is a word, not a wake name')
  // Resume: unchanged words; a message that also holds a stop word is not a resume.
  for (const s of ['continue', 'devam et', 'ok carry on', 'durma devam et']) assert.equal(isResumeRequest(s), true, s)
  assert.equal(isResumeRequest("don't continue, stop"), false)
})

test('G31 M1: a friend\'s "ağacı kes" in plugin mode does not stop the guard; "iptal" does', () => {
  const guard = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 })
  const queue = new EventQueue()
  const ctx: any = { pluginGuard: guard, pluginQueue: queue, plugin: { botName: 'Botley' }, pluginHalt: async () => undefined }
  const { pluginFriendMessage } = createPluginEvents(ctx)
  pluginFriendMessage('Alice', 'şu ağacı kes')
  assert.equal(guard.stopped, undefined, '"ağacı kes" is a request, not a stop')
  pluginFriendMessage('Alice', 'Botley iptal')
  const after: PluginGuard = guard
  assert.equal(after.stopped?.source, 'friend')
})

// ------------------------------------------------------------------ M2 --

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as net.AddressInfo).port; s.close(() => resolve(port)) })
  })
}

function postCancel(port: number, key: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/cancel', method: 'POST', headers: { 'content-type': 'application/json', 'x-mcai-iptal': key, host: `127.0.0.1:${port}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
    req.on('error', reject)
    req.end('{}')
  })
}

function stopCtx() {
  const calls: string[] = []
  const controllers = new Set<AbortController>()
  const ctx: any = {
    activeMcpControllers: controllers,
    backgroundJob: undefined,
    stopBackgroundJob: async (reason: string) => { calls.push(`job ${reason}`) },
    body: { cancelCurrentAction: async (reason: string) => { calls.push(`primitive ${reason}`) } },
    rawBody: { quickStatus: () => { throw new Error('not connected') }, username: () => 'Botley', getConnectionState: () => 'connected' },
    connectionState: 'connected'
  }
  return { ctx, calls, controllers }
}

test('G31 M2: the supervisor\'s model-free stop (POST /cancel) aborts the foreground skill', async () => {
  const { ctx, controllers } = stopCtx()
  const port = await freePort()
  const before = { port: process.env.STATUS_PORT, key: process.env.MCAI_IPTAL_ANAHTARI }
  process.env.STATUS_PORT = String(port)
  process.env.MCAI_IPTAL_ANAHTARI = 'g31-key'
  const { statusServer } = createSafeQuitAndStatus(ctx)
  try {
    await new Promise((resolve) => statusServer?.listening ? resolve(undefined) : statusServer?.once('listening', resolve))
    const skill = fakeSkill(controllers)
    await sleep(20)
    assert.equal(await postCancel(port, 'g31-key'), 200)
    const reason = await settle(skill.done)
    assert.match(reason, /^MCP_STOPPED: /, `the build loop must end at the stop, got: ${reason}`)
  } finally {
    statusServer?.close()
    for (const c of controllers) c.abort(new Error('test end'))
    if (before.port === undefined) delete process.env.STATUS_PORT; else process.env.STATUS_PORT = before.port
    if (before.key === undefined) delete process.env.MCAI_IPTAL_ANAHTARI; else process.env.MCAI_IPTAL_ANAHTARI = before.key
  }
})

test('G31 M2: a friend\'s stop in plugin mode aborts the foreground skill', async () => {
  const { ctx, controllers, calls } = stopCtx()
  Object.assign(ctx, {
    plugin: { enabled: true, friends: [], channels: false, sessionMaxMin: 0, stateIntervalMs: 0, maxNoteBytes: 65_536, queueSize: 200, maxToolCallsPerHour: 0, maxActionsPerHour: 0, botName: 'Botley' },
    pluginQueue: new EventQueue(),
    pluginGuard: new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 }),
    serverProfile: { friends: [], strict: false },
    registerTool: () => undefined,
    server: { registerPrompt: () => undefined, isConnected: () => false },
    statusBody: () => ({ connected: false })
  })
  installPluginMode(ctx)
  Object.assign(ctx, createPluginEvents(ctx))
  const skill = fakeSkill(controllers)
  await sleep(20)
  ctx.pluginFriendMessage('Alice', 'dur')
  const reason = await settle(skill.done)
  assert.match(reason, /^MCP_STOPPED: /, `the build loop must end at the stop, got: ${reason}`)
  assert.equal(ctx.pluginGuard.stopped?.source, 'friend')
  assert.ok(calls.some((c) => c.startsWith('job ')) && calls.some((c) => c.startsWith('primitive ')), calls.join(' | '))
})

test('G31 M2: cancel_action aborts the foreground skill', async () => {
  const { ctx, controllers } = stopCtx()
  const handlers = new Map<string, (input: any) => Promise<unknown>>()
  ctx.registerTool = (name: string, _def: unknown, handler: (input: any) => Promise<unknown>) => { handlers.set(name, handler) }
  ctx.mirrorMode = false
  ctx.serverProfile = { friends: [], strict: false }
  ctx.plugin = { enabled: false, friends: [] }
  registerMemoryTools(ctx)
  const skill = fakeSkill(controllers)
  await sleep(20)
  await handlers.get('cancel_action')!({ reason: 'friend said stop' })
  const reason = await settle(skill.done)
  assert.match(reason, /^MCP_STOPPED: /, `the build loop must end at cancel_action, got: ${reason}`)
})

// ------------------------------------------------------------------ 7d --

function reflexCtx(status: any) {
  const selfDefense = new SelfDefenseTracker({ windowMs: 10_000, friends: [] })
  const ctx: any = {
    reflexSupervisorEnabled: true, reflexSupervisorRunning: false, stopping: false, reflexSupervisorState: {}, activeMcpControllers: new Set(), selfDefense,
    rawBody: { quickStatus: () => status, loginQuietRemainingMs: () => 0, breakLoginQuiet: () => false, openSprintWindow () {}, emitSystemEvent () {}, lastDamageAt: () => 0 },
    body: { async cancelCurrentAction () {}, async executePrimitive () { return ok() } },
    runner: { async run () { return ok() } },
    memory: { recordSkillRun () {} }, registry: { get: () => ({ version: 1 }) },
    defendSkipIds: () => new Set(), retreatSkipIds: () => new Set(), defendSuppressedBy: () => undefined, reflexBackoff: new Map(), lastReflexActionAt: 0,
    lastNightShelterAt: 0, nightShelterIntervalMs: 180_000, recordReflexOutcome: () => ({ until: 0 }), housekeeping: async () => undefined,
    runningSkillIds: new Map(), backgroundJob: undefined, retreatLog: new Map(), retreatSkip: new Map()
  }
  return ctx
}

const hiddenThreatStatus = (name: string, distance: number) => ({
  lifeState: 'alive', health: 6, food: 20, air: 300, inLava: false, inWater: false, onFire: false, position: { x: 0, y: 64, z: 0 },
  nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [{ id: 5, name, kind: 'mob', distance, position: { x: distance, y: 64, z: 0 } }], visibleItems: [] },
  recentEvents: [], activeAction: null, deathSequence: 0, safeFoodCount: 3, dimension: 'overworld', skyLight: 15
})

test('G31 7d: the reflex abort reason and the reflex report carry no exact distance of a hidden threat', async () => {
  const status = hiddenThreatStatus('zombie', 3.3)
  const ctx = reflexCtx(status)
  const running = new AbortController()
  ctx.activeMcpControllers.add(running)
  const reports: ReflexReport[] = []
  const off = onReflexReport((r) => reports.push(r))
  try {
    await createReflexSupervisor(ctx).reflexSupervisorTick()
  } finally { off() }
  assert.equal(ctx.reflexSupervisorState.lastDecision?.type, 'retreat', 'a hidden zombie up close at 6 hp makes the bot retreat')
  const abortReason = String((running.signal.reason as Error)?.message ?? '')
  assert.match(abortReason, /^MCP_REFLEX_PREEMPTED: retreat: /)
  assert.doesNotMatch(abortReason, /\d+\.\d+m\b/, `abort reason: ${abortReason}`)
  assert.match(abortReason, /zombie at ~3m/)
  assert.equal(reports.length, 1)
  assert.doesNotMatch(reports[0]!.reason, /\d+\.\d+m\b/, `report: ${reports[0]!.reason}`)
  // The decision itself (safety) still uses the raw state.
  assert.match(ctx.reflexSupervisorState.lastDecision.reason, /zombie at 3\.3m/)
})

test('G31 7d: the fair view also rounds a hidden creeper (that decision has no threatId); a visible one stays exact', () => {
  const hidden = hiddenThreatStatus('creeper', 3.4) as any
  const decision = { priority: 91, type: 'retreat', reason: 'Low health (6) with creeper at 3.4m' }
  assert.equal(fairReflexView(decision, hidden, {}).reason, 'Low health (6) with creeper at ~3m')
  const seen = { ...hidden, nearby: { ...hidden.nearby, visibleHostiles: hidden.nearby.trackedHostiles } }
  assert.equal(fairReflexView(decision, seen, {}).reason, decision.reason)
  assert.equal(fairReflexView(decision, hidden, { MCAI_FAIRPLAY: '0' }).reason, decision.reason, 'fair play off: raw text')
})

// ---------------------------------------------------------- removed flag --

test('G31: MCMATE_PLUGIN_GUARD_STEPS_LEGACY=1 is ignored (a chat call with nested steps stays an action)', () => {
  const before = process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY
  process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY = '1'
  try {
    const chat = { skillId: 'social.chat', params: { message: 'x' } }
    assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { steps: [chat, { skillId: 'gui.click_slot', params: {} }] } }), 'run_skill')
    assert.equal(guardToolName('run_skill', chat), 'social_chat')
  } finally {
    if (before === undefined) delete process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY
    else process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY = before
  }
})
