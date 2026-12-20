// Görev 40: Codex 9th review (E01-E05), red first, then green.
//   E01 a key typed or pasted into a variable-NAME field (wizard, line UI, --answers) is never taken as a name, never
//       shown, never written to config.json or as a name in .env
//   E02 a recorded owner permission counts as --real only for the exact host + port it was given for
//   E03 a failed download leaves no .part file and never crashes the process (EISDIR)
//   E04 the first-run question is asked only when stdin AND stdout are terminals and CI is not set
//   E05 Ctrl+C after the settings were saved: exit 130, one line that says what was skipped
// Synthetic values only (no real key); no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PassThrough, Writable } from 'node:stream'
import { main } from '../cli.mjs'
import { buildConfig } from '../mcmate/setup.mjs'
import { looksLikeKey } from '../mcmate/key-check.mjs'
import { createUi, loadClack } from '../mcmate/ui.mjs'
import { downloadFile } from '../mcmate/download.mjs'
import { permissionImpliesReal } from '../cli-commands.mjs'
import { runDoctor } from '../mcmate/doctor.mjs'
import { CTRL_C, ENTER, fakeProviderFetch, scriptedUi } from './wizard-ui.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }
const HERE = path.dirname(fileURLToPath(import.meta.url))
const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g40-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const read = (root, f) => { try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null } }

// Synthetic look-alikes (Codex's examples): a Google-shaped value that is ALSO a valid variable name, and an
// Anthropic-shaped one with dashes.
const GKEY = `AIza${'A3b9'.repeat(9)}`
const AKEY = 'sk-ant-api03-SYNTHsynthSYNTH0123456789synthSYNTHabcdQRST'
const KEY = 'sk-ant-api03-EXAMPLEexampleEXAMPLE0123456789abcdefWXYZ'

async function setup(replies, { root = tmp(), env = {}, extra = {} } = {}) {
  const ui = scriptedUi(replies)
  const out = []
  const code = await main(['--root', root, 'setup'], {
    out: (s) => out.push(s), err: (s) => out.push(s), env: { MCMATE_ROOT: root, ...env }, delegates: null, interactive: true, ui,
    fetch: fakeProviderFetch({ keys: [KEY] }), knowledgeRun: async () => ({ code: 0 }), invocation: 'mcmate', portCheck: async () => true,
    now: () => new Date('2026-12-20T10:00:00.000Z'), ...extra,
  })
  return { code, out: out.join('\n'), all: [out.join('\n'), ui.shown()].join('\n'), ui, root, replies }
}

/** No key now, advanced settings: the first reply after "advanced? yes" is the provider's variable-name field. */
const ADV_PATH = (nameReplies) => [
  ENTER, ENTER, ENTER, // language, Anthropic, no key now
  ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, // models, monthly, server
  ENTER, ENTER, ENTER, // owner (skip), friends, idle
  ENTER, true, // Discord no, advanced YES
  ...nameReplies,
  ENTER, ENTER, ENTER, // hourly calls, USD per hour, USD per day
  ENTER, // another provider for the advisor? no
  ENTER, // save
]

function noLeak(r, value) {
  assert.ok(!r.all.includes(value), 'not in what the user sees')
  assert.ok(!r.all.includes(value.slice(4, 24)), 'not even a part of it')
  const cfg = read(r.root, 'config.json')
  if (cfg) assert.ok(!cfg.includes(value.slice(4, 24)), 'not in config.json')
  const env = read(r.root, '.env') ?? ''
  for (const line of env.split(/\r?\n/)) {
    const name = line.split('=')[0]
    assert.ok(!name.includes(value.slice(4, 24)), `not as a NAME in .env: ${name.slice(0, 8)}…`)
  }
}

// ---------------------------------------------------------------- E01

test('E01 wizard: a Google-shaped key typed into the name field (it is also a valid name) is caught; "save as key" puts it only in .env as the value', async () => {
  const r = await setup(ADV_PATH([GKEY, true]))
  assert.equal(r.code, 0, r.all)
  assert.equal(r.replies.length, 0, 'every reply used')
  assert.ok(r.ui.log.some((l) => l.kind === 'confirm' && /looks like a key/.test(l.message)), 'the recovery question is asked')
  assert.equal(JSON.parse(read(r.root, 'config.json')).providers.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY')
  assert.match(read(r.root, '.env'), new RegExp(`^ANTHROPIC_API_KEY=${GKEY}$`, 'm'))
  noLeak(r, GKEY)
})

test('E01 wizard: "no, not a key" keeps asking; Enter then keeps the default name and the value is nowhere', async () => {
  const r = await setup(ADV_PATH([GKEY, false, ENTER]))
  assert.equal(r.code, 0, r.all)
  assert.equal(r.replies.length, 0)
  assert.equal(JSON.parse(read(r.root, 'config.json')).providers.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY')
  assert.ok(!(read(r.root, '.env') ?? '').includes(GKEY))
  noLeak(r, GKEY)
})

test('E01 wizard: a name that is not valid is explained without repeating it', async () => {
  const r = await setup(ADV_PATH(['bad name!', ENTER]))
  assert.equal(r.code, 0, r.all)
  assert.ok(!r.ui.log.filter((l) => l.kind === 'warn').some((l) => l.message.includes('bad name!')), 'the typed value is not repeated in the warning')
  const r2 = await setup(ADV_PATH(['mcmate-agent', ENTER]))
  assert.ok(!r2.ui.log.filter((l) => l.kind === 'warn').some((l) => l.message.includes('mcmate-agent')))
})

function fakeTerminal() {
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = () => input
  let screen = ''
  const output = new Writable({ write(c, e, cb) { screen += c.toString(); cb() } })
  output.isTTY = true
  output.columns = 100
  output.rows = 30
  return { input, output, screen: () => screen }
}

test('E01 line UI (no @clack/prompts): a key pasted into a name field is masked from the first character', async () => {
  for (const value of [AKEY, GKEY]) {
    const term = fakeTerminal()
    const ui = await createUi({ input: term.input, output: term.output, env: {}, kind: 'line' })
    const p = ui.text({ message: 'Name of the variable', defaultValue: 'ANTHROPIC_API_KEY', maskIf: looksLikeKey })
    term.input.write(value.slice(0, 3)) // typed
    term.input.write(`${value.slice(3)}\r`) // pasted rest
    assert.equal(await p, value)
    ui.close()
    const screen = term.screen()
    assert.ok(!screen.includes(value.slice(0, 3)) && !screen.includes(value.slice(10, 30)), `no part of the value is echoed: ${JSON.stringify(screen.slice(-80))}`)
  }
  // A real name is still accepted (and shown once accepted).
  const term = fakeTerminal()
  const ui = await createUi({ input: term.input, output: term.output, env: {}, kind: 'line' })
  const p = ui.text({ message: 'Name', defaultValue: 'ANTHROPIC_API_KEY', maskIf: looksLikeKey })
  term.input.write('MY_KEY_2\r')
  assert.equal(await p, 'MY_KEY_2')
  ui.close()
})

test('E01 clack name field: a key typed one character at a time is masked before it is complete', async (t) => {
  if (!(await loadClack())) { t.skip('@clack/prompts is not installed in this tree'); return }
  const term = fakeTerminal()
  const ui = await createUi({ input: term.input, output: term.output, env: { NO_COLOR: '1' } })
  const p = ui.text({ message: 'Name of the variable', defaultValue: 'ANTHROPIC_API_KEY', maskIf: looksLikeKey })
  await new Promise((r) => setTimeout(r, 20))
  for (const ch of GKEY) { term.input.write(ch); await new Promise((r) => setTimeout(r, 1)) }
  term.input.write('\r')
  assert.equal(await p, GKEY)
  ui.close()
  assert.ok(!term.screen().includes('AIzaA'), 'the key is masked from its known prefix on')
})

test('E01 --answers: a key in apiKeyEnv / tokenEnv / passwordEnv is refused with a clear error that does not print it', async () => {
  const cases = [
    { providers: [{ preset: 'anthropic', apiKeyEnv: GKEY }] },
    { providers: [{ preset: 'anthropic', apiKeyEnv: AKEY }] },
    { providers: ['anthropic'], discord: { tokenEnv: GKEY } },
    { providers: ['anthropic'], server: { host: '127.0.0.1', loginPlugin: { passwordEnv: GKEY } } },
  ]
  for (const extra of cases) {
    const value = JSON.stringify(extra).includes(GKEY) ? GKEY : AKEY
    const root = tmp()
    const file = path.join(root, 'answers.json')
    fs.writeFileSync(file, JSON.stringify({ language: 'en', roles: { player: { model: 'auto' } }, ...extra }))
    const out = []
    const code = await main(['--root', root, 'setup', '--answers', file, '--skip-knowledge'], { out: (s) => out.push(s), err: (s) => out.push(s), env: { MCMATE_ROOT: root }, delegates: null, interactive: false, invocation: 'mcmate' })
    const text = out.join('\n')
    assert.equal(code, 2, text)
    assert.match(text, /looks like a key/i, text)
    assert.ok(!text.includes(value) && !text.includes(value.slice(4, 24)), `the value is not printed: ${text}`)
    assert.equal(read(root, 'config.json'), null, 'nothing written')
  }
  // Other bad names: the error does not repeat the value either.
  assert.throws(() => buildConfig({ providers: [{ preset: 'anthropic', apiKeyEnv: 'bad name!' }] }), (e) => e.code === 'envName' && !e.message.includes('bad name!'))
})

test('E01 looksLikeKey: provider key shapes yes; real variable names no', () => {
  const keys = [
    GKEY, AKEY, 'AIzaSyD-abcdefghijklmnopqrstuvwxyz0123',
    `sk-or-v1-${'0123456789abcdef'.repeat(4)}`, // OpenRouter
    `gsk_${'AbCdEfGh12'.repeat(5)}xy`, // Groq
    'sk-proj-abcdefghijklmnopqrstuvwxyz0123', 'sk-abcdefghijklmnopqrstuvwxyz012345', // OpenAI
    'MTA4ODQ0NzE5MDY5NzY4NzQ4OA.GmXyZa.ExampleExampleExample1234', // Discord bot token
    'xai-abcdefghijklmnopqrstuvwxyz0123',
  ]
  for (const k of keys) assert.equal(looksLikeKey(k), true, k.slice(0, 8))
  const names = ['ANTHROPIC_API_KEY', 'MY_KEY_2', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'DISCORD_TOKEN', 'MCMATE_LOGIN_PASSWORD', 'MY_VERY_LONG_PROVIDER_API_KEY_NAME_2', 'My_Provider_Key_Number_2_For_Bot', 'sk_key', 'OPENAI_API_KEY_2']
  for (const n of names) assert.equal(looksLikeKey(n), false, n)
})

// ---------------------------------------------------------------- E02

test('E02 owner permission implies --real only for the recorded host AND port', () => {
  const srv = (port, perm) => ({ server: { host: 'b.example', ...(port ? { port } : {}), ownerPermission: perm } })
  assert.equal(permissionImpliesReal(srv(25571, { confirmed: true, host: 'b.example', port: 25571 })), true)
  assert.equal(permissionImpliesReal(srv(undefined, { confirmed: true, host: 'B.example', port: 25565 })), true, 'default port')
  assert.equal(permissionImpliesReal(srv(25572, { confirmed: true, host: 'b.example', port: 25571 })), false, 'another port')
  assert.equal(permissionImpliesReal(srv(25571, { confirmed: true, host: 'b.example' })), false, 'no port recorded')
  assert.equal(permissionImpliesReal(srv(25571, { confirmed: true })), false, 'no target recorded')
  assert.equal(permissionImpliesReal(srv(25571, { confirmed: true, host: 'a.example', port: 25571 })), false, 'another host')
})

test('E02 answers: true binds to the current host + port; a permission for another server is a clear error, never moved', () => {
  const base = { providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } } }
  const now = () => new Date('2026-12-20T10:00:00.000Z')
  const t = buildConfig({ ...base, server: { host: 'b.example', port: 25572, ownerPermission: true } }, { now })
  assert.deepEqual(t.config.server.ownerPermission, { confirmed: true, confirmedAt: '2026-12-20T10:00:00.000Z', host: 'b.example', port: 25572 })
  const d = buildConfig({ ...base, server: { host: 'b.example', ownerPermission: { confirmed: true } } }, { now })
  assert.equal(d.config.server.ownerPermission.port, 25565)
  assert.equal(d.config.server.ownerPermission.host, 'b.example')
  assert.throws(() => buildConfig({ ...base, server: { host: 'b.example', ownerPermission: { confirmed: true, host: 'a.example' } } }), (e) => e.code === 'permissionTarget')
  assert.throws(() => buildConfig({ ...base, server: { host: 'b.example', port: 25572, ownerPermission: { confirmed: true, host: 'b.example', port: 25571 } } }), (e) => e.code === 'permissionTarget')
})

function ossRoot(cfg) {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages', 'mcp'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages', 'bot'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'bot', 'mcp-profiles.json'), JSON.stringify({
    varsayilan: 'yerel', argumanlar: [],
    profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_USERNAME: 'McmateBot', SERVER_PROFILE: 'local' } },
  }))
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...cfg }))
  return { root, configFile }
}

test('E02 doctor: a permission without a target, or for another port, says "confirm again: mcmate setup or --real"', async () => {
  const server = { host: 'play.example.invalid', port: 25572, auth: 'offline', username: 'BlueBot', profile: 'public_strict' }
  for (const perm of [{ confirmed: true, confirmedAt: 'x', host: 'play.example.invalid' }, { confirmed: true, confirmedAt: 'x' }, { confirmed: true, confirmedAt: 'x', host: 'play.example.invalid', port: 25571 }]) {
    const rep = await runDoctor({ ...ossRoot({ server: { ...server, ownerPermission: perm } }), env: {}, quick: true, portCheck: async () => true })
    const line = rep.checks.find((c) => c.id === 'connection' || c.id === 'permission')
    assert.equal(line?.level, 'fail', JSON.stringify(line))
    assert.equal(line.key, perm.port ? 'doctor.permission.otherServer' : 'doctor.permission.reconfirm', JSON.stringify(perm))
  }
  const ok = await runDoctor({ ...ossRoot({ server: { ...server, ownerPermission: { confirmed: true, confirmedAt: 'x', host: 'play.example.invalid', port: 25572 } } }), env: {}, quick: true, portCheck: async () => true, real: true })
  assert.equal(ok.checks.find((c) => c.id === 'connection')?.level, 'ok')
  // Explicit --real for another port: refused too.
  const other = await runDoctor({ ...ossRoot({ server: { ...server, ownerPermission: { confirmed: true, confirmedAt: 'x', host: 'play.example.invalid', port: 25571 } } }), env: {}, quick: true, portCheck: async () => true, real: true })
  assert.equal(other.checks.find((c) => c.id === 'connection')?.level, 'fail')
})

// ---------------------------------------------------------------- E03

function brokenBody() {
  return new ReadableStream({ pull(c) { c.error(new Error('reset')) } })
}

test('E03 download: an error before the first byte leaves no .part file', async () => {
  const dir = tmp()
  const dest = path.join(dir, 'model.onnx')
  const fetchImpl = async () => new Response(brokenBody(), { status: 200, headers: { 'content-length': '100' } })
  await assert.rejects(downloadFile({ url: 'https://x.example/m', dest, fetchImpl }), (e) => e.name === 'DownloadError')
  await new Promise((r) => setTimeout(r, 150))
  assert.deepEqual(fs.readdirSync(dir), [], 'no .part file left')
})

test('E03 download: a .part path that is a folder gives a DownloadError, the process does not crash', () => {
  const dir = tmp()
  const script = path.join(dir, 'run.mjs')
  fs.writeFileSync(script, `
import fs from 'node:fs'
import path from 'node:path'
const { downloadFile } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'mcmate', 'download.mjs')).href)})
const dest = path.join(${JSON.stringify(dir)}, 'model.onnx')
fs.mkdirSync(dest + '.part')
const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); c.close() } })
try {
  await downloadFile({ url: 'https://x.example/m', dest, fetchImpl: async () => new Response(body, { status: 200 }) })
  console.log('RESOLVED')
} catch (e) { console.log('CAUGHT ' + e.name) }
await new Promise((r) => setTimeout(r, 100))
console.log('ALIVE')
`)
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /CAUGHT DownloadError/)
  assert.match(r.stdout, /ALIVE/)
})

// ---------------------------------------------------------------- E04

async function bare(argv, { stdinTTY, stdoutTTY, env }) {
  const root = tmp()
  const ui = scriptedUi([], { strict: true })
  const out = []
  const code = await main(['--root', root, ...argv], {
    out: (s) => out.push(s), err: (s) => out.push(s), env: { MCMATE_ROOT: root, ...env }, delegates: null, ui,
    stdin: { isTTY: stdinTTY }, stdoutStream: { isTTY: stdoutTTY }, invocation: 'mcmate',
  })
  return { code, out: out.join('\n'), asked: ui.log.some((l) => l.kind === 'confirm') }
}

test('E04 first run: no question in CI or when stdout is not a terminal (bare call and start)', async () => {
  for (const io of [{ stdinTTY: true, stdoutTTY: false, env: { CI: 'true' } }, { stdinTTY: true, stdoutTTY: true, env: { CI: 'true' } }, { stdinTTY: true, stdoutTTY: false, env: {} }]) {
    const b = await bare([], io)
    assert.equal(b.asked, false, `bare: ${JSON.stringify(io)}`)
    const s = await bare(['start'], io)
    assert.equal(s.asked, false, `start: ${JSON.stringify(io)}`)
    assert.equal(s.code, 1)
    assert.match(s.out, /mcmate setup/)
  }
})

test('E04 first run: a real terminal (stdin and stdout, no CI) still gets the question', async () => {
  const root = tmp()
  const ui = scriptedUi([false])
  const out = []
  const code = await main(['--root', root], { out: (s) => out.push(s), err: (s) => out.push(s), env: { MCMATE_ROOT: root }, delegates: null, ui, stdin: { isTTY: true }, stdoutStream: { isTTY: true }, invocation: 'mcmate' })
  assert.equal(code, 0, out.join('\n'))
  assert.ok(ui.log.some((l) => l.kind === 'confirm'))
})

// ---------------------------------------------------------------- E05

test('E05 Ctrl+C after saving (Microsoft browser question): exit 130, one line, settings kept', async () => {
  const replies = [
    ENTER, ENTER, KEY, ENTER, ENTER, ENTER, // English, Anthropic + key, models, monthly none
    'remote', 'play.example.net:25570', ENTER, ENTER, // address, detect, Microsoft
    ENTER, // sign in after saving? yes
    true, // allowed? yes
    'OwnerMc', 'Mate', ENTER, ENTER, // owner, bot name, friends no, idle on
    ENTER, ENTER, // Discord no, advanced no
    ENTER, // save
    CTRL_C, // open the browser?
  ]
  const r = await setup(replies, { extra: { msAuth: null, msLoginOptions: {} } })
  assert.equal(r.replies.length, 0, r.all)
  assert.equal(r.code, 130, r.all)
  assert.ok(read(r.root, 'config.json'), 'the settings stay saved')
  assert.match(r.out, /Settings saved; sign-in skipped\. Later: mcmate login --microsoft/)
  assert.doesNotMatch(r.all, /Error: cancelled/)
})
