// Update notice (Görev 30, contract §3). No dependencies; every input is injectable (fetch, now, env, root, kind).
//
// Source: a packaged install (npm, npx) asks the npm registry (https://registry.npmjs.org/mcmate/latest, `.version`);
// a git or source install asks GitHub for the newest release (`.tag_name`, a leading `v` is dropped).
// Cache: <root>/.runtime/update-check.json { checkedAt, source, current, latest }. At most one network request per
// 24 hours; a failed attempt counts too (checkedAt is written, latest stays null). Timeout 2000 ms. Network, HTTP and
// JSON errors are silent.
// Concurrent checks in one data root share one request: the stale-check, request and cache write run under a short
// exclusive-create lock file (update-check.json.lock, stale after 5 s, removed in finally). A second caller waits for
// it and then reads the fresh cache; when the lock stays busy it skips the network. An explicit `mcmate update` (force)
// ignores the lock and the 24 hour rule.
// Off: MCMATE_NO_UPDATE_CHECK (set, not 0/false/no/off), NO_UPDATE_NOTIFIER (set, not empty), CI (CI not
// empty/false/0, CONTINUOUS_INTEGRATION, GITHUB_ACTIONS, BUILD_NUMBER, RUN_ID, TF_BUILD), tests (NODE_TEST_CONTEXT
// set or NODE_ENV=test) and the private layout (packageVersion() is null).
//
// Run as a script (`node update-check.mjs --refresh <root> <source> <version>`) it refreshes the cache once and exits;
// `mcmate start` starts it detached so the start itself never waits for the network.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GITHUB_REPO, NPM_PACKAGE } from '../install-kind.mjs'

export const UPDATE_CHECK_FILE = fileURLToPath(import.meta.url)
export const CACHE_FILE_NAME = 'update-check.json'
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
export const FETCH_TIMEOUT_MS = 2000
export const LOCK_STALE_MS = 5000
export const LOCK_POLL_MS = 10
export const NPM_LATEST_URL = `https://registry.npmjs.org/${NPM_PACKAGE}/latest`
export const GITHUB_LATEST_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases/latest`

// ---------------------------------------------------------------- versions

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

/** { major, minor, patch, pre: [] } of a semver string (a leading `v` is accepted), or null. */
export function parseVersion(v) {
  const m = SEMVER.exec(String(v ?? '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}

/** The version without a leading `v` and build metadata, or null when it is not semver. */
export function normalizeVersion(v) {
  const p = parseVersion(v)
  if (!p) return null
  return `${p.major}.${p.minor}.${p.patch}${p.pre.length ? `-${p.pre.join('.')}` : ''}`
}

const cmpId = (a, b) => {
  const na = /^\d+$/.test(a), nb = /^\d+$/.test(b)
  if (na && nb) return Math.sign(Number(a) - Number(b))
  if (na) return -1
  if (nb) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/** Semver order: -1, 0 or 1 (a pre-release is lower than its release); null when either is not semver. */
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b)
  if (!x || !y) return null
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return Math.sign(x[k] - y[k])
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    if (i >= x.pre.length) return -1
    if (i >= y.pre.length) return 1
    const c = cmpId(x.pre[i], y.pre[i])
    if (c) return c
  }
  return 0
}

/** true only when `latest` is a valid version strictly newer than `current`. */
export function isNewer(latest, current) {
  return compareVersions(latest, current) === 1
}

// ---------------------------------------------------------------- switches

const set = (v) => v !== undefined && v !== null && String(v).trim() !== ''
const CI_NAMES = ['CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'BUILD_NUMBER', 'RUN_ID', 'TF_BUILD']

/**
 * Why the automatic check is off, or null when it may run. `env`: the command's environment (shell + install .env);
 * `hostEnv`: the real process environment (a test or CI run is also detected when the command gets a custom env).
 * The reason is the variable that switched it off ('MCMATE_NO_UPDATE_CHECK', 'CI', 'NODE_TEST_CONTEXT', ...) or
 * 'private' (no open-source version).
 */
export function updateCheckDisabled({ version, env = {}, hostEnv = process.env } = {}) {
  if (!version) return 'private'
  for (const e of [env ?? {}, hostEnv ?? {}]) {
    if (set(e.MCMATE_NO_UPDATE_CHECK) && !/^(0|false|no|off)$/i.test(String(e.MCMATE_NO_UPDATE_CHECK).trim())) return 'MCMATE_NO_UPDATE_CHECK'
    if (set(e.NO_UPDATE_NOTIFIER)) return 'NO_UPDATE_NOTIFIER'
  }
  for (const e of [env ?? {}, hostEnv ?? {}]) {
    if (set(e.CI) && !/^(false|0)$/i.test(String(e.CI).trim())) return 'CI'
    for (const n of CI_NAMES) if (set(e[n])) return n
  }
  for (const e of [env ?? {}, hostEnv ?? {}]) {
    if (e.NODE_TEST_CONTEXT !== undefined) return 'NODE_TEST_CONTEXT'
    if (String(e.NODE_ENV ?? '').trim() === 'test') return 'NODE_ENV'
  }
  return null
}

/** 'npm' for packaged installs (npm, npm-global, npm-local, npx), 'github' for git and source. */
export function updateSource(kind) {
  return /^(npm|npx)/.test(String(kind)) ? 'npm' : 'github'
}

// ---------------------------------------------------------------- cache

export const cachePath = (root) => path.join(root, '.runtime', CACHE_FILE_NAME)

/** The cache object, or null when it is missing or unreadable. */
export function readCache(root) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(root), 'utf8').replace(/^﻿/, ''))
    if (!j || typeof j !== 'object' || typeof j.checkedAt !== 'string') return null
    return { checkedAt: j.checkedAt, source: j.source ?? null, current: j.current ?? null, latest: normalizeVersion(j.latest) }
  } catch {
    return null
  }
}

/** Writes the cache (folder created as needed; temp file + rename). Returns true when written; never throws. */
export function writeCache(root, data) {
  const file = cachePath(root)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
    fs.renameSync(tmp, file)
    return true
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    return false
  }
}

/**
 * true when the cache answers for `source` and was written less than 24 hours ago (a time in the future is stale).
 * Görev 38: a cache written by another installed version (`version` given, cache.current set and different) is stale,
 * so the first check after an upgrade asks again instead of showing an older "latest" for up to a day.
 */
export function cacheFresh(cache, { source, now = new Date(), version } = {}) {
  if (!cache || (source && cache.source !== source)) return false
  if (version && cache.current && cache.current !== version) return false
  const at = Date.parse(cache.checkedAt)
  if (!Number.isFinite(at)) return false
  const age = now.getTime() - at
  return age >= -5 * 60 * 1000 && age < CHECK_INTERVAL_MS
}

// ---------------------------------------------------------------- lock

export const lockPath = (root) => `${cachePath(root)}.lock`

/**
 * Takes the check lock (exclusive create; a lock file older than `staleMs` is removed first). Waits up to `waitMs`.
 * Returns a release function, or null when the lock stayed busy (or the folder is not writable).
 */
export async function acquireCheckLock(root, { waitMs = FETCH_TIMEOUT_MS + 1000, staleMs = LOCK_STALE_MS } = {}) {
  const file = lockPath(root)
  try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch { return null }
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx')
      try { fs.writeSync(fd, String(process.pid)) } catch {}
      fs.closeSync(fd)
      return () => { try { fs.rmSync(file, { force: true }) } catch {} }
    } catch (e) {
      if (e?.code !== 'EEXIST') return null
    }
    try { if (Date.now() - fs.statSync(file).mtimeMs > staleMs) { fs.rmSync(file, { force: true }); continue } } catch {}
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS))
  }
}

// ---------------------------------------------------------------- network

/**
 * The newest version from `source`, or null (network, HTTP or JSON error, timeout, not semver). Never throws.
 * The request is abandoned after `timeoutMs` even when the fetch ignores its abort signal.
 */
export async function fetchLatest({ source, version, fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const url = source === 'npm' ? NPM_LATEST_URL : GITHUB_LATEST_URL
  const headers = { 'User-Agent': `mcmate/${version ?? '0.0.0'}`, Accept: source === 'npm' ? 'application/json' : 'application/vnd.github+json' }
  let timer
  try {
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
    const request = (async () => {
      const r = await fetchImpl(url, { headers, ...(signal ? { signal } : {}) })
      if (!r || !r.ok) return null
      const j = await r.json()
      const v = source === 'npm' ? j?.version : j?.tag_name
      return typeof v === 'string' && v.length <= 64 ? normalizeVersion(v) : null
    })().catch(() => null)
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([request, guard])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** One request and the cache write (also after a failure: checkedAt counts the attempt). Returns the new cache. */
export async function refreshCache({ root, source, version, fetchImpl, now = () => new Date(), timeoutMs } = {}) {
  const latest = await fetchLatest({ source, version, fetchImpl, timeoutMs })
  const data = { checkedAt: now().toISOString(), source, current: version ?? null, latest }
  writeCache(root, data)
  return data
}

// ---------------------------------------------------------------- checks used by the CLI

/**
 * Result for `status`, `doctor` and `mcmate update`:
 *   { enabled: false, reason, current }                         check off (reason: see updateCheckDisabled)
 *   { enabled: true, current, latest, source, checkedAt, available, fresh }
 * `wait`: when the cache is stale, ask the network now (at most `timeoutMs`); without it the cached answer is used.
 * `force`: explicit request (`mcmate update`): the off switches do not apply and the cache is not used.
 */
export async function checkForUpdate({ root, kind, version, env, hostEnv, fetchImpl, now = () => new Date(), wait = true, force = false, timeoutMs } = {}) {
  const reason = force ? (version ? null : 'private') : updateCheckDisabled({ version, env, hostEnv })
  if (reason) return { enabled: false, reason, current: version ?? null }
  const source = updateSource(kind)
  let cache = force ? null : readCache(root)
  let fresh = cacheFresh(cache, { source, now: now(), version })
  if (force && wait) {
    cache = await refreshCache({ root, source, version, fetchImpl, now, timeoutMs })
    fresh = true
  } else if (!fresh && wait) {
    // One step: check the cache, ask the network and write the cache under the lock. A caller that waited for the lock
    // finds the cache the first one wrote; when the lock stays busy there is no request (the cached answer, if any, is used).
    const release = await acquireCheckLock(root, { waitMs: (timeoutMs ?? FETCH_TIMEOUT_MS) + 1000 })
    try {
      cache = readCache(root)
      fresh = cacheFresh(cache, { source, now: now(), version })
      if (!fresh && release) {
        cache = await refreshCache({ root, source, version, fetchImpl, now, timeoutMs })
        fresh = true
      }
    } finally {
      release?.()
    }
  }
  const latest = cache && cache.source === source ? cache.latest ?? null : null
  return { enabled: true, current: version, latest, source, checkedAt: cache?.checkedAt ?? null, available: isNewer(latest, version), fresh }
}

/**
 * `mcmate start`: never touches the network. Returns null when the check is off, else
 * { current, latest, available, refresh } where `refresh` says the cache is stale (start a background refresh).
 */
export function startNotice({ root, kind, version, env, hostEnv, now = () => new Date() } = {}) {
  if (updateCheckDisabled({ version, env, hostEnv })) return null
  const source = updateSource(kind)
  const cache = readCache(root)
  const latest = cache && cache.source === source ? cache.latest : null
  return { current: version, latest, source, available: isNewer(latest, version), refresh: !cacheFresh(cache, { source, now: now(), version }) }
}

/**
 * `mcmate start`, before it starts the background refresh: records the attempt now (checkedAt = now, the cached
 * release of the same source kept), so a second start within the refresh window does not send a second request.
 * Returns false when the cache cannot be written (then a refresh could not record its answer either).
 */
export function recordAttempt({ root, source, version, now = () => new Date() } = {}) {
  const prev = readCache(root)
  return writeCache(root, { checkedAt: now().toISOString(), source, current: version ?? null, latest: prev && prev.source === source ? prev.latest ?? null : null })
}

/**
 * Starts this file detached to refresh the cache (no window, no output, not waited for; the CLI may exit at once).
 * Returns the child or null; never throws.
 */
export function spawnRefresh({ spawnImpl, execPath = process.execPath, root, source, version, env } = {}) {
  try {
    const child = spawnImpl(execPath, [UPDATE_CHECK_FILE, '--refresh', root, source, version], { detached: true, stdio: 'ignore', windowsHide: true, ...(env ? { env } : {}) })
    child?.on?.('error', () => {})
    child?.unref?.()
    return child ?? null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- script entry (background refresh)

function isMain() {
  try { return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === UPDATE_CHECK_FILE } catch { return false }
}

if (isMain() && process.argv[2] === '--refresh') {
  const [root, source, version] = process.argv.slice(3)
  if (root && (source === 'npm' || source === 'github') && normalizeVersion(version)) {
    // Exit as soon as the cache is written: a request the abort signal cannot end at once (a pending DNS lookup, an
    // unread response body) must not keep this hidden process alive past the 2 s limit.
    refreshCache({ root, source, version, fetchImpl: globalThis.fetch }).catch(() => {}).finally(() => process.exit(0))
  }
}
