// Olay API'si: 127.0.0.1:47811  POST /event, GET /health (ARAYUZLER.md).
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { EventValidationError, parseEvent, type BotEvent } from './event-queue.js'

export interface ApiHandlers {
  onEvent: (e: BotEvent) => { accepted: boolean; yonlendirme?: unknown; modelsizDur?: true }
  health: () => { ok: boolean; state: string; model: string; [k: string]: unknown }
  /** POST /shutdown: düzgün kapanış (durdur-hepsi kullanır). Verilmezse 404. */
  shutdown?: () => void
}

const MAX_BODY = 16 * 1024

/** Ö10: /event için süreç başına anahtar başlığı (/cancel'daki x-mcmate-cancel-key gibi). */
export const OLAY_BASLIK = 'x-mcmate-event-key'
/** Görev 31: the header's name before the rename; accepted for one release, with one warning. */
export const ESKI_OLAY_BASLIK = 'x-mcai-olay'
const ANAHTAR_KALIBI = /^[A-Za-z0-9_-]{24,128}$/

/**
 * Görev 31: the headers a client sends with the event key. Both names for one release, so a server one release older
 * (a bridge or hub still running from the previous install) accepts the request too.
 */
export function olayBasliklari(anahtar: string): Record<string, string> {
  return { [OLAY_BASLIK]: anahtar, [ESKI_OLAY_BASLIK]: anahtar }
}

/**
 * Görev 31: the key a request carries under a renamed header: the new name first, the old one as a fallback. A
 * request with only the old name calls `eski()` (the caller warns once). Returns undefined without either header.
 */
export function basliktakiAnahtar(headers: http.IncomingHttpHeaders, yeni: string, eskiAd: string, eski: () => void): unknown {
  if (headers[yeni] !== undefined) return headers[yeni]
  if (headers[eskiAd] === undefined) return undefined
  eski()
  return headers[eskiAd]
}

/**
 * Ö10: olay anahtarı. MCMATE_EVENT_KEY (eski adı MCAI_OLAY_ANAHTARI; başlatıcı üretip çocuk süreçlere verir) geçerliyse
 * o, yoksa rastgele. Araçlar ve ses köprüsü için `<kök>/.runtime/olay-anahtari` dosyasına yazılır (yalnız yerel
 * kullanıcı; .runtime git dışı). Anahtar ASLA loglanmaz.
 */
export function olayAnahtariHazirla(kok: string, env: NodeJS.ProcessEnv = process.env): { anahtar: string; dosya: string | null } {
  const e = (env.MCMATE_EVENT_KEY ?? env.MCAI_OLAY_ANAHTARI)?.trim()
  const anahtar = e && ANAHTAR_KALIBI.test(e) ? e : crypto.randomBytes(24).toString('hex')
  const dosya = path.join(kok, '.runtime', 'olay-anahtari')
  try {
    fs.mkdirSync(path.dirname(dosya), { recursive: true })
    fs.writeFileSync(dosya, anahtar + '\n', { encoding: 'utf8', mode: 0o600 })
    return { anahtar, dosya }
  } catch {
    // The key is still enforced on /event (fail closed for tools that cannot read it); the caller reports
    // `dosya: null` at start-up, so this is not a silent fallback.
    return { anahtar, dosya: null }
  }
}

/** Sabit zamanlı karşılaştırma. */
export function anahtarEsit(gelen: unknown, beklenen: string): boolean {
  if (typeof gelen !== 'string') return false
  const a = Buffer.from(gelen)
  const b = Buffer.from(beklenen)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/**
 * Yerel istek kilidi (A06-2: CSRF / DNS rebinding). 403: Host 127.0.0.1:<port> ya da localhost:<port>
 * değilse ya da Origin başlığı varsa (tarayıcı). Node fetch Origin göndermez, Host'u 127.0.0.1:<port> yazar.
 */
export function yerelIstekHatasi(req: http.IncomingMessage, port: number): string | null {
  const host = String(req.headers.host ?? '').toLowerCase()
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'host'
  if (req.headers.origin !== undefined) return 'origin'
  return null
}

/** POST gövdesi application/json mı (tarayıcı "basit isteği" text/plain olur → 415). */
export function jsonIcerikMi(req: http.IncomingMessage): boolean {
  return /^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))
}

/** Gövdeli istek mi (content-length > 0 ya da chunked). */
function govdeVar(req: http.IncomingMessage): boolean {
  const n = Number(req.headers['content-length'] ?? 0)
  return n > 0 || req.headers['transfer-encoding'] !== undefined
}

/**
 * opts.anahtar (Ö10): verilirse POST /event ve POST /shutdown (Görev 20 A14) `x-mcmate-event-key` başlığında aynı anahtarı ister, yoksa 401
 * (Eski anahtarsız kabul anahtarı kaldırıldı.) /health anahtarsız. Verilmezse (süreç içi testler) kilit yok.
 * Görev 31: the old header name `x-mcai-olay` is accepted for one release; the first request that uses it prints one
 * warning line (opts.warn, default console.warn; one server per process).
 */
export function startEventApi(host: string, port: number, h: ApiHandlers, opts: { anahtar?: string; warn?: (m: string) => void } = {}): Promise<http.Server> {
  let eskiBaslikUyarildi = false
  const eskiBaslik = () => {
    if (eskiBaslikUyarildi) return
    eskiBaslikUyarildi = true
    ;(opts.warn ?? console.warn)(`WARNING: a request used the old header ${ESKI_OLAY_BASLIK}; send ${OLAY_BASLIK} (the old name works until the next release)`)
  }
  const gelenAnahtar = (req: http.IncomingMessage) => basliktakiAnahtar(req.headers, OLAY_BASLIK, ESKI_OLAY_BASLIK, eskiBaslik)
  const server = http.createServer((req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }
    // Yalnız yerel istemci (ek kilit; zaten 127.0.0.1'e bağlı)
    const ra = req.socket.remoteAddress ?? ''
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ra)) return send(403, { ok: false })
    const port = (server.address() as { port?: number } | null)?.port ?? 0
    const yerelHata = yerelIstekHatasi(req, port)
    if (yerelHata) return send(403, { ok: false, error: yerelHata })
    if (req.method === 'GET' && req.url === '/health') return send(200, h.health())
    if (req.method === 'POST' && req.url === '/shutdown' && h.shutdown) {
      // Görev 20 A14(1a)/C23: kapanış da süreç anahtarı ister (aynı makinedeki başka süreç botu kapatamasın).
      if (opts.anahtar && !anahtarEsit(gelenAnahtar(req), opts.anahtar)) {
        req.resume()
        return send(401, { ok: false, error: `olay anahtarı yok ya da yanlış (${OLAY_BASLIK})` })
      }
      // Gövdesiz istek kabul (başlatıcının durdur komutu gövdesiz POST atıyor); gövde varsa JSON olmalı.
      if (govdeVar(req) && !jsonIcerikMi(req)) return send(415, { ok: false, error: 'content-type application/json olmalı' })
      send(202, { ok: true })
      setImmediate(() => h.shutdown!())
      return
    }
    if (req.method === 'POST' && req.url === '/event') {
      if (opts.anahtar && !anahtarEsit(gelenAnahtar(req), opts.anahtar)) {
        req.resume()
        return send(401, { ok: false, error: `olay anahtarı yok ya da yanlış (${OLAY_BASLIK})` })
      }
      if (!jsonIcerikMi(req)) return send(415, { ok: false, error: 'content-type application/json olmalı' })
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY) {
          send(413, { ok: false, error: 'gövde çok büyük' })
          req.destroy()
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        if (res.writableEnded) return
        let body: unknown
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return send(400, { ok: false, error: 'JSON geçersiz' })
        }
        try {
          const e = parseEvent(body)
          const r = h.onEvent(e)
          if (!r.accepted) return send(503, { ok: false, error: 'kuyruk dolu ya da kapalı' })
          return send(202, { ok: true, id: e.id, ...(r.yonlendirme ? { yonlendirme: r.yonlendirme } : {}), ...(r.modelsizDur ? { modelsizDur: true } : {}) })
        } catch (err) {
          if (err instanceof EventValidationError) return send(400, { ok: false, error: err.message })
          return send(500, { ok: false })
        }
      })
      return
    }
    send(404, { ok: false })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
