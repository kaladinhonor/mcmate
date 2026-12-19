// Gorev 7 M1 (E1): guvenli cikis kapisi. Sahte saat + sahte bot; durum ucu POST /safe-quit.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { clampWaitSec, combatTag, runSafeQuit, safeQuitOptions, shutdownWaitSec, singleFlight, type CombatSnapshot, type SafeQuitDeps } from './safe-quit.js'
import { startStatusServer, type StatusBody } from './status-server.js'

/** Fake bot + clock: sleep advances the clock; `script(t)` changes the combat state over time. */
function fake(options: { connected?: boolean; combat?: (t: number) => CombatSnapshot; dropAt?: number; quitThrows?: boolean } = {}) {
  let t = 1_000_000
  const start = t
  const calls: string[] = []
  let connected = options.connected ?? true
  const deps: SafeQuitDeps = {
    now: () => t,
    sleep: async (ms) => { t += ms; if (options.dropAt !== undefined && t - start >= options.dropAt) connected = false },
    connected: () => connected,
    cancelWork: async () => { calls.push('cancel') },
    combat: () => options.combat?.(t - start) ?? {},
    closeWindows: async () => { calls.push('windows') },
    quit: async () => { calls.push('quit'); if (options.quitThrows) throw new Error('socket'); connected = false },
    log: (line) => { calls.push(`log:${line.faz}`) }
  }
  return { deps, calls, start, elapsed: () => t - start }
}
const opts = (over: Partial<ReturnType<typeof safeQuitOptions>> = {}) => ({ ...safeQuitOptions({}, 60), ...over })

test('no combat: stop work, close windows, quit at once', async () => {
  const f = fake()
  const r = await runSafeQuit(f.deps, opts())
  assert.deepEqual(r, { ok: true, bekledMs: 0, neden: 'temiz' })
  assert.deepEqual(f.calls.filter((c) => !c.startsWith('log')), ['cancel', 'windows', 'quit'])
})

test('hit by a player 5 s ago: waits until the 30 s tag ends, reflexes untouched, then quits', async () => {
  const f = fake({ combat: (dt) => ({ lastHit: { at: 1_000_000 - 5_000, player: true } }) })
  const r = await runSafeQuit(f.deps, opts())
  assert.equal(r.ok, true)
  assert.equal(r.neden, 'savas_bitti')
  assert.equal(r.etiket, 'pvp')
  assert.ok(r.bekledMs >= 25_000 && r.bekledMs <= 26_000, String(r.bekledMs))
  assert.deepEqual(f.calls.filter((c) => !c.startsWith('log')), ['cancel', 'windows', 'quit'])
})

test('a mob keeps hitting: waits at most maxBekleSn, then quits anyway (ok=false, zaman_asimi)', async () => {
  const f = fake({ combat: (dt) => ({ lastHit: { at: 1_000_000 + dt - 500, player: false } }) })
  const r = await runSafeQuit(f.deps, opts({ maxWaitMs: 10_000 }))
  assert.deepEqual(r, { ok: false, bekledMs: 10_000, neden: 'zaman_asimi', etiket: 'dusman' })
  assert.ok(f.calls.includes('quit'))
})

test('fighting reflex without a recent hit counts; ends when the fight ends', async () => {
  const f = fake({ combat: (dt) => ({ fighting: dt < 4_000 }) })
  const r = await runSafeQuit(f.deps, opts())
  assert.equal(r.neden, 'savas_bitti')
  assert.equal(r.etiket, 'savas')
  assert.equal(r.bekledMs, 4_000)
})

test('disconnected meanwhile (death kick, server stop): no quit call; not connected at all: nothing', async () => {
  const f = fake({ combat: () => ({ fighting: true }), dropAt: 3_000 })
  const r = await runSafeQuit(f.deps, opts())
  assert.equal(r.neden, 'baglanti_koptu')
  assert.ok(!f.calls.includes('quit'))
  const g = fake({ connected: false })
  assert.deepEqual(await runSafeQuit(g.deps, opts()), { ok: true, bekledMs: 0, neden: 'bagli_degil' })
  assert.deepEqual(g.calls, [])
})

test('MCMATE_SAFE_QUIT=0: old immediate quit even under a tag; quit error -> ok=false, hata', async () => {
  const f = fake({ combat: () => ({ fighting: true }) })
  const r = await runSafeQuit(f.deps, safeQuitOptions({ MCMATE_SAFE_QUIT: '0' }, 60))
  assert.deepEqual(r, { ok: true, bekledMs: 0, neden: 'kapali' })
  assert.deepEqual(f.calls, ['cancel', 'quit'])
  const g = fake({ quitThrows: true })
  assert.equal((await runSafeQuit(g.deps, opts())).neden, 'hata')
})

test('limits: maxBekleSn default 60, clamped 0..120; tag length and shutdown gate from env', () => {
  assert.equal(clampWaitSec(undefined), 60)
  assert.equal(clampWaitSec('abc'), 60)
  assert.equal(clampWaitSec(500), 120)
  assert.equal(clampWaitSec(-3), 0)
  assert.equal(clampWaitSec('15'), 15)
  assert.equal(safeQuitOptions({}, 999).maxWaitMs, 120_000)
  assert.equal(safeQuitOptions({ MCMATE_COMBAT_TAG_SEC: '10' }, 60).combatTagMs, 10_000)
  assert.equal(shutdownWaitSec({}), 20)
  assert.equal(shutdownWaitSec({ MCMATE_SAFE_QUIT_CLOSE_SEC: '0' }), 0)
  assert.equal(combatTag({ lastHit: { at: 0, player: true } }, 30_000, 30_000), undefined, 'tag ends after 30 s')
  assert.equal(combatTag({ lastHit: { at: 1, player: true } }, 30_000, 30_000), 'pvp')
  assert.equal(combatTag({ hazard: true }, 30_000, 30_000), 'tehlike', 'in lava / burning: wait for the escape reflex')
})

test('single flight: a second request during the wait gets the same result', async () => {
  let runs = 0
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const fn = singleFlight(async () => { runs++; await gate; return runs })
  const a = fn(); const b = fn()
  release()
  assert.deepEqual(await Promise.all([a, b]), [1, 1])
  assert.equal(runs, 1)
})

const statusBody = (): StatusBody => ({
  connected: true, username: 'Bot', health: 20, food: 18, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', activity: 'idle',
  inventorySummary: [], nearbyPlayers: [], time: { epochMs: 1, timeOfDay: 1000, dayPhase: 'day' }
})

test('status endpoint POST /safe-quit: same key/JSON/Host checks as /cancel, body passed, {ok, bekledMs, neden} back', async () => {
  const port = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)) }) })
  const seen: Array<Record<string, unknown>> = []
  const server = startStatusServer(port, statusBody, () => undefined, {
    cancel: () => ({}),
    cancelKey: 'k123',
    safeQuit: async (input) => { seen.push(input); return { ok: true, bekledMs: 1234, neden: 'savas_bitti' } }
  })!
  await new Promise((resolve) => server.once('listening', resolve))
  const url = `http://127.0.0.1:${port}/safe-quit`
  const J = { 'content-type': 'application/json' }
  assert.equal((await fetch(url, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'wrong' }, body: '{}' })).status, 403)
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-mcmate-cancel-key': 'k123' }, body: '{}' })).status, 415)
  assert.equal((await fetch(url, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'k123' }, body: '{nope' })).status, 400)
  assert.equal(seen.length, 0)
  const ok = await fetch(url, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'k123' }, body: JSON.stringify({ maxBekleSn: 45 }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, bekledMs: 1234, neden: 'savas_bitti' })
  assert.deepEqual(seen, [{ maxBekleSn: 45 }])
  server.close()
  // Without a handler (or a key) the route does not exist.
  const port2 = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)) }) })
  const bare = startStatusServer(port2, statusBody, () => undefined, { cancel: () => ({}), cancelKey: 'k123' })!
  await new Promise((resolve) => bare.once('listening', resolve))
  assert.equal((await fetch(`http://127.0.0.1:${port2}/safe-quit`, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'k123' }, body: '{}' })).status, 404)
  bare.close()
})
