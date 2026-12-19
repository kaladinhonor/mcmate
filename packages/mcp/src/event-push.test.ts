// Görev 7 (Ajan C): EventPusher anahtar başlığı (Ö10) ve bastırma kuralı (§10-6). Ağ yok: sahte fetch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventPusher, type FetchLike } from './event-push.js'

function sahte() {
  const gonderilen: { headers: Record<string, string>; body: any }[] = []
  const fetch: FetchLike = async (_url, init) => {
    gonderilen.push({ headers: init.headers, body: JSON.parse(init.body) })
    return { ok: true, status: 202 }
  }
  return { fetch, gonderilen }
}
const bekle = () => new Promise((r) => setTimeout(r, 5))

test('Ö10: x-mcmate-event-key başlığı (seçenek ya da MCMATE_EVENT_KEY); geçersiz/eksik anahtarda başlık yok', async () => {
  const a = sahte()
  new EventPusher({ url: 'http://127.0.0.1:1/event', fetch: a.fetch, key: 'k'.repeat(48) }).push({ kind: 'death', user: 'Bot', text: 'x', priority: 'next', data: {} })
  await bekle()
  assert.equal(a.gonderilen[0]!.headers['x-mcmate-event-key'], 'k'.repeat(48))
  // G31: one release also sends the old header so an older supervisor keeps accepting the event.
  assert.equal(a.gonderilen[0]!.headers['x-mcai-olay'], 'k'.repeat(48))
  const eski = process.env.MCMATE_EVENT_KEY
  process.env.MCMATE_EVENT_KEY = 'e'.repeat(32)
  try {
    const b = sahte()
    new EventPusher({ url: 'http://127.0.0.1:1/event', fetch: b.fetch }).push({ kind: 'death', user: 'Bot', text: 'x', priority: 'next', data: {} })
    await bekle()
    assert.equal(b.gonderilen[0]!.headers['x-mcmate-event-key'], 'e'.repeat(32))
  } finally {
    if (eski === undefined) delete process.env.MCMATE_EVENT_KEY
    else process.env.MCMATE_EVENT_KEY = eski
  }
  const c = sahte()
  new EventPusher({ url: 'http://127.0.0.1:1/event', fetch: c.fetch, key: 'kısa' }).push({ kind: 'death', user: 'Bot', text: 'x', priority: 'next', data: {} })
  await bekle()
  assert.equal(c.gonderilen[0]!.headers['x-mcmate-event-key'], undefined)
  assert.equal(c.gonderilen[0]!.headers['x-mcai-olay'], undefined)
  assert.equal(c.gonderilen[0]!.headers['content-type'], 'application/json')
})

test('§10-6: sohbet türlerinde yalnız aynı metin 30 sn bastırılır; farklı ikinci mesaj gider; diğer türler tür|kişi', async () => {
  let t = 0
  const a = sahte()
  const p = new EventPusher({ url: 'http://127.0.0.1:1/event', fetch: a.fetch, now: () => t })
  const w = (text: string, kind: 'whisper' | 'mentioned_in_chat' | 'attacked_by_player' = 'whisper') => p.push({ kind, user: 'Bob', text, priority: 'next', data: {} })
  assert.equal(w('botley gel'), true)
  t = 5_000
  assert.equal(w('bir de odun getir'), true)
  assert.equal(w('botley  gel'), false)
  assert.equal(w('x', 'attacked_by_player'), true)
  assert.equal(w('y', 'attacked_by_player'), false)
  t = 40_000
  assert.equal(w('botley gel'), true)
  process.env.MCMATE_CHAT_SUPPRESS_LEGACY = '1'
  try {
    t = 100_000
    assert.equal(w('a'), true)
    assert.equal(w('b'), false)
  } finally {
    delete process.env.MCMATE_CHAT_SUPPRESS_LEGACY
  }
  await bekle()
})

test('§10-8: MCP log satırında süreç/oturum etiketi (MCMATE_SESSION_LABEL ya da mcp-<pid>)', async () => {
  const { FileLog, sessionTag } = await import('./mcp-log.js')
  const { mkdtempSync, readFileSync, readdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  assert.equal(sessionTag({}, 42), 'mcp-42')
  assert.equal(sessionTag({ MCMATE_SESSION_LABEL: 'sup-777' }, 42), 'sup-777')
  assert.equal(sessionTag({ MCMATE_SESSION_LABEL: 'kötü değer!' }, 42), 'mcp-42')
  const dir = mkdtempSync(join(tmpdir(), 'mcai-log-oturum-'))
  const log = new FileLog({ dir, session: 'sup-9' })
  log.write('info', 'x', { a: 1 })
  await log.close()
  const satir = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8').trim())
  assert.equal(satir.oturum, 'sup-9')
  assert.equal(satir.a, 1)
})
