// İndirici G/Ç yardımcıları: güvenli fetch, sınırlı zip açma, ad ayırma, hata tipleri, disk yazımı (download.ts'ten bölündü).
import { randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import https from 'node:https'
import net from 'node:net'
import { Readable } from 'node:stream'
import { Inflate, type AsyncFlateStreamHandler, type FlateError, type UnzipDecoder } from 'fflate'
import { type IndirAyar, INDIR_VARSAYILAN, type Cozumleyici, AD_EN_COK, ZIP_EN_DERIN, gizliBilgiVar, ozelAdresMi, dosyaAdiTemizle, klasorAdiTemizle, guvenliYol } from './checks.js'

export function birlestir(parcalar: Uint8Array[]): Uint8Array {
  if (parcalar.length === 1) return parcalar[0]!
  return Buffer.concat(parcalar)
}

export function uzantiOf(ad: string): string {
  return ad.slice(ad.lastIndexOf('.')).toLowerCase()
}

// ---------------------------------------------------------------------------------------------
// Bağlantı anında adres denetleyen varsayılan fetch (DNS rebinding'e karşı)
// ---------------------------------------------------------------------------------------------

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void

function kodluHata(mesaj: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(mesaj), { code })
}

/**
 * node:https üzerine dar bir fetch: yalnız GET + https, yönlendirme izlemez (çağıran elle izler),
 * 'accept-encoding: identity' (aktarım sıkıştırması yok; bayt sayacı gerçek dosya boyutunu sayar).
 * Soketin bağlanacağı adresler `lookup` ile çözülür ve BAĞLANMADAN önce ozelAdresMi ile denetlenir:
 * ön denetimden sonra DNS yanıtı değişse (rebinding) bile yerel adrese bağlanılmaz (hata kodu YEREL_ADRES).
 */
export function guvenliFetch(lookup: Cozumleyici): typeof fetch {
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (u.protocol !== 'https:') throw new TypeError('Yalnız https.')
    const basliklar: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => {
      basliklar[k] = v
    })
    basliklar['accept-encoding'] = 'identity'
    const denetliLookup = (host: string, secenek: { family?: number | string; all?: boolean }, cb: LookupCb) => {
      lookup(host).then(
        (liste) => {
          if (!liste?.length) return cb(kodluHata(`Ad çözülemedi: ${host}`, 'ENOTFOUND'), '', 4)
          if (liste.some((a) => ozelAdresMi(a.address)))
            return cb(kodluHata(`Yerel/özel adrese bağlantı engellendi (${host}).`, 'YEREL_ADRES'), '', 4)
          const aile = secenek?.family === 4 || secenek?.family === 'IPv4' ? 4 : secenek?.family === 6 || secenek?.family === 'IPv6' ? 6 : 0
          let uygun = liste.filter((a) => !aile || a.family === aile)
          if (!uygun.length) uygun = liste
          if (secenek?.all) cb(null, uygun.map((a) => ({ address: a.address, family: a.family })))
          else cb(null, uygun[0]!.address, uygun[0]!.family)
        },
        (e: unknown) => cb(kodluHata(`Ad çözülemedi: ${host} (${(e as Error)?.message ?? e})`, 'ENOTFOUND'), '', 4),
      )
    }
    return await new Promise<Response>((resolve, reject) => {
      const req = https.request(
        u,
        {
          method: 'GET',
          headers: basliklar,
          agent: false,
          signal: init?.signal ?? undefined,
          lookup: denetliLookup as unknown as net.LookupFunction,
        },
        (res) => {
          const durum = res.statusCode ?? 0
          if (durum < 200 || durum > 599) {
            res.destroy()
            reject(new Error(`Geçersiz HTTP durumu: ${durum}`))
            return
          }
          const h = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v == null) continue
            for (const x of Array.isArray(v) ? v : [v]) {
              try {
                h.append(k, String(x))
              } catch {
                /* geçersiz başlık değeri atlanır */
              }
            }
          }
          const govdesiz = durum === 204 || durum === 205 || durum === 304
          if (govdesiz) res.resume()
          const govde = govdesiz ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>)
          resolve(new Response(govde, { status: durum, headers: h }))
        },
      )
      req.on('error', reject)
      req.end()
    })
  }
  return f as typeof fetch
}

export const varsayilanLookup: Cozumleyici = async (host) => {
  const r = await dns.lookup(host, { all: true })
  return r.map((a) => ({ address: a.address, family: a.family }))
}

// ---------------------------------------------------------------------------------------------
// Zip: bayt sayarak, durdurulabilir akış açıcı
// ---------------------------------------------------------------------------------------------

const INFLATE_PARCA = 4096

/**
 * fflate UnzipInflate yerine: girdiyi 4 KB'lık parçalarla açar (tek çağrıda en çok ~4 MB çıktı) ve
 * terminate() sonrası HİÇ açmaz. Böylece sınır aşan girdi (zip bombası) anında durdurulur; beyan edilen
 * boyuta güvenilmez, çıktı baytları sayılır.
 */
export class SinirliInflate implements UnzipDecoder {
  static compression = 8
  ondata: AsyncFlateStreamHandler = () => {}
  private durdu = false
  private readonly i: Inflate
  constructor() {
    this.i = new Inflate((dat, final) => {
      if (!this.durdu) this.ondata(null, dat, final)
    })
  }
  push(chunk: Uint8Array, final: boolean): void {
    try {
      if (chunk.length === 0) {
        if (!this.durdu) this.i.push(chunk, final)
        return
      }
      for (let o = 0; o < chunk.length && !this.durdu; o += INFLATE_PARCA) {
        this.i.push(chunk.subarray(o, o + INFLATE_PARCA), final && o + INFLATE_PARCA >= chunk.length)
      }
    } catch (e) {
      if (!this.durdu) {
        this.durdu = true
        this.ondata(e as FlateError, new Uint8Array(0), true)
      }
    }
  }
  terminate(): void {
    this.durdu = true
  }
}

export interface ZipSonucu {
  cikarilan: { ad: string; boyut: number; sha256: string }[]
  atlanan: { ad: string; neden: string }[]
  klasor: string
  bomba: boolean
  klasorYol: string
}

export function gosterAd(ham: string): string {
  const s = ham.replace(/[\u0000-\u001f\u007f]/g, '?')
  return s.length > 120 ? s.slice(0, 117) + '...' : s
}

/** Zip girdi adı → (temizlenmiş klasör parçaları + dosya adı) ya da atlama nedeni. */
export function zipGirdiYolu(ham: string): { ok: true; parcalar: string[]; ad: string } | { ok: false; neden: string } {
  if (/[\u0000-\u001f\u007f]/.test(ham)) return { ok: false, neden: 'ad_gecersiz' }
  if (ham.includes('\\') || ham.startsWith('/') || ham.includes(':')) return { ok: false, neden: 'yol_kacisi' }
  const p = ham.split('/')
  if (p.some((x) => x === '' || x === '.' || x === '..')) return { ok: false, neden: 'yol_kacisi' }
  if (p[0] === '__MACOSX') return { ok: false, neden: 'macos_artigi' }
  if (p.length > ZIP_EN_DERIN) return { ok: false, neden: 'cok_derin' }
  if (gizliBilgiVar(ham)) return { ok: false, neden: 'gizli_bilgi' }
  const klasorler: string[] = []
  for (const k of p.slice(0, -1)) {
    const t = klasorAdiTemizle(k)
    if (!t.ok) return { ok: false, neden: t.hata }
    klasorler.push(t.ad)
  }
  const d = dosyaAdiTemizle(p[p.length - 1]!)
  if (!d.ok) return { ok: false, neden: d.hata }
  if (uzantiOf(d.ad) === '.zip') return { ok: false, neden: 'ic_ice_zip' }
  return { ok: true, parcalar: klasorler, ad: d.ad }
}

function adAdayi(ad: string, n: number): string {
  if (n === 0) return ad
  const nokta = ad.lastIndexOf('.')
  const uz = ad.slice(nokta)
  const ek = `-${n}`
  return ad.slice(0, nokta).slice(0, AD_EN_COK - uz.length - ek.length) + ek + uz
}

export const CAKISMA_EN_COK = 1000
export const cakismaMi = (e: unknown) => {
  const c = (e as NodeJS.ErrnoException)?.code
  return c === 'EEXIST' || c === 'EISDIR'
}

/** Ad varsa -1, -2… ekleyerek boş ad bulur ve 'wx' ile boş dosya açarak AYIRIR (yarışta üzerine yazma olmaz). */
export async function adAyir(klasor: string, ad: string): Promise<string> {
  for (let n = 0; n < CAKISMA_EN_COK; n++) {
    const yol = guvenliYol(klasor, adAdayi(ad, n))
    if (!yol) throw new IndirHatasi('yol_kacisi', 'Hedef yol kök dışına çıkıyor.')
    try {
      const h = await fsp.open(yol, 'wx')
      await h.close()
      return yol
    } catch (e) {
      if (cakismaMi(e)) continue
      throw e
    }
  }
  throw new IndirHatasi('ad_cakismasi', 'Uygun boş dosya adı bulunamadı.')
}

export function adAyirSync(klasor: string, ad: string): string {
  for (let n = 0; n < CAKISMA_EN_COK; n++) {
    const yol = guvenliYol(klasor, adAdayi(ad, n))
    if (!yol) throw new IndirHatasi('yol_kacisi', 'Hedef yol kök dışına çıkıyor.')
    try {
      fs.closeSync(fs.openSync(yol, 'wx'))
      return yol
    } catch (e) {
      if (cakismaMi(e)) continue
      throw e
    }
  }
  throw new IndirHatasi('ad_cakismasi', 'Uygun boş dosya adı bulunamadı.')
}

export function tamYazSync(fd: number, b: Uint8Array): void {
  let o = 0
  while (o < b.length) o += fs.writeSync(fd, b, o, b.length - o)
}

export const partAdi = (ad: string) => `${ad}.${randomBytes(4).toString('hex')}.part`

// ---------------------------------------------------------------------------------------------
// İndirici
// ---------------------------------------------------------------------------------------------

export class IndirHatasi extends Error {
  constructor(readonly kod: string, mesaj: string) {
    super(mesaj)
  }
}
export class IptalHatasi extends Error {}

/** p'yi signal'e karşı yarıştırır: sahte/uyumsuz akış sinyali dinlemese de iptal anında reddedilir. */
export function yarisIptal<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => { /* race loser: the promise is abandoned on abort; this only silences the unhandled-rejection warning */ })
    return Promise.reject(new IptalHatasi('iptal'))
  }
  return new Promise<T>((resolve, reject) => {
    const dinle = () => reject(new IptalHatasi('iptal'))
    signal.addEventListener('abort', dinle, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', dinle)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', dinle)
        reject(e)
      },
    )
  })
}

export function hataKodu(e: unknown): string | undefined {
  const x = e as { code?: unknown; cause?: { code?: unknown } }
  const c = x?.code ?? x?.cause?.code
  return typeof c === 'string' ? c : undefined
}

export function ayarBirlestir(a: Partial<IndirAyar> | undefined): IndirAyar {
  const r: IndirAyar = { ...INDIR_VARSAYILAN }
  for (const k of Object.keys(INDIR_VARSAYILAN) as (keyof IndirAyar)[]) {
    const v = a?.[k]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) r[k] = Math.floor(v)
  }
  return r
}

export const YONLENDIRME = new Set([301, 302, 303, 307, 308])

export interface Baglam {
  url: string
  dosya?: string
  boyut?: number
  sha256?: string
  zip?: { klasor: string; cikarilan: number; atlanan: number }
}

/** Disk işlemi hatası ağ hatası sanılmasın: IndirHatasi değilse yazma_hatasi'na çevrilir. */
export async function diskte<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f()
  } catch (e) {
    if (e instanceof IndirHatasi) throw e
    throw new IndirHatasi('yazma_hatasi', `Disk hatası: ${hataKodu(e) ?? String((e as Error)?.message ?? e).slice(0, 120)}`)
  }
}

export async function tamYaz(fh: fsp.FileHandle, b: Uint8Array): Promise<void> {
  let o = 0
  while (o < b.length) {
    const { bytesWritten } = await fh.write(b, o, b.length - o)
    o += bytesWritten
  }
}

/** Windows'ta virüs tarayıcısı yeni dosyayı kısa süre kilitleyebilir: birkaç kez dene. */
export async function yenidenAdlandir(kaynak: string, hedef: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(kaynak, hedef)
      return
    } catch (e) {
      const c = hataKodu(e)
      if (i >= 4 || (c !== 'EPERM' && c !== 'EBUSY' && c !== 'EACCES')) throw e
      await new Promise((r) => setTimeout(r, 50 * (i + 1)))
    }
  }
}
