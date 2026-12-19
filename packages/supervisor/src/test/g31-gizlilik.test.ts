// Görev 31 (C5, C6): the supervisor reads the MCP /status with the event key (x-mcmate-event-key), so it keeps the inventory,
// the players nearby and the position the MCP now gives only to keyed requests; privacy.coordinates.discord is applied
// in both modes (the voice bridge masks Discord text), so it is no longer in the "not applied" start-up warning.
import { TEST_SETTINGS } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor } from '../supervisor.js'
import { SETTINGS_FIELDS, unappliedSettings } from '../settings/runtime.js'

void TEST_SETTINGS
const KEY = 'k'.repeat(40)

test('C6 mcpDurum: GET /status carries the event key header; without a configured key none', async (t) => {
  const seen: Array<string | undefined> = []
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/status') seen.push(req.headers['x-mcmate-event-key'] as string | undefined)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ connected: true, activity: 'idle' }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  t.after(() => srv.close())
  const port = (srv.address() as { port: number }).port
  const mcp = { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: String(port) } } }
  const ayarlar = loadAyarlar() as Ayarlar
  const make = (o: { olayAnahtari?: string }) =>
    new Supervisor({ ayarlar, mcp, logDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-g31-')), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, ...o })
  // stop() may ask the endpoint again; only the answer to each direct call is compared.
  const keyed = make({ olayAnahtari: KEY })
  assert.deepEqual(await keyed.mcpDurum(), { connected: true, activity: 'idle' })
  assert.equal(seen.at(-1), KEY)
  await keyed.stop()
  const bare = make({})
  assert.ok(await bare.mcpDurum())
  assert.equal(seen.at(-1), undefined)
  assert.ok(seen.length >= 2)
  await bare.stop()
})

test('C5 settings table: privacy.coordinates.discord is applied in both modes; no start-up warning for false', () => {
  assert.deepEqual({ standalone: SETTINGS_FIELDS['privacy.coordinates.discord']?.standalone, plugin: SETTINGS_FIELDS['privacy.coordinates.discord']?.plugin }, { standalone: 'applied', plugin: 'applied' })
  const cfg = { privacy: { coordinates: { discord: false } } }
  for (const mode of ['standalone', 'plugin'] as const)
    assert.ok(!unappliedSettings(cfg, mode).some((u) => u.field === 'privacy.coordinates.discord'), mode)
})
