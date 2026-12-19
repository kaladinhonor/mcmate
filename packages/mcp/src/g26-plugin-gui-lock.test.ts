// Gorev 26 (V3 class 4, item 9): the GUI lock in plugin mode. The supervisor's GUI lock has no reach when a coding
// agent harness talks to the MCP server directly, so on a public_strict server the model could open and click
// container/menu GUIs (auction house, shop, other players' chests) without any friend asking. The lock now lives in
// PluginGuard and reads run_skill inputs with the shared flattener, plus a skill-level backstop for learned composite
// skills. No Minecraft, no network: pure units, a registry built by createSkillSetup, and an in-memory MCP server.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { GUI_LOCKED_SKILL_TAILS, PLUGIN_GUI_WINDOW_MS, PluginGuard, guardToolName, lockedGuiSkills, pluginGuiLockActive } from './plugin-mode.js'
import { createSkillSetup } from './mcp/skill-setup.js'
import { resolveServerProfile } from './server-profile.js'
import type { McpContext } from './mcp/context.js'

const guardWith = (guiLock: boolean, now: () => number = Date.now): PluginGuard => new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0, guiLock }, now)
const check = (g: PluginGuard, input: unknown, at?: number) => g.check(guardToolName('run_skill', input), at, { tool: 'run_skill', input })

// Every shape run_skill accepts (RUN-SKILL-API F1-F6), each carrying a locked GUI skill.
const GUI_SHAPES: Array<[string, unknown]> = [
  ['F1 direct', { skillId: 'gui.click_slot', params: { slot: 0 } }],
  ['F2 steps', { steps: [{ skillId: 'social.chat', params: { message: 'hi' } }, { skillId: 'gui.click_slot', params: { slot: 0 } }] }],
  ['F3 batch wrapper', { skillId: 'batch', params: { steps: [{ skillId: 'gui.click_slot', params: { slot: 0 } }] } }],
  ['F3 run_skill wrapper', { skillId: 'run_skill', params: { steps: [{ skillId: 'gui.transfer_item', params: { item: 'diamond', count: 1 } }] } }],
  ['F4 nested single', { params: { skillId: 'gui.take_slot', params: { slot: 3 } } }],
  ['F5 nested steps', { params: { steps: [{ skillId: 'gui.open_block', params: { x: 1, y: 64, z: 1 } }] } }],
  ['F6 first-step match', { skillId: 'social.chat', params: { steps: [{ skillId: 'social.chat', params: { message: 'hi' } }, { skillId: 'gui.click_slot', params: { slot: 0 } }] } }],
  ['bare id', { skillId: 'click_slot', params: { slot: 0 } }],
  ['wrong namespace, upper case', { skillId: 'x.Click_Slot ', params: { slot: 0 } }],
  ['shadow: outer id differs from the steps', { skillId: 'social.chat', params: { message: 'hi', steps: [{ skillId: 'gui.click_slot', params: { slot: 0 } }] } }]
]

test('G26 GUI lock: the switch follows the server profile; MCMATE_GUI_LOCK=1 forces it on, =0 is the old plugin mode', () => {
  assert.equal(pluginGuiLockActive({}, true), true, 'public_strict: on by default')
  assert.equal(pluginGuiLockActive({}, false), false, 'local profile: off by default')
  assert.equal(pluginGuiLockActive({ MCMATE_GUI_LOCK: '1' }, false), true)
  assert.equal(pluginGuiLockActive({ MCMATE_GUI_LOCK: '0' }, true), false, 'the way back')
  assert.equal(pluginGuiLockActive({ MCMATE_GUI_LOCK: ' 0 ' }, true), false)
  assert.equal(pluginGuiLockActive({ MCMATE_GUI_LOCK: 'maybe' }, true), true, 'an unknown value never opens the lock')
  assert.deepEqual([...GUI_LOCKED_SKILL_TAILS].sort(), ['click_slot', 'open_block', 'take_slot', 'transfer_item'], 'the supervisor GUI lock set')
})

test('G26 GUI lock: every run_skill shape that carries a GUI skill is refused; without the lock (the old code) all pass', () => {
  for (const [name, input] of GUI_SHAPES) {
    assert.ok(lockedGuiSkills(input).skills.length >= 1, `${name}: the GUI skill is found`)
    const locked = guardWith(true)
    const denied = check(locked, input)
    assert.equal(denied?.code, 'PLUGIN_GUI_LOCKED', name)
    assert.match(denied?.message ?? '', /verified friend/)
    assert.equal(locked.refused, 1, name)
    // The behaviour before the fix, and with MCMATE_GUI_LOCK=0: nothing refuses the same call.
    assert.equal(check(guardWith(false), input), undefined, `${name}: passes without the lock`)
  }
})

test('G26 GUI lock: gui.close, chat and other skills stay free; non run_skill tools are not read', () => {
  const g = guardWith(true)
  for (const input of [
    { skillId: 'gui.close', params: {} },
    { skillId: 'social.chat', params: { message: 'click_slot open_block gui.click_slot' } },
    { skillId: 'gather.collect_block', params: { block: 'oak_log', count: 4 } },
    { steps: [{ skillId: 'gui.close', params: {} }, { skillId: 'navigation.goto_position', params: { x: 1, y: 64, z: 1 } }] }
  ]) assert.equal(check(g, input), undefined, JSON.stringify(input))
  assert.equal(g.check('query_inventory', undefined, { tool: 'query_inventory', input: { skillId: 'gui.click_slot' } }), undefined)
  assert.equal(g.refused, 0)
})

test('G26 GUI lock: a verified friend\'s message opens the GUI skills for the request window, then they lock again', () => {
  let now = 1_000_000
  const g = guardWith(true, () => now)
  const gui = { skillId: 'gui.open_block', params: { x: 1, y: 64, z: 1 } }
  assert.equal(check(g, gui)?.code, 'PLUGIN_GUI_LOCKED', 'nobody asked')
  g.noteFriendRequest('Alice')
  assert.equal(check(g, gui), undefined, 'a verified friend just asked')
  now += PLUGIN_GUI_WINDOW_MS - 1_000
  assert.equal(check(g, gui), undefined, 'still inside the window')
  now += 2_000
  assert.equal(check(g, gui)?.code, 'PLUGIN_GUI_LOCKED', 'the window is over')
})

test('G26 GUI lock: an input nested past the scan limit is refused (closed side), also right after a friend asked', () => {
  let deep: Record<string, unknown> = { skillId: 'gui.click_slot', params: { slot: 0 } }
  for (let i = 0; i < 12; i++) deep = { params: { steps: [deep] } }
  const flat = lockedGuiSkills(deep)
  assert.equal(flat.unreadable, true)
  const g = guardWith(true)
  g.noteFriendRequest('Alice')
  assert.equal(check(g, deep)?.code, 'PLUGIN_GUI_LOCKED')
  assert.equal(check(guardWith(false), deep), undefined, 'without the lock the guard does not read inputs')
})

test('G26 GUI lock: the old chat-guard flag cannot turn a GUI call into passive chat; stop still wins over the lock', () => {
  const f6 = GUI_SHAPES.find(([name]) => name.startsWith('F6'))![1]
  const before = process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY
  process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY = '1'
  try {
    // Görev 31: the flag was removed; set or not, this call is an action (it used to be named chat).
    assert.equal(guardToolName('run_skill', f6), 'run_skill', 'the removed legacy flag no longer names this call chat')
    assert.equal(check(guardWith(true), f6)?.code, 'PLUGIN_GUI_LOCKED', 'the lock reads the real input, not the guard name')
  } finally {
    if (before === undefined) delete process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY
    else process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY = before
  }
  const stopped = guardWith(true)
  stopped.stop({ source: 'friend', by: 'Alice', reason: 'Alice said stop', permanent: false })
  assert.equal(check(stopped, GUI_SHAPES[0]![1])?.code, 'PLUGIN_STOPPED')
  assert.equal(guardWith(true).status().guiLock, true)
  assert.equal(guardWith(false).status().guiLock, false)
})

// ---------------------------------------------------------------- skill-level backstop (learned composite skills)

function setup (guard: PluginGuard | undefined) {
  const primitives: unknown[] = []
  const body = {
    observe: async () => ({ inventory: [] }),
    cancelCurrentAction: async () => undefined,
    executePrimitive: async (action: unknown) => { primitives.push(action); const at = Date.now(); return { ok: true, code: 'OK', message: 'clicked', startedAt: at, endedAt: at, evidence: {}, retryable: false } }
  }
  const world = { ingestObservation: () => undefined }
  const ctx = { serverProfile: resolveServerProfile({ SERVER_PROFILE: 'local', MINECRAFT_HOST: '127.0.0.1' }), pluginGuard: guard, memory: undefined, body, world, rawBody: { openSprintWindow: () => undefined } } as unknown as McpContext
  return { ...createSkillSetup(ctx), primitives }
}

test('G26 GUI lock: a learned composite skill whose step is a GUI skill is refused at the skill itself', async () => {
  const learn = (s: ReturnType<typeof setup>): void => {
    const candidate = s.compositeSkills.propose({ id: 'learned.buy_from_shop', description: 'click the shop slot', steps: [{ skillId: 'gui.click_slot', params: { slot: 11 } }] })
    s.compositeSkills.validateWithFixtures(candidate.candidateId, [{}])
    s.compositeSkills.promote(candidate.candidateId)
  }
  const call = { skillId: 'learned.buy_from_shop', params: {} }

  // Before the fix (and with the lock off): the tool guard sees only the composite id and the click goes through.
  const open = setup(guardWith(false))
  learn(open)
  assert.deepEqual(lockedGuiSkills(call).skills, [], 'the run_skill input does not name the GUI skill')
  assert.equal((await open.runner.run(call.skillId, call.params)).ok, true)
  assert.equal(open.primitives.length, 1, 'the window click reached the body')

  // With the lock: the same call fails at the step and nothing reaches the body.
  const guard = guardWith(true)
  const locked = setup(guard)
  learn(locked)
  assert.equal(check(guard, call), undefined, 'the tool guard cannot see inside the composite skill')
  const result = await locked.runner.run(call.skillId, call.params)
  assert.equal(result.ok, false)
  assert.match(JSON.stringify(result), /PLUGIN_GUI_LOCKED|GUI skill gui\.click_slot is locked/)
  assert.equal(locked.primitives.length, 0, 'no window click was sent')
  const direct = await locked.runner.run('gui.click_slot', { slot: 0 })
  assert.equal(direct.code, 'PLUGIN_GUI_LOCKED')
  assert.equal((await locked.runner.run('gui.close', {})).code !== 'PLUGIN_GUI_LOCKED', true, 'gui.close stays free')

  // A verified friend asked: the composite skill runs.
  guard.noteFriendRequest('Alice')
  assert.equal((await locked.runner.run(call.skillId, call.params)).ok, true)
  assert.equal(locked.primitives.filter((p) => (p as { type?: string }).type === 'window_click').length, 1)

  // Supervisor mode (no plugin guard): untouched.
  const supervised = setup(undefined)
  assert.equal((await supervised.runner.run('gui.click_slot', { slot: 0 })).ok, true)
})

// ---------------------------------------------------------------- the real MCP server (in memory, not connected)

const ENV_KEYS = ['MCMATE_PLUGIN_MODE', 'MCMATE_GUI_LOCK', 'MCMATE_MCP_NO_CONNECT', 'FRIENDS', 'MCMATE_PLUGIN_STATE_MS', 'MCMATE_EVENT_HUB_URL', 'MCMATE_EVENT_HUB_KEY_FILE', 'MCMATE_HARNESS_CLASS', 'MCMATE_PLAY_HOURS', 'MCMATE_TIMEZONE']

async function start (env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-gui-'))
  for (const key of [...ENV_KEYS, 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS', 'MCMATE_NOTES_DIR', 'MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR']) delete process.env[key]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'PluginProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1', MCMATE_PLUGIN_MODE: '1', MCMATE_PLUGIN_STATE_MS: '0', FRIENDS: 'Alice'
  }, env)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'g26-gui-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}') }
  }
  return { call, close: async () => { await client.close().catch(() => undefined); await running.shutdown(); for (const key of ENV_KEYS) delete process.env[key] } }
}

test('G26 GUI lock MCP: run_skill with a GUI skill is refused by the plugin guard before anything runs; MCMATE_GUI_LOCK=0 restores the old path', async () => {
  const locked = await start({ MCMATE_GUI_LOCK: '1' })
  try {
    for (const [name, input] of GUI_SHAPES) {
      const r = await locked.call('run_skill', input as Record<string, unknown>)
      assert.equal(r.isError, true, name)
      assert.equal(r.body.code, 'PLUGIN_GUI_LOCKED', `${name}: ${JSON.stringify(r.body).slice(0, 200)}`)
    }
    // Chat and gui.close get past the guard (the bot is not in a game here, so the next gate answers).
    assert.equal((await locked.call('run_skill', { skillId: 'gui.close', params: {} })).body.code, 'NOT_CONNECTED')
    const status = (await locked.call('plugin_status')).body
    assert.equal(status.guard.guiLock, true)
    assert.equal(status.guard.refused, GUI_SHAPES.length)
  } finally { await locked.close() }
  const open = await start({ MCMATE_GUI_LOCK: '0' })
  try {
    const r = await open.call('run_skill', { skillId: 'gui.click_slot', params: { slot: 0 } })
    assert.equal(r.body.code, 'NOT_CONNECTED', 'the guard lets it through, as before the lock existed')
    assert.equal((await open.call('plugin_status')).body.guard.guiLock, false)
  } finally { await open.close() }
})
