// Görev 7 E1: süpervizör tarafı güvenli çıkış çağrısı (safe-exit.ts). Gerçek MCP yok; yerel sahte HTTP ucu.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { guvenliCikis, guvenliCikisAtlamaNedeni, guvenliCikisMaxSn } from '../safe-exit.js'

function sahteUc(isle: (req: http.IncomingMessage, govde: string, res: http.ServerResponse) => void): Promise<{ port: number; kapat: () => Promise<void> }> {
  const s = http.createServer((req, res) => {
    let g = ''
    req.on('data', (c) => (g += c))
    req.on('end', () => isle(req, g, res))
  })
  return new Promise((r) =>
    s.listen(0, '127.0.0.1', () =>
      r({ port: (s.address() as AddressInfo).port, kapat: () => new Promise<void>((k) => { s.closeAllConnections(); s.close(() => k()) }) }),
    ),
  )
}

test('E1: atlama kararları (kapalı, profil yok, bağlı değil); bilinmeyen bağlantıda denenir', () => {
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 1, env: { MCMATE_SAFE_QUIT: '0' } }), 'kapali')
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 1, env: { MCAI_GUVENLI_CIKIS: '0' } }), 'kapali', 'G31: the old name still works')
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 1, bagli: true, env: { MCAI_GUVENLI_CIKIS: '0', MCMATE_SAFE_QUIT: '1' } }), null, 'G31: the new name wins')
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: false, port: 1, env: {} }), 'mcp_profili_yok')
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 0, env: {} }), 'mcp_profili_yok')
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 1, bagli: false, env: {} }), 'bagli_degil')
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 1, bagli: null, env: {} }), null)
  assert.equal(guvenliCikisAtlamaNedeni({ mcpProfilli: true, port: 1, bagli: true, env: {} }), null)
  assert.equal(guvenliCikisMaxSn({}), 60)
  assert.equal(guvenliCikisMaxSn({ MCMATE_SAFE_EXIT_MAX_SEC: '999' }), 120)
  assert.equal(guvenliCikisMaxSn({ MCMATE_SAFE_EXIT_MAX_SEC: 'x' }), 60)
})

test('E1: POST /safe-quit anahtar başlığı ve gövdeyle gider; cevap ayrıştırılır', async () => {
  let gelen: { yol?: string; yontem?: string; anahtar?: unknown; eski?: unknown; govde?: unknown } = {}
  const u = await sahteUc((req, g, res) => {
    // G31: the new header, plus the old one for an older MCP (one release).
    gelen = { yol: req.url, yontem: req.method, anahtar: req.headers['x-mcmate-cancel-key'], eski: req.headers['x-mcai-iptal'], govde: JSON.parse(g) }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, bekledMs: 12345.6, neden: 'savas_etiketi' }))
  })
  try {
    const r = await guvenliCikis({ mcpProfilli: true, port: u.port, anahtar: 'abc', bagli: true, env: {} })
    assert.deepEqual(gelen, { yol: '/safe-quit', yontem: 'POST', anahtar: 'abc', eski: 'abc', govde: { maxBekleSn: 60 } })
    assert.equal(r.durum, 'ok')
    if (r.durum === 'ok') {
      assert.equal(r.ok, true)
      assert.equal(r.bekledMs, 12346)
      assert.equal(r.neden, 'savas_etiketi')
    }
  } finally {
    await u.kapat()
  }
})

test('E1: 404 (eski MCP), bağlantı yok ve zaman aşımı → hata, fırlatmaz', async () => {
  const u = await sahteUc((_req, _g, res) => {
    res.writeHead(404)
    res.end()
  })
  try {
    const r = await guvenliCikis({ mcpProfilli: true, port: u.port, anahtar: 'a', env: {} })
    assert.deepEqual({ durum: r.durum, hata: (r as { hata?: string }).hata }, { durum: 'hata', hata: 'http_404' })
  } finally {
    await u.kapat()
  }
  const yok = await guvenliCikis({ mcpProfilli: true, port: u.port, anahtar: 'a', env: {} })
  assert.equal(yok.durum, 'hata')
  assert.equal((yok as { hata: string }).hata, 'baglanti_yok')
  // Zaman aşımı: maxBekle 0 → 5 sn sınır; sahte fetch AbortSignal'a uyar.
  const t0 = Date.now()
  const asim = await guvenliCikis({
    mcpProfilli: true,
    port: 1,
    anahtar: 'a',
    env: { MCMATE_SAFE_EXIT_MAX_SEC: '0' },
    fetchFn: ((_u: unknown, init?: RequestInit) =>
      new Promise((_r, red) => init?.signal?.addEventListener('abort', () => red(init.signal!.reason)))) as typeof fetch,
  })
  assert.equal((asim as { hata: string }).hata, 'zaman_asimi')
  assert.ok(Date.now() - t0 >= 4900 && Date.now() - t0 < 8000)
})

test('E1: MCMATE_SAFE_QUIT=0 hiç istek atmaz', async () => {
  let n = 0
  const r = await guvenliCikis({
    mcpProfilli: true,
    port: 5,
    anahtar: 'a',
    env: { MCMATE_SAFE_QUIT: '0' },
    fetchFn: (async () => {
      n++
      return new Response('{}')
    }) as typeof fetch,
  })
  assert.deepEqual(r, { durum: 'atlandi', neden: 'kapali' })
  assert.equal(n, 0)
})
