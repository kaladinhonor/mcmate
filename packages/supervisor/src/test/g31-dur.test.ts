// Görev 31 (A-DUR): the supervisor's model-free "stop".
//  - M7: durIstegiMi is the voice bridge's rule (ses/src/stop.js, the shared corpus ses/test/stop-corpus.json); the
//    four-copy contract is tools/test/g31-dur-stop-rule.test.mjs. Before Görev 31 the supervisor kept the older word
//    list: an in-game "vazgeç", "durdur" or "cancel" was not a stop.
//  - The short answer to a stop ("Durdum.") and the note to the model follow the install `language` setting.
//  - M6: the stop gate's free list is the MCP passive list cut to the tools the supervisor offers (the contract with
//    the MCP build is tools/test/g31-dur-lists.test.mjs).
//  - Removed switch: MCMATE_STOP_LEGACY is ignored.
import { ALICE_DISCORD, TEST_SETTINGS, TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, setInstallSettings, type Ayarlar } from '../config.js'
import { parseSettings } from '../settings/schema.js'
import { Supervisor } from '../supervisor.js'
import { formatEvent, parseEvent } from '../event-queue.js'
import { durCevabi, durIstegiMi } from '../status.js'
import { STOP_GATE_FREE_TOOLS } from '../stop-gate.js'
import { MINECRAFT_TOOL_NAMES } from '../permissions.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const NAMES = ['Botley']

test('G31 M7: the supervisor takes the newer stop words too (vazgeç, durdur, cancel, abort, please stop, halt)', () => {
  for (const s of ['vazgeç', 'durdur', 'durdurun', 'cancel', 'abort', 'please stop', 'stop it', 'halt', 'freeze', 'stop playing', 'Botley vazgeç'])
    assert.equal(durIstegiMi(s, NAMES, {}), true, s)
  for (const s of ['ağacı kes', 'vazgeçme', 'keep playing', 'please', 'it', 'playing', 'cancel the order and dig'])
    assert.equal(durIstegiMi(s, NAMES, {}), false, s)
})

test('G31: MCMATE_STOP_LEGACY=1 is ignored (the current rule decides)', () => {
  const env = { MCMATE_STOP_LEGACY: '1' }
  assert.equal(durIstegiMi('botleyim dur', NAMES, env), true, 'the old pattern missed a suffixed wake name')
  assert.equal(durIstegiMi('vazgeç', NAMES, env), true)
  assert.equal(durIstegiMi('dur bakalım', NAMES, env), false)
})

test('G31: the stop answer and the model note follow the language setting', () => {
  assert.equal(durCevabi('tr', true).cevap, 'Durdum.')
  assert.equal(durCevabi('tr-TR', false).cevap, 'Durmaya çalıştım ama oyundaki işe ulaşamadım.')
  assert.equal(durCevabi('en', true).cevap, 'Stopped.')
  assert.equal(durCevabi('de', true).cevap, 'Stopped.', 'a language without its own text falls back to English')
  assert.match(durCevabi('en', false).cevap, /could not reach/)
  assert.match(durCevabi('tr', true).not('Alice'), /Alice dur dedi; süren iş modelsiz iptal edildi ve "Durdum" denildi/)
  assert.match(durCevabi('en', true).not('Alice'), /Alice said stop; the running job was cancelled without the model and "Stopped\." was said/)
})

function fakeServer(): Promise<{ srv: http.Server; port: number; bodies: { url?: string; body: string }[] }> {
  const bodies: { url?: string; body: string }[] = []
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      bodies.push({ url: req.url, body: b })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: (srv.address() as { port: number }).port, bodies })))
}

async function stopAnswer(language: string): Promise<{ said: string; note: string }> {
  const mcp = await fakeServer()
  const bridge = await fakeServer()
  setInstallSettings(parseSettings({ ...TEST_SETTINGS_INPUT, language }, 'g31 settings'))
  const s = new Supervisor({
    ayarlar: { ...AYAR, sesKoprusu: { url: `http://127.0.0.1:${bridge.port}`, zamanAsimiMs: 2000 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: String(mcp.port) } } },
    logDir: tmp('mcmate-g31-dur-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
  })
  try {
    const r = s.pushEvent(parseEvent({ source: 'discord_voice', discordId: ALICE_DISCORD, text: 'botley dur' }))
    assert.equal(r.modelsizDur, true)
    await s.sonModelsizDur
    const note = formatEvent(s.queue.shift()!)
    return { said: JSON.parse(bridge.bodies[0]!.body).text, note }
  } finally {
    await s.stop()
    mcp.srv.close()
    bridge.srv.close()
    setInstallSettings(TEST_SETTINGS)
  }
}

test('G31: "Durdum." with language tr, "Stopped." with language en (the model note too)', async () => {
  const tr = await stopAnswer('tr')
  assert.equal(tr.said, 'Durdum.')
  assert.match(tr.note, /Alice dur dedi/)
  const en = await stopAnswer('en')
  assert.equal(en.said, 'Stopped.')
  assert.match(en.note, /Alice said stop/)
  assert.doesNotMatch(en.note, /dur dedi/)
})

test('G31 M6: the stop gate frees the MCP passive tools the supervisor offers, and nothing else of the minecraft server', () => {
  const free = [...STOP_GATE_FREE_TOOLS].filter((t) => t.startsWith('mcp__minecraft__')).map((t) => t.slice('mcp__minecraft__'.length))
  for (const t of free) assert.ok((MINECRAFT_TOOL_NAMES as readonly string[]).includes(t), t)
  for (const t of ['list_skills', 'registry_snapshot', 'learning_status', 'capability_status', 'last_death', 'list_projects', 'redstone_synthesize', 'coordination_list_tasks'])
    assert.equal((MINECRAFT_TOOL_NAMES as readonly string[]).includes(t), false, `${t}: not offered to the supervisor's model, so not in the gate list`)
})
