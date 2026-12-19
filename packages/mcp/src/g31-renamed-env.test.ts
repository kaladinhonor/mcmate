// Gorev 31 (Dalga C): Turkish env names and the x-mcai-* headers were renamed to English MCMATE_* / x-mcmate-*.
// For one release the old name still works: every reader takes the new name first and falls back to the old one,
// and the status server accepts the old header with one warning line per server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { startStatusServer, statusKeysFromEnv, type StatusBody } from './status-server.js'
import { realServerPermit, realServerLockDenial } from './real-server-lock.js'
import { resolveStateFile } from './connection-state.js'
import { debugTraceOptionsFromEnv } from './debug-trace.js'
import { loginQuietWaterBreak } from './login-quiet.js'
import { resolveLogDir, sessionTag } from './mcp-log.js'
import { safeQuitOptions, shutdownWaitSec } from './safe-quit.js'
import { selfQuitOptionsFromEnv } from './self-quit.js'
import { setbackStormOptionsFromEnv, setbackStormPushEnabled, setbackWaterExitEnabled, emergencyMoveAllowed } from './setback-storm.js'
import { EventPusher, type FetchLike } from './event-push.js'

const KEY = 'a'.repeat(40)

test('G31 readers: the old name still works, the new name wins when both are set', () => {
  const x = path.resolve(tmpdir(), 'g31-old.json'), y = path.resolve(tmpdir(), 'g31-new.json')
  assert.equal(resolveStateFile({ MCAI_STATE_FILE: x }), x)
  assert.equal(resolveStateFile({ MCAI_STATE_FILE: x, MCMATE_STATE_FILE: y }), y)
  assert.equal(resolveLogDir({ MCAI_LOG_DIR: 'off' }), undefined)
  assert.equal(resolveLogDir({ MCAI_LOG_DIR: 'off', MCMATE_LOG_DIR: x }), x)
  assert.equal(sessionTag({ MCAI_OTURUM_ETIKETI: 'sup-1' }, 7), 'sup-1')
  assert.equal(sessionTag({ MCAI_OTURUM_ETIKETI: 'sup-1', MCMATE_SESSION_LABEL: 'sup-2' }, 7), 'sup-2')
  assert.equal(debugTraceOptionsFromEnv('f', { MCAI_LOOK_DEBUG_SENKRON: '1', MCAI_LOOK_DEBUG_HALKA: '3000' }).sync, true)
  assert.equal(debugTraceOptionsFromEnv('f', { MCAI_LOOK_DEBUG_HALKA: '3000' }).ringLines, 3000)
  assert.equal(debugTraceOptionsFromEnv('f', { MCAI_LOOK_DEBUG_SENKRON: '1', MCMATE_LOOK_DEBUG_SYNC: '0' }).sync, false)
  const water = { quietLeftMs: 9000, inWater: true, air: 3, lifeState: 'alive' }
  assert.equal(loginQuietWaterBreak(water, { MCAI_SESSIZLIK_SU_DELME: '0' }), false)
  assert.equal(loginQuietWaterBreak(water, { MCAI_SESSIZLIK_SU_DELME: '0', MCMATE_LOGIN_QUIET_WATER_ESCAPE: '1' }), true)
  assert.equal(safeQuitOptions({ MCAI_GUVENLI_CIKIS: '0' }, 60).enabled, false)
  assert.equal(safeQuitOptions({ MCAI_GUVENLI_CIKIS: '0', MCMATE_SAFE_QUIT: '1' }, 60).enabled, true)
  assert.equal(safeQuitOptions({ MCAI_SAVAS_ETIKETI_SN: '10' }, 60).combatTagMs, 10_000)
  assert.equal(shutdownWaitSec({ MCAI_GUVENLI_CIKIS_KAPANIS_SN: '0' }), 0)
  assert.equal(shutdownWaitSec({ MCAI_GUVENLI_CIKIS_KAPANIS_SN: '0', MCMATE_SAFE_QUIT_CLOSE_SEC: '5' }), 5)
  assert.equal(selfQuitOptionsFromEnv({ MCAI_KENDI_CIKIS: '0' }).enabled, false)
  assert.equal(selfQuitOptionsFromEnv({ MCAI_KENDI_CIKIS_KRITIK: '0' }).onCriticalStorm, false)
  assert.equal(selfQuitOptionsFromEnv({ MCAI_KENDI_CIKIS_BUTCE: '60' }).budgetCorrections, 60)
  assert.equal(selfQuitOptionsFromEnv({ MCAI_KENDI_CIKIS_BUTCE: '60', MCMATE_SELF_QUIT_BUDGET: '70' }).budgetCorrections, 70)
  assert.equal(selfQuitOptionsFromEnv({ MCAI_KENDI_CIKIS_PENCERE_SN: '120' }).budgetWindowMs, 120_000)
  assert.equal(selfQuitOptionsFromEnv({ MCAI_KENDI_CIKIS_BEKLE_SN: '5' }).maxWaitSec, 5)
  assert.equal(setbackStormOptionsFromEnv({ MCAI_SETBACK_BEKCI: '0' }).enabled, false)
  assert.equal(setbackStormOptionsFromEnv({ MCAI_SETBACK_BEKCI: '0', MCMATE_SETBACK_GUARD: '1' }).enabled, true)
  assert.equal(setbackStormPushEnabled({ MCAI_SETBACK_OLAY: '1' }), true)
  assert.equal(setbackStormPushEnabled({ MCAI_SETBACK_OLAY: '1', MCMATE_SETBACK_EVENT: '0' }), false)
  assert.equal(setbackWaterExitEnabled({ MCAI_SETBACK_SU_CIKIS: '0' }), false)
  assert.equal(emergencyMoveAllowed('escape_water', 15, { MCAI_SETBACK_SU_REFLEKS_ESKI: '1' }), true)
  assert.deepEqual(statusKeysFromEnv({ MCAI_OLAY_ANAHTARI: KEY }), [KEY])
  assert.deepEqual(statusKeysFromEnv({ MCAI_OLAY_ANAHTARI: KEY, MCMATE_EVENT_KEY: 'b'.repeat(40) }), ['b'.repeat(40)])
})

test('G31 real-server lock: the old permit name works; an empty value under either name keeps the lock closed', () => {
  const file = path.join(tmpdir(), 'install-root', 'bot', 'GERCEK-IZIN.txt')
  const exists = (f: string) => f === file
  const host = 'play.example.net'
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: host, MCAI_GERCEK_IZIN: file }, exists), undefined, 'old name still opens the lock')
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: host, MCMATE_REAL_SERVER_PERMIT: file }, exists), undefined)
  assert.equal(realServerPermit({ MCMATE_REAL_SERVER_PERMIT: ` ${file} ` }), file)
  // The supervisor blanks both names outside its --gercek path; a permit left under the other name must not open it.
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: host, MCAI_GERCEK_IZIN: '', MCMATE_REAL_SERVER_PERMIT: file }, exists)?.code, 'REAL_SERVER_LOCKED')
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: host, MCMATE_REAL_SERVER_PERMIT: '', MCAI_GERCEK_IZIN: file }, exists)?.code, 'REAL_SERVER_LOCKED')
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: host, MCMATE_REAL_SERVER_PERMIT: '  ', MCAI_GERCEK_IZIN: file }, exists)?.code, 'REAL_SERVER_LOCKED')
  assert.match(realServerLockDenial({ MINECRAFT_HOST: host })!.message, /MCMATE_REAL_SERVER_PERMIT is not set/)
})

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as any).port; s.close(() => resolve(port)) }) })
}

const body = (): StatusBody => ({
  connected: true, username: 'Bot', health: 20, food: 18, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', activity: 'idle',
  inventorySummary: [], nearbyPlayers: [], time: { epochMs: 1, timeOfDay: 1000, dayPhase: 'day' }
})

test('G31 status server: new and old headers both accepted; one warning line per old header name', async () => {
  const port = await freePort()
  const logs: string[] = []
  let cancels = 0
  const server = startStatusServer(port, body, (m) => logs.push(m), { cancel: () => { cancels++; return { cancelled: true } }, cancelKey: 'k123', statusKeys: () => [KEY] })!
  await new Promise((resolve) => server.once('listening', resolve))
  const url = `http://127.0.0.1:${port}`
  const warnings = () => logs.filter((l) => l.includes('old header'))
  try {
    const J = { 'content-type': 'application/json' }
    assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'k123' }, body: '{}' })).status, 200)
    assert.deepEqual(warnings(), [], 'the new header makes no warning')
    assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers: { ...J, 'x-mcai-iptal': 'k123' }, body: '{}' })).status, 200)
    assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers: { ...J, 'x-mcai-iptal': 'k123' }, body: '{}' })).status, 200)
    assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers: { ...J, 'x-mcai-iptal': 'wrong' }, body: '{}' })).status, 403)
    assert.equal(cancels, 3)
    assert.deepEqual(warnings(), ['[status] WARNING: a request used the old header x-mcai-iptal; send x-mcmate-cancel-key (the old name works until the next release)'])
    // The new header wins: a wrong new key is not rescued by a right old one.
    assert.equal((await fetch(`${url}/cancel`, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'wrong', 'x-mcai-iptal': 'k123' }, body: '{}' })).status, 403)

    const full = async (headers: Record<string, string>) => !((await (await fetch(`${url}/status`, { headers })).json()) as any).limited
    assert.equal(await full({ 'x-mcmate-event-key': KEY }), true)
    assert.equal(await full({ 'x-mcai-olay': KEY }), true)
    assert.equal(await full({ 'x-mcai-olay': KEY }), true)
    assert.equal(await full({ 'x-mcmate-event-key': 'w'.repeat(40), 'x-mcai-olay': KEY }), false)
    assert.equal(warnings().length, 2)
    assert.match(warnings()[1]!, /old header x-mcai-olay; send x-mcmate-event-key/)
    assert.ok(!logs.join('\n').includes(KEY) && !logs.join('\n').includes('k123'), 'keys never logged')
  } finally {
    server.close()
  }
})

test('G31 event push client: the old key name still works and both headers are sent', async () => {
  const sent: Record<string, string>[] = []
  const fetch: FetchLike = async (_url, init) => { sent.push(init.headers); return { ok: true, status: 202 } }
  const before = { n: process.env.MCMATE_EVENT_KEY, o: process.env.MCAI_OLAY_ANAHTARI }
  delete process.env.MCMATE_EVENT_KEY
  process.env.MCAI_OLAY_ANAHTARI = KEY
  try {
    new EventPusher({ url: 'http://127.0.0.1:1/event', fetch }).push({ kind: 'death', user: 'Bot', text: 'x', priority: 'next', data: {} })
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(sent[0]!['x-mcmate-event-key'], KEY)
    assert.equal(sent[0]!['x-mcai-olay'], KEY)
  } finally {
    if (before.n === undefined) delete process.env.MCMATE_EVENT_KEY; else process.env.MCMATE_EVENT_KEY = before.n
    if (before.o === undefined) delete process.env.MCAI_OLAY_ANAHTARI; else process.env.MCAI_OLAY_ANAHTARI = before.o
  }
})
