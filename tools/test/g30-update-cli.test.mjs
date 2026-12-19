// Görev 30 (contract §3, §4): the update notice in `start` / `status` / `doctor` and the `mcmate update` command,
// through main() with injected fetch, spawn, spawnSync, prompter and install facts (ctx.update). No network, no real
// npm or git, temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { COMMANDS, main, parseCommandArgs } from '../cli.mjs'
import { NPM_LATEST_URL, GITHUB_LATEST_URL, cachePath, readCache, writeCache } from '../mcmate/update-check.mjs'
import { isInside, updateKind, updatePlan, updateStep } from '../mcmate/update.mjs'
import { makeRecord, recordProcess } from '../mcmate/runtime.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g30-cli-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = new Date('2026-12-19T10:00:00.000Z')
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body })

/** Registry fake: npm says `npm`, GitHub says `gh`; 127.0.0.1 /health answers `health` (or nothing). */
function fakeNet({ npm = '0.2.0', gh = 'v0.2.0', health = null, hang = false } = {}) {
  const calls = []
  const fn = async (url, opts) => {
    calls.push(String(url))
    if (/^http:\/\/127\.0\.0\.1:\d+\/health$/.test(String(url))) { if (!health) throw new Error('ECONNREFUSED'); return json(health) }
    if (hang) return new Promise(() => {})
    if (url === NPM_LATEST_URL) return npm ? json({ version: npm }) : json({}, false)
    if (url === GITHUB_LATEST_URL) return gh ? json({ tag_name: gh }) : json({}, false)
    throw new Error(`unexpected url ${url}`)
  }
  fn.calls = calls
  fn.registry = () => calls.filter((u) => !u.startsWith('http://127.0.0.1'))
  return fn
}

/** Fake process table where nothing runs (pids alive only when listed). */
const fakeProcs = (alive = []) => ({
  isAlive: (pid) => alive.includes(pid),
  processInfo: (pid) => (alive.includes(pid) ? { pid, name: 'node.exe' } : null),
  sameImage: (a, e) => String(a).toLowerCase() === String(e).toLowerCase(),
  listProcesses: async () => [],
  killTree: async () => true,
})

/** spawnSync fake: answers by the program and its first arguments; records every call. */
function fakeSpawnSync(answers = {}) {
  const calls = []
  const fn = (file, args = [], opts = {}) => {
    calls.push({ file, args, opts })
    // A Windows shell step arrives as one line ('npm.cmd i -g mcmate@latest', no args).
    const key = [path.basename(String(file)).replace(/\.cmd\b/i, ''), ...args].join(' ')
    for (const [k, v] of Object.entries(answers)) if (key.startsWith(k)) return typeof v === 'function' ? v(file, args, opts) : v
    return { status: 0, stdout: '', stderr: '' }
  }
  fn.calls = calls
  return fn
}

async function run(argv, io = {}) {
  const out = [], err = []
  const spawned = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: process.platform,
    portCheck: async () => true, now: () => NOW, signals: new EventEmitter(), procs: fakeProcs(),
    spawn: (file, args, opts) => { spawned.push({ file, args, opts }); const c = new EventEmitter(); c.pid = 9999; c.unref = () => { c.unrefed = true }; spawned.at(-1).child = c; return c },
    spawnSync: fakeSpawnSync(),
    execPath: 'node',
    ...io,
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
  })
  return { code, out: out.join('\n'), err: err.join('\n'), spawned }
}

/** The install step, in either form (argument list, or one Windows shell line). */
const isInstall = (c) => c.args[0] === 'i' || /^npm\.cmd i /.test(String(c.file))

/** Install facts for ctx.update: an open-source release (enabled check) unless overridden. */
// installedVersion: what the re-read after the commands finds (the fake commands install nothing); g33-update.test.mjs covers the real re-read.
const rel = (o = {}) => ({ version: '0.1.1', installedVersion: '0.2.0', kind: 'npm', codeRoot: path.join(os.tmpdir(), 'g30-fake-code', 'node_modules', 'mcmate'), hostEnv: {}, voiceNative: () => ({ modules: [] }), ...o })

// ---------------------------------------------------------------- command table

test('update command: registered with --yes and --json; help text in both languages', async () => {
  assert.deepEqual(COMMANDS.update.flags, { '--yes': null, '--json': null })
  assert.deepEqual(parseCommandArgs('update', ['--yes', '--json']).flags, { '--yes': true, '--json': true })
  const h = await run(['help', 'update'])
  assert.equal(h.code, 0)
  assert.match(h.out, /mcmate update/)
  assert.match(h.out, /--yes\s+run the update commands without asking/)
  const tr = await run(['--lang', 'tr', 'help', 'update'])
  assert.match(tr.out, /--yes\s+güncelleme komutlarını sormadan çalıştır/)
  const all = await run(['help'])
  assert.match(all.out, /\n  update /)
  const bad = await run(['update', '--yse'])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /Did you mean '--yes'\?/)
})

// ---------------------------------------------------------------- start

test('start: one line from the cache, never waits for the network; a stale cache starts a detached refresh', async () => {
  const root = tmp()
  // Görev 38 EK: `start` without a settings file stops (non-interactive) or offers the setup; this test starts.
  fs.writeFileSync(path.join(root, 'config.json'), '{}')
  writeCache(root, { checkedAt: new Date(NOW.getTime() - 60_000).toISOString(), source: 'npm', current: '0.1.1', latest: '0.2.0' })
  const net = fakeNet({ hang: true })
  const t0 = Date.now()
  const r = await run(['--root', root, 'start'], { fetch: net, update: rel() })
  assert.ok(Date.now() - t0 < 1500, 'start did not wait')
  assert.equal(r.code, 1, 'not built: the start itself stops after the notice')
  assert.match(r.out, /mcmate 0\.2\.0 is available \(installed: 0\.1\.1\)\. Update with: mcmate update/)
  assert.equal(net.registry().length, 0, 'start makes no registry request')
  assert.equal(r.spawned.length, 0, 'a fresh cache needs no refresh')

  // Stale cache (25 hours old): a refresh helper is started, detached and unreferenced; still no request here.
  writeCache(root, { checkedAt: new Date(NOW.getTime() - 25 * 3600_000).toISOString(), source: 'npm', current: '0.1.1', latest: '0.2.0' })
  const s = await run(['--root', root, 'start'], { fetch: net, update: rel() })
  assert.match(s.out, /mcmate 0\.2\.0 is available/)
  assert.equal(s.spawned.length, 1)
  const sp = s.spawned[0]
  assert.equal(sp.args[0].endsWith(path.join('mcmate', 'update-check.mjs')), true)
  assert.deepEqual(sp.args.slice(1), ['--refresh', root, 'npm', '0.1.1'])
  assert.equal(sp.opts.detached, true)
  assert.equal(sp.opts.stdio, 'ignore')
  assert.equal(sp.child.unrefed, true)
  assert.equal(net.registry().length, 0)

  // --dry-run: the notice, but no background process.
  const d = await run(['--root', root, 'start', '--dry-run'], { fetch: net, update: rel() })
  assert.match(d.out, /mcmate 0\.2\.0 is available/)
  assert.equal(d.spawned.length, 0)
})

test('start: nothing when the check is off, in the private layout, or the cached release is not newer', async () => {
  const root = tmp()
  writeCache(root, { checkedAt: NOW.toISOString(), source: 'npm', current: '0.1.1', latest: '0.2.0' })
  for (const [label, io] of [
    ['MCMATE_NO_UPDATE_CHECK', { update: rel(), env: { MCMATE_NO_UPDATE_CHECK: '1' } }],
    ['NO_UPDATE_NOTIFIER', { update: rel(), env: { NO_UPDATE_NOTIFIER: '1' } }],
    ['CI', { update: rel(), env: { CI: 'true' } }],
    ['test run (real process env)', { update: rel({ hostEnv: undefined }) }],
    ['private layout', { update: rel({ version: null }) }],
  ]) {
    const r = await run(['--root', root, 'start'], io)
    assert.doesNotMatch(r.out, /is available/, label)
    assert.equal(r.spawned.length, 0, label)
  }
  // The install's .env switches it off too.
  fs.writeFileSync(path.join(root, '.env'), 'MCMATE_NO_UPDATE_CHECK=1\n')
  const e = await run(['--root', root, 'start'], { update: rel() })
  assert.doesNotMatch(e.out, /is available/)
  fs.rmSync(path.join(root, '.env'))
  writeCache(root, { checkedAt: NOW.toISOString(), source: 'npm', current: '0.1.1', latest: '0.0.1' })
  const older = await run(['--root', root, 'start'], { update: rel() })
  assert.doesNotMatch(older.out, /is available/, 'the npm placeholder 0.0.1 is older than 0.1.1')
})

// ---------------------------------------------------------------- status

test('status: waits for a stale cache (bounded), one line for people, an update field in JSON', async () => {
  const root = tmp()
  const net = fakeNet({ npm: '0.2.0' })
  const r = await run(['--root', root, 'status'], { fetch: net, update: rel() })
  assert.equal(r.code, 0)
  assert.match(r.out, /mcmate 0\.2\.0 is available \(installed: 0\.1\.1\)/)
  assert.equal(net.registry().length, 1)
  assert.equal(readCache(root).latest, '0.2.0')
  const j = await run(['--root', root, 'status', '--json'], { fetch: net, update: rel() })
  const s = JSON.parse(j.out)
  assert.deepEqual({ ...s.update, checkedAt: undefined, fresh: undefined }, { enabled: true, current: '0.1.1', latest: '0.2.0', source: 'npm', available: true, checkedAt: undefined, fresh: undefined })
  assert.equal(net.registry().length, 1, 'the cache answered the second time')
  assert.doesNotMatch(j.out, /is available/, 'the notice is not printed into JSON')

  // A hanging registry: status still answers after the (short, injected) timeout.
  const slow = tmp()
  const t0 = Date.now()
  const h = await run(['--root', slow, 'status'], { fetch: fakeNet({ hang: true }), update: rel({ timeoutMs: 80 }) })
  assert.equal(h.code, 0)
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`)
  assert.equal(readCache(slow).latest, null, 'the failed attempt is recorded')

  // Private layout: no field, no line.
  const p = await run(['--root', root, 'status', '--json'], { fetch: net, update: rel({ version: null }) })
  assert.equal(JSON.parse(p.out).update, undefined)
})

// ---------------------------------------------------------------- doctor

test('doctor --json: install, update and voice native lines (shape the package smoke test reads)', async () => {
  const root = tmp()
  const net = fakeNet({ npm: '0.2.0' })
  const r = await run(['--root', root, 'doctor', '--json', '--quick'], { fetch: net, update: rel() })
  const j = JSON.parse(r.out)
  const by = Object.fromEntries(j.checks.map((c) => [c.id, c]))
  assert.equal(by.install.level, 'ok')
  assert.equal(by.install.kind, 'npm')
  assert.equal(by.install.root, root)
  assert.equal(by.install.version, '0.1.1')
  assert.match(by.install.message, /^Install: npm package 0\.1\.1 in .*; settings and data in /)
  assert.deepEqual({ id: by.update.id, level: by.update.level, current: by.update.current, latest: by.update.latest, source: by.update.source, available: by.update.available }, { id: 'update', level: 'warn', current: '0.1.1', latest: '0.2.0', source: 'npm', available: true })
  assert.match(by.update.message, /Run `mcmate update`/)
  assert.equal(by['voice.native'].level, 'ok')
  // Order: node, install, update come first.
  assert.deepEqual(j.checks.slice(0, 3).map((c) => c.id), ['node', 'install', 'update'])

  const off = await run(['--root', root, 'doctor', '--json', '--quick'], { fetch: net, update: rel(), env: { MCMATE_NO_UPDATE_CHECK: '1' } })
  const u = JSON.parse(off.out).checks.find((c) => c.id === 'update')
  assert.equal(u.level, 'skip')
  assert.equal(u.reason, 'MCMATE_NO_UPDATE_CHECK')

  const cur = await run(['--root', tmp(), 'doctor', '--quick'], { fetch: fakeNet({ npm: '0.0.1' }), update: rel() })
  assert.match(cur.out, /\[OK  \] Update: mcmate 0\.1\.1 is up to date \(newest release: 0\.0\.1/)

  const priv = await run(['--root', root, 'doctor', '--json', '--quick'], { fetch: net, update: rel({ version: null, kind: 'git' }) })
  const pj = JSON.parse(priv.out)
  assert.equal(pj.checks.find((c) => c.id === 'update'), undefined, 'private layout: no update line')
  assert.equal(pj.checks.find((c) => c.id === 'install').kind, 'git')
})

// ---------------------------------------------------------------- mcmate update: kinds

test('update kind: npm root -g decides global or local; Windows runs npm.cmd through a quoted shell step', () => {
  const p = path.posix
  const global = '/usr/lib/node_modules'
  const ss = fakeSpawnSync({ 'npm root -g': { status: 0, stdout: `${global}\n` } })
  assert.equal(updateKind({ codeRoot: p.join(global, 'mcmate'), base: 'npm', platform: 'linux', spawnSyncImpl: ss, realpath: (x) => x }), 'npm-global')
  assert.equal(updateKind({ codeRoot: '/home/user/proj/node_modules/mcmate', base: 'npm', platform: 'linux', spawnSyncImpl: ss, realpath: (x) => x }), 'npm-local')
  assert.deepEqual([ss.calls[0].file, ss.calls[0].args, Boolean(ss.calls[0].opts.shell)], ['npm', ['root', '-g'], false])
  const failing = fakeSpawnSync({ 'npm root -g': { status: 1, stdout: '' } })
  assert.equal(updateKind({ codeRoot: p.join(global, 'mcmate'), base: 'npm', platform: 'linux', spawnSyncImpl: failing, realpath: (x) => x }), 'npm-local', 'unknown: suggestion only')
  for (const k of ['git', 'npx', 'source']) assert.equal(updateKind({ base: k, spawnSyncImpl: () => { throw new Error('not called') } }), k)

  const win = fakeSpawnSync({ 'npm root -g': { status: 0, stdout: 'C:\\Users\\Public\\AppData\\Roaming\\npm\\node_modules\r\n' } })
  assert.equal(updateKind({ codeRoot: 'c:\\users\\public\\appdata\\roaming\\npm\\node_modules\\mcmate', base: 'npm', platform: 'win32', spawnSyncImpl: win, realpath: (x) => x }), 'npm-global', 'case-insensitive on Windows')
  assert.deepEqual([win.calls[0].file, win.calls[0].args, win.calls[0].opts.shell], ['npm.cmd root -g', [], true], 'one quoted line: no args array next to shell')
  assert.equal(isInside('C:\\a\\b', 'c:\\A', 'win32'), true)
  assert.equal(isInside('/a/bc', '/a/b', 'linux'), false)

  // Plans: every value is plain, so the Windows step is the same words (quoted only when needed).
  assert.deepEqual(updateStep('npm', ['i', '-g', 'mcmate@latest'], 'win32'), { command: 'npm.cmd', args: ['i', '-g', 'mcmate@latest'], shell: true, display: 'npm i -g mcmate@latest' })
  assert.deepEqual(updateStep('npm', ['i', '-g', 'mcmate@latest'], 'linux'), { command: 'npm', args: ['i', '-g', 'mcmate@latest'], display: 'npm i -g mcmate@latest' })
  assert.deepEqual(updateStep('git', ['pull', '--ff-only'], 'win32'), { command: 'git', args: ['pull', '--ff-only'], display: 'git pull --ff-only' }, 'git.exe needs no shell')
  assert.throws(() => updateStep('npm', ['i', 'x&calc|"'], 'win32'), /cannot be passed through the Windows shell/)
  assert.deepEqual(updatePlan('npm-global').steps.map((s) => s.display), ['npm i -g mcmate@latest'])
  assert.deepEqual(updatePlan('npm-local').steps.map((s) => s.display), ['npm i mcmate@latest'])
  assert.deepEqual(updatePlan('npx').steps.map((s) => s.display), ['npx mcmate@latest'])
  assert.deepEqual(updatePlan('git').steps.map((s) => s.display), ['git pull --ff-only', 'npm run bootstrap'])
  assert.deepEqual(updatePlan('source').steps, [])
})

/** Global npm install facts: `npm root -g` answers the folder that holds codeRoot. */
function globalInstall(extra = {}) {
  const codeRoot = path.join(tmp(), 'lib', 'node_modules', 'mcmate')
  fs.mkdirSync(codeRoot, { recursive: true })
  const spawnSync = fakeSpawnSync({ 'npm root -g': { status: 0, stdout: `${path.dirname(codeRoot)}\n` }, ...extra })
  return { codeRoot, spawnSync }
}

test('update (npm global): non-interactive without --yes prints the command only (exit 0)', async () => {
  const { codeRoot, spawnSync } = globalInstall()
  const r = await run(['--root', tmp(), 'update'], { fetch: fakeNet(), spawnSync, update: rel({ codeRoot }) })
  assert.equal(r.code, 0)
  assert.match(r.out, /mcmate 0\.2\.0 is available \(installed: 0\.1\.1, npm-global install\)/)
  assert.match(r.out, /\n  npm i -g mcmate@latest\n/)
  assert.match(r.out, /Not run \(no terminal to ask\)/)
  assert.deepEqual(spawnSync.calls.map((c) => [path.basename(String(c.file)), ...c.args].join(' ').replace(/^npm\.cmd\b/, 'npm')), ['npm root -g'], 'only npm root -g ran')
})

test('update (npm global): --yes runs the command; interactive asks (default no); failure exits 1', async () => {
  const { codeRoot, spawnSync } = globalInstall()
  const yes = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync, update: rel({ codeRoot }) })
  assert.equal(yes.code, 0, yes.err)
  const ran = spawnSync.calls.filter((c) => isInstall(c))
  assert.equal(ran.length, 1)
  assert.deepEqual([ran[0].file, ran[0].args, Boolean(ran[0].opts.shell)], process.platform === 'win32' ? ['npm.cmd i -g mcmate@latest', [], true] : ['npm', ['i', '-g', 'mcmate@latest'], false])
  assert.equal(ran[0].opts.stdio, 'inherit')
  assert.equal(ran[0].opts.cwd, os.homedir(), 'npm -g does not run inside the package folder it replaces')
  assert.match(yes.out, /Update command:\n  npm i -g mcmate@latest/)
  assert.match(yes.out, /Update finished/)
  for (const v of Object.keys(ran[0].opts.env ?? {})) assert.doesNotMatch(v, /^SECRET_FOR_TEST$/)

  // Interactive: Enter = default "no".
  const asked = []
  const prompter = (answer) => ({ ask: async (q, def) => { asked.push({ q, def }); return answer === '' ? def : answer }, say() {}, close() {} })
  const g2 = globalInstall()
  const no = await run(['--root', tmp(), 'update'], { fetch: fakeNet(), spawnSync: g2.spawnSync, interactive: true, prompter: prompter(''), update: rel({ codeRoot: g2.codeRoot }) })
  assert.equal(no.code, 0)
  assert.match(no.out, /Nothing was run\./)
  assert.match(asked[0].q, /Run these commands now\? \(y\/n\)/)
  assert.equal(asked[0].def, 'n')
  assert.equal(g2.spawnSync.calls.filter((c) => isInstall(c)).length, 0)
  const g3 = globalInstall()
  const y = await run(['--root', tmp(), 'update'], { fetch: fakeNet(), spawnSync: g3.spawnSync, interactive: true, prompter: prompter('y'), update: rel({ codeRoot: g3.codeRoot }) })
  assert.equal(y.code, 0)
  assert.equal(g3.spawnSync.calls.filter((c) => isInstall(c)).length, 1)

  // Windows: npm.cmd through the quoted shell step.
  const g4 = globalInstall()
  const w = await run(['--root', tmp(), 'update', '--yes'], { platform: 'win32', fetch: fakeNet(), spawnSync: g4.spawnSync, update: rel({ codeRoot: g4.codeRoot }) })
  assert.equal(w.code, 0, w.err)
  const wc = g4.spawnSync.calls.filter((c) => isInstall(c))[0]
  assert.deepEqual([wc.file, wc.args, wc.opts.shell], ['npm.cmd i -g mcmate@latest', [], true])

  // The install command fails: exit 1.
  const g5 = globalInstall({ 'npm i -g': { status: 1 } })
  const f = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: g5.spawnSync, update: rel({ codeRoot: g5.codeRoot }) })
  assert.equal(f.code, 1)
  assert.match(f.err, /npm i -g mcmate@latest failed \(1\)/)
})

test('update: --json gives { kind, current, latest, action, commands }', async () => {
  const { codeRoot, spawnSync } = globalInstall()
  const r = await run(['--root', tmp(), 'update', '--json'], { fetch: fakeNet(), spawnSync, interactive: true, update: rel({ codeRoot }) })
  assert.equal(r.code, 0)
  const j = JSON.parse(r.out)
  assert.deepEqual(j, { kind: 'npm-global', current: '0.1.1', source: 'npm', latest: '0.2.0', available: true, action: 'print', commands: ['npm i -g mcmate@latest'], exitCode: 0 })
  const g = globalInstall()
  const ran = await run(['--root', tmp(), 'update', '--json', '--yes'], { fetch: fakeNet(), spawnSync: g.spawnSync, update: rel({ codeRoot: g.codeRoot }) })
  const rj = JSON.parse(ran.out)
  assert.equal(rj.action, 'updated')
  assert.deepEqual(g.spawnSync.calls.find((c) => isInstall(c)).opts.stdio, ['ignore', 2, 2], 'npm output goes to stderr; stdout stays JSON')
})

test('update: local version newer than npm (0.1.1 vs the 0.0.1 placeholder) is up to date, exit 0', async () => {
  const { codeRoot, spawnSync } = globalInstall()
  const r = await run(['--root', tmp(), 'update'], { fetch: fakeNet({ npm: '0.0.1' }), spawnSync, update: rel({ codeRoot }) })
  assert.equal(r.code, 0)
  assert.match(r.out, /mcmate 0\.1\.1 is up to date \(newest release: 0\.0\.1\)/)
  const j = JSON.parse((await run(['--root', tmp(), 'update', '--json'], { fetch: fakeNet({ npm: '0.1.1' }), spawnSync, update: rel({ codeRoot }) })).out)
  assert.deepEqual([j.action, j.commands, j.exitCode], ['none', [], 0])
})

test('update: the explicit request ignores the notice switches; no answer from the registry is exit 1', async () => {
  const { codeRoot, spawnSync } = globalInstall()
  const net = fakeNet()
  const r = await run(['--root', tmp(), 'update', '--json'], { fetch: net, spawnSync, update: rel({ codeRoot, hostEnv: undefined }), env: { MCMATE_NO_UPDATE_CHECK: '1', CI: 'true' } })
  assert.equal(JSON.parse(r.out).latest, '0.2.0')
  assert.equal(net.registry().length, 1)
  const off = await run(['--root', tmp(), 'update', '--json'], { fetch: fakeNet({ npm: null }), spawnSync, update: rel({ codeRoot }) })
  assert.equal(off.code, 1)
  assert.deepEqual([JSON.parse(off.out).action, JSON.parse(off.out).reason], ['unknown', 'check-failed'])
  const hang = await run(['--root', tmp(), 'update'], { fetch: fakeNet({ hang: true }), spawnSync, update: rel({ codeRoot, timeoutMs: 60 }) })
  assert.equal(hang.code, 1)
  assert.match(hang.err, /Could not find out the newest release \(npm\)/)
})

test('update: refuses while the bot runs (same process records as status), nothing is run, exit 1', async () => {
  const root = tmp()
  recordProcess(root, 'supervisor', makeRecord({ pid: 4242, execPath: 'node', script: path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), port: 47811, now: NOW }))
  const { codeRoot, spawnSync } = globalInstall()
  const r = await run(['--root', root, 'update', '--yes'], { fetch: fakeNet({ health: { pid: 4242, ok: true } }), procs: fakeProcs([4242]), spawnSync, update: rel({ codeRoot }) })
  assert.equal(r.code, 1)
  assert.match(r.err, /The bot is running \(supervisor \(pid 4242\)\)\. Stop it first with `mcmate stop`/)
  assert.equal(spawnSync.calls.filter((c) => isInstall(c)).length, 0)
  const j = JSON.parse((await run(['--root', root, 'update', '--json', '--yes'], { fetch: fakeNet({ health: { pid: 4242 } }), procs: fakeProcs([4242]), spawnSync, update: rel({ codeRoot }) })).out)
  assert.deepEqual([j.action, j.reason, j.exitCode], ['refused', 'running', 1])
  // A record of a process that is gone does not block.
  const gone = await run(['--root', root, 'update', '--json'], { fetch: fakeNet(), procs: fakeProcs([]), spawnSync, update: rel({ codeRoot }) })
  assert.equal(JSON.parse(gone.out).action, 'print')
})

test('update (git): local changes block it; clean checkout + --yes runs git pull --ff-only and npm run bootstrap', async () => {
  const codeRoot = tmp()
  const dirty = fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: ' M tools/cli.mjs\n?? notes.txt\n' } })
  const d = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: dirty, update: rel({ codeRoot, kind: 'git' }) })
  assert.equal(d.code, 1)
  assert.match(d.err, /has 2 local changes \( M tools\/cli\.mjs; \?\? notes\.txt\)\. Nothing was run/)
  assert.deepEqual(dirty.calls.map((c) => `${c.file} ${c.args.join(' ')}`), ['git status --porcelain'])
  assert.equal(dirty.calls[0].opts.cwd, codeRoot)

  const failing = fakeSpawnSync({ 'git status': { status: 128, stdout: '' } })
  const gf = await run(['--root', tmp(), 'update', '--json'], { fetch: fakeNet(), spawnSync: failing, update: rel({ codeRoot, kind: 'git' }) })
  assert.deepEqual([JSON.parse(gf.out).reason, gf.code], ['git-failed', 1])

  const clean = fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: '' } })
  const c = await run(['--root', tmp(), 'update', '--yes'], { platform: 'win32', fetch: fakeNet(), spawnSync: clean, update: rel({ codeRoot, kind: 'git' }) })
  assert.equal(c.code, 0, c.err)
  assert.deepEqual(clean.calls.map((x) => [x.file, x.args.join(' '), Boolean(x.opts.shell), x.opts.cwd]), [
    ['git', 'status --porcelain', false, codeRoot],
    ['git', 'rev-parse --abbrev-ref HEAD', false, codeRoot],
    ['git', 'pull --ff-only', false, codeRoot],
    ['npm.cmd run bootstrap', '', true, codeRoot],
  ])
  // GitHub release as the source, v prefix dropped.
  const net = fakeNet({ gh: 'v0.3.0' })
  const j = JSON.parse((await run(['--root', tmp(), 'update', '--json'], { fetch: net, spawnSync: clean, update: rel({ codeRoot, kind: 'git' }) })).out)
  assert.deepEqual([j.kind, j.source, j.latest, j.action, j.commands], ['git', 'github', '0.3.0', 'print', ['git pull --ff-only', 'npm run bootstrap']])
  assert.deepEqual(net.registry(), [GITHUB_LATEST_URL])

  // A failing pull stops before bootstrap.
  const pullFails = fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: '' }, 'git pull': { status: 1 } })
  const pf = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: pullFails, update: rel({ codeRoot, kind: 'git' }) })
  assert.equal(pf.code, 1)
  assert.equal(pullFails.calls.some((x) => x.args[0] === 'run' || /run bootstrap/.test(x.file)), false)
})

test('update (npm local, npx, source): suggestion only, nothing runs even with --yes', async () => {
  const local = fakeSpawnSync({ 'npm root -g': { status: 0, stdout: '/usr/lib/node_modules\n' } })
  const l = await run(['--root', tmp(), 'update', '--yes'], { platform: 'linux', fetch: fakeNet(), spawnSync: local, update: rel({ codeRoot: '/home/user/proj/node_modules/mcmate' }) })
  assert.equal(l.code, 0)
  assert.match(l.out, /installed inside a project\. Update it in that project with: npm i mcmate@latest/)
  assert.equal(local.calls.length, 1)

  const x = await run(['--root', tmp(), 'update', '--json', '--yes'], { fetch: fakeNet(), spawnSync: fakeSpawnSync(), update: rel({ kind: 'npx' }) })
  assert.deepEqual(JSON.parse(x.out), { kind: 'npx', current: '0.1.1', source: 'npm', latest: '0.2.0', available: true, action: 'suggest', commands: ['npx mcmate@latest'], exitCode: 0 })

  const ss = fakeSpawnSync()
  const s = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: ss, update: rel({ kind: 'source' }) })
  assert.equal(s.code, 0)
  assert.match(s.out, /Download the newest release from https:\/\/github\.com\/kaladinhonor\/mcmate\/releases\/latest/)
  assert.equal(ss.calls.length, 0)
})

test('update: private layout (no open-source version) runs nothing, exit 0', async () => {
  const ss = fakeSpawnSync()
  const net = fakeNet()
  const r = await run(['--root', tmp(), 'update', '--json'], { fetch: net, spawnSync: ss, update: rel({ version: null, kind: 'git' }) })
  assert.equal(r.code, 0)
  assert.deepEqual(JSON.parse(r.out), { kind: 'git', current: null, latest: null, source: null, available: false, action: 'none', reason: 'private', commands: [], exitCode: 0 })
  assert.equal(ss.calls.length, 0)
  assert.equal(net.calls.length, 0)
  const tr = await run(['--lang', 'tr', '--root', tmp(), 'update'], { update: rel({ version: null }) })
  assert.match(tr.out, /açık kaynak sürümü değil/)
})

test('update: the cache file is written by the explicit check (later notices use it)', async () => {
  const root = tmp()
  const { codeRoot, spawnSync } = globalInstall()
  await run(['--root', root, 'update', '--json'], { fetch: fakeNet({ npm: '0.5.0' }), spawnSync, update: rel({ codeRoot }) })
  assert.equal(fs.existsSync(cachePath(root)), true)
  assert.equal(readCache(root).latest, '0.5.0')
})
