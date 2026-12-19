// İndirici ayarları ve güvenlik denetimleri: URL/özel adres, dosya adı, güvenli yol, içerik imzası (download.ts'ten bölündü).
import net from 'node:net'
import path from 'node:path'
import { MC_AI_ROOT } from '../config.js'
import { mentionsSecret } from '../permissions.js'
import { DISCORD_TOKEN_PATTERN as DISCORD_TOKEN, EMAIL_PATTERN as EPOSTA } from '../secret-patterns.js'

// ---------------------------------------------------------------------------------------------
// Sabitler ve tipler (sözleşme: başka modüller bu adlara göre yazılıyor)
// ---------------------------------------------------------------------------------------------

export const INDIRME_KOKU: string = path.join(MC_AI_ROOT, 'indirilenler')

/** Son uzantı bu listede olmalı (küçük harfe çevrilerek bakılır). */
export const IZINLI_UZANTILAR: ReadonlySet<string> = new Set([
  '.schem', '.schematic', '.litematic', '.nbt', '.json', '.txt', '.md', '.png', '.jpg', '.jpeg', '.zip',
])

/** Bu uzantılar adın HERHANGİ bir parçasında uzantı olarak geçerse ad reddedilir (ör. kur.exe.txt). */
export const YASAK_UZANTILAR: ReadonlySet<string> = new Set([
  '.exe', '.bat', '.cmd', '.com', '.ps1', '.psm1', '.psd1', '.ps1xml', '.vbs', '.vbe', '.vb', '.js', '.jse', '.mjs',
  '.cjs', '.wsf', '.wsh', '.ws', '.hta', '.sh', '.bash', '.jar', '.dll', '.msi', '.msp', '.scr', '.py', '.pyw',
  '.lnk', '.reg', '.cpl', '.sys', '.appx', '.msix', '.pif', '.application', '.gadget', '.msc', '.scf', '.inf',
])

/** Sihirli bayt kuralı dışında serbest metin sayılan uzantılar. */
const METIN_UZANTILARI: ReadonlySet<string> = new Set(['.txt', '.md', '.json'])

export interface IndirAyar {
  /** Tek dosya (indirme ve zip girdisi) en çok bayt. */
  enCokBayt: number
  /** Tüm indirme (DNS + yönlendirmeler + gövde) için süre. */
  zamanAsimiMs: number
  /** Kayan 60 dakikada en çok deneme. */
  saatlikEnCok: number
  enCokYonlendirme: number
  /** Zip içinden en çok dosya girdisi (klasör girdileri sayılmaz). */
  zipEnCokDosya: number
  /** Zip'ten açılan toplam bayt (zip bombası sınırı). */
  zipEnCokAcikBayt: number
}

export const INDIR_VARSAYILAN: Readonly<IndirAyar> = Object.freeze({
  enCokBayt: 50 * 1024 * 1024,
  zamanAsimiMs: 60_000,
  saatlikEnCok: 20,
  enCokYonlendirme: 5,
  zipEnCokDosya: 300,
  zipEnCokAcikBayt: 200 * 1024 * 1024,
})

export type IndirSonucu =
  | {
      ok: true
      /** Köke göre göreli, '/' ile. */
      dosya: string
      boyut: number
      sha256: string
      /** Yalnız .zip için. cikarilan[].ad köke göre göreli ('/' ile); atlanan[].ad zip içindeki ham ad (kısaltılmış). */
      zip?: {
        cikarilan: { ad: string; boyut: number; sha256: string }[]
        atlanan: { ad: string; neden: string }[]
        /** Açılan klasör, köke göre göreli. */
        klasor: string
      }
    }
  | { ok: false; hata: string; mesaj: string }

export type Cozumleyici = (host: string) => Promise<{ address: string; family: number }[]>

export interface IndiriciSecenek {
  kok?: string
  ayar?: Partial<IndirAyar>
  yaz?: (satir: Record<string, unknown>) => void
  fetchImpl?: typeof fetch
  lookup?: Cozumleyici
  saat?: () => number
}

export const LOG_DOSYASI = '_indirmeler.jsonl'
export const SAAT_MS = 60 * 60 * 1000
export const ILK_BAYT = 512
export const AD_EN_COK = 80
export const ZIP_EN_DERIN = 6
const URL_EN_COK = 2048
export const UA = 'mcmate-downloader/1.0'

// ---------------------------------------------------------------------------------------------
// Gizli bilgi
// ---------------------------------------------------------------------------------------------

// E-posta ve Discord tokenı desenleri: secret-patterns.ts.

/** %XX dizilerini bayt bayt çözer (iki tur: çift kodlamayı da yakalar). Bozuk dizide de patlamaz. */
function yuzdeCoz(s: string): string {
  let r = s
  for (let i = 0; i < 2; i++) r = r.replace(/%([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
  return r
}

/** "ikon@2x.png" gibi dosya adları e-posta sayılmaz: dosya uzantıları atılıp yeniden bakılır ("a@b.com.png" yine yakalanır). */
const DOSYA_UZ = /\.(png|jpe?g|gif|webp|json|txt|schem|schematic|litematic|nbt)\b/gi
function epostaVar(s: string): boolean {
  return EPOSTA.test(s.replace(DOSYA_UZ, ''))
}

export function gizliBilgiVar(s: string): boolean {
  for (const t of [s, yuzdeCoz(s)]) {
    if (mentionsSecret(t) || epostaVar(t) || DISCORD_TOKEN.test(t)) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------
// Adres denetimi (SSRF)
// ---------------------------------------------------------------------------------------------

function v4Sayi(ip: string): number | null {
  const p = ip.split('.')
  if (p.length !== 4) return null
  let n = 0
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x)) return null
    const v = Number(x)
    if (v > 255) return null
    n = n * 256 + v
  }
  return n >>> 0
}

const V4_OZEL: [number, number][] = (
  [
    ['0.0.0.0', 8], // "bu ağ"
    ['10.0.0.0', 8],
    ['100.64.0.0', 10], // CGNAT
    ['127.0.0.0', 8],
    ['169.254.0.0', 16], // link-local (bulut metadata 169.254.169.254 dahil)
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // ayrılmış + 255.255.255.255
  ] as [string, number][]
).map(([a, m]) => [v4Sayi(a)!, m])

function v4Ozel(n: number): boolean {
  for (const [a, m] of V4_OZEL) {
    const maske = (0xffffffff << (32 - m)) >>> 0
    if (((n & maske) >>> 0) === ((a & maske) >>> 0)) return true
  }
  return false
}

/** Geçerli (net.isIPv6) bir IPv6 metnini 8 adet 16 bitlik gruba açar. */
function v6Gruplar(ip: string): number[] | null {
  let s = ip
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (v4) {
    const n = v4Sayi(v4[1]!)
    if (n === null) return null
    s = s.slice(0, s.length - v4[1]!.length) + (n >>> 16).toString(16) + ':' + (n & 0xffff).toString(16)
  }
  const iki = s.split('::')
  if (iki.length > 2) return null
  const sol = iki[0] ? iki[0].split(':') : []
  const sag = iki.length === 2 && iki[1] ? iki[1].split(':') : []
  const eksik = 8 - sol.length - sag.length
  if (iki.length === 1 ? eksik !== 0 : eksik < 1) return null
  const hepsi = [...sol, ...Array<string>(iki.length === 2 ? eksik : 0).fill('0'), ...sag]
  const g = hepsi.map((x) => (/^[0-9a-f]{1,4}$/i.test(x) ? parseInt(x, 16) : NaN))
  return g.some((x) => Number.isNaN(x)) ? null : g
}

/**
 * Adres yerel/özel/ayrılmış mı (true: bağlanılmaz). Geçersiz metin de true (kapalı başarısızlık).
 * IPv4: 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24, 192.168/16,
 * 198.18/15, 198.51.100/24, 203.0.113/24, 224/4, 240/4. IPv6: yalnız 2000::/3 genel unicast izinli; ::/96, ::1,
 * ::ffff:a.b.c.d (gömülü v4 denetlenir), 64:ff9b::/96 (gömülü v4), 2002::/16 (gömülü v4), 2001::/23, 2001:db8::/32,
 * 3fff::/20; fc00::/7, fe80::/10, ff00::/8 zaten 2000::/3 dışında.
 */
export function ozelAdresMi(ip: string): boolean {
  if (typeof ip !== 'string') return true
  let s = ip.trim()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  const yuzde = s.indexOf('%')
  if (yuzde >= 0) s = s.slice(0, yuzde)
  if (net.isIPv4(s)) return v4Ozel(v4Sayi(s)!)
  if (!net.isIPv6(s)) return true
  const g = v6Gruplar(s)
  if (!g) return true
  const gomulu = () => v4Ozel(((g[6]! << 16) | g[7]!) >>> 0)
  if (g.slice(0, 6).every((x) => x === 0)) return true // ::, ::1, ::a.b.c.d (eski v4-uyumlu)
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return gomulu() // ::ffff:a.b.c.d
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return gomulu() // ::ffff:0:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return g.slice(2, 6).every((x) => x === 0) ? gomulu() : true // NAT64
  if (g[0] === 0x2002) return v4Ozel(((g[1]! << 16) | g[2]!) >>> 0) // 6to4
  if ((g[0]! & 0xe000) !== 0x2000) return true // 2000::/3 dışı
  if (g[0] === 0x2001 && (g[1]! < 0x200 || g[1] === 0xdb8)) return true // Teredo/IETF, belgeleme
  if (g[0] === 0x3fff && g[1]! < 0x1000) return true // belgeleme (3fff::/20)
  return false
}

/** URL hostname'i: köşeli parantez ve sondaki nokta(lar) atılmış, küçük harf. */
export function hostAdi(u: URL): string {
  let h = u.hostname.toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) return h.slice(1, -1)
  h = h.replace(/\.+$/, '')
  return h
}

const YEREL_AD_SONEKLERI = ['.localhost', '.local', '.internal', '.home.arpa', '.lan']

type Red = { ok: false; hata: string; mesaj: string }
const red = (hata: string, mesaj: string): Red => ({ ok: false, hata, mesaj })

/** Ağa çıkmadan yapılan URL denetimi (DNS hariç). */
export function urlKontrol(url: string): { ok: true; url: URL } | { ok: false; hata: string; mesaj: string } {
  if (typeof url !== 'string' || !url.trim()) return red('url_gecersiz', 'URL boş.')
  if (url.length > URL_EN_COK) return red('url_gecersiz', `URL çok uzun (en çok ${URL_EN_COK}).`)
  // Gizli bilgi denetimi EN ÖNCE: böyle bir URL hiçbir yere (log dahil) açık yazılmaz.
  if (gizliBilgiVar(url)) return red('gizli_bilgi', 'URL gizli/kişisel bilgi içeriyor (gizli yol, e-posta ya da token).')
  let u: URL
  try {
    u = new URL(url.trim())
  } catch {
    return red('url_gecersiz', 'URL ayrıştırılamadı.')
  }
  if (u.username || u.password) return red('gizli_bilgi', 'URL kullanıcı adı/parola içeriyor.')
  if (u.protocol !== 'https:') return red('https_degil', `Yalnız https izinli (gelen: ${u.protocol}).`)
  if (u.port !== '') return red('port_yasak', 'Yalnız varsayılan https portu (443) izinli.')
  if (gizliBilgiVar(u.href)) return red('gizli_bilgi', 'URL gizli/kişisel bilgi içeriyor.')
  const h = hostAdi(u)
  if (!h) return red('url_gecersiz', 'URL sunucu adı boş.')
  if (net.isIP(h)) {
    if (ozelAdresMi(h)) return red('yerel_adres', `Yerel/özel adrese indirme yasak (${h}).`)
  } else if (h === 'localhost' || !h.includes('.') || YEREL_AD_SONEKLERI.some((s) => h.endsWith(s))) {
    return red('yerel_adres', `Yerel ağ adına indirme yasak (${h}).`)
  }
  return { ok: true, url: u }
}

// ---------------------------------------------------------------------------------------------
// Dosya adı ve yol
// ---------------------------------------------------------------------------------------------

const TR_HARF: Record<string, string> = {
  ç: 'c', Ç: 'C', ğ: 'g', Ğ: 'G', ı: 'i', İ: 'I', ö: 'o', Ö: 'O', ş: 's', Ş: 'S', ü: 'u', Ü: 'U',
}
const AYRILMIS_AD = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$|clock\$)$/i

/** Türkçe harf → ASCII, aksanlar atılır, izinsiz karakter → '_', ardışık '_' teke iner. */
function karakterTemizle(s: string): string {
  return s
    .replace(/[çÇğĞıİöÖşŞüÜ]/g, (c) => TR_HARF[c] ?? '_')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
}

function yolKarakteriVar(s: string): boolean {
  return /[\\/:]/.test(s) || s.includes('..')
}

/**
 * Dosya adını temizler. Ayırıcı, '..', sürücü harfi/':' → yol_kacisi; yalnız [A-Za-z0-9._-] kalır
 * (Türkçe harf → ASCII, diğerleri '_'), baştaki nokta atılır, en çok 80 karakter (uzantı korunur),
 * Windows ayrılmış adları (CON, NUL, COM1…) → ad_gecersiz. Son uzantı IZINLI_UZANTILAR'da olmalı ve
 * YASAK_UZANTILAR adın hiçbir parçasında uzantı olarak geçmemeli → uzanti_yasak.
 */
export function dosyaAdiTemizle(ad: string): { ok: true; ad: string } | { ok: false; hata: string; mesaj: string } {
  if (typeof ad !== 'string' || !ad.trim()) return red('ad_gecersiz', 'Dosya adı boş.')
  if (ad.length > 1024) return red('ad_gecersiz', 'Dosya adı çok uzun.')
  if (/[\u0000-\u001f\u007f]/.test(ad)) return red('ad_gecersiz', 'Dosya adında denetim karakteri var.')
  if (yolKarakteriVar(ad)) return red('yol_kacisi', 'Dosya adında yol ayırıcı, ".." ya da sürücü harfi olamaz.')
  let t = karakterTemizle(ad.trim())
  if (yolKarakteriVar(t)) return red('yol_kacisi', 'Dosya adında ".." olamaz.')
  t = t.replace(/^\.+/, '').replace(/\.+$/, '')
  if (!t) return red('ad_gecersiz', 'Temizlenince dosya adı boş kaldı.')
  const parcalar = t.split('.')
  if (parcalar.length < 2 || !parcalar[0]) return red('uzanti_yasak', 'Dosya adının uzantısı yok.')
  const uzantilar = parcalar.slice(1).map((p) => '.' + p.toLowerCase())
  const yasak = uzantilar.find((u) => YASAK_UZANTILAR.has(u))
  if (yasak) return red('uzanti_yasak', `Çalıştırılabilir/betik uzantısı yasak (${yasak}).`)
  const son = uzantilar[uzantilar.length - 1]
  if (!IZINLI_UZANTILAR.has(son!)) return red('uzanti_yasak', `İzinsiz uzantı (${son}); izinli: ${[...IZINLI_UZANTILAR].join(' ')}`)
  if (AYRILMIS_AD.test(parcalar[0])) return red('ad_gecersiz', `Windows ayrılmış adı kullanılamaz (${parcalar[0]}).`)
  if (t.length > AD_EN_COK) {
    const uz = t.slice(t.lastIndexOf('.'))
    const govde = t.slice(0, t.lastIndexOf('.')).slice(0, AD_EN_COK - uz.length).replace(/[._-]+$/, '')
    if (!govde) return red('ad_gecersiz', 'Dosya adı kısaltılamadı.')
    t = govde + uz
  }
  return { ok: true, ad: t }
}

/** Zip içindeki klasör parçası: dosya adıyla aynı karakter kuralları, uzantı şartı yok. */
export function klasorAdiTemizle(ad: string): { ok: true; ad: string } | Red {
  let t = karakterTemizle(ad)
  if (yolKarakteriVar(t)) return red('yol_kacisi', '..')
  t = t.replace(/^\.+/, '').replace(/\.+$/, '').slice(0, AD_EN_COK)
  if (!t) return red('ad_gecersiz', 'boş klasör adı')
  if (AYRILMIS_AD.test(t.split('.')[0]!)) return red('ad_gecersiz', 'ayrılmış ad')
  return { ok: true, ad: t }
}

/**
 * kok + goreli'yi çözer; sonuç kökün KESİNLİKLE içinde değilse null (Windows'ta büyük/küçük harf duyarsız).
 * Sembolik bağ izlemez (yalnız yol hesabı). Ayrıca ':' (sürücü/ADS), NUL, '..'/'...' parçası, nokta ya da
 * boşlukla biten parça ve Windows ayrılmış adları reddedilir. Kökün kendisi (boş/'.') için null.
 */
export function guvenliYol(kok: string, goreli: string): string | null {
  if (typeof kok !== 'string' || typeof goreli !== 'string' || !kok || !goreli) return null
  if (goreli.includes('\u0000') || goreli.includes(':')) return null
  for (const p of goreli.split(/[\\/]+/)) {
    if (!p || p === '.') continue
    if (/^\.+$/.test(p) || /[. ]$/.test(p) || AYRILMIS_AD.test(p.split('.')[0]!)) return null
  }
  const win = process.platform === 'win32'
  // '\\' is a separator in the segment check above; on POSIX path.resolve would keep it as a file-name character
  // (a UNC-style '\\\\host\\share\\a.txt' stayed inside the root). Treat it as a separator on every platform.
  const k = path.resolve(kok)
  const y = path.resolve(k, win ? goreli : goreli.replace(/\\/g, '/'))
  const kk = win ? k.toLowerCase() : k
  const yy = win ? y.toLowerCase() : y
  const onek = kk.endsWith(path.sep) ? kk : kk + path.sep
  if (yy === kk || !yy.startsWith(onek)) return null
  return y
}

export function goreliYaz(kok: string, tam: string): string {
  return path.relative(path.resolve(kok), tam).split(path.sep).join('/')
}

/** Log ve sonuç için URL: kimlik bilgisi atılır, sorgu dizesi ve parça kırpılır. */
export function logUrl(url: string): string {
  try {
    const u = new URL(url)
    u.username = ''
    u.password = ''
    const sorgu = u.search ? '?[kırpıldı]' : ''
    const parca = u.hash ? '#[kırpıldı]' : ''
    u.search = ''
    u.hash = ''
    return (u.href + sorgu + parca).slice(0, 500)
  } catch {
    const s = String(url ?? '')
    const i = s.search(/[?#]/)
    const r = (i >= 0 ? s.slice(0, i) + '?[kırpıldı]' : s).replace(/\/\/[^/@]*@/, '//')
    return r.slice(0, 300)
  }
}

// ---------------------------------------------------------------------------------------------
// İçerik (sihirli bayt) denetimi
// ---------------------------------------------------------------------------------------------

const bas = (b: Uint8Array, ...imza: number[]) => imza.every((v, i) => b[i] === v)

function calistirilabilirMi(b: Uint8Array): string | null {
  if (bas(b, 0x4d, 0x5a)) return 'Windows çalıştırılabilir (MZ/PE)'
  if (bas(b, 0x7f, 0x45, 0x4c, 0x46)) return 'Linux çalıştırılabilir (ELF)'
  if (bas(b, 0x23, 0x21)) return 'betik (#!)'
  if (bas(b, 0xfe, 0xed, 0xfa, 0xce) || bas(b, 0xfe, 0xed, 0xfa, 0xcf) || bas(b, 0xce, 0xfa, 0xed, 0xfe) ||
      bas(b, 0xcf, 0xfa, 0xed, 0xfe) || bas(b, 0xca, 0xfe, 0xba, 0xbe))
    return 'Mach-O/Java sınıf dosyası'
  return null
}

const BETIK_BASI = ['<!doctype', '<html', '<head', '<body', '<script', '<?php', '<?xml', '<svg', '@echo', 'powershell', '#!']

function betikGibiMi(b: Uint8Array): boolean {
  let s = Buffer.from(b.subarray(0, ILK_BAYT)).toString('latin1')
  if (s.startsWith('ï»¿')) s = s.slice(3)
  s = s.trimStart().toLowerCase()
  return BETIK_BASI.some((x) => s.startsWith(x))
}

/** null: içerik uygun. Aksi halde Türkçe neden. b: dosyanın ilk baytları (en çok ILK_BAYT, daha kısa olabilir). */
export function icerikDenetle(uzanti: string, b: Uint8Array): string | null {
  const ext = uzanti.toLowerCase()
  const calis = calistirilabilirMi(b)
  if (calis) return `İçerik ${calis}.`
  if (METIN_UZANTILARI.has(ext)) return null
  if (betikGibiMi(b)) return `İçerik HTML/betik metni, ${ext} dosyası değil (hata sayfası olabilir).`
  switch (ext) {
    case '.png':
      return bas(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ? null : 'PNG imzası yok.'
    case '.jpg':
    case '.jpeg':
      return bas(b, 0xff, 0xd8) ? null : 'JPEG imzası yok.'
    case '.zip':
      return bas(b, 0x50, 0x4b, 0x03, 0x04) ? null : 'ZIP imzası yok.'
    case '.schem':
    case '.schematic':
    case '.litematic':
    case '.nbt':
      return bas(b, 0x1f, 0x8b) || bas(b, 0x0a) ? null : 'NBT/gzip imzası yok.'
    default:
      return 'Bilinmeyen tür.'
  }
}
