// Release review G33 (D04, D06): `mcmate update` reports `updated` only when the installed version reached the target,
// shows the branch before a git update, and refuses when the running-process state cannot be read.
// Same injected fakes as g30-update-cli.test.mjs: no network, no real npm or git, temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { main } from '../cli.mjs'
import { NPM_LATEST_URL, GITHUB_LATEST_URL } from '../mcmate/update-check.mjs'
import { makeRecord, recordProcess } from '../mcmate/runtime.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g33-update-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = new Date('2026-12-19T10:00:00.000Z')
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body })

function fakeNet({ npm = '0.2.0', gh = 'v0.2.0' } = {}) {
  return async (url) => {
    if (/^http:\/\/127\.0\.0\.1:\d+\/health$/.test(String(url))) throw new Error('ECONNREFUSED')
    if (url === NPM_LATEST_URL) return json({ version: npm })
    if (url === GITHUB_LATEST_URL) return json({ tag_name: gh })
    throw new Error(`unexpected url ${url}`)
  }
}

const fakeProcs = (alive = [], extra = {}) => ({
  isAlive: (pid) => alive.includes(pid),
  processInfo: (pid) => (alive.includes(pid) ? { pid, name: 'node.exe' } : null),
  sameImage: (a, e) => String(a).toLowerCase() === String(e).toLowerCase(),
  listProcesses: async () => [],
  killTree: async () => true,
  ...extra,
})

function fakeSpawnSync(answers = {}) {
  const calls = []
  const fn = (file, args = [], opts = {}) => {
    calls.push({ file, args, opts })
    const key = [path.basename(String(file)).replace(/\.cmd\b/i, ''), ...args].join(' ')
    for (const [k, v] of Object.entries(answers)) if (key.startsWith(k)) return typeof v === 'function' ? v(file, args, opts) : v
    return { status: 0, stdout: '', stderr: '' }
  }
  fn.calls = calls
  return fn
}

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: process.platform,
    portCheck: async () => true, now: () => NOW, signals: new EventEmitter(), procs: fakeProcs(),
    spawn: () => { throw new Error('no background process in this test') },
    spawnSync: fakeSpawnSync(), execPath: 'node', ...io,
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

const isInstall = (c) => c.args[0] === 'i' || /^npm\.cmd i /.test(String(c.file))
const writePkg = (dir, version) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'mcmate', version }))

/** A git checkout folder whose package.json says `version`. */
function checkout(version = '0.1.1') {
  const dir = tmp()
  writePkg(dir, version)
  return dir
}
const rel = (o = {}) => ({ version: '0.1.1', kind: 'git', hostEnv: {}, ...o })

// ---------------------------------------------------------------- D04

test('D04 git: "Already up to date" (installed version unchanged) is not_updated with exit 1, never `updated`', async () => {
  const codeRoot = checkout('0.1.1')
  const ss = fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: '' }, 'git rev-parse': { status: 0, stdout: 'main\n' }, 'git pull': { status: 0, stdout: 'Already up to date.\n' } })
  const r = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet({ gh: 'v0.2.0' }), spawnSync: ss, update: rel({ codeRoot }) })
  assert.equal(r.code, 1, r.out)
  assert.match(r.err, /installed version is 0\.1\.1 and the target was 0\.2\.0\. The target version was not reached/)
  assert.doesNotMatch(r.out, /Update finished/)
  const j = JSON.parse((await run(['--root', tmp(), 'update', '--yes', '--json'], { fetch: fakeNet({ gh: 'v0.2.0' }), spawnSync: ss, update: rel({ codeRoot }) })).out)
  assert.deepEqual([j.action, j.reason, j.installed, j.latest, j.exitCode], ['not_updated', 'target_not_reached', '0.1.1', '0.2.0', 1])
})

test('D04 git: the version is re-read after the commands; reaching the target is `updated`; branch and target are shown first', async () => {
  const codeRoot = checkout('0.1.1')
  const ss = fakeSpawnSync({
    'git status --porcelain': { status: 0, stdout: '' },
    'git rev-parse': { status: 0, stdout: 'main\n' },
    'git pull': () => { writePkg(codeRoot, '0.2.0'); return { status: 0 } },
  })
  const r = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: ss, update: rel({ codeRoot }) })
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /Checkout branch: main\. Target version: 0\.2\.0\./)
  assert.ok(r.out.indexOf('Checkout branch: main') < r.out.indexOf('Running: git pull --ff-only'), 'shown before acting')
  assert.doesNotMatch(r.out, /not the release branch/)
  assert.match(r.out, /Update finished/)
  const j = JSON.parse((await run(['--root', tmp(), 'update', '--yes', '--json'], { fetch: fakeNet(), spawnSync: fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: '' }, 'git rev-parse': { status: 0, stdout: 'main\n' } }), update: rel({ codeRoot }) })).out)
  assert.deepEqual([j.action, j.installed, j.branch], ['updated', '0.2.0', 'main'])
})

test('D04 git: another branch is said so and never switched (no checkout/switch call)', async () => {
  const codeRoot = checkout('0.1.1')
  const ss = fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: '' }, 'git rev-parse': { status: 0, stdout: 'feature-x\n' } })
  const r = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: ss, update: rel({ codeRoot }) })
  assert.equal(r.code, 1)
  assert.match(r.out, /Checkout branch: feature-x\. Target version: 0\.2\.0\./)
  assert.match(r.out, /Branch feature-x is not the release branch \(main\)\. The update follows feature-x and may not bring 0\.2\.0\. mcmate never switches your branch\./)
  assert.match(r.err, /target version was not reached/)
  assert.equal(ss.calls.some((c) => ['checkout', 'switch'].includes(c.args[0])), false)
})

test('D04 npm global: the version is read again with `npm ls -g`; an unchanged version is not_updated, exit 1', async () => {
  const mk = (lsVersion) => {
    const codeRoot = path.join(tmp(), 'lib', 'node_modules', 'mcmate')
    fs.mkdirSync(codeRoot, { recursive: true })
    const ls = { status: 0, stdout: JSON.stringify({ dependencies: { mcmate: { version: lsVersion } } }) }
    return { codeRoot, ss: fakeSpawnSync({ 'npm root -g': { status: 0, stdout: `${path.dirname(codeRoot)}\n` }, 'npm ls -g': ls }) }
  }
  const same = mk('0.1.1')
  const n = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: same.ss, update: rel({ kind: 'npm', codeRoot: same.codeRoot }) })
  assert.equal(n.code, 1, n.out)
  assert.match(n.err, /installed version is 0\.1\.1 and the target was 0\.2\.0/)
  assert.ok(same.ss.calls.some((c) => [c.file, ...c.args].join(' ').includes('ls -g')), 'asked npm')
  const ok = mk('0.2.0')
  const y = await run(['--root', tmp(), 'update', '--yes', '--json'], { fetch: fakeNet(), spawnSync: ok.ss, update: rel({ kind: 'npm', codeRoot: ok.codeRoot }) })
  assert.equal(y.code, 0)
  assert.deepEqual([JSON.parse(y.out).action, JSON.parse(y.out).installed], ['updated', '0.2.0'])
})

test('D04: unreadable installed version after the commands is not_updated (installed unknown)', async () => {
  const codeRoot = tmp() // no package.json
  const ss = fakeSpawnSync({ 'git status --porcelain': { status: 0, stdout: '' } })
  const r = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: ss, update: rel({ codeRoot }) })
  assert.equal(r.code, 1)
  assert.match(r.err, /installed version is unknown and the target was 0\.2\.0/)
})

test('D04: already the newest before acting stays a normal answer (exit 0, nothing run)', async () => {
  const codeRoot = checkout('0.2.0')
  const ss = fakeSpawnSync()
  const r = await run(['--root', tmp(), 'update', '--yes'], { fetch: fakeNet(), spawnSync: ss, update: rel({ codeRoot, version: '0.2.0' }) })
  assert.equal(r.code, 0)
  assert.match(r.out, /mcmate 0\.2\.0 is up to date/)
  assert.equal(ss.calls.length, 0)
})

// ---------------------------------------------------------------- D06

test('D06: process state that cannot be read is its own refusal (exit 1, nothing installed), not "nothing running"', async () => {
  const root = tmp()
  recordProcess(root, 'supervisor', makeRecord({ pid: 4242, execPath: 'node', script: path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), port: 47811, now: NOW }))
  const procs = fakeProcs([], { isAlive: () => { throw new Error('EPERM: process table unreadable') } })
  const codeRoot = path.join(tmp(), 'lib', 'node_modules', 'mcmate')
  fs.mkdirSync(codeRoot, { recursive: true })
  const ss = fakeSpawnSync({ 'npm root -g': { status: 0, stdout: `${path.dirname(codeRoot)}\n` } })
  const r = await run(['--root', root, 'update', '--yes'], { fetch: fakeNet(), procs, spawnSync: ss, update: rel({ kind: 'npm', codeRoot }) })
  assert.equal(r.code, 1, r.out)
  assert.match(r.err, /Could not find out whether the bot is running \(EPERM: process table unreadable\)\. Nothing was run/)
  assert.equal(ss.calls.filter(isInstall).length, 0, 'no install')
  const j = JSON.parse((await run(['--root', root, 'update', '--yes', '--json'], { fetch: fakeNet(), procs, spawnSync: ss, update: rel({ kind: 'npm', codeRoot }) })).out)
  assert.deepEqual([j.action, j.reason, j.exitCode], ['refused', 'running-unknown', 1])
  assert.match(j.error, /EPERM/)
})
