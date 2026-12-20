// mcmate stop / status / doctor / logs / login --microsoft and the new setup steps (Task 14 item 3).
// Open-source layout is forced with `delegates: null`. No network except 127.0.0.1 test servers; no real Microsoft
// login (the auth flow is a fake); every child process is stopped in t.after.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { COMMANDS, main, supervisorArgs } from '../cli.mjs'
import { askAnswers, buildConfig } from '../mcmate/setup.mjs'
import { makeRecord, readProcesses, recordProcess, stopOwned, verifyOwned } from '../mcmate/runtime.mjs'
import { microsoftLogin, msCacheHash, msCacheStatus, redact, resolveMsPaths } from '../mcmate/ms-login.mjs'
import { tailLines, followFile, deleteOldLogs } from '../mcmate/logs.mjs'
import { createI18n } from '../i18n.mjs'
import { ENTER, scriptedUi } from './wizard-ui.mjs'
import PL from '../platform.mjs'
import { SUP_DIST, supBuilt } from './layout.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-ops-'))
const SECRET_A = 'example-provider-value-9001'
const SECRET_B = 'example-channel-value-9002'
const SECRET_C = 'example-login-value-9003'

/** Only loopback requests are allowed in these tests. */
const localFetch = (url, opts) => {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(String(url))) throw new Error(`network is not allowed in tests: ${url}`)
  return fetch(url, opts)
}

async function run(argv, { env, ...io } = {}) {
  const out = [], err = []
  const code = await main(argv, {
    env: { MCMATE_LANG: 'en', ...(env ?? {}) },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    delegates: null,
    fetch: localFetch,
    portCheck: async () => true,
    spawnSync: () => { throw new Error('spawnSync must not run here') },
    runCommand: () => { throw new Error('service manager must not run in tests') },
    now: () => new Date('2026-12-16T10:00:00.000Z'),
    ...io,
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

/** Fake supervisor HTTP API on a free loopback port. */
async function fakeSupervisor(health) {
  const calls = []
  const srv = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === '/health') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(health)) }
    if (req.method === 'POST' && req.url === '/shutdown') { res.writeHead(202); res.end('{}'); health.onShutdown?.(); return }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { port: srv.address().port, calls, close: () => new Promise((r) => srv.close(r)) }
}

async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const p = s.address().port
  await new Promise((r) => s.close(r))
  return p
}

/** Fake process table: { pid: { name, cmd, alive } }. */
function fakeProcs(table, { listThrows = false } = {}) {
  const killed = []
  return {
    killed,
    isAlive: (pid) => Boolean(table[pid]?.alive),
    processInfo: (pid) => (table[pid]?.alive ? { pid, name: table[pid].name } : null),
    sameImage: (a, e) => String(a).toLowerCase() === String(e).toLowerCase(),
    listProcesses: async () => { if (listThrows) throw new Error('no listing'); return Object.entries(table).filter(([, p]) => p.alive).map(([pid, p]) => ({ pid: Number(pid), cmd: p.cmd })) },
    killTree: async (pid) => { killed.push(pid); if (table[pid]) table[pid].alive = false; return true },
  }
}

function writeConfig(root, cfg) {
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg, null, 2))
}

// ---------------------------------------------------------------- parse / help

test('help and parsing: stop, status, doctor, logs, login --microsoft', async () => {
  for (const c of ['stop', 'status', 'doctor', 'logs', 'login', 'start']) {
    const r = await run(['help', c])
    assert.equal(r.code, 0, c)
    assert.doesNotMatch(r.out, /flag\.|help\./, `${c}: untranslated key`)
  }
  assert.match((await run(['help', 'logs'])).out, /--lines N[\s\S]*--follow[\s\S]*--file NAME/)
  assert.match((await run(['help', 'login'])).out, /--microsoft/)
  assert.match((await run(['--lang', 'tr', 'help', 'doctor'])).out, /--json\s+makinece okunur/)
  const f = await run(['logs', '--follw'])
  assert.equal(f.code, 2)
  assert.match(f.err, /Did you mean '--follow'\?/)
  assert.equal((await run(['logs', '--days', '3'])).code, 2)
  assert.equal((await run(['logs', '--lines', 'x'])).code, 2)
  assert.equal((await run(['login', '--microsoft', '--provider', 'x'])).code, 2)
  assert.ok(COMMANDS.start.flags['--detach'] === null)
})

test('start flags map to the supervisor flags in the open-source layout', () => {
  const r = supervisorArgs(['--real', '--no-mcp', '--duration-min', '5', '--no-voice', '--detach', '--wait-sec', '9', '--force'])
  assert.deepEqual(r.args, ['--gercek', '--mcpsiz', '--sure-dk', '5'])
  assert.deepEqual(r.ignored, ['--no-voice'])
})

// ---------------------------------------------------------------- stop: identity check

test('stop: only a recorded process that passes the identity check is stopped', async () => {
  const root = tmp()
  const sup = await fakeSupervisor({ ok: true, state: 'idle', model: 'fake', pid: 4242 })
  try {
    writeConfig(root, { version: 1, eventApi: { port: sup.port } })
    const script = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
    const rec = (pid) => makeRecord({ pid, execPath: 'C:/node/node.exe', script, port: sup.port })
    const table = {
      4242: { name: 'node.exe', cmd: `"C:\\node\\node.exe" ${script}`, alive: true },
      5000: { name: 'chrome.exe', cmd: 'chrome.exe --type=renderer', alive: true }, // PID reused by another program
      6000: { name: 'node.exe', cmd: 'node some-other-tool.js', alive: true }, // same image, different command line
    }
    const procs = fakeProcs(table)
    // Shutdown request makes the fake supervisor "exit".
    sup.calls.length = 0
    const health = { ok: true, pid: 4242 }
    recordProcess(root, 'supervisor', rec(4242))
    recordProcess(root, 'other', rec(5000))
    recordProcess(root, 'tool', rec(6000))
    const origHealthPid = 4242
    // POST /shutdown -> mark dead
    const srvHealth = sup
    const fetchWithShutdown = async (url, opts) => {
      if (String(url).endsWith('/shutdown')) table[origHealthPid].alive = false
      return localFetch(url, opts)
    }
    const dry = await run(['--root', root, 'stop', '--dry-run'], { procs, fetch: fetchWithShutdown })
    assert.equal(dry.code, 0, dry.err)
    assert.match(dry.out, /supervisor \(pid 4242\): would be stopped/)
    assert.equal(Object.keys(readProcesses(root)).length, 3, 'dry run keeps the records')

    const r = await run(['--root', root, 'stop'], { procs, fetch: fetchWithShutdown, stopGraceMs: 2000 })
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /supervisor \(pid 4242\): stopped cleanly/)
    assert.match(r.out, /other: pid 5000 now belongs to another program; not touched/)
    assert.match(r.out, /tool: pid 6000 now belongs to another program/)
    assert.ok(srvHealth.calls.includes('POST /shutdown'))
    assert.deepEqual(procs.killed, [], 'nothing was killed')
    assert.equal(table[5000].alive, true)
    assert.equal(table[6000].alive, true)
    assert.deepEqual(readProcesses(root), {})
    void health
    assert.match((await run(['--root', root, 'stop'], { procs })).out, /No process started by mcmate is recorded/)
  } finally {
    await sup.close()
  }
})

test('stop: a process that ignores /shutdown is killed only after the identity is re-checked', async () => {
  const root = tmp()
  const sup = await fakeSupervisor({ ok: true, pid: 777 })
  try {
    const script = path.join(root, 'x', 'index.js')
    const table = { 777: { name: 'node', cmd: `node ${script}`, alive: true } }
    const procs = fakeProcs(table)
    recordProcess(root, 'supervisor', makeRecord({ pid: 777, execPath: '/usr/bin/node', script, port: sup.port }))
    const res = await stopOwned({ root, procs, fetchImpl: localFetch, graceMs: 100, pollMs: 10 })
    assert.deepEqual(res.map((r) => r.result), ['killed'])
    assert.deepEqual(procs.killed, [777])
  } finally {
    await sup.close()
  }
})

test('identity: unreadable command line needs /health to report the same PID', async () => {
  const rec = makeRecord({ pid: 31, execPath: 'node.exe', script: '/a/index.js' })
  const procs = fakeProcs({ 31: { name: 'node.exe', cmd: '', alive: true } }, { listThrows: true })
  assert.deepEqual(await verifyOwned(rec, procs, {}), { owned: false, reason: 'unverified' })
  assert.deepEqual(await verifyOwned(rec, procs, { healthPid: 99 }), { owned: false, reason: 'unverified' })
  assert.deepEqual(await verifyOwned(rec, procs, { healthPid: 31 }), { owned: true, reason: 'ok' })
  assert.equal((await verifyOwned({ ...rec, pid: 0 }, procs)).owned, false)
})

test('identity (G17 EK 3): Node 24 on Linux names the main thread "MainThread"; command line / health still prove ownership', async () => {
  const script = path.resolve(tmp(), 'packages', 'supervisor', 'dist', 'index.js')
  const rec = makeRecord({ pid: 41, execPath: '/opt/node/24/bin/node', script })
  const procs = fakeProcs({ 41: { name: 'MainThread', cmd: `/opt/node/24/bin/node ${script} --mcpsiz`, alive: true } })
  assert.deepEqual(await verifyOwned(rec, procs, {}), { owned: true, reason: 'ok' }, 'argv[0] basename = node')
  assert.deepEqual(await verifyOwned(rec, procs, { healthPid: 41 }), { owned: true, reason: 'ok' })
  const foreign = fakeProcs({ 41: { name: 'MainThread', cmd: '/usr/bin/python3 other.py', alive: true } })
  assert.deepEqual(await verifyOwned(rec, foreign, {}), { owned: false, reason: 'image' })
  assert.deepEqual(await verifyOwned(rec, foreign, { healthPid: 41 }), { owned: true, reason: 'ok' }, 'our /health on the recorded port answered with this PID')
})

// ---------------------------------------------------------------- status

test('status: processes, supervisor health, provider per role, channels; no secrets', async () => {
  const root = tmp()
  const sup = await fakeSupervisor({ ok: true, state: 'idle', model: 'fake-model', pid: 1234, botAdi: 'Mate', queue: 0, sorunlar: [] })
  try {
    writeConfig(root, {
      version: 1, eventApi: { port: sup.port },
      providers: { anthropic: { kind: 'anthropic', adapter: 'claude-agent', apiKeyEnv: 'ANTHROPIC_API_KEY' } },
      roles: { player: { provider: 'anthropic', model: 'auto' }, advisor: { provider: 'fake', model: 'x' } },
      channels: { discord: { tokenEnv: 'DISCORD_TOKEN' } },
      server: { host: '127.0.0.1', auth: 'offline' },
    })
    fs.writeFileSync(path.join(root, '.env'), `ANTHROPIC_API_KEY=${SECRET_A}\nDISCORD_TOKEN=${SECRET_B}\n`)
    const script = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
    recordProcess(root, 'supervisor', makeRecord({ pid: 1234, execPath: 'node.exe', script, port: sup.port }))
    const procs = fakeProcs({ 1234: { name: 'node.exe', cmd: `node ${script}`, alive: true } })
    const r = await run(['--root', root, 'status'], { procs })
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /supervisor\s+running \(pid 1234/)
    assert.match(r.out, /up, healthy yes, state idle, model fake-model, bot Mate/)
    assert.match(r.out, /player\s+anthropic \(anthropic, claude-agent\), model auto/)
    assert.match(r.out, /advisor\s+fake \(fake, -\), model x/)
    assert.match(r.out, /discord\s+on \(token variable DISCORD_TOKEN\)/)
    const j = await run(['--root', root, 'status', '--json'], { procs })
    const s = JSON.parse(j.out)
    assert.equal(s.supervisor.up, true)
    assert.equal(s.processes[0].running, true)
    assert.deepEqual(s.roles.map((x) => x.provider), ['anthropic', 'fake'])
    assert.doesNotMatch(r.out + j.out, new RegExp(`${SECRET_A}|${SECRET_B}`))
    // Supervisor down, recorded PID gone.
    await sup.close()
    const down = await run(['--root', root, 'status'], { procs: fakeProcs({}) })
    assert.match(down.out, /not answering/)
    assert.match(down.out, /not running \(recorded pid 1234\)/)
  } finally {
    await sup.close().catch(() => {})
  }
})

// ---------------------------------------------------------------- doctor

test('doctor --json: presence only, never secret values; failures set the exit code', async () => {
  const root = tmp()
  writeConfig(root, {
    version: 1,
    providers: {
      anthropic: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' },
      openrouter: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'MY_OPENROUTER_KEY' },
      'claude-subscription': { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } },
    },
    roles: { player: { provider: 'anthropic', model: 'auto' }, advisor: { provider: 'openrouter', model: 'auto' } },
    channels: { discord: { tokenEnv: 'DISCORD_TOKEN' } },
    server: { host: 'play.example.org', auth: 'microsoft', loginPlugin: { kind: 'authme', passwordEnv: 'MCMATE_LOGIN_PASSWORD' } },
  })
  fs.writeFileSync(path.join(root, '.env'), `ANTHROPIC_API_KEY=${SECRET_A}\nMY_OPENROUTER_KEY=\n`)
  const home = tmp()
  const busy = new Set([47812])
  const r = await run(['--root', root, 'doctor', '--json'], {
    env: { DISCORD_TOKEN: SECRET_B, MCMATE_LOGIN_PASSWORD: SECRET_C }, home, portCheck: async (p) => !busy.has(p), procs: fakeProcs({}),
  })
  assert.doesNotMatch(r.out + r.err, new RegExp(`${SECRET_A}|${SECRET_B}|${SECRET_C}`))
  const j = JSON.parse(r.out)
  const by = Object.fromEntries(j.checks.map((c) => [c.id, c]))
  assert.equal(by.node.level, 'ok')
  assert.equal(by['provider.anthropic'].level, 'ok')
  assert.equal(by['provider.anthropic'].env, 'ANTHROPIC_API_KEY')
  assert.equal(by['provider.openrouter'].level, 'fail', 'empty value counts as missing')
  assert.equal(by['provider.claude-subscription'].level, 'warn')
  assert.equal(by['channel.discord'].level, 'ok')
  assert.equal(by.loginPlugin.level, 'ok')
  assert.equal(by.microsoft.level, 'warn')
  assert.equal(by.permission.level, 'warn')
  assert.equal(by['port.47811'].level, 'ok')
  assert.equal(by['port.47812'].level, 'warn')
  assert.ok(by.patches)
  assert.equal(j.ok, false)
  assert.equal(r.code, 1)

  // Fix the missing key, add a subscription login file and an MS cache: no failures left (except --real permission).
  fs.writeFileSync(path.join(root, '.env'), `ANTHROPIC_API_KEY=${SECRET_A}\nMY_OPENROUTER_KEY=${SECRET_A}\n`)
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}')
  fs.mkdirSync(path.join(root, 'data', 'ms-cache'), { recursive: true })
  fs.writeFileSync(path.join(root, 'data', 'ms-cache', `${msCacheHash('mcmate-bot')}_live-cache.json`), '{}')
  const ok = await run(['--root', root, 'doctor', '--quick'], { env: { DISCORD_TOKEN: 'x', MCMATE_LOGIN_PASSWORD: 'y' }, home, procs: fakeProcs({}) })
  assert.equal(ok.code, 0, ok.out)
  assert.match(ok.out, /\[OK  \] Microsoft login: token cache found/)
  assert.match(ok.out, /\[OK  \] Provider claude-subscription .*subscription login found/)
  assert.match(ok.out, /\[SKIP\] Vendor patches: skipped/)
  assert.match(ok.out, /\[WARN\] You have not confirmed yet that play\.example\.org allows bots/)
  const real = await run(['--root', root, 'doctor', '--quick', '--real'], { env: { DISCORD_TOKEN: 'x', MCMATE_LOGIN_PASSWORD: 'y' }, home, procs: fakeProcs({}) })
  assert.equal(real.code, 1)
  const tr = await run(['--root', root, '--lang', 'tr', 'doctor', '--quick'], { env: { DISCORD_TOKEN: 'x', MCMATE_LOGIN_PASSWORD: 'y' }, home, procs: fakeProcs({}) })
  assert.match(tr.out, /Hata yok/)
})

test('doctor: missing config and invalid JSON are failures', async () => {
  const root = tmp()
  const r = await run(['--root', root, 'doctor', '--quick'], { procs: fakeProcs({}) })
  assert.equal(r.code, 1)
  assert.match(r.out, /\[FAIL\] mcmate has no settings file yet/)
  fs.writeFileSync(path.join(root, 'config.json'), `{ "token": "${SECRET_A}"`)
  const bad = await run(['--root', root, 'doctor', '--json'], { procs: fakeProcs({}) })
  assert.doesNotMatch(bad.out, new RegExp(SECRET_A))
  assert.equal(JSON.parse(bad.out).checks.find((c) => c.id === 'config').level, 'fail')
})

// ---------------------------------------------------------------- logs

test('logs: tail of the newest file, --file filter, --follow until aborted, --delete', async () => {
  const root = tmp()
  const dir = path.join(root, '.runtime', 'logs')
  fs.mkdirSync(dir, { recursive: true })
  const old = path.join(dir, 'old.log')
  fs.writeFileSync(old, 'old-1\nold-2\n')
  // Ten days before the harness clock (run() fixes now at 2026-12-16), not the real one: the real clock passed it.
  const tenDays = (Date.parse('2026-12-16T10:00:00.000Z') - 10 * 86_400_000) / 1000
  fs.utimesSync(old, tenDays, tenDays)
  const file = path.join(dir, 'supervisor-2026-12-16.log')
  fs.writeFileSync(file, Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')

  const r = await run(['--root', root, 'logs', '--lines', '3'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.out.split('\n').slice(1), ['line 98', 'line 99', 'line 100'])
  assert.match((await run(['--root', root, 'logs', '--file', 'old'])).out, /old-1\nold-2$/)
  assert.equal((await run(['--root', root, 'logs', '--file', 'nothing'])).code, 1)
  assert.deepEqual(tailLines(file, 2), ['line 99', 'line 100'])

  const ac = new AbortController()
  const p = run(['--root', root, 'logs', '--lines', '0', '--follow'], { signal: ac.signal, pollMs: 20 })
  await new Promise((r2) => setTimeout(r2, 80))
  fs.appendFileSync(file, 'new A\nnew B\n')
  await new Promise((r2) => setTimeout(r2, 150))
  ac.abort()
  const f = await p
  assert.equal(f.code, 0)
  assert.match(f.out, /following[\s\S]*new A\nnew B/)

  const d = await run(['--root', root, 'logs', '--delete', '--days', '7'])
  assert.equal(d.code, 0, d.err)
  assert.match(d.out, /Deleted 1 log files older than 7 days/)
  assert.equal(fs.existsSync(old), false)
  assert.equal(fs.existsSync(file), true)
  assert.deepEqual(deleteOldLogs(tmp()), [])
  assert.equal((await run(['--root', tmp(), 'logs'])).code, 1)
})

test('followFile: reads appended text and restarts after truncation', async () => {
  const f = path.join(tmp(), 'a.log')
  fs.writeFileSync(f, 'x\n')
  const got = []
  const ac = new AbortController()
  const p = followFile(f, { onLine: (l) => got.push(l), signal: ac.signal, intervalMs: 15 })
  await new Promise((r) => setTimeout(r, 40))
  fs.appendFileSync(f, 'one\ntw')
  await new Promise((r) => setTimeout(r, 60))
  fs.appendFileSync(f, 'o\n')
  await new Promise((r) => setTimeout(r, 60))
  fs.writeFileSync(f, 'fresh\n')
  await new Promise((r) => setTimeout(r, 60))
  ac.abort()
  await p
  assert.deepEqual(got, ['one', 'two', 'fresh'])
})

// ---------------------------------------------------------------- setup: new steps

test('setup --answers: hourly budget, owner permission, login plugin, Microsoft cache folder', async () => {
  const root = tmp()
  const answers = {
    language: 'en',
    providers: [{ preset: 'anthropic', ['apiKey']: SECRET_A }],
    budget: { maxCallsPerHour: 120, maxUsdPerHour: 1.5 },
    server: {
      host: 'play.example.org', port: 25565, auth: 'microsoft',
      loginPlugin: { enabled: true, passwordEnv: 'MY_AUTHME_PASSWORD', ['password']: SECRET_C },
      ownerPermission: 'PLAY.example.org',
      microsoftLogin: { cacheDir: 'data/ms' },
    },
    owner: { minecraftName: 'Owner' },
  }
  const f = path.join(root, 'answers.json')
  fs.writeFileSync(f, JSON.stringify(answers))
  const r = await run(['--root', root, 'setup', '--answers', f])
  assert.equal(r.code, 0, r.err)
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.deepEqual(cfg.budgets, { player: { maxCallsPerHour: 120, maxUsdPerHour: 1.5 } })
  assert.deepEqual(cfg.server.loginPlugin, { kind: 'authme', passwordEnv: 'MY_AUTHME_PASSWORD' })
  assert.deepEqual(cfg.server.ownerPermission, { confirmed: true, confirmedAt: '2026-12-16T10:00:00.000Z', host: 'play.example.org', port: 25565 }) // Görev 40 (E02): bound to host + port
  assert.deepEqual(cfg.server.microsoftLogin, { method: 'device-code', cacheDir: 'data/ms' })
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8')
  assert.match(env, /^MY_AUTHME_PASSWORD=$/m, 'empty line to fill in; the password is never written')
  const all = fs.readFileSync(path.join(root, 'config.json'), 'utf8') + env + r.out + r.err
  assert.doesNotMatch(all, new RegExp(SECRET_C))
  assert.match(r.out, /mcmate login --microsoft/)
  assert.doesNotMatch(r.out, /no owner permission/)

  // Non-loopback host without confirmation: written, but reported. Wrong host typed: error.
  const { permissionMissing, config } = buildConfig({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, server: { host: 'mc.example.net' } })
  assert.equal(permissionMissing, true)
  assert.equal(config.server.ownerPermission, undefined)
  assert.throws(() => buildConfig({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, server: { host: 'mc.example.net', ownerPermission: 'other.host' } }), (e) => e.code === 'permissionHost')
  assert.throws(() => buildConfig({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, budget: { maxCallsPerHour: 0 } }), (e) => e.code === 'budgetCalls')
  assert.throws(() => buildConfig({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, budget: { maxUsdPerHour: -1 } }), (e) => e.code === 'budgetUsd')
  // G27: day / month limits from the answers file (Colab notebook).
  assert.deepEqual(buildConfig({ providers: ['anthropic'], budget: { monthlyUsd: 10, dailyUsd: '2.5' } }).config.budgets, { monthlyUsd: 10, dailyUsd: 2.5 })
  assert.deepEqual(buildConfig({ providers: ['anthropic'], budget: { maxUsdPerHour: 1, monthlyUsd: 10 } }).config.budgets, { player: { maxUsdPerHour: 1 }, monthlyUsd: 10 })
  assert.equal(buildConfig({ providers: ['anthropic'], budget: { monthlyUsd: '' } }).config.budgets, undefined)
  assert.throws(() => buildConfig({ providers: ['anthropic'], budget: { monthlyUsd: 0 } }), (e) => e.code === 'budgetPeriodUsd')
  assert.throws(() => buildConfig({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, server: { loginPlugin: { passwordEnv: 'bad name' } } }), (e) => e.code === 'envName')
  const r2root = tmp()
  const f2 = path.join(r2root, 'a.json')
  fs.writeFileSync(f2, JSON.stringify({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, server: { host: 'mc.example.net' } }))
  assert.match((await run(['--root', r2root, 'setup', '--answers', f2])).out, /no owner permission is recorded for mc\.example\.net/)

  // Schema (when built) accepts the new fields.
  const schemaFile = path.join(SUP_DIST, 'settings', 'schema.js')
  if (supBuilt('settings/schema.js')) {
    const { SettingsSchema } = await import(new URL(`file:///${schemaFile.replace(/\\/g, '/')}`).href)
    const p = SettingsSchema.safeParse(cfg)
    assert.ok(p.success, JSON.stringify(p.error?.issues))
  }
})

test('setup (interactive): login plugin env name, owner permission asked, Microsoft sign-in offered', async () => {
  // Görev 39: lists; the permission is a yes/no list; hourly limits and variable names are advanced settings.
  const replies = [
    ENTER, 'ollama', ENTER, // language, local model, Ollama address (default)
    'qwen3:8b', ENTER, // player model typed (Ollama not running: no list), advisor auto
    'remote', 'mc.example.net', ENTER, ENTER, // address, version detect, Microsoft (default for a remote server)
    false, // sign in right after saving? no
    true, // allowed to play? yes
    ENTER, 'Mate', ENTER, ENTER, // owner skipped, name in chat, no friends, idle play on
    ENTER, true, // Discord no, advanced yes
    true, ENTER, 'MY_PW', // password plugin? yes, password later, its variable name
    '200', '0.5', ENTER, ENTER, // calls/hour, USD/hour, no daily limit, no other provider
    ENTER, // save
  ]
  const ui = scriptedUi(replies)
  const a = await askAnswers({ ui, makeT: (l) => createI18n(l), initialLanguage: 'en', root: tmp(), fetchImpl: () => { throw new TypeError('offline') } })
  assert.equal(replies.length, 0)
  assert.deepEqual(a.budget, { maxCallsPerHour: 200, maxUsdPerHour: 0.5 })
  assert.equal(a.microsoftLoginNow, false)
  assert.deepEqual(a.server.loginPlugin, { enabled: true, passwordEnv: 'MY_PW' })
  assert.equal(a.server.ownerPermission, true)
  assert.match(ui.shown(), /Many servers ban bots/)
  assert.match(ui.shown(), /separate Microsoft account for the bot/)
  const { config } = buildConfig(a, { now: () => new Date('2026-12-16T10:00:00.000Z') })
  assert.equal(config.server.ownerPermission.confirmedAt, '2026-12-16T10:00:00.000Z')
})

// ---------------------------------------------------------------- Microsoft login (fake flow)

function fakeAuth({ failFirst = 'authorization_pending: expired', profile = 'BotName' } = {}) {
  const created = []
  let n = 0
  class Authflow {
    constructor(user, cache, options, codeCallback) {
      this.args = { user, cache, options }
      this.doTitleAuth = true
      this.cb = codeCallback
      created.push(this)
    }
    async getMinecraftJavaToken(opts) {
      n++
      this.cb({ verification_uri: 'https://microsoft.example/link', user_code: `CODE${n}`, expires_in: 900 })
      if (n === 1 && failFirst) throw new Error(`${failFirst} ${['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0', 'sig'].join('.')}`)
      fs.writeFileSync(path.join(this.args.cache, 'h_live-cache.json'), '{}')
      return { accessToken: 'fake-access-value', profile: profile ? { name: profile } : null, opts }
    }
  }
  return { auth: { Authflow, Titles: { MinecraftJava: 'java-title', MinecraftNintendoSwitch: 'switch-title' } }, created }
}

test('ms-login: device code once, retry on expiry, Java title verification off, cache + name written', async () => {
  const root = tmp()
  const { auth, created } = fakeAuth()
  const codes = [], retries = []
  const paths = resolveMsPaths({ root, config: null, env: {} })
  assert.equal(msCacheStatus(paths.cacheDir).present, false)
  const r = await microsoftLogin({ auth, cacheDir: paths.cacheDir, nameFile: paths.nameFile, onCode: (c) => codes.push(c), onRetry: (x) => retries.push(x), sleep: async () => {} })
  assert.equal(r.name, 'BotName')
  assert.deepEqual(codes.map((c) => c.userCode), ['CODE1', 'CODE2'])
  assert.match(codes[0].linkUri, /otc=CODE1/)
  assert.equal(created.length, 2)
  for (const f of created) {
    assert.equal(f.doTitleAuth, false)
    assert.deepEqual(f.args.options, { authTitle: 'java-title', deviceType: 'Win32', flow: 'live' })
    assert.equal(f.args.user, 'mcmate-bot')
  }
  assert.doesNotMatch(retries[0].message, /eyJ/)
  assert.equal(fs.readFileSync(paths.nameFile, 'utf8'), 'BotName')
  assert.equal(msCacheStatus(paths.cacheDir).present, true)
  assert.equal(redact('x eyJabcdefghijklmnopqrstuvwxyz0123 y'), 'x <hidden> y')

  const sw = fakeAuth({ failFirst: null })
  await microsoftLogin({ auth: sw.auth, cacheDir: path.join(root, 'sw'), title: 'switch' })
  assert.equal(sw.created[0].doTitleAuth, true)
  assert.equal(sw.created[0].args.options.authTitle, 'switch-title')

  const np = fakeAuth({ failFirst: null, profile: null })
  await assert.rejects(microsoftLogin({ auth: np.auth, cacheDir: path.join(root, 'np') }), (e) => e.code === 'noProfile')
  const always = fakeAuth({ failFirst: 'network down' })
  await assert.rejects(microsoftLogin({ auth: always.auth, cacheDir: path.join(root, 'a'), maxAttempts: 1, sleep: async () => {} }), (e) => e.code === 'attempts')
})

test('login --microsoft via the CLI (and setup with microsoftLoginNow) uses the injected flow; no tokens printed', async () => {
  const root = tmp()
  writeConfig(root, { version: 1, server: { auth: 'microsoft', microsoftLogin: { cacheDir: 'data/custom-ms' } } })
  const { auth } = fakeAuth()
  const r = await run(['--root', root, 'login', '--microsoft'], { msAuth: auth, msLoginOptions: { sleep: async () => {} } })
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /enter the code CODE1/)
  assert.match(r.out, /In-game name: BotName/)
  assert.doesNotMatch(r.out + r.err, /eyJ|fake-access-value/)
  assert.equal(msCacheStatus(path.join(root, 'data', 'custom-ms')).present, true)
  // Without the bridge, plain `login` is the Microsoft login too.
  assert.equal((await run(['--root', root, 'login'], { msAuth: fakeAuth({ failFirst: null }).auth })).code, 0)
  // No prismarine-auth in a bare folder.
  assert.match((await run(['--root', tmp(), 'login', '--microsoft'])).err, /prismarine-auth/)

  const sroot = tmp()
  const f = path.join(sroot, 'a.json')
  fs.writeFileSync(f, JSON.stringify({ providers: ['ollama'], roles: { player: { model: 'qwen3:8b' } }, server: { auth: 'microsoft' }, microsoftLoginNow: true }))
  const s = await run(['--root', sroot, 'setup', '--answers', f], { msAuth: fakeAuth({ failFirst: null }).auth })
  assert.equal(s.code, 0, s.err)
  assert.match(s.out, /Signed in\. In-game name: BotName/)
  assert.equal(msCacheStatus(path.join(sroot, 'data', 'ms-cache')).present, true)
})

test('login --provider calls runLogin from tools/mcmate/login.mjs when it exists', async () => {
  const root = tmp()
  const calls = []
  const loginModule = { runLogin: async (ctx, opts) => { calls.push({ root: ctx.root, ...opts }); return 0 } }
  const r = await run(['--root', root, 'login', '--provider', 'chatgpt-subscription', '--accept-risk', 'I understand'], { loginModule })
  assert.equal(r.code, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'chatgpt-subscription')
  assert.equal(calls[0].flags['--accept-risk'], 'I understand')
  const fallback = await run(['--root', root, 'login', '--provider', 'copilot-subscription', '--accept-risk', 'I understand'], { loginModule: null })
  assert.equal(fallback.code, 0)
  assert.match(fallback.out, /not available in this build yet/)
})

// ---------------------------------------------------------------- start --detach / status / stop with a real child

test('start --detach -> status -> stop with a fake supervisor process (open-source layout)', { timeout: 90_000 }, async (t) => {
  const root = tmp()
  const port = await freePort()
  writeConfig(root, { version: 1, eventApi: { port } })
  const dist = path.join(root, 'packages', 'supervisor', 'dist')
  fs.mkdirSync(dist, { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.js'), `
const http = require('http'); const fs = require('fs')
const cfg = JSON.parse(fs.readFileSync(process.env.MCMATE_CONFIG, 'utf8'))
console.log('fake supervisor args', JSON.stringify(process.argv.slice(2)))
const srv = http.createServer((req, res) => {
  if (req.url === '/health') return res.end(JSON.stringify({ ok: true, state: 'idle', model: 'fake', pid: process.pid, botAdi: 'Mate' }))
  if (req.url === '/shutdown' && req.method === 'POST') { res.writeHead(202); res.end('{}'); console.log('shutdown'); setTimeout(() => process.exit(0), 50); return }
  res.writeHead(404); res.end()
})
srv.listen(cfg.eventApi.port, '127.0.0.1')
setTimeout(() => process.exit(0), 60000)
`)
  let pid
  t.after(async () => { if (pid && PL.isAlive(pid)) await PL.killTree(pid) })
  const s = await run(['--root', root, 'start', '--detach', '--force', '--no-mcp', '--wait-sec', '20'], { procs: PL, pollMs: 100 })
  pid = readProcesses(root).supervisor?.pid
  assert.equal(s.code, 0, s.err)
  assert.match(s.out, /running in the background \(pid \d+/)
  const again = await run(['--root', root, 'start', '--detach', '--force'], { procs: PL })
  assert.equal(again.code, 1)
  assert.match(again.err, /already running/)
  const st = JSON.parse((await run(['--root', root, 'status', '--json'], { procs: PL })).out)
  assert.equal(st.supervisor.up, true)
  assert.equal(st.supervisor.pid, pid)
  assert.equal(st.processes[0].running, true)
  const lg = await run(['--root', root, 'logs', '--lines', '5'])
  assert.match(lg.out, /fake supervisor args \["--mcpsiz"\]/)
  const stop = await run(['--root', root, 'stop'], { procs: PL })
  assert.equal(stop.code, 0, stop.err)
  assert.match(stop.out, /supervisor \(pid \d+\): stopped cleanly/)
  assert.equal(PL.isAlive(pid), false)
  assert.deepEqual(readProcesses(root), {})
})
