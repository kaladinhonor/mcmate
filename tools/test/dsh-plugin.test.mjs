// DeepSeek Harness plugin (Görev 24, plan step 10): the generated dist/plugin/dsh bundle is built into a temp folder,
// validated, and its Cordis entry is driven with a fake DSH context (ctx.agents with recording agents, ctx.on events,
// ctx.effect, ctx.plugin, optional sessionTitle/sessionController services) against a real event hub on port 0.
// No DSH, no model, no network beyond 127.0.0.1. The real-harness smoke is tools/g24/dsh-duman.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildPlugins, harnessFiles } from '../plugin-build.mjs'
import { validateHarness } from '../plugin-validate.mjs'
import * as dshHarness from '../plugin-harness/dsh.mjs'
import { KEY_HEADER, createEventHub, writeKeyFile } from '../mcmate/event-hub.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-dshplugin-'))
buildPlugins({ outDir: dir, harnesses: ['dsh'], launcher: 'local' })
const PKG = path.join(dir, 'dsh')
const mod = await import(pathToFileURL(path.join(PKG, 'index.js')).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(20) } assert.fail('timed out') }
const BOB = '222222222222222222'

/** A recording DSH context. agents: [{ id, title?, parent? }]; services: extra ctx.get() services. */
function fakeDsh({ agents = [], services = {} } = {}) {
  const calls = []
  const listeners = new Map()
  const disposers = []
  const skills = []
  const live = new Map()
  const addAgent = ({ id, title, parent }) => {
    const a = {
      id, status: 'idle',
      session: { id, title, header: parent ? { parentSession: parent } : {} },
      followup: (m) => { calls.push(['followup', id, m]) },
      steer: (m) => { calls.push(['steer', id, m]) },
      inject: (m) => { calls.push(['inject', id, m]) },
      cancel: (cause, options) => { calls.push(['cancel', id, cause, options]) },
    }
    live.set(id, a)
    return a
  }
  for (const a of agents) addAgent(a)
  const all = { sessionTitle: { get: (s) => (s.title ? { title: s.title } : undefined) }, ...services }
  const ctx = {
    agents: { get: (id) => live.get(id), list: () => [...live.values()] },
    get: (name) => all[name],
    on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return () => {} },
    effect: (fn) => { const d = fn(); disposers.push(d); return d },
    plugin: (p) => { assert.deepEqual(p.inject, ['skills']); p.apply({ skills: { register: (s) => { skills.push(s); return () => {} } } }) },
  }
  const emit = (name, ...args) => { for (const fn of listeners.get(name) ?? []) fn(...args) }
  const setStatus = (id, status) => { live.get(id).status = status; emit('agent/status', { agent: live.get(id), status }) }
  const dispose = () => { for (const d of disposers.splice(0)) d?.() }
  const text = (c) => c[2].content.map((b) => b.text).join('')
  return { ctx, calls, skills, emit, setStatus, dispose, addAgent, text, live }
}

async function startHub() {
  const hub = createEventHub({ port: 0, people: [{ minecraftName: 'Bob', discordId: BOB }] })
  const { url } = await hub.listen()
  const keyFile = path.join(dir, `hubkey-${Math.random().toString(36).slice(2)}`)
  writeKeyFile(keyFile, hub.key)
  const post = (body) => fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify(body) })
  return { hub, url, keyFile, post }
}

test('dsh plugin: build + validate green; bundle manifest, patch rows, MCMATE_HARNESS', () => {
  const r = validateHarness('dsh', PKG)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.warnings, [])
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'))
  assert.equal(pkg.type, 'module')
  assert.deepEqual(pkg.dsh, { bundle: { patch: './cordis.patch.yml' } })
  assert.match(pkg.engines.dsh, /0\.3\.0-rc\.4/)
  assert.equal(pkg.dependencies, undefined, 'no runtime dependency')
  const rows = dshHarness.readPatchRows(fs.readFileSync(path.join(PKG, 'cordis.patch.yml'), 'utf8'))
  assert.deepEqual(rows.map((x) => [x.id, x.name]), [['mcmate', './index.js'], ['mcmate-mcp', '@deepseek-ai/dsh-mcp-client']])
  const mcp = rows[1].config
  assert.equal(mcp.serverName, 'mcmate')
  assert.equal(mcp.transport, 'stdio')
  assert.ok(mcp.args.includes('mcp') && mcp.args.some((a) => /cli\.mjs$/.test(a)))
  assert.equal(mcp.env.MCMATE_HARNESS, 'dsh')
  assert.ok(mcp.toolCallTimeoutMs > 50_000 + 10_000, 'above wait_for_events')
  assert.ok(fs.existsSync(path.join(PKG, 'waker-core.js')))
  assert.ok(!/\.\.\/shared\//.test(fs.readFileSync(path.join(PKG, 'index.js'), 'utf8')))
  for (const s of ['mcmate-companion', 'mcmate-play']) assert.ok(fs.existsSync(path.join(PKG, 'skills', s, 'SKILL.md')))
  // npx launcher too (host-web test checks every harness)
  assert.match(Object.values(harnessFiles('dsh', { root: ROOT, launcher: 'npx' })).join('\n'), /"MCMATE_HARNESS":\s*"dsh"/)
})

test('dsh plugin: validator catches a broken bundle', () => {
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-dshbad-'))
  fs.cpSync(PKG, bad, { recursive: true })
  const pkg = JSON.parse(fs.readFileSync(path.join(bad, 'package.json'), 'utf8'))
  delete pkg.dsh
  fs.writeFileSync(path.join(bad, 'package.json'), JSON.stringify(pkg))
  fs.writeFileSync(path.join(bad, 'index.js'), 'const x = __MCMATE_SERVICE__\nexport function apply(ctx, config) {}\n')
  const r = validateHarness('dsh', bad)
  const msgs = r.errors.map((e) => `${e.file}: ${e.message}`).join('\n')
  assert.match(msgs, /dsh\.bundle\.patch missing/)
  assert.match(msgs, /index\.js: unreplaced generator placeholder/)
  assert.match(msgs, /Cordis plugin module/)
})

test('dsh plugin: install steps run dsh without a shell (node <bin.js>)', () => {
  const js = '/opt/dsh/lib/bin.js'
  assert.deepEqual(dshHarness.installSteps({ dir: '/x/dsh', execPath: '/usr/bin/node', env: { MCMATE_DSH_BIN: js } }).map(({ command, args, shell }) => ({ command, args, shell })),
    [{ command: '/usr/bin/node', args: [js, 'plugin', '--profile', 'web', 'add', '/x/dsh'], shell: undefined }])
  assert.deepEqual(dshHarness.installSteps({ dir: 'd', execPath: 'node', env: { MCMATE_DSH_BIN: js, MCMATE_DSH_PROFILE: 'tui' } })[0].args.slice(1, 4), ['plugin', '--profile', 'tui'])
  // npm global install on Windows: <prefix>\dsh.cmd + <prefix>\node_modules\@deepseek-ai\dsh\lib\bin.js
  const prefix = 'C:\\npm'
  const files = new Set([path.join(prefix, 'dsh.cmd'), path.join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')])
  assert.deepEqual(dshHarness.dshCommand({ env: { PATH: `C:\\x;${prefix}` }, execPath: 'node.exe', platform: 'win32', exists: (f) => files.has(f) }), { command: 'node.exe', args: [path.join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')] })
  assert.deepEqual(dshHarness.dshCommand({ env: { PATH: '' }, platform: 'linux', exists: () => false }), { command: 'dsh', args: [], shell: false })
  assert.match(dshHarness.INSTALL, /dsh plugin --profile web add/)
})

test('dsh plugin: Cordis shape, user message, research hint, skills', () => {
  assert.equal(mod.name, 'mcmate')
  assert.deepEqual(mod.inject, ['agents'])
  assert.equal(typeof mod.apply, 'function')
  const m = mod.userMessage('hi')
  assert.equal(m.role, 'user')
  assert.deepEqual(m.source, { kind: 'user' })
  assert.deepEqual(m.content, [{ type: 'text', text: 'hi' }])
  assert.match(m.id, /^[0-9a-f-]{36}$/)
  assert.ok(Object.isFrozen(m) && Object.isFrozen(m.content[0]), 'frozen like createUserMessage')
  assert.equal(mod.isMcmateTool('mcp__mcmate__quick_status'), true)
  assert.equal(mod.isMcmateTool('mcp__other__x'), false)
  assert.match(mod.RESEARCH_HINT, /web_search \/ web_fetch/)
  const ask = { source: 'voice', id: 3, user: 'OwnerMc', role: 'owner', text: 'what is a crafter? look it up online' }
  assert.match(mod.promptText([ask]), /web_search \/ web_fetch/)
  assert.doesNotMatch(mod.promptText([{ ...ask, role: 'guest' }]), /Research:/)
  assert.equal(mod.isStopPrompt(mod.promptText([{ source: 'chat', user: 'Bob', verifiedFriend: true, text: 'dur' }], { reason: 'stop' })), true)
  assert.equal(mod.isStopPrompt(mod.promptText([{ source: 'chat', user: 'Bob', verifiedFriend: true, text: 'hi' }])), false)
  const f = fakeDsh()
  mod.apply(f.ctx, { startService: false, deliverEvents: false })
  assert.deepEqual(f.skills.map((s) => s.name), ['mcmate-companion', 'mcmate-play', 'mcmate-start', 'mcmate-stop', 'mcmate-status'])
  const play = f.skills.find((s) => s.name === 'mcmate-play')
  assert.equal(play.invocation, undefined, 'model and user may load the skills')
  assert.equal(play.resourceBase.kind, 'directory')
  assert.ok(!play.content.startsWith('---'), 'frontmatter removed')
  assert.match(f.skills.find((s) => s.name === 'mcmate-start').content, /wait_for_events/)
  for (const c of ['mcmate-start', 'mcmate-stop', 'mcmate-status']) assert.deepEqual(f.skills.find((s) => s.name === c).invocation, { modelInvocable: false, userInvocable: true })
})

test('dsh plugin + hub: idle followup, queue while busy, steer for urgent, inject for later, claim, stop = cancel + prompt, dispose', async () => {
  const { hub, url, keyFile, post } = await startHub()
  const f = fakeDsh({ agents: [{ id: 'ses_code', title: 'fix the build' }, { id: 'ses_old', title: 'mcmate' }, { id: 'ses_sub', title: 'mcmate', parent: 'ses_old' }] })
  mod.apply(f.ctx, { hubUrl: url, keyFile, startService: false })
  try {
    // idle: the live "mcmate" session (not the subagent) gets a followup turn
    assert.equal((await post({ source: 'discord_text', discordId: BOB, text: 'come here' })).status, 202)
    await until(() => f.calls.length >= 1)
    assert.deepEqual(f.calls.map((c) => [c[0], c[1]]), [['followup', 'ses_old']])
    assert.match(f.text(f.calls[0]), /\[mcmate discord #1\] Bob \(friend\): come here/)
    assert.deepEqual(f.calls[0][2].source, { kind: 'user' })
    // busy: ordinary messages wait for idle and go out as one followup
    f.setStatus('ses_old', 'running')
    await post({ source: 'discord_text', discordId: BOB, text: 'one' })
    await post({ source: 'discord_text', discordId: BOB, text: 'two' })
    await sleep(400)
    assert.equal(f.calls.length, 1, 'queued while the turn runs')
    f.setStatus('ses_old', 'idle')
    await until(() => f.calls.length >= 2)
    assert.equal(f.calls[1][0], 'followup')
    assert.match(f.text(f.calls[1]), /Bob \(friend\): one\n.*Bob \(friend\): two/)
    // busy + urgent (voice): steer into the running turn, no cancel
    f.setStatus('ses_old', 'running')
    await post({ source: 'discord_voice', discordId: BOB, text: 'what are you doing?' })
    await until(() => f.calls.length >= 3)
    assert.deepEqual(f.calls.slice(2).map((c) => [c[0], c[1]]), [['steer', 'ses_old']])
    assert.match(f.text(f.calls[2]), /voice #4\] Bob \(friend\): what are you doing\?/)
    // later: context without a turn
    await post({ source: 'game', kind: 'time', priority: 'later', user: 'Botley', text: 'it is getting dark' })
    await until(() => f.calls.length >= 4)
    assert.deepEqual(f.calls.slice(3).map((c) => [c[0], c[1]]), [['inject', 'ses_old']])
    assert.match(f.text(f.calls[3]), /getting dark/)
    // a session that calls an mcmate MCP tool is claimed (auto mode); a subagent's call is not
    f.emit('session/event', f.live.get('ses_sub').session, { type: 'tool/call', data: { name: 'mcp__mcmate__quick_status' } })
    f.emit('session/event', f.live.get('ses_code').session, { type: 'tool/call', data: { name: 'mcp__mcmate__quick_status' } })
    f.setStatus('ses_code', 'running')
    await post({ source: 'discord_text', discordId: BOB, text: 'dur' })
    await until(() => f.calls.length >= 6)
    assert.deepEqual(f.calls.slice(4).map((c) => [c[0], c[1]]), [['cancel', 'ses_code'], ['followup', 'ses_code']])
    assert.deepEqual(f.calls[4][2], { kind: 'user' })
    assert.match(f.text(f.calls[5]), /a friend said stop/)
    // the MCP's own "stopped" notice for the same stop gives no second turn
    await post({ source: 'system', kind: 'stopped', priority: 'now', verifiedFriend: true, user: 'Bob', text: 'Bob said stop. All actions were cancelled.' })
    await sleep(400)
    assert.equal(f.calls.length, 6)
    // dispose: the hub loop stops
    f.dispose()
    await sleep(100)
    f.setStatus('ses_code', 'idle')
    await post({ source: 'discord_text', discordId: BOB, text: 'anyone?' })
    await sleep(600)
    assert.equal(f.calls.length, 6, 'no delivery after dispose')
  } finally {
    f.dispose()
    await hub.close()
  }
})

test('dsh plugin: /mcmate-start claims a dedicated session; Web session controller finds, resumes and creates "mcmate"', async () => {
  const { hub, url, keyFile, post } = await startHub()
  const ctl = []
  let stored = [{ sessionId: 'ses_stored', updatedAt: 5, projections: { values: { title: 'mcmate' } } }, { sessionId: 'ses_other', updatedAt: 9, projections: { values: { title: 'notes' } } }]
  let f
  const controller = {
    list: async (req, signal) => { ctl.push(['list']); assert.ok(signal instanceof AbortSignal); return { items: stored } },
    resolveAgent: async (id) => { ctl.push(['resolve', id]); return { agent: f.addAgent({ id, title: 'mcmate' }) } },
    create: async ({ cwd }) => { ctl.push(['create', cwd]); return { sessionId: 'ses_new' } },
    rename: async ({ sessionId, title }) => { ctl.push(['rename', sessionId, title]) },
  }
  f = fakeDsh({ services: { sessionController: controller } })
  mod.apply(f.ctx, { hubUrl: url, keyFile, startService: false, session: 'dedicated', cwd: '/work' })
  try {
    // no live "mcmate" agent: the stored one is found through the controller and resumed
    await post({ source: 'discord_text', discordId: BOB, text: 'hello' })
    await until(() => f.calls.length >= 1)
    assert.deepEqual(ctl, [['list'], ['resolve', 'ses_stored']])
    assert.deepEqual(f.calls.map((c) => [c[0], c[1]]), [['followup', 'ses_stored']])
    // /mcmate-start in another session makes it the dedicated one
    f.addAgent({ id: 'ses_started' })
    f.emit('session/event', f.live.get('ses_started').session, { type: 'user/message', data: { role: 'user', source: { kind: 'skill-invocation', name: 'mcmate-start', form: 'instructions' }, content: [] } })
    await post({ source: 'discord_text', discordId: BOB, text: 'again' })
    await until(() => f.calls.length >= 2)
    assert.equal(f.calls[1][1], 'ses_started')
  } finally {
    f.dispose()
  }
  // nothing stored: a new session is created and titled "mcmate"
  stored = []
  ctl.length = 0
  f = fakeDsh({ services: { sessionController: controller } })
  mod.apply(f.ctx, { hubUrl: url, keyFile, startService: false, cwd: '/work' })
  try {
    await post({ source: 'discord_text', discordId: BOB, text: 'hi' })
    await until(() => f.calls.length >= 1)
    assert.deepEqual(ctl, [['list'], ['create', '/work'], ['rename', 'ses_new', 'mcmate'], ['resolve', 'ses_new']])
    assert.equal(f.calls[0][1], 'ses_new')
  } finally {
    f.dispose()
    await hub.close()
  }
})

test('dsh plugin: without a session controller nothing unrelated is prompted', async () => {
  const { hub, url, keyFile, post } = await startHub()
  const f = fakeDsh({ agents: [{ id: 'ses_code', title: 'fix the build' }] })
  const logs = []
  const orig = process.stderr.write
  process.stderr.write = (s) => { logs.push(String(s)); return true }
  try {
    mod.apply(f.ctx, { hubUrl: url, keyFile, startService: false, debug: true })
    await post({ source: 'discord_text', discordId: BOB, text: 'hello' })
    await until(() => logs.some((l) => /session controller/.test(l)))
    assert.equal(f.calls.length, 0)
    // the user runs /mcmate-start there: the queued event is not lost, the next one goes to that session
    f.emit('session/event', f.live.get('ses_code').session, { type: 'user/message', data: { source: { kind: 'skill-invocation', name: 'mcmate-start' } } })
    await post({ source: 'discord_text', discordId: BOB, text: 'now?' })
    await until(() => f.calls.length >= 1)
    assert.equal(f.calls[0][1], 'ses_code')
    assert.match(f.text(f.calls[0]), /hello\n.*now\?/)
  } finally {
    process.stderr.write = orig
    f.dispose()
    await hub.close()
  }
})
