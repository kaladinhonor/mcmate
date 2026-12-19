// Harness plugin package tests: generator + validator (built-in checks and the JSON-schema subset), the MCP
// launcher (plan, real-profile refusal, dry-run masking), the event hub (key, loopback, sender verification,
// long poll) and the plugin service with fake processes. Temp folders, port 0, no network, nothing global.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'
import { HARNESSES, buildPlugins, harnessFiles, launchSpec, readSource } from '../plugin-build.mjs'
import { validatePlugins } from '../plugin-validate.mjs'
import { validateSchema } from '../mcmate/json-schema-lite.mjs'
import { McpLaunchError, friendNames, mcpLaunchPlan, planView } from '../mcmate/mcp-launch.mjs'
import { KEY_HEADER, SERVICE_NAME, createEventHub, verifySender } from '../mcmate/event-hub.mjs'
import { HUB_RECORD, serviceStart, serviceStatus, servicePlan } from '../mcmate/plugin-service.mjs'
import { readProcesses } from '../mcmate/runtime.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-plugin-'))
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8')

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    fetch: () => { throw new Error('network is not allowed in tests') },
    spawn: () => { throw new Error('spawn is not allowed in this test') },
    now: () => new Date('2026-12-16T10:00:00.000Z'),
    ...io,
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

// ---------------------------------------------------------------- generator + validator

test('build: every harness is generated from the single source and passes the validator (npx and local)', () => {
  for (const launcher of ['npx', 'local']) {
    const out = tmp()
    const res = buildPlugins({ root: ROOT, outDir: out, launcher, execPath: '/usr/bin/node' })
    assert.deepEqual(res.map((r) => r.harness), HARNESSES)
    for (const r of validatePlugins({ dir: out })) assert.deepEqual(r.errors, [], `${launcher}/${r.harness}`)
    const all = res.flatMap((r) => r.files.map((f) => read(r.dir, f))).join('\n')
    assert.doesNotMatch(all, /__MCMATE_[A-Z_]+__/, 'placeholders replaced')
    const claude = JSON.parse(read(out, 'claude', '.mcp.json')).mcpServers.mcmate
    if (launcher === 'npx') assert.deepEqual([claude.command, ...claude.args], ['npx', '-y', 'mcmate', 'mcp'])
    else assert.equal(claude.env.MCMATE_ROOT, ROOT)
    const hooks = JSON.parse(read(out, 'claude', 'hooks', 'hooks.json'))
    assert.match(hooks.hooks.SessionStart[0].hooks[0].command, /plugin service start --quiet/)
    // Same skills everywhere.
    for (const h of ['claude', 'codex', 'gemini', 'cursor']) assert.ok(fs.existsSync(path.join(out, h, 'skills', 'mcmate-play', 'SKILL.md')), h)
  }
})

test('build: refuses to delete a folder it did not write', () => {
  const out = tmp()
  fs.mkdirSync(path.join(out, 'claude'))
  fs.writeFileSync(path.join(out, 'claude', 'mine.txt'), 'x')
  assert.throws(() => buildPlugins({ root: ROOT, outDir: out, harnesses: ['claude'] }), /not written by this generator/)
  assert.ok(fs.existsSync(path.join(out, 'claude', 'mine.txt')))
})

test('build: the local launcher never quotes into a broken hook command and the source has the required parts', () => {
  const { source: src, skills } = readSource(ROOT)
  assert.equal(src.name, 'mcmate')
  assert.deepEqual(src.server.args, ['mcp'])
  assert.deepEqual(skills.map((s) => s.name), ['mcmate-companion', 'mcmate-play'])
  const spec = launchSpec(src, { launcher: 'local', root: 'C:\\some dir\\mc', execPath: 'C:\\Program Files\\nodejs\\node.exe' })
  assert.equal(spec.service.command, 'node')
  const files = harnessFiles('cursor', { root: ROOT, launcher: 'npx' })
  assert.ok(files['.cursor-plugin/plugin.json'] && files['mcp.json'] && files['hooks/hooks.json'])
})

test('validate: broken manifests, hooks and skills are reported', () => {
  const out = tmp()
  buildPlugins({ root: ROOT, outDir: out })
  const mf = path.join(out, 'claude', '.claude-plugin', 'plugin.json')
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'))
  delete m.name
  fs.writeFileSync(mf, JSON.stringify(m))
  fs.writeFileSync(path.join(out, 'codex', 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }))
  fs.writeFileSync(path.join(out, 'gemini', 'skills', 'mcmate-play', 'SKILL.md'), 'no frontmatter\n')
  fs.writeFileSync(path.join(out, 'opencode', 'index.js'), 'export default {')
  const res = Object.fromEntries(validatePlugins({ dir: out }).map((r) => [r.harness, r]))
  assert.ok(res.claude.errors.some((e) => /name/.test(e.message)), JSON.stringify(res.claude.errors))
  assert.ok(res.codex.errors.length, 'codex hook without service start')
  assert.ok(res.gemini.errors.length, 'gemini skill frontmatter')
  assert.ok(res.opencode.errors.length, 'opencode syntax')
  assert.deepEqual(res.cursor.errors, [])
  assert.ok(validatePlugins({ dir: tmp(), harnesses: ['claude'] })[0].errors.some((e) => e.message === 'not built'))
})

test('validate: official schemas in <dir>/.schemas are applied when present', () => {
  const out = tmp()
  buildPlugins({ root: ROOT, outDir: out, harnesses: ['antigravity'] })
  fs.mkdirSync(path.join(out, '.schemas'))
  // Minimal stand-in schema with the same file name as the official one: forbids the name we generate.
  fs.writeFileSync(path.join(out, '.schemas', 'antigravity-plugin.json'), JSON.stringify({ type: 'object', required: ['name'], properties: { name: { pattern: '^zzz$' } } }))
  const [r] = validatePlugins({ dir: out, harnesses: ['antigravity'] })
  assert.equal(r.schemaChecked.length, 1)
  assert.ok(r.errors.some((e) => /schema antigravity-plugin\.json/.test(e.message)))
})

test('json-schema-lite: the supported keywords reject what they should', () => {
  const schema = {
    type: 'object',
    required: ['name'],
    additionalProperties: false,
    definitions: { tag: { type: 'string', enum: ['a', 'b'] } },
    properties: {
      name: { type: 'string', pattern: '^[a-z][a-z0-9-]*$', maxLength: 10 },
      version: { type: 'string', minLength: 1 },
      tags: { type: 'array', items: { $ref: '#/definitions/tag' }, minItems: 1 },
      port: { type: 'integer', minimum: 1, maximum: 65535 },
      mode: { anyOf: [{ const: 'x' }, { type: 'number' }] },
      one: { oneOf: [{ type: 'string' }, { type: 'string', minLength: 2 }] },
    },
  }
  assert.deepEqual(validateSchema(schema, { name: 'ok', tags: ['a'], port: 80, mode: 3, one: 'x' }), [])
  const bad = (v) => validateSchema(schema, v).length
  assert.ok(bad({}))
  assert.ok(bad({ name: 'Bad' }))
  assert.ok(bad({ name: 'toolongname-x' }))
  assert.ok(bad({ name: 'a', extra: 1 }))
  assert.ok(bad({ name: 'a', tags: ['c'] }))
  assert.ok(bad({ name: 'a', tags: [] }))
  assert.ok(bad({ name: 'a', port: 70000 }))
  assert.ok(bad({ name: 'a', port: 1.5 }))
  assert.ok(bad({ name: 'a', mode: 'y' }))
  assert.ok(bad({ name: 'a', one: 'xy' }), 'oneOf: both branches match')
})

// ---------------------------------------------------------------- mcp launcher

function fakeInstall({ oss = false, profiles } = {}) {
  const root = tmp()
  const base = oss ? path.join(root, 'packages') : root
  const server = oss ? path.join(base, 'mcp', 'dist', 'mcp-server.js') : path.join(root, 'minecraft-agent-mcp', 'dist', 'mcp-server.js')
  fs.mkdirSync(path.dirname(server), { recursive: true })
  fs.writeFileSync(server, '// fake\n')
  fs.mkdirSync(path.join(base, 'bot'), { recursive: true })
  fs.writeFileSync(path.join(base, 'bot', 'mcp-profiles.json'), JSON.stringify(profiles ?? {
    varsayilan: 'yerel',
    argumanlar: [oss ? 'mcp/dist/mcp-server.js' : 'minecraft-agent-mcp/dist/mcp-server.js', '--fast'],
    profiller: {
      yerel: { MINECRAFT_HOST: '127.0.0.1', AGENT_DB: 'bot/veri/a.sqlite', EVENT_PUSH_URL: 'http://127.0.0.1:47811/event' },
      gercek: { MINECRAFT_HOST: 'example.invalid' },
    },
  }))
  return { root, server }
}

const CONFIG = {
  botName: 'Mate',
  language: 'en',
  memory: { notesDir: 'notes', maxNoteBytes: 4096 },
  owner: { minecraftName: 'OwnerOne' },
  people: [{ minecraftName: 'FriendTwo', role: 'friend' }, { minecraftName: 'Guesty', role: 'guest' }, { minecraftName: 'bad name!' }],
  persona: { description: 'calm and curious' },
  eventApi: { port: 47999 },
}

test('mcp launch plan: plugin env, paths, friends, no supervisor push (private and open-source layouts)', () => {
  for (const oss of [false, true]) {
    const { root, server } = fakeInstall({ oss })
    const plan = mcpLaunchPlan({ root, config: CONFIG, env: { MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR: '50', UNRELATED: '1' }, execPath: 'node', noConnect: true })
    const e = plan.pluginEnv
    assert.equal(plan.profile, 'yerel')
    assert.ok(plan.args.includes(server), plan.args.join(' '))
    assert.equal(e.MCMATE_PLUGIN_MODE, '1')
    assert.equal(e.EVENT_PUSH_URL, '', 'no supervisor in plugin mode')
    assert.equal(e.MCP_TEXT_MIRROR, 'full', 'G17: plugin clients read only the text content')
    assert.equal(e.MCMATE_NOTES_DIR, path.join(root, 'notes'))
    assert.equal(e.MCMATE_NOTE_MAX_BYTES, '4096')
    assert.equal(e.AGENT_DB, path.join(oss ? path.join(root, 'packages') : root, 'bot', 'veri', 'a.sqlite'))
    assert.equal(e.FRIENDS, 'OwnerOne,FriendTwo')
    assert.equal(e.MCMATE_EVENT_HUB_URL, 'http://127.0.0.1:47999')
    assert.equal(e.MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR, '50')
    assert.equal(e.MCMATE_MCP_NO_CONNECT, '1')
    // Görev 18: the MCP's own reflex supervisor (eat, retreat, water, lava/fire, defend, idle guard) stays on (default true).
    assert.equal(e.MCP_REFLEX_SUPERVISOR, undefined)
    assert.equal(e.UNRELATED, undefined)
    // Release fix 26 (B4d): the MCP child gets the mcp role's selection (tools/child-env.mjs), not the whole harness
    // environment (the earlier MCMATE_MCP_ENV_LEGACY=1 inheritance was removed in Görev 31).
    assert.equal(plan.env.UNRELATED, undefined, 'unrelated names are not inherited')
    assert.equal(plan.env.MCMATE_PLUGIN_MODE, '1', 'what the launcher sets is there')
    const legacy = mcpLaunchPlan({ root, config: CONFIG, env: { MCMATE_MCP_ENV_LEGACY: '1', UNRELATED: '1' }, execPath: 'node', noConnect: true })
    assert.equal(legacy.env.UNRELATED, undefined, 'the removed switch restores nothing: the default applies')
  }
  assert.deepEqual(friendNames({ owner: { minecraftName: 'a_b' }, people: [{ minecraftName: 'A_B' }] }), ['A_B'])
})

test('mcp launch plan: real profile, unknown profile, not built, no profiles', () => {
  const { root } = fakeInstall()
  const code = (fn) => { try { fn(); return 'none' } catch (e) { assert.ok(e instanceof McpLaunchError); return e.code } }
  assert.equal(code(() => mcpLaunchPlan({ root, profile: 'gercek' })), 'mcp.realProfile')
  assert.equal(code(() => mcpLaunchPlan({ root, profile: 'nope' })), 'mcp.unknownProfile')
  assert.equal(code(() => mcpLaunchPlan({ root: tmp() })), 'mcp.notBuilt')
  fs.rmSync(path.join(root, 'bot', 'mcp-profiles.json'))
  assert.equal(code(() => mcpLaunchPlan({ root })), 'mcp.noProfiles')
  const r2 = fakeInstall({ profiles: { varsayilan: 'gercek', profiller: { gercek: {} } } })
  assert.equal(code(() => mcpLaunchPlan({ root: r2.root })), 'mcp.realProfile', 'a real default is refused too')
})

test('mcp CLI: --dry-run masks personal values and writes nothing else; real profile exits 1', async () => {
  const { root } = fakeInstall()
  const cfgFile = path.join(root, 'config.json')
  fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, ...CONFIG, people: [...CONFIG.people, { minecraftName: 'Zed', role: 'friend' }] }))
  const r = await run(['--root', root, '--config', cfgFile, 'mcp', '--dry-run', '--no-connect'], { env: { MCMATE_LANG: 'en', SOME_TOKEN: 'shh' } })
  assert.equal(r.code, 0, r.err)
  const view = JSON.parse(r.out)
  assert.equal(view.env.FRIENDS, '<3 names>')
  assert.equal(view.env.MCMATE_PERSONA, '<set>')
  assert.doesNotMatch(r.out, /OwnerOne|FriendTwo|calm and curious|shh/)
  assert.equal(planView({ command: 'n', args: [], cwd: '.', profile: 'p', pluginEnv: { X_API_KEY: 'k', A_KEY_FILE: '/f' } }).env.X_API_KEY, '<hidden>')
  const real = await run(['--root', root, '--config', cfgFile, 'mcp', '--profile', 'gercek'])
  assert.equal(real.code, 1)
  assert.match(real.err, /refuses/)
  assert.equal(real.out, '', 'stdout stays clean (it is the MCP stream)')
})

test('plugin CLI: build + validate to a temp folder, usage errors', async () => {
  const out = tmp()
  const b = await run(['--root', ROOT, 'plugin', 'build', '--out', out, '--harness', 'claude,cursor'])
  assert.equal(b.code, 0, b.err)
  assert.deepEqual(fs.readdirSync(out).sort(), ['claude', 'cursor'])
  const v = await run(['--root', ROOT, 'plugin', 'validate', '--out', out, '--harness', 'claude,cursor'])
  assert.equal(v.code, 0, v.out)
  assert.match(v.out, /claude: OK/)
  const missing = await run(['--root', ROOT, 'plugin', 'validate', '--out', out, '--harness', 'codex'])
  assert.equal(missing.code, 1)
  assert.equal((await run(['plugin', 'build', '--harness', 'vim'])).code, 2)
  assert.equal((await run(['plugin', 'build', '--launcher', 'brew'])).code, 2)
  assert.equal((await run(['plugin'])).code, 2)
  assert.equal((await run(['plugin', 'service'])).code, 2)
})

test('locales: keys the plugin commands build at run time exist in en and tr', () => {
  for (const lang of ['en', 'tr']) {
    const loc = JSON.parse(read(ROOT, 'locales', `${lang}.json`))
    for (const k of ['started', 'running', 'supervisor', 'failed', 'voiceMissing', 'nothing', 'statusRunning', 'statusStopped']) assert.ok(loc[`plugin.service.${k}`], `${lang} plugin.service.${k}`)
    for (const k of ['notBuilt', 'noProfiles', 'unknownProfile', 'realProfile']) assert.ok(loc[`mcp.${k}`], `${lang} mcp.${k}`)
    for (const k of ['actionRequired', 'unknownHarness', 'unknownLauncher', 'serviceAction', 'built', 'validateOk', 'validateFail', 'schemaFetched', 'schemaFailed']) assert.ok(loc[`plugin.${k}`], `${lang} plugin.${k}`)
  }
})

// ---------------------------------------------------------------- event hub

function req(port, { method = 'GET', pathName = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      let s = ''
      res.on('data', (c) => { s += c })
      res.on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }))
    })
    r.on('error', reject)
    if (body !== undefined) r.end(JSON.stringify(body)); else r.end()
  })
}

const PEOPLE = [
  { minecraftName: 'FriendTwo', role: 'friend', discordId: '123456789', identities: { telegram: '42' } },
  { minecraftName: 'Guesty', role: 'guest', discordId: '999999999' },
]

test('event hub: sender verification (discord id, chat identity, guests)', () => {
  assert.deepEqual(verifySender({ source: 'discord_voice', discordId: '123456789' }, PEOPLE), { user: 'FriendTwo', verifiedFriend: true, role: 'friend' })
  assert.equal(verifySender({ source: 'discord_text', discordId: '999999999', displayName: 'G' }, PEOPLE).verifiedFriend, false, 'guest role')
  assert.equal(verifySender({ source: 'discord_text', discordId: 'abc', displayName: 'FriendTwo' }, PEOPLE).verifiedFriend, false, 'a display name is not proof')
  assert.deepEqual(verifySender({ source: 'chat', channel: 'telegram', userRef: 'telegram:42' }, PEOPLE), { user: 'FriendTwo', verifiedFriend: true, role: 'friend' })
  assert.equal(verifySender({ source: 'chat', channel: 'discord', userRef: 'telegram:42' }, PEOPLE).verifiedFriend, false, 'channel must match')
})

test('event hub: key required, loopback host only, events and long poll', async () => {
  const hub = createEventHub({ port: 0, key: 'k'.repeat(32), people: PEOPLE })
  const { port } = await hub.listen()
  try {
    const h = await req(port)
    assert.equal(h.status, 200)
    assert.equal(h.body.service, SERVICE_NAME)
    assert.equal((await req(port, { pathName: '/events' })).status, 401)
    assert.equal((await req(port, { pathName: '/events', headers: { [KEY_HEADER]: 'wrong' } })).status, 401)
    assert.equal((await req(port, { headers: { host: `evil.example:${port}` } })).status, 403, 'DNS rebinding guard')
    assert.equal((await req(port, { headers: { origin: 'http://evil.example' } })).status, 403)
    const key = { [KEY_HEADER]: hub.key, 'content-type': 'application/json' }
    assert.equal((await req(port, { method: 'POST', pathName: '/event', headers: key, body: { source: 'nope', text: 'x' } })).status, 400, 'unknown source refused')
    // Game events are forwarded by the MCP (keyed); unknown roles are dropped, kind/priority kept.
    assert.equal((await req(port, { method: 'POST', pathName: '/event', headers: key, body: { source: 'game', kind: 'low_health', priority: 'now', role: 'root', text: 'x' } })).status, 202)
    assert.equal((await req(port, { method: 'POST', pathName: '/event', headers: { [KEY_HEADER]: hub.key }, body: { source: 'chat', text: 'x' } })).status, 415)
    // Long poll: waits, then wakes on a new event.
    const waiting = req(port, { pathName: '/events?after=1&waitMs=5000', headers: { [KEY_HEADER]: hub.key } })
    await new Promise((r) => setTimeout(r, 50))
    const posted = await req(port, { method: 'POST', pathName: '/event', headers: key, body: { source: 'discord_voice', discordId: '123456789', text: 'come here' } })
    assert.equal(posted.status, 202)
    const got = await waiting
    assert.equal(got.body.events.length, 1)
    assert.deepEqual({ user: got.body.events[0].user, verifiedFriend: got.body.events[0].verifiedFriend, text: got.body.events[0].text }, { user: 'FriendTwo', verifiedFriend: true, text: 'come here' })
    const empty = await req(port, { pathName: `/events?after=${got.body.last}&waitMs=0`, headers: { [KEY_HEADER]: hub.key } })
    assert.deepEqual(empty.body.events, [])
    // G17: the forwarding MCP's origin tag is kept on game/system events (it skips its own events), refused when malformed.
    await req(port, { method: 'POST', pathName: '/event', headers: key, body: { source: 'system', kind: 'stopped', text: 'stop notice', origin: 'mcp-abc123' } })
    await req(port, { method: 'POST', pathName: '/event', headers: key, body: { source: 'system', text: 'bad origin', origin: 'x y' } })
    const tagged = await req(port, { pathName: `/events?after=${got.body.last}&waitMs=0`, headers: { [KEY_HEADER]: hub.key } })
    assert.deepEqual(tagged.body.events.map((e) => e.origin), ['mcp-abc123', undefined])
  } finally {
    await hub.close()
  }
})

// ---------------------------------------------------------------- plugin service (fake processes)

test('plugin service: start spawns the hub detached and records it; a supervisor on the port wins; status', async () => {
  const { root } = fakeInstall()
  const plan = servicePlan({ root, config: { eventApi: { port: 47998 } }, execPath: 'node' })
  assert.equal(plan.port, 47998)
  assert.equal(plan.voice, null)
  assert.deepEqual(servicePlan({ root, config: null, voice: true, exists: () => false }).voice, { missing: true })

  const spawned = []
  let healthy = false
  const io = {
    execPath: process.execPath,
    now: () => new Date('2026-12-16T10:00:00.000Z'),
    pollMs: 5,
    waitMs: 500,
    spawn: (command, args, opts) => { spawned.push({ command, args, opts }); healthy = true; return { pid: 4242, unref() {} } },
    fetch: async (url) => {
      if (!healthy) throw new Error('refused')
      assert.match(url, /^http:\/\/127\.0\.0\.1:47998\//)
      return { ok: true, json: async () => ({ ok: true, service: SERVICE_NAME, pid: 4242, events: 0 }) }
    },
    procs: { isAlive: (pid) => pid === 4242, processInfo: () => ({ name: path.basename(process.execPath) }), sameImage: () => true, listProcesses: async () => null, killTree: async () => true },
  }
  const r = await serviceStart({ root, config: { eventApi: { port: 47998 } }, io })
  assert.equal(r.status, 'started')
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].opts.detached, true)
  assert.ok(spawned[0].args.includes('--key-file'))
  assert.equal(readProcesses(root)[HUB_RECORD].pid, 4242)
  // Second start: already running (health reports our pid), nothing spawned.
  assert.equal((await serviceStart({ root, config: { eventApi: { port: 47998 } }, io })).status, 'running')
  assert.equal(spawned.length, 1)
  const st = await serviceStatus({ root, config: { eventApi: { port: 47998 } }, io })
  assert.equal(st.hub.pid, 4242)
  assert.equal(st.supervisor, false)

  const root2 = fakeInstall().root
  const sup = await serviceStart({ root: root2, config: null, io: { ...io, fetch: async () => ({ ok: true, json: async () => ({ ok: true, service: 'supervisor', pid: 1 }) }) } })
  assert.equal(sup.status, 'supervisor')
})

test('plugin service CLI: --quiet start never fails the harness hook', async () => {
  const { root } = fakeInstall()
  const r = await run(['--root', root, 'plugin', 'service', 'start', '--quiet'], {
    procs: { isAlive: () => false, processInfo: () => null, sameImage: () => false, listProcesses: async () => [], killTree: async () => true },
    fetch: async () => { throw new Error('refused') },
    spawn: () => { throw new Error('spawn failed') },
  })
  assert.equal(r.code, 0)
  assert.match(r.err, /spawn failed/)
})
