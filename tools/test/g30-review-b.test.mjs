// Görev 30 REVIEW-B: defects found in the update notice, `mcmate update` and the new doctor lines. Each test was red
// before its fix. No network: fetch is injected; the one real child process gets a fake fetch through --import.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { pathToFileURL } from 'node:url'
import { main } from '../cli.mjs'
import { NPM_LATEST_URL, UPDATE_CHECK_FILE, readCache } from '../mcmate/update-check.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g30-rb-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = new Date('2026-12-19T10:00:00.000Z')
const fakeProcs = () => ({ isAlive: () => false, processInfo: () => null, sameImage: () => false, listProcesses: async () => [], killTree: async () => true })

async function run(argv, io = {}) {
  const out = [], err = [], spawned = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: process.platform,
    portCheck: async () => true, now: () => NOW, signals: new EventEmitter(), procs: fakeProcs(),
    spawn: (file, args, opts) => { spawned.push({ file, args, opts }); const c = new EventEmitter(); c.pid = 9999; c.unref = () => {}; return c },
    spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
    execPath: 'node',
    ...io,
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
  })
  return { code, out: out.join('\n'), err: err.join('\n'), spawned }
}

const rel = (o = {}) => ({ version: '0.1.1', kind: 'npm', codeRoot: path.join(os.tmpdir(), 'g30-fake-code', 'node_modules', 'mcmate'), hostEnv: {}, voiceNative: () => ({ modules: [] }), ...o })

/**
 * Registry fake whose answer arrives like real network I/O: after a short delay, completed in the event loop's
 * poll/check phase (setImmediate), i.e. after the timers phase in which a timeout fires.
 */
const ioFetch = (version = '0.2.0') => {
  const calls = []
  const fn = async (url) => {
    calls.push(String(url))
    if (String(url).startsWith('http://127.0.0.1')) throw new Error('ECONNREFUSED')
    await new Promise((r) => setTimeout(r, 30))
    await new Promise((r) => setImmediate(r))
    return { ok: true, status: 200, json: async () => ({ version }) }
  }
  fn.registry = () => calls.filter((u) => u === NPM_LATEST_URL)
  return fn
}

const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { /* a slow synchronous check */ } }

// B1: doctor started the update request before its synchronous checks. A slow synchronous check (the voice native
// probe is a spawnSync with a 30 s limit; a cold load of the speech DLLs takes seconds) blocked the event loop past
// the 2 s timeout, so an answer that had already arrived was thrown away: the update line said "could not be
// checked" and the failed attempt was cached, silencing the notice for 24 hours.
test('B1 doctor: a slow synchronous voice probe does not turn the update answer into a cached failure', async () => {
  const root = tmp()
  const net = ioFetch('0.2.0')
  const probe = () => { busy(2300); return { modules: [{ name: '@discordjs/opus', found: true, loaded: true, error: null }] } }
  const r = await run(['--root', root, 'doctor', '--json', '--quick'], { fetch: net, update: rel({ voiceNative: probe }) })
  const checks = JSON.parse(r.out).checks
  const u = checks.find((c) => c.id === 'update')
  assert.deepEqual([u.level, u.latest, u.available], ['warn', '0.2.0', true], JSON.stringify(u))
  assert.equal(readCache(root).latest, '0.2.0', 'no failed attempt is cached')
  assert.equal(net.registry().length, 1)
  // Line order is unchanged: node, install, update first; voice.native still after the voice lines.
  assert.deepEqual(checks.slice(0, 3).map((c) => c.id), ['node', 'install', 'update'])
  assert.equal(checks.filter((c) => c.id === 'voice.native').length, 1)
})

// B2: the background refresh process only set process.exitCode after writing the cache. A request the abort signal
// cannot end at once (a pending DNS lookup, an unread response body) kept the hidden process alive long after the
// 2 s limit. It must end as soon as the cache is written.
test('B2 refresh process: ends right after the cache is written, even when the request keeps a handle open', async () => {
  const root = tmp()
  const preload = path.join(tmp(), 'hung-fetch.mjs')
  // A fetch that never answers and holds a referenced handle (as a pending lookup or socket does).
  fs.writeFileSync(preload, 'globalThis.fetch = () => { setInterval(() => {}, 1000); return new Promise(() => {}) }\n')
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, UPDATE_CHECK_FILE, '--refresh', root, 'npm', '0.1.1'], { stdio: 'ignore', windowsHide: true, env })
  const t0 = Date.now()
  const exited = await new Promise((resolve) => {
    const kill = setTimeout(() => { child.kill(); resolve(false) }, 6000)
    child.on('exit', () => { clearTimeout(kill); resolve(true) })
  })
  assert.equal(exited, true, `refresh process still running after ${Date.now() - t0} ms`)
  const c = readCache(root)
  assert.ok(c, 'the attempt is recorded')
  assert.deepEqual([c.source, c.current, c.latest], ['npm', '0.1.1', null])
})

// B3: two `mcmate start` within the refresh window (a quick restart, a service restart loop, two terminals) each
// started a background refresh: two registry requests although the contract allows one per 24 hours. The first
// start now records the attempt before it starts the helper.
test('B3 start: a second start right after the first does not start a second refresh (one request per 24 h)', async () => {
  const root = tmp()
  // Görev 38 EK: `start` without a settings file stops (non-interactive) or offers the setup; this test starts.
  fs.writeFileSync(path.join(root, 'config.json'), '{}')
  const a = await run(['--root', root, 'start'], { update: rel() })
  assert.equal(a.spawned.length, 1, 'the first start refreshes the missing cache')
  const b = await run(['--root', root, 'start'], { update: rel() })
  assert.equal(b.spawned.length, 0, 'the attempt is already recorded')
  // A newer release already cached keeps being shown while the refresh runs.
  fs.writeFileSync(path.join(root, '.runtime', 'update-check.json'), JSON.stringify({ checkedAt: new Date(NOW.getTime() - 25 * 3600_000).toISOString(), source: 'npm', current: '0.1.1', latest: '0.2.0' }))
  const c = await run(['--root', root, 'start'], { update: rel() })
  assert.equal(c.spawned.length, 1)
  assert.match(c.out, /mcmate 0\.2\.0 is available/)
  const d = await run(['--root', root, 'start'], { update: rel() })
  assert.equal(d.spawned.length, 0)
  assert.match(d.out, /mcmate 0\.2\.0 is available/, 'the cached release is kept by the recorded attempt')
})

// B4: the Turkish OK line said "yerel modüller yükleniyor" ("the modules are loading", a progress message); the check
// means they can be loaded.
test('B4 locale: the Turkish voice native OK line says the modules can be loaded', async () => {
  const { createI18n } = await import('../i18n.mjs')
  const tr = createI18n('tr')
  // Görev 38: "ses modülleri" (opusscript is not a native module).
  assert.equal(tr('doctor.voiceNative.ok', { modules: 'opusscript' }), 'Ses: ses modülleri yüklenebiliyor (opusscript)')
})
