// Görev 30 (contract §3): the update check module. No network: every fetch is a fake; temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  CHECK_INTERVAL_MS, FETCH_TIMEOUT_MS, GITHUB_LATEST_URL, NPM_LATEST_URL, UPDATE_CHECK_FILE,
  cacheFresh, cachePath, checkForUpdate, compareVersions, fetchLatest, isNewer, normalizeVersion, readCache,
  spawnRefresh, startNotice, updateCheckDisabled, updateSource, writeCache,
} from '../mcmate/update-check.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g30-uc-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const T0 = new Date('2026-12-19T10:00:00.000Z')
const at = (ms) => () => new Date(T0.getTime() + ms)
const json = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body })

/** Fake fetch: records the calls; `answer(url)` returns the response (or throws). */
function fakeFetch(answer) {
  const calls = []
  const fn = async (url, opts) => { calls.push({ url, opts }); return answer(url, opts) }
  fn.calls = calls
  return fn
}

const enabled = { env: {}, hostEnv: {} }

// ---------------------------------------------------------------- versions

test('versions: semver order with pre-releases, v prefix, invalid input', () => {
  assert.equal(compareVersions('0.1.1', '0.1.0'), 1)
  assert.equal(compareVersions('0.1.0', '0.1.1'), -1)
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0)
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1, 'numeric, not text order')
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1, 'pre-release < release')
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1)
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1, 'numeric id < text id')
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.11'), -1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0-beta.11'), 1)
  assert.equal(compareVersions('1.0.0+build.5', '1.0.0'), 0, 'build metadata is ignored')
  assert.equal(compareVersions('x', '1.0.0'), null)
  assert.equal(compareVersions(null, '1.0.0'), null)
  assert.equal(isNewer('0.2.0', '0.1.1'), true)
  assert.equal(isNewer('0.0.1', '0.1.1'), false, 'the npm placeholder is older than the local version')
  assert.equal(isNewer('0.1.1', '0.1.1'), false)
  assert.equal(isNewer(null, '0.1.1'), false)
  assert.equal(isNewer('0.2.0-beta.1', '0.1.1'), true)
  assert.equal(normalizeVersion('v0.2.0'), '0.2.0')
  assert.equal(normalizeVersion('release-1'), null)
})

// ---------------------------------------------------------------- switches

test('switches: MCMATE_NO_UPDATE_CHECK, NO_UPDATE_NOTIFIER, CI, tests and the private layout turn the check off', () => {
  const off = (env, hostEnv = {}, version = '0.1.1') => updateCheckDisabled({ version, env, hostEnv })
  assert.equal(off({}), null)
  assert.equal(off({}, {}, null), 'private')
  for (const v of ['1', 'true', 'yes', 'on', 'anything']) assert.equal(off({ MCMATE_NO_UPDATE_CHECK: v }), 'MCMATE_NO_UPDATE_CHECK', v)
  for (const v of ['0', 'false', 'no', 'off', 'FALSE', '', '  ']) assert.equal(off({ MCMATE_NO_UPDATE_CHECK: v }), null, JSON.stringify(v))
  assert.equal(off({ NO_UPDATE_NOTIFIER: '1' }), 'NO_UPDATE_NOTIFIER')
  assert.equal(off({ NO_UPDATE_NOTIFIER: '0' }), 'NO_UPDATE_NOTIFIER', 'any non-empty value')
  assert.equal(off({ NO_UPDATE_NOTIFIER: '' }), null)
  assert.equal(off({ CI: 'true' }), 'CI')
  assert.equal(off({ CI: '1' }), 'CI')
  assert.equal(off({ CI: 'false' }), null)
  assert.equal(off({ CI: '0' }), null)
  assert.equal(off({ CI: '' }), null)
  for (const n of ['CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'BUILD_NUMBER', 'RUN_ID', 'TF_BUILD']) assert.equal(off({ [n]: 'x' }), n)
  assert.equal(off({ NODE_TEST_CONTEXT: 'child-v8' }), 'NODE_TEST_CONTEXT')
  assert.equal(off({ NODE_TEST_CONTEXT: '' }), 'NODE_TEST_CONTEXT', 'set at all')
  assert.equal(off({ NODE_ENV: 'test' }), 'NODE_ENV')
  assert.equal(off({ NODE_ENV: 'production' }), null)
  // The real process environment counts too (a test or CI run that hands the command its own env).
  assert.equal(off({}, { GITHUB_ACTIONS: 'true' }), 'GITHUB_ACTIONS')
  assert.equal(off({}, { NODE_TEST_CONTEXT: 'child' }), 'NODE_TEST_CONTEXT')
  // This very test runs under `node --test`: the default hostEnv is process.env. On a CI runner CI / GITHUB_ACTIONS
  // are set as well and are checked first, so any CI or test reason is right; the check is off either way.
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    const reason = updateCheckDisabled({ version: '0.1.1', env: {} })
    assert.ok(['NODE_TEST_CONTEXT', 'CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'BUILD_NUMBER', 'RUN_ID', 'TF_BUILD', 'NODE_ENV'].includes(reason), String(reason))
  }
})

// ---------------------------------------------------------------- source and request

test('source: npm registry for packaged installs, GitHub release for git/source; v prefix dropped; User-Agent', async () => {
  for (const k of ['npm', 'npx', 'npm-global', 'npm-local']) assert.equal(updateSource(k), 'npm', k)
  for (const k of ['git', 'source']) assert.equal(updateSource(k), 'github', k)
  assert.equal(NPM_LATEST_URL, 'https://registry.npmjs.org/mcmate/latest')
  assert.equal(GITHUB_LATEST_URL, 'https://api.github.com/repos/kaladinhonor/mcmate/releases/latest')

  const f = fakeFetch((url) => json(url === NPM_LATEST_URL ? { version: '0.2.0' } : { tag_name: 'v0.3.0' }))
  assert.equal(await fetchLatest({ source: 'npm', version: '0.1.1', fetchImpl: f }), '0.2.0')
  assert.equal(await fetchLatest({ source: 'github', version: '0.1.1', fetchImpl: f }), '0.3.0')
  assert.deepEqual(f.calls.map((c) => c.url), [NPM_LATEST_URL, GITHUB_LATEST_URL])
  for (const c of f.calls) {
    assert.equal(c.opts.headers['User-Agent'], 'mcmate/0.1.1')
    assert.ok(c.opts.signal instanceof AbortSignal, 'the request carries a timeout signal')
  }
})

test('request errors are silent: HTTP error, bad JSON, thrown error, not semver', async () => {
  const cases = [
    () => json({ version: '0.2.0' }, { ok: false, status: 500 }),
    () => ({ ok: true, json: async () => { throw new SyntaxError('bad json') } }),
    () => { throw new Error('ENOTFOUND') },
    () => Promise.reject(new TypeError('fetch failed')),
    () => json({ version: 'latest' }),
    () => json({ tag_name: 42 }),
    () => json(null),
  ]
  for (const [i, answer] of cases.entries()) {
    assert.equal(await fetchLatest({ source: i === 5 ? 'github' : 'npm', version: '0.1.1', fetchImpl: fakeFetch(answer) }), null, `case ${i}`)
  }
})

test('timeout: a hanging request is abandoned after the timeout (default 2000 ms)', async () => {
  assert.equal(FETCH_TIMEOUT_MS, 2000)
  // A fetch that never settles and ignores its abort signal.
  const hang = fakeFetch(() => new Promise(() => {}))
  const t0 = Date.now()
  assert.equal(await fetchLatest({ source: 'npm', version: '0.1.1', fetchImpl: hang, timeoutMs: 60 }), null)
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`)
  // A fetch that honours the signal ends with it.
  let aborted = false
  const polite = (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => { aborted = true; rej(signal.reason) }))
  assert.equal(await fetchLatest({ source: 'npm', version: '0.1.1', fetchImpl: polite, timeoutMs: 40 }), null)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(aborted, true)
})

// ---------------------------------------------------------------- cache

test('cache: one request per 24 hours, written to <root>/.runtime/update-check.json', async () => {
  const root = tmp()
  const f = fakeFetch(() => json({ version: '0.2.0' }))
  const o = { root, kind: 'npm', version: '0.1.1', fetchImpl: f, ...enabled }
  const r1 = await checkForUpdate({ ...o, now: at(0) })
  assert.deepEqual({ enabled: r1.enabled, current: r1.current, latest: r1.latest, source: r1.source, available: r1.available }, { enabled: true, current: '0.1.1', latest: '0.2.0', source: 'npm', available: true })
  assert.equal(cachePath(root), path.join(root, '.runtime', 'update-check.json'))
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath(root), 'utf8')), { checkedAt: T0.toISOString(), source: 'npm', current: '0.1.1', latest: '0.2.0' })
  await checkForUpdate({ ...o, now: at(CHECK_INTERVAL_MS - 1000) })
  assert.equal(f.calls.length, 1, 'no second request within 24 hours')
  await checkForUpdate({ ...o, now: at(CHECK_INTERVAL_MS + 1000) })
  assert.equal(f.calls.length, 2, 'a stale cache is refreshed')
})

test('cache: a failed attempt counts (checkedAt written, latest empty); no retry within 24 hours', async () => {
  const root = tmp()
  const f = fakeFetch(() => { throw new Error('offline') })
  const o = { root, kind: 'git', version: '0.1.1', fetchImpl: f, ...enabled }
  const r = await checkForUpdate({ ...o, now: at(0) })
  assert.equal(r.latest, null)
  assert.equal(r.available, false)
  const c = readCache(root)
  assert.deepEqual(c, { checkedAt: T0.toISOString(), source: 'github', current: '0.1.1', latest: null })
  await checkForUpdate({ ...o, now: at(60 * 60 * 1000) })
  assert.equal(f.calls.length, 1)
})

test('cache: another source, a future or broken time, an unreadable file mean stale', () => {
  const c = { checkedAt: T0.toISOString(), source: 'npm', latest: '0.2.0' }
  assert.equal(cacheFresh(c, { source: 'npm', now: T0 }), true)
  assert.equal(cacheFresh(c, { source: 'github', now: T0 }), false)
  assert.equal(cacheFresh(c, { source: 'npm', now: new Date(T0.getTime() - 2 * 60 * 60 * 1000) }), false, 'written in the future')
  assert.equal(cacheFresh({ ...c, checkedAt: 'yesterday' }, { source: 'npm', now: T0 }), false)
  assert.equal(cacheFresh(null, { source: 'npm', now: T0 }), false)
  const root = tmp()
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.writeFileSync(cachePath(root), '{ not json')
  assert.equal(readCache(root), null)
  assert.equal(writeCache(path.join(root, 'nested', 'deeper'), { checkedAt: T0.toISOString() }), true, 'folder created as needed')
})

test('wait: false uses only the cache (never the network); a disabled check makes no request and no file', async () => {
  const root = tmp()
  const f = fakeFetch(() => json({ version: '9.9.9' }))
  const r = await checkForUpdate({ root, kind: 'npm', version: '0.1.1', fetchImpl: f, now: at(0), wait: false, ...enabled })
  assert.equal(r.latest, null)
  assert.equal(r.fresh, false)
  assert.equal(f.calls.length, 0)
  for (const env of [{ MCMATE_NO_UPDATE_CHECK: '1' }, { NO_UPDATE_NOTIFIER: '1' }, { CI: 'true' }, { NODE_ENV: 'test' }]) {
    const d = await checkForUpdate({ root, kind: 'npm', version: '0.1.1', fetchImpl: f, now: at(0), env, hostEnv: {} })
    assert.equal(d.enabled, false)
  }
  const p = await checkForUpdate({ root, kind: 'npm', version: null, fetchImpl: f, now: at(0), ...enabled })
  assert.deepEqual(p, { enabled: false, reason: 'private', current: null })
  assert.equal(f.calls.length, 0)
  assert.equal(fs.existsSync(cachePath(root)), false)
})

test('force (mcmate update): the switches do not apply and the cache is not used', async () => {
  const root = tmp()
  writeCache(root, { checkedAt: T0.toISOString(), source: 'npm', current: '0.1.1', latest: '0.1.5' })
  const f = fakeFetch(() => json({ version: '0.2.0' }))
  const r = await checkForUpdate({ root, kind: 'npm', version: '0.1.1', fetchImpl: f, now: at(1000), force: true, env: { MCMATE_NO_UPDATE_CHECK: '1' }, hostEnv: { CI: 'true' } })
  assert.equal(r.latest, '0.2.0')
  assert.equal(f.calls.length, 1)
  assert.equal(readCache(root).latest, '0.2.0', 'the explicit answer refreshes the cache too')
})

// ---------------------------------------------------------------- start

test('start notice: reads the cache only (no network), asks for a background refresh when stale', () => {
  const root = tmp()
  const o = { root, kind: 'npm', version: '0.1.1', ...enabled }
  assert.deepEqual(startNotice({ ...o, now: at(0) }), { current: '0.1.1', latest: null, source: 'npm', available: false, refresh: true })
  writeCache(root, { checkedAt: T0.toISOString(), source: 'npm', current: '0.1.1', latest: '0.2.0' })
  assert.deepEqual(startNotice({ ...o, now: at(1000) }), { current: '0.1.1', latest: '0.2.0', source: 'npm', available: true, refresh: false })
  assert.equal(startNotice({ ...o, now: at(CHECK_INTERVAL_MS + 1) }).refresh, true)
  assert.equal(startNotice({ ...o, kind: 'git', now: at(1000) }).available, false, 'an npm answer is not used for a git install')
  assert.equal(startNotice({ ...o, env: { NO_UPDATE_NOTIFIER: '1' }, now: at(0) }), null)
  assert.equal(startNotice({ ...o, version: null, now: at(0) }), null)
})

test('background refresh: detached, no output, unreferenced; a spawn error is swallowed', () => {
  const calls = []
  let unref = 0
  const child = spawnRefresh({
    spawnImpl: (file, args, opts) => { calls.push({ file, args, opts }); return { on() {}, unref() { unref++ } } },
    execPath: 'node', root: '/r', source: 'npm', version: '0.1.1', env: { PATH: '/bin' },
  })
  assert.ok(child)
  assert.equal(unref, 1)
  assert.deepEqual(calls[0].args, [UPDATE_CHECK_FILE, '--refresh', '/r', 'npm', '0.1.1'])
  assert.equal(calls[0].opts.detached, true)
  assert.equal(calls[0].opts.stdio, 'ignore')
  assert.equal(calls[0].opts.windowsHide, true)
  assert.equal(spawnRefresh({ spawnImpl: () => { throw new Error('EPERM') }, root: '/r', source: 'npm', version: '0.1.1' }), null)
})

test('background refresh script: writes the cache once (fetch replaced before the module runs)', () => {
  const root = tmp()
  const stub = "globalThis.fetch = async (url, o) => ({ ok: true, json: async () => ({ version: String(url).includes('registry.npmjs.org') && o.headers['User-Agent'] === 'mcmate/0.1.1' ? '0.4.0' : '0.0.0' }) })"
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`, UPDATE_CHECK_FILE, '--refresh', root, 'npm', '0.1.1'], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(r.status, 0, r.stderr)
  const c = readCache(root)
  assert.equal(c.latest, '0.4.0')
  assert.equal(c.source, 'npm')
  // Bad arguments: nothing is written.
  const other = tmp()
  const bad = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`, UPDATE_CHECK_FILE, '--refresh', other, 'pypi', '0.1.1'], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(bad.status, 0)
  assert.equal(fs.existsSync(cachePath(other)), false)
})
