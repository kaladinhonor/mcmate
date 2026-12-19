// Gorev 31 (Dalga C): x-mcai-olay / x-mcai-iptal were renamed to x-mcmate-event-key / x-mcmate-cancel-key and the
// Turkish env names to MCMATE_*. For one release the event API accepts the old header with one warning line, clients
// send both headers, and migrateLegacyEnv warns once per old name and copies the value to the new one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startEventApi, olayBasliklari, OLAY_BASLIK, ESKI_OLAY_BASLIK } from '../http-api.js'
import { iptalBasliklari, IPTAL_BASLIK, ESKI_IPTAL_BASLIK, guvenliCikisAcik } from '../safe-exit.js'
import { RENAMED_ENV, renamedEnvWarnings, migrateLegacyEnv } from '../env-compat.js'

const KEY = 'a'.repeat(40)

test('G31 event API: new and old header both accepted; one warning line per server; the new header wins', async () => {
  const warns: string[] = []
  let events = 0
  let shutdowns = 0
  const srv = await startEventApi('127.0.0.1', 0, { onEvent: () => (events++, { accepted: true }), health: () => ({ ok: true, state: 'idle', model: 'x' }), shutdown: () => void shutdowns++ }, { anahtar: KEY, warn: (m) => warns.push(m) })
  const port = (srv.address() as { port: number }).port
  const post = (h: Record<string, string>, yol = '/event') =>
    fetch(`http://127.0.0.1:${port}${yol}`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ source: 'system', text: 'x' }) }).then((r) => r.status)
  try {
    assert.equal(await post({ 'x-mcmate-event-key': KEY }), 202)
    assert.deepEqual(warns, [], 'the new header makes no warning')
    assert.equal(await post({ 'x-mcai-olay': KEY }), 202)
    assert.equal(await post({ 'x-mcai-olay': KEY }), 202)
    assert.equal(await post({ 'x-mcai-olay': 'b'.repeat(40) }), 401)
    assert.equal(await post({ 'x-mcmate-event-key': 'b'.repeat(40), 'x-mcai-olay': KEY }), 401, 'a wrong new key is not rescued by the old one')
    assert.equal(await post(olayBasliklari(KEY)), 202, 'what clients send now')
    assert.equal(await post({ 'x-mcai-olay': KEY }, '/shutdown'), 202, '/shutdown takes the old header too')
    assert.deepEqual(warns, ['WARNING: a request used the old header x-mcai-olay; send x-mcmate-event-key (the old name works until the next release)'])
    assert.ok(!warns.join('').includes(KEY), 'the key is never logged')
    assert.equal(events, 4)
  } finally {
    srv.close()
  }
})

test('G31 clients send both header names with the same key', () => {
  assert.equal(OLAY_BASLIK, 'x-mcmate-event-key')
  assert.equal(ESKI_OLAY_BASLIK, 'x-mcai-olay')
  assert.deepEqual(olayBasliklari('k'), { 'x-mcmate-event-key': 'k', 'x-mcai-olay': 'k' })
  assert.equal(IPTAL_BASLIK, 'x-mcmate-cancel-key')
  assert.equal(ESKI_IPTAL_BASLIK, 'x-mcai-iptal')
  assert.deepEqual(iptalBasliklari('k'), { 'x-mcmate-cancel-key': 'k', 'x-mcai-iptal': 'k' })
})

test('G31 safe quit switch: the old name works, the new one wins', () => {
  assert.equal(guvenliCikisAcik({}), true)
  assert.equal(guvenliCikisAcik({ MCMATE_SAFE_QUIT: '0' }), false)
  assert.equal(guvenliCikisAcik({ MCAI_GUVENLI_CIKIS: '0' }), false)
  assert.equal(guvenliCikisAcik({ MCAI_GUVENLI_CIKIS: '0', MCMATE_SAFE_QUIT: '1' }), true)
})

test('G31 migrateLegacyEnv: one warning per old name, value copied, silent when both are set', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g31-renamed-'))
  const env: NodeJS.ProcessEnv = { MCAI_OLAY_ANAHTARI: 'k', MCAI_LOG_DIR: 'off', MCMATE_STATE_FILE: 'n.json', MCAI_STATE_FILE: 'o.json' }
  const warns: string[] = []
  migrateLegacyEnv(root, env, (m) => warns.push(m))
  const renamed = warns.filter((w) => w.includes('was renamed to'))
  assert.deepEqual(renamed, [
    'WARNING: MCAI_OLAY_ANAHTARI was renamed to MCMATE_EVENT_KEY; the old name works until the next release',
    'WARNING: MCAI_LOG_DIR was renamed to MCMATE_LOG_DIR; the old name works until the next release',
  ])
  assert.equal(env.MCMATE_EVENT_KEY, 'k')
  assert.equal(env.MCMATE_LOG_DIR, 'off')
  assert.equal(env.MCMATE_STATE_FILE, 'n.json', 'an explicit new value is not overwritten')
  assert.deepEqual(renamedEnvWarnings(env), [], 'a child that inherits the copied env stays silent')
  for (const [o, n] of Object.entries(RENAMED_ENV)) assert.ok(n.startsWith('MCMATE_') && o.startsWith('MCAI_'), `${o} -> ${n}`)
})
