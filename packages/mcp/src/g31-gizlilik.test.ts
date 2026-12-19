// Görev 31 (C6, C7b): GET /status gives the position, the players nearby, the inventory, the account name, health and
// food only to a request with the event key (x-mcai-olay); without it only the non-sensitive fields. /health stays
// open. The plugin `remember` tool refuses coordinates (its description always promised that; nothing checked it).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { startStatusServer, statusKeysFromEnv, type StatusBody } from './status-server.js'
import { NotePathError, noteAppend } from './plugin-notes.js'

const KEY = 'k'.repeat(40)
const SENSITIVE = ['username', 'health', 'food', 'position', 'dimension', 'inventorySummary', 'nearbyPlayers', 'skyLight', 'advice']
const body = (): StatusBody => ({
  connected: true, username: 'Bot', health: 20, food: 18, position: { x: 120, y: 64, z: -40 }, dimension: 'overworld', activity: 'job:resource.mine',
  inventorySummary: [{ name: 'oak_log', count: 3 }], nearbyPlayers: [{ name: 'Alice', distance: 4 }], time: { epochMs: 1, timeOfDay: 1000, dayPhase: 'day' },
  connectionState: 'connected', skyLight: 15, advice: ['craft a pickaxe'], job: { id: 'j1', skillId: 'resource.mine', state: 'running' }, lastJob: null
})

async function freePort (): Promise<number> {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as any).port; s.close(() => resolve(port)) }) })
}

async function server (keys: () => readonly string[]): Promise<{ url: string, close: () => void }> {
  const port = await freePort()
  const s = startStatusServer(port, body, () => undefined, { statusKeys: keys })!
  await new Promise((resolve) => s.once('listening', resolve))
  return { url: `http://127.0.0.1:${port}`, close: () => s.close() }
}

const get = async (url: string, headers: Record<string, string> = {}): Promise<{ status: number, json: any }> => {
  const r = await fetch(url, { headers })
  return { status: r.status, json: await r.json() }
}

test('C6 /status: without the key only the non-sensitive fields; with the key the full body', async () => {
  const s = await server(() => [KEY])
  try {
    const open = await get(`${s.url}/status`)
    assert.equal(open.status, 200)
    for (const f of SENSITIVE) assert.ok(!(f in open.json), `no ${f} without the key`)
    assert.equal(open.json.connected, true)
    assert.equal(open.json.activity, 'job:resource.mine')
    assert.equal(open.json.connectionState, 'connected')
    assert.deepEqual(open.json.job, { id: 'j1', skillId: 'resource.mine', state: 'running' })
    assert.equal(open.json.lastJob, null)
    assert.deepEqual(open.json.time, { epochMs: 1, timeOfDay: 1000, dayPhase: 'day' })
    assert.ok(!JSON.stringify(open.json).includes('Alice') && !JSON.stringify(open.json).includes('-40'))
    const wrong = await get(`${s.url}/status`, { 'x-mcai-olay': 'w'.repeat(40) })
    for (const f of SENSITIVE) assert.ok(!(f in wrong.json), `no ${f} with a wrong key`)
    const short = await get(`${s.url}/status`, { 'x-mcai-olay': 'k' })
    assert.ok(!('position' in short.json), 'a prefix of the key is not the key')
    const full = await get(`${s.url}/status`, { 'x-mcai-olay': KEY })
    assert.deepEqual(full.json, body())
    assert.deepEqual((await get(`${s.url}/health`)).json, { ok: true }, '/health stays open')
  } finally { s.close() }
})

test('C6 /status: no key configured: nobody gets the sensitive fields (an empty header does not match)', async () => {
  const s = await server(() => [])
  try {
    const headers: Array<Record<string, string>> = [{}, { 'x-mcai-olay': '' }, { 'x-mcai-olay': KEY }]
    for (const h of headers) {
      const r = await get(`${s.url}/status`, h)
      assert.equal(r.status, 200)
      assert.ok(!('position' in r.json) && !('nearbyPlayers' in r.json), JSON.stringify(h))
    }
  } finally { s.close() }
})

test('C6 key sources: MCAI_OLAY_ANAHTARI (standalone) and the hub key file MCMATE_EVENT_HUB_KEY_FILE (plugin), read per request', () => {
  const keysFrom = statusKeysFromEnv
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g31-key-'))
  try {
    const file = path.join(dir, 'olay-anahtari')
    const fileKey = 'f'.repeat(48)
    assert.deepEqual(keysFrom({}), [])
    assert.deepEqual(keysFrom({ MCAI_OLAY_ANAHTARI: KEY }), [KEY])
    assert.deepEqual(keysFrom({ MCAI_OLAY_ANAHTARI: 'short' }), [], 'a value that is not a key shape is ignored')
    assert.deepEqual(keysFrom({ MCMATE_EVENT_HUB_KEY_FILE: file }), [], 'missing file: no key')
    fs.writeFileSync(file, fileKey + '\n')
    assert.deepEqual(keysFrom({ MCMATE_EVENT_HUB_KEY_FILE: file }), [fileKey])
    assert.deepEqual(keysFrom({ MCAI_OLAY_ANAHTARI: KEY, MCMATE_EVENT_HUB_KEY_FILE: file }), [KEY, fileKey])
    fs.writeFileSync(file, 'not a key\n')
    assert.deepEqual(keysFrom({ MCMATE_EVENT_HUB_KEY_FILE: file }), [])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('C7b remember: a note line with coordinates is refused with the reason; other lines are written', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g31-notes-'))
  try {
    const o = { root, maxBytes: 4000 }
    for (const line of ['base 120 64 -40', 'Our base is at x: 120 z: -40', 'koordinat: 120 -40', 'stash 10, 64, -20']) {
      assert.throws(() => noteAppend(o, 'memory.md', line), (e: unknown) => e instanceof NotePathError && /coordinates/i.test(e.message), line)
    }
    assert.ok(!fs.existsSync(path.join(root, 'memory.md')), 'nothing written')
    assert.equal(noteAppend(o, 'memory.md', 'Alice likes oak houses and has 3 cats').status, 'created')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
