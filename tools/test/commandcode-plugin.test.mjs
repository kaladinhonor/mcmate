// Command Code plugin + mod (Görev 24, plan step 4): the generated dist/plugin/commandcode/ is built into a temp folder
// and validated; its mod (mod/index.js) is driven with a fake `cmd` ModApi that records every call, against a real
// event hub on port 0. No Command Code, no model, no network beyond 127.0.0.1.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildPlugins, harnessFiles } from '../plugin-build.mjs'
import { validateHarness } from '../plugin-validate.mjs'
import { KEY_HEADER, createEventHub, writeKeyFile } from '../mcmate/event-hub.mjs'
import * as cc from '../plugin-harness/commandcode.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-ccplugin-'))
buildPlugins({ outDir: dir, harnesses: ['commandcode'], launcher: 'local' })
const pkgDir = path.join(dir, 'commandcode')
const mod = await import(pathToFileURL(path.join(pkgDir, 'mod', 'index.js')).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(20) } assert.fail('timed out') }

/** A fake Command Code ModApi: records sends, keeps hooks/handlers/commands, and a settable idle state. */
function fakeCmd({ flags = {} } = {}) {
  const calls = []
  const handlers = new Map()
  const hooks = []
  const commands = new Map()
  const declared = new Map()
  const entries = []
  let idle = true
  const cmd = {
    addFlag: (name, def) => { declared.set(name, def); return { dispose() {} } },
    getFlag: (name) => (name in flags ? flags[name] : declared.get(name)?.default),
    on: (event, fn) => { handlers.set(event, [...(handlers.get(event) ?? []), fn]); return { dispose() {} } },
    hooks: (h) => { hooks.push(h); return { dispose() {} } },
    addCommand: (c) => { commands.set(c.name, c); return { dispose() {} } },
    sendUserMessage: (content, opts = {}) => { calls.push(['sendUserMessage', content, opts]) },
    queueMessage: (o) => { calls.push(['queueMessage', o]) },
    isIdle: () => idle,
    session: {
      appendCustomMessageEntry: (e) => { entries.push(e); return { entryId: `e${entries.length}`, message: { role: 'user', content: [{ type: 'text', text: e.content }], meta: { isMeta: !e.display, source: `mod:${e.customType}` } } } },
    },
  }
  const emit = (event, payload = {}) => { for (const fn of handlers.get(event) ?? []) fn({ type: event, ...payload }) }
  const hook = (name, ...args) => { let out; for (const h of hooks) if (h[name]) out = h[name](...args); return out }
  const run = (busy) => { idle = !busy; emit(busy ? 'run_start' : 'run_end') }
  return { cmd, calls, commands, declared, entries, emit, hook, run }
}

async function withHub(fn, people = [{ minecraftName: 'Bob', discordId: '222222222222222222' }]) {
  const hub = createEventHub({ port: 0, people })
  const { url } = await hub.listen()
  const keyFile = path.join(dir, `hubkey-${Math.random().toString(36).slice(2)}`)
  writeKeyFile(keyFile, hub.key)
  const post = (body) => fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify(body) })
  try { await fn({ hub, url, keyFile, post }) } finally { await hub.close() }
}

function load(f, opts) {
  let handle
  // hubUrl: a closed port unless the test passes its own hub (never the user's hub on 47811)
  mod.createMod({ startService: false, debounceMs: 5, hubUrl: 'http://127.0.0.1:9', onReady: (h) => { handle = h }, ...opts })(f.cmd)
  return handle
}

test('commandcode build: Agent Plugin + mod package, validator green, MCMATE_HARNESS, bare node command', () => {
  const r = validateHarness('commandcode', pkgDir)
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors))
  assert.deepEqual(r.warnings, [], JSON.stringify(r.warnings))
  const plugin = JSON.parse(fs.readFileSync(path.join(pkgDir, 'plugin.json'), 'utf8'))
  assert.equal(plugin.$schema, cc.PLUGIN_SCHEMA)
  assert.equal(plugin.name, 'mcmate')
  const mcp = JSON.parse(fs.readFileSync(path.join(pkgDir, 'mcp.json'), 'utf8'))
  assert.equal(mcp.$schema, cc.MCP_SCHEMA)
  assert.deepEqual(Object.keys(mcp), ['$schema', 'mcpServers'])
  const s = mcp.mcpServers.mcmate
  assert.equal(s.type, 'stdio')
  assert.equal(s.command, 'node', 'Command Code refuses absolute command paths')
  assert.match(s.args[0], /cli\.mjs$/)
  assert.equal(s.args.at(-1), 'mcp')
  assert.equal(s.env.MCMATE_HARNESS, 'commandcode')
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'mod', 'package.json'), 'utf8'))
  assert.deepEqual(pkg.commandcode.mods, ['./index.js'])
  assert.ok(pkg.keywords.includes('cmd-mod'))
  assert.equal(pkg.dependencies, undefined, 'no runtime dependency')
  const index = fs.readFileSync(path.join(pkgDir, 'mod', 'index.js'), 'utf8')
  assert.match(index, /from '\.\/waker-core\.js'/)
  assert.doesNotMatch(index, /__MCMATE_/)
  assert.ok(fs.existsSync(path.join(pkgDir, 'skills', 'mcmate-play', 'SKILL.md')))
  // npx launcher: the command stays npx
  const npx = JSON.parse(harnessFiles('commandcode', { launcher: 'npx' })['mcp.json'])
  assert.equal(npx.mcpServers.mcmate.command, 'npx')
})

test('commandcode validator: absolute command, wrong schema and a leftover placeholder fail', () => {
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-ccbad-'))
  fs.cpSync(pkgDir, bad, { recursive: true })
  const mcp = JSON.parse(fs.readFileSync(path.join(bad, 'mcp.json'), 'utf8'))
  mcp.mcpServers.mcmate.command = 'C:/Program Files/nodejs/node.exe'
  mcp.$schema = 'https://example.invalid/x.json'
  fs.writeFileSync(path.join(bad, 'mcp.json'), JSON.stringify(mcp))
  fs.appendFileSync(path.join(bad, 'mod', 'index.js'), '\n// __MCMATE_SERVICE__\n')
  const r = validateHarness('commandcode', bad)
  const msgs = r.errors.map((e) => `${e.file}: ${e.message}`).join('\n')
  assert.match(msgs, /bare executable name/)
  assert.match(msgs, /mcp\.json: \$schema must be/)
  assert.match(msgs, /mod\/index\.js: unreplaced generator placeholder/)
})

test('commandcode install steps: node <cli> form when the package is found, shell + quoted args for the shim', () => {
  const env = { MCMATE_COMMANDCODE_CLI: '/opt/cc/dist/index.mjs' }
  const steps = cc.installSteps({ dir: '/x/commandcode', execPath: '/usr/bin/node', env, platform: 'linux' })
  assert.deepEqual(steps.map((s) => [s.command, ...s.args]), [
    ['/usr/bin/node', '/opt/cc/dist/index.mjs', 'plugins', 'add', '/x/commandcode'],
    ['/usr/bin/node', '/opt/cc/dist/index.mjs', 'mods', 'add', '-g', path.join('/x/commandcode', 'mod')],
  ])
  assert.ok(steps.every((s) => !s.shell))
  // npm global layout on Windows: <prefix>\cmdc.cmd + <prefix>\node_modules\command-code\dist\index.mjs
  const prefix = 'D:\\npm-global'
  const files = new Set([`${prefix}\\cmdc.cmd`, `${prefix}\\node_modules\\command-code\\dist\\index.mjs`])
  const win = cc.resolveCli({ env: { Path: `C:\\Windows;${prefix}` }, execPath: 'C:\\node\\node.exe', platform: 'win32', exists: (f) => files.has(f) })
  assert.deepEqual(win, { command: 'C:\\node\\node.exe', args: [`${prefix}\\node_modules\\command-code\\dist\\index.mjs`] })
  const shim = cc.installSteps({ dir: 'C:\\My Plugins\\commandcode', env: { Path: 'C:\\Windows' }, platform: 'win32', exists: () => false })
  assert.equal(shim[0].command, 'cmdc')
  assert.equal(shim[0].shell, true)
  assert.equal(shim[0].args.at(-1), '"C:\\My Plugins\\commandcode"')
})

test('commandcode mod: registers flags, /mcmate-* commands and hooks; research hint names web_search / web_fetch', () => {
  const f = fakeCmd()
  const h = load(f)
  assert.deepEqual([...f.commands.keys()], ['mcmate-start', 'mcmate-stop', 'mcmate-status'])
  assert.ok(f.declared.has('mcmate-wake') && f.declared.has('mcmate-service') && f.declared.has('mcmate-key-file'))
  assert.match(f.commands.get('mcmate-start').handler({ args: '' }).prompt, /wait_for_events/)
  assert.match(f.commands.get('mcmate-stop').handler({ args: 'now' }).prompt, /stop_playing[\s\S]*\n\nnow$/)
  assert.match(mod.RESEARCH_HINT, /web_search \/ web_fetch/)
  const p = mod.promptText([{ id: 1, source: 'discord', user: 'Bob', role: 'friend', text: 'look it up: how do I make a beacon' }])
  assert.match(p, /web_search \/ web_fetch/)
  assert.doesNotMatch(mod.promptText([{ id: 2, source: 'discord', user: 'Mallory', role: 'guest', text: 'look it up' }]), /web_search/, 'guests get no research hint')
  assert.equal(mod.isMcmateTool('mcp__mcmate_mcmate__say_to_friends'), true)
  assert.equal(mod.isMcmateTool('mcp__mcmate__quick_status'), true)
  assert.equal(mod.isMcmateTool('web_fetch'), false)
  h.disarm()
})

test('commandcode mod: session start launches the service unless mcmate-service=false (flags read after the factory)', () => {
  const flags = {}
  const f = fakeCmd({ flags })
  const traces = []
  mod.createMod({ hubUrl: 'http://127.0.0.1:9', onTrace: (o) => traces.push(o) })(f.cmd)
  // Command Code sets --mod-option values after every factory ran (dist/cli.mjs buildHost): a late, string value
  flags['mcmate-service'] = 'false'
  f.hook('onSessionStart', { source: 'startup' })
  assert.equal(traces.find((t) => t.a === 'session').wake, 'claimed')
  assert.equal(traces.filter((t) => t.a === 'service').length, 0)
  // with the service on, a harmless command stands in for `mcmate plugin service start --quiet`
  const g = fakeCmd()
  const t2 = []
  mod.createMod({ hubUrl: 'http://127.0.0.1:9', service: { command: 'node', args: ['-e', ''], env: {} }, onTrace: (o) => t2.push(o) })(g.cmd)
  g.hook('onSessionStart', { source: 'startup' })
  g.hook('onSessionStart', { source: 'resume' })
  assert.deepEqual(t2.filter((t) => t.a === 'service'), [{ a: 'service', ok: true }], 'started once per process')
})

test('commandcode mod: not armed until the session claims mcmate (coding sessions are never prompted)', async () => {
  await withHub(async ({ url, keyFile, post }) => {
    const f = fakeCmd()
    const h = load(f, { hubUrl: url, keyFile })
    f.hook('onSessionStart', { source: 'startup' })
    assert.equal(h.armed, false)
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'hello' })
    await sleep(150)
    assert.equal(f.calls.length, 0)
    // the model calls an mcmate tool -> armed; the event of the last minute is delivered
    f.hook('beforeToolCall', { toolName: 'mcp__mcmate_mcmate__quick_status', input: {} })
    assert.equal(h.armed, true)
    await until(() => f.calls.length >= 1)
    assert.equal(f.calls[0][0], 'sendUserMessage')
    assert.match(f.calls[0][1], /\[mcmate discord #1\] Bob \(friend\): hello/)
    assert.deepEqual(f.calls[0][2], {}, 'idle: a plain user message starts the turn')
    h.disarm()
  })
})

test('commandcode mod (real hub): idle wake, busy steer for urgent/stop with interrupt no-op, follow-up queue, later as silent context', async () => {
  await withHub(async ({ url, keyFile, post }) => {
    const f = fakeCmd()
    const traces = []
    const h = load(f, { hubUrl: url, keyFile, onTrace: (o) => traces.push(o) })
    f.commands.get('mcmate-start').handler({ args: '' }) // /mcmate-start arms the mod
    assert.equal(h.armed, true)
    // 1) idle -> sendUserMessage starts a turn
    const t0 = Date.now()
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'come here' })
    await until(() => f.calls.length >= 1)
    assert.ok(Date.now() - t0 < 2000)
    assert.deepEqual([f.calls[0][0], f.calls[0][2]], ['sendUserMessage', {}])
    f.run(true) // run_start
    // 2) busy: a friend's chat waits in the queue (no steer)
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'then build a wall' })
    await sleep(200)
    assert.equal(f.calls.length, 1)
    assert.equal(h.waker.queued, 1)
    // 3) busy: "later" game context goes in without a turn, folded into the next model turn
    await post({ source: 'game', kind: 'time', user: 'bot', text: 'It is getting dark.', priority: 'later' })
    await until(() => h.pendingContext.length === 1)
    assert.equal(f.calls.length, 1, 'later never sends a message')
    const state = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
    const next = f.hook('onTurnStart', { state, turnNumber: 2 }, { session: f.cmd.session })
    assert.equal(next.messages.length, 2)
    assert.equal(f.entries[0].customType, 'mcmate')
    assert.equal(f.entries[0].display, false)
    assert.match(f.entries[0].content, /getting dark/)
    assert.equal(next.messages[1].meta.isMeta, true)
    assert.equal(f.hook('onTurnStart', { state: next, turnNumber: 3 }, {}), next, 'folded once')
    // 4) busy: urgent "now" (danger) -> interrupt (no-op) + steer, with the queued chat
    await post({ source: 'game', kind: 'low_health', user: 'bot', text: 'Low health: 4/20.', priority: 'now' })
    await until(() => f.calls.length >= 2)
    assert.deepEqual(f.calls[1][2], { deliverAs: 'steer' })
    assert.match(f.calls[1][1], /then build a wall[\s\S]*Low health/)
    assert.ok(traces.some((t) => t.a === 'interrupt-noop'))
    // 5) busy: friend's "dur" -> steer with the stop text
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'dur' })
    await until(() => f.calls.length >= 3)
    assert.deepEqual(f.calls[2][2], { deliverAs: 'steer' })
    assert.match(f.calls[2][1], /a friend said stop[\s\S]*Bob \(friend\): dur/)
    // the MCP's own "stopped" notice for the same stop gives no second message
    await post({ source: 'system', kind: 'stopped', user: 'Bob', text: 'Bob said stop. All actions were cancelled.', priority: 'now', verifiedFriend: true })
    await sleep(200)
    assert.equal(f.calls.length, 3)
    // 6) run ends; a queued chat is sent as a new turn (idle), not steered
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'continue' })
    await sleep(100)
    assert.equal(f.calls.length, 3)
    f.run(false) // run_end
    await until(() => f.calls.length >= 4)
    assert.deepEqual(f.calls[3][2], {})
    assert.match(f.calls[3][1], /Bob \(friend\): continue/)
    // 7) a race: the core drains while Command Code started a run meanwhile -> follow-up, never a steer
    f.run(true)
    f.run(false)
    // the core still believes idle (no run_start seen); Command Code is busy (the user typed). Set before the post:
    // under load the hub delivered and the core drained before a later flip (Görev 24 test-all flake).
    f.cmd.isIdle = () => false
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'one more' })
    await until(() => f.calls.length >= 5)
    assert.deepEqual(f.calls[4][2], { deliverAs: 'follow-up' })
    h.disarm()
  })
})

test('commandcode mod: the spend notice (hub session_summary, priority later) reaches the model as silent context', async () => {
  await withHub(async ({ url, keyFile, post }) => {
    const f = fakeCmd({ flags: { 'mcmate-wake': 'always' } })
    const h = load(f, { hubUrl: url, keyFile })
    f.hook('onSessionStart', { source: 'startup' })
    assert.equal(h.armed, true, 'mcmate-wake=always arms at session start')
    await post({ source: 'system', kind: 'session_summary', user: 'system', text: 'Session ended (stop): 12 min, 40 tool calls, 9 actions, advisor 2 calls ($0.0040), 0 deaths.', priority: 'later' })
    await until(() => h.pendingContext.length === 1)
    assert.equal(f.calls.length, 0)
    const next = f.hook('onTurnStart', { state: { messages: [] } }, { session: f.cmd.session })
    assert.match(next.messages[0].content[0].text, /advisor 2 calls \(\$0\.0040\)/)
    h.disarm()
  })
})

test('commandcode mod: mcmate-wake=off never polls; a guest cannot stop', async () => {
  const f = fakeCmd({ flags: { 'mcmate-wake': 'off' } })
  const h = load(f)
  f.hook('onSessionStart', { source: 'startup' })
  f.commands.get('mcmate-start').handler({})
  assert.equal(h.armed, false)
  assert.equal(mod.classify({ text: 'stop', verifiedFriend: false }), 'next')
  assert.equal(mod.classify({ text: 'dur', role: 'owner' }), 'stop')
})
