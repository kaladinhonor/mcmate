// Release review G33 (D05): concurrent daily update checks in one data root make one registry request, not one each.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NPM_LATEST_URL, acquireCheckLock, cachePath, checkForUpdate, lockPath, readCache } from '../mcmate/update-check.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g33-lock-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = () => new Date('2026-12-19T10:00:00.000Z')

/** Registry fake with a delay (the window in which a second caller used to slip through). */
function slowRegistry(delayMs = 30, version = '0.2.0') {
  const calls = []
  const fn = async (url) => {
    calls.push(String(url))
    await new Promise((r) => setTimeout(r, delayMs))
    if (url === NPM_LATEST_URL) return { ok: true, status: 200, json: async () => ({ version }) }
    throw new Error(`unexpected url ${url}`)
  }
  fn.calls = calls
  return fn
}

const args = (root, fetchImpl, o = {}) => ({ root, kind: 'npm', version: '0.1.1', hostEnv: {}, fetchImpl, now: NOW, ...o })

test('two concurrent checks in the same data root: one request, both get the answer, no lock left behind', async () => {
  const root = tmp()
  const net = slowRegistry(30)
  const [a, b] = await Promise.all([checkForUpdate(args(root, net)), checkForUpdate(args(root, net))])
  assert.equal(net.calls.length, 1)
  for (const r of [a, b]) assert.deepEqual([r.latest, r.available], ['0.2.0', true])
  assert.equal(readCache(root).latest, '0.2.0')
  assert.equal(fs.existsSync(lockPath(root)), false)
  // A third, later call reads the cache.
  await checkForUpdate(args(root, net))
  assert.equal(net.calls.length, 1)
})

test('five concurrent checks: still one request', async () => {
  const root = tmp()
  const net = slowRegistry(30)
  await Promise.all(Array.from({ length: 5 }, () => checkForUpdate(args(root, net))))
  assert.equal(net.calls.length, 1)
})

test('the lock is removed after a failed request, and the failed attempt is cached', async () => {
  const root = tmp()
  const net = async () => { throw new Error('ECONNREFUSED') }
  const r = await checkForUpdate(args(root, net))
  assert.equal(r.latest, null)
  assert.equal(fs.existsSync(lockPath(root)), false)
  assert.equal(readCache(root).latest, null)
})

test('a stale lock (crashed process) is taken over; a busy lock makes a caller skip the network', async () => {
  const root = tmp()
  fs.mkdirSync(path.dirname(lockPath(root)), { recursive: true })
  fs.writeFileSync(lockPath(root), '1')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lockPath(root), old, old)
  const net = slowRegistry(5)
  const r = await checkForUpdate(args(root, net))
  assert.equal(net.calls.length, 1, 'stale lock did not block')
  assert.equal(r.latest, '0.2.0')
  assert.equal(fs.existsSync(lockPath(root)), false)

  const busy = tmp()
  const held = await acquireCheckLock(busy)
  const net2 = slowRegistry(5)
  const t0 = Date.now()
  const s = await checkForUpdate(args(busy, net2, { timeoutMs: 50 }))
  assert.equal(net2.calls.length, 0, 'busy lock: no request')
  assert.equal(s.latest, null)
  assert.ok(Date.now() - t0 < 2500)
  held()
  assert.equal(fs.existsSync(lockPath(busy)), false)
})

test('explicit `mcmate update` (force) still asks the network even when a fresh cache exists', async () => {
  const root = tmp()
  const net = slowRegistry(5)
  await checkForUpdate(args(root, net))
  const f = await checkForUpdate(args(root, net, { force: true }))
  assert.equal(net.calls.length, 2)
  assert.equal(f.latest, '0.2.0')
  assert.equal(fs.existsSync(cachePath(root)), true)
})
