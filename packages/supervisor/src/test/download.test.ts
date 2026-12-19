// Görev 8 md. 2: güvenli indirme modülü (download.ts) testleri. AĞSIZ: sahte fetchImpl ve lookup;
// kök olarak os.tmpdir() altında geçici klasör (kurulumun gerçek indirilenler klasörüne yazılmaz).
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Zip, ZipDeflate, gzipSync, strToU8, zipSync } from 'fflate'
import {
  INDIRME_KOKU,
  INDIR_VARSAYILAN,
  IZINLI_UZANTILAR,
  Indirici,
  dosyaAdiTemizle,
  guvenliFetch,
  guvenliYol,
  icerikDenetle,
  logUrl,
  ozelAdresMi,
  urlKontrol,
  type IndirAyar,
  type IndirSonucu,
} from '../download.js'

// --- örnek içerikler -----------------------------------------------------------------------------

const NBT_GZ = gzipSync(Uint8Array.from([0x0a, 0x00, 0x00, 0x03, 0x00, 0x01, 0x78, 0, 0, 0, 5, 0x00]))
const NBT_HAM = Uint8Array.from([0x0a, 0x00, 0x00, 0x00])
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(40).fill(7)])
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const MZ = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, ...new Array(60).fill(0)])
const ELF = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
const HTML = strToU8('<!DOCTYPE html><html><body>404 Not Found</body></html>')
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

// --- yardımcılar ---------------------------------------------------------------------------------

function geciciKok(t: TestContext): string {
  const k = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-indir-'))
  t.after(() => fs.rmSync(k, { recursive: true, force: true }))
  return k
}

type Uretici = (url: string, init?: RequestInit) => Response | Promise<Response>

function govde(b: Uint8Array | string, basliklar: Record<string, string> = {}, status = 200): Uretici {
  return () => new Response((typeof b === 'string' ? b : Buffer.from(b)) as unknown as BodyInit, { status, headers: basliklar })
}
const yonlendir = (yer: string, status = 302): Uretici => () => new Response(null, { status, headers: { location: yer } })

/** Parça parça akan gövde; sonsuz=true ise parçalar bitince asılı kalır (zaman aşımı testi). */
function akis(parcalar: Uint8Array[], sonsuz = false): Uretici {
  return () => {
    let i = 0
    const s = new ReadableStream<Uint8Array>({
      pull(c) {
        if (i < parcalar.length) c.enqueue(parcalar[i++]!)
        else if (!sonsuz) c.close()
        else return new Promise<void>(() => {})
      },
    })
    return new Response(s as unknown as BodyInit, { status: 200 })
  }
}

function sahteAg(yollar: Record<string, Uretici>) {
  const cagrilar: { url: string; init?: RequestInit }[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    cagrilar.push({ url, init })
    const u = yollar[url]
    if (!u) return new Response('yok', { status: 404 })
    return await u(url, init)
  }) as typeof fetch
  return { fetchImpl, cagrilar }
}

const GENEL_IP = '93.184.215.14'
function sahteLookup(harita: Record<string, string | string[]> = {}) {
  const sorgular: string[] = []
  const lookup = async (host: string) => {
    sorgular.push(host)
    const v = harita[host] ?? GENEL_IP
    return (Array.isArray(v) ? v : [v]).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }
  return { lookup, sorgular }
}

interface Kurulum {
  ind: Indirici
  kok: string
  loglar: Record<string, any>[]
  ag: ReturnType<typeof sahteAg>
  saat: { now: number }
}

function kur(
  t: TestContext,
  o: { yollar?: Record<string, Uretici>; ayar?: Partial<IndirAyar>; dns?: Record<string, string | string[]>; kok?: string } = {},
): Kurulum {
  const kok = o.kok ?? geciciKok(t)
  const loglar: Record<string, any>[] = []
  const ag = sahteAg(o.yollar ?? {})
  const saat = { now: Date.UTC(2026, 11, 15, 12, 0, 0) }
  const ind = new Indirici({
    kok,
    ayar: o.ayar,
    yaz: (s) => loglar.push(s),
    fetchImpl: ag.fetchImpl,
    lookup: sahteLookup(o.dns).lookup,
    saat: () => saat.now,
  })
  return { ind, kok, loglar, ag, saat }
}

function hata(r: IndirSonucu): string {
  return r.ok ? 'ok' : r.hata
}
function basarili(r: IndirSonucu): Extract<IndirSonucu, { ok: true }> {
  assert.ok(r.ok, `başarısız: ${JSON.stringify(r)}`)
  return r as Extract<IndirSonucu, { ok: true }>
}
const partVar = (kok: string) => tumDosyalar(kok).some((f) => f.endsWith('.part'))
function tumDosyalar(k: string): string[] {
  if (!fs.existsSync(k)) return []
  return fs.readdirSync(k, { recursive: true, withFileTypes: false }).map(String)
}

// --- sözleşme sabitleri --------------------------------------------------------------------------

test('sözleşme: kök, varsayılanlar, izinli uzantılar', () => {
  assert.equal(path.basename(INDIRME_KOKU), 'indirilenler')
  assert.deepEqual({ ...INDIR_VARSAYILAN }, {
    enCokBayt: 50 * 1024 * 1024,
    zamanAsimiMs: 60_000,
    saatlikEnCok: 20,
    enCokYonlendirme: 5,
    zipEnCokDosya: 300,
    zipEnCokAcikBayt: 200 * 1024 * 1024,
  })
  for (const u of ['.schem', '.schematic', '.litematic', '.nbt', '.json', '.txt', '.md', '.png', '.jpg', '.jpeg', '.zip'])
    assert.ok(IZINLI_UZANTILAR.has(u), u)
  assert.equal(IZINLI_UZANTILAR.size, 11)
})

test('download.ts: alt süreç modülü yok (indirilen dosya çalıştırılamaz)', () => {
  const js = fs.readFileSync(fileURLToPath(new URL('../download.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(js, /child_process|\bexecFile\b|\bspawn\(/)
})

// --- URL denetimi --------------------------------------------------------------------------------

test('urlKontrol: yalnız https (http, file:, ftp:, data:, javascript:, ws: reddedilir)', () => {
  for (const u of [
    'http://ornek.com/ev.schem',
    'file:///C:/Windows/win.ini',
    'ftp://ornek.com/ev.schem',
    'data:text/plain;base64,QUJD',
    'javascript:alert(1)',
    'ws://ornek.com/a.txt',
  ]) {
    const r = urlKontrol(u)
    assert.equal(r.ok ? 'ok' : r.hata, 'https_degil', u)
  }
  assert.ok(urlKontrol('https://ornek.com/ev.schem').ok)
  assert.equal(hataK(urlKontrol('')), 'url_gecersiz')
  assert.equal(hataK(urlKontrol('bu bir url değil')), 'url_gecersiz')
  assert.equal(hataK(urlKontrol('https://ornek.com/' + 'a'.repeat(3000))), 'url_gecersiz')
})

function hataK(r: ReturnType<typeof urlKontrol>): string {
  return r.ok ? 'ok' : r.hata
}

test('urlKontrol: kullanıcı adı/parola ve port', () => {
  assert.equal(hataK(urlKontrol('https://kul:sifre@ornek.com/a.txt')), 'gizli_bilgi')
  assert.equal(hataK(urlKontrol('https://kul@ornek.com/a.txt')), 'gizli_bilgi')
  assert.equal(hataK(urlKontrol('https://ornek.com:8443/a.txt')), 'port_yasak')
  assert.equal(hataK(urlKontrol('https://ornek.com:443/a.txt')), 'ok') // varsayılan port normalize edilir
})

test('urlKontrol: yerel/özel adresler ve adlar → yerel_adres', () => {
  for (const u of [
    'https://localhost/a.txt',
    'https://localhost./a.txt',
    'https://LOCALHOST/a.txt',
    'https://127.0.0.1/a.txt',
    'https://127.1.2.3/a.txt',
    'https://2130706433/a.txt', // 127.0.0.1 ondalık
    'https://0x7f.1/a.txt', // 127.0.0.1 onaltılık
    'https://10.0.0.5/a.txt',
    'https://172.16.4.4/a.txt',
    'https://192.168.1.10/a.txt',
    'https://169.254.169.254/latest/meta-data.txt',
    'https://100.64.0.1/a.txt',
    'https://0.0.0.0/a.txt',
    'https://[::1]/a.txt',
    'https://[::ffff:127.0.0.1]/a.txt',
    'https://[::ffff:192.168.0.1]/a.txt',
    'https://[fe80::1]/a.txt',
    'https://[fd12:3456::1]/a.txt',
    'https://yazici.local/a.txt',
    'https://metadata.google.internal/a.txt',
    'https://intranet/a.txt', // tek etiketli ad
    'https://modem.lan/a.txt',
  ]) {
    assert.equal(hataK(urlKontrol(u)), 'yerel_adres', u)
  }
  assert.equal(hataK(urlKontrol('https://8.8.8.8/a.txt')), 'ok')
  assert.equal(hataK(urlKontrol('https://[2606:4700:4700::1111]/a.txt')), 'ok')
})

test('ozelAdresMi: IPv4/IPv6 aralıkları', () => {
  const ozel = [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1',
    '100.127.255.255', '0.0.0.0', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '192.0.2.1',
    '198.18.0.1', '198.51.100.7', '203.0.113.9', '192.0.0.8',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '64:ff9b::192.168.1.1',
    '2002:c0a8:0101::1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd00::abcd', 'ff02::1', 'fec0::1', '2001:db8::1',
    '2001::1', '100::1', '[::1]', 'gecersiz', '', '999.1.1.1',
  ]
  for (const ip of ozel) assert.equal(ozelAdresMi(ip), true, ip)
  const genel = ['8.8.8.8', '93.184.215.14', '172.32.0.1', '100.128.0.1', '1.1.1.1', '2606:4700::1111', '2a00:1450:4001::1',
    '::ffff:8.8.8.8', '2002:0808:0808::1', '64:ff9b::8.8.8.8']
  for (const ip of genel) assert.equal(ozelAdresMi(ip), false, ip)
})

test('urlKontrol: gizli bilgi (gizli/ yolu, e-posta, Discord token kalıbı) → gizli_bilgi', () => {
  const token = 'A'.repeat(26) + '.' + 'B'.repeat(6) + '.' + 'C'.repeat(30)
  for (const u of [
    'https://ornek.com/gizli/plan.txt',
    'https://ornek.com/x/gizli%2Fplan.txt',
    'https://ornek.com/x/gizli%252Fplan.txt',
    'https://ornek.com/a.txt?mail=owner@ornek.com',
    'https://ornek.com/a.txt?mail=owner%40ornek.com',
    'https://ornek.com/owner@ornek.com.png',
    `https://ornek.com/${token}/a.txt`,
    `https://ornek.com/a.txt?t=${token}`,
    'https://ornek.com/.env',
  ]) {
    assert.equal(hataK(urlKontrol(u)), 'gizli_bilgi', u)
  }
  // retina görsel adı e-posta sayılmaz; "gizli" kelimesi yol parçası başında değilse serbest
  assert.equal(hataK(urlKontrol('https://ornek.com/ikon@2x.png')), 'ok')
  assert.equal(hataK(urlKontrol('https://ornek.com/ev-gizli-gecitli.schem')), 'ok')
  // mevcut tarayıcı (permissions.mentionsSecret) '/gizli' ile başlayan parçayı da yakalar (temkinli)
  assert.equal(hataK(urlKontrol('https://ornek.com/gizli-gecit-evi.schem')), 'gizli_bilgi')
})

test('logUrl: kimlik bilgisi atılır, sorgu ve parça kırpılır', () => {
  assert.equal(logUrl('https://ornek.com/ev.schem?imza=abc&X-Amz-Signature=zzz'), 'https://ornek.com/ev.schem?[kırpıldı]')
  assert.equal(logUrl('https://ornek.com/ev.schem#erisim=tok'), 'https://ornek.com/ev.schem#[kırpıldı]')
  assert.equal(logUrl('https://kul:sifre@ornek.com/a.txt'), 'https://ornek.com/a.txt')
  assert.equal(logUrl('çöp url?gizli=1'), 'çöp url?[kırpıldı]')
})

// --- dosya adı ve yol ----------------------------------------------------------------------------

function adK(ad: string): string {
  const r = dosyaAdiTemizle(ad)
  return r.ok ? r.ad : `!${r.hata}`
}

test('dosyaAdiTemizle: temizleme (Türkçe harf, boşluk, baştaki nokta, uzunluk)', () => {
  assert.equal(adK('ev.schem'), 'ev.schem')
  assert.equal(adK('Güzel Ev Şeması.schem'), 'Guzel_Ev_Semasi.schem')
  assert.equal(adK('ÇİĞDEM ılık öğün.json'), 'CIGDEM_ilik_ogun.json')
  assert.equal(adK('café.md'), 'cafe.md')
  assert.equal(adK('.gizlenmis.txt'), 'gizlenmis.txt')
  assert.equal(adK('ev.PNG'), 'ev.PNG')
  assert.equal(adK('harita.1.20.4.json'), 'harita.1.20.4.json')
  assert.equal(adK('ev.schem.'), 'ev.schem') // Windows da sondaki noktayı atar
  const uzun = adK('a'.repeat(200) + '.litematic')
  assert.equal(uzun.length, 80)
  assert.ok(uzun.endsWith('.litematic'))
})

test('dosyaAdiTemizle: uzantı reddi (exe, büyük harf, çift uzantı, yasak parça)', () => {
  for (const ad of ['kur.exe', 'KUR.EXE', 'ev.schem.exe', 'a.txt.exe', 'kur.exe.txt', 'a.ps1.txt', 'b.JS.json', 'c.bat', 'd.jar',
    'e.py', 'f.lnk', 'g.dll', 'notlar', 'sayfa.html', 'ev\u202Etxt.exe', 'arsiv.tar.gz'])
    assert.equal(adK(ad), '!uzanti_yasak', ad)
})

test('dosyaAdiTemizle: yol kaçışı ve ayrılmış adlar', () => {
  for (const ad of ['../ev.schem', '..\\ev.schem', 'alt/ev.schem', 'alt\\ev.schem', 'C:ev.txt', 'ev.txt:akis', 'ev..schem',
    'ev\uFF0E\uFF0Eschem' /* tam genişlikli noktalar → '..' */, '/etc/x.txt'])
    assert.equal(adK(ad), '!yol_kacisi', ad)
  for (const ad of ['CON.txt', 'nul.json', 'com1.md', 'LPT9.png', 'aux.schem'])
    assert.equal(adK(ad), '!ad_gecersiz', ad)
  assert.equal(adK(''), '!ad_gecersiz')
  assert.equal(adK('a\u0000.txt'), '!ad_gecersiz')
})

test('safe path (guvenliYol): inside / outside the root, UNC and drive paths rejected on every platform', (t) => {
  const kok = geciciKok(t)
  assert.equal(guvenliYol(kok, 'a.txt'), path.join(kok, 'a.txt'))
  assert.equal(guvenliYol(kok, 'alt/b.txt'), path.join(kok, 'alt', 'b.txt'))
  for (const g of ['../a.txt', '..\\a.txt', 'alt/../../a.txt', 'C:\\Windows\\win.ini', 'C:a.txt', 'a.txt:ads', '\\\\sunucu\\pay\\a.txt',
    '', '.', 'CON', 'alt/nul.txt', 'a.', 'a ', '...', 'alt/.../x.txt'])
    assert.equal(guvenliYol(kok, g), null, JSON.stringify(g))
  // '/etc/passwd' Windows'ta C:\etc\passwd'e, POSIX'te kendisine çözülür: ikisi de kök dışı
  assert.equal(guvenliYol(kok, '/etc/passwd'), null)
  if (process.platform === 'win32') {
    // sürücüsüz köklü yol, kökle farklı büyük/küçük harfte: içeride sayılır
    const rooted = kok.slice(2).toUpperCase() + '\\x.txt'
    assert.ok(guvenliYol(kok, rooted))
    assert.equal(guvenliYol(kok.toUpperCase(), 'x.txt')?.toLowerCase(), path.join(kok, 'x.txt').toLowerCase())
  }
})

// --- içerik --------------------------------------------------------------------------------------

test('icerikDenetle: sihirli baytlar', () => {
  assert.match(icerikDenetle('.png', MZ) ?? '', /MZ/)
  assert.match(icerikDenetle('.txt', MZ) ?? '', /MZ/)
  assert.match(icerikDenetle('.txt', ELF) ?? '', /ELF/)
  assert.match(icerikDenetle('.md', strToU8('#!/bin/sh\nrm -rf /')) ?? '', /#!/)
  assert.match(icerikDenetle('.schem', HTML) ?? '', /HTML/)
  assert.match(icerikDenetle('.png', HTML) ?? '', /HTML/)
  assert.ok(icerikDenetle('.png', JPG))
  assert.ok(icerikDenetle('.zip', PNG))
  assert.ok(icerikDenetle('.nbt', strToU8('{"json": true}')))
  assert.ok(icerikDenetle('.png', new Uint8Array(0)))
  assert.equal(icerikDenetle('.schem', NBT_GZ), null)
  assert.equal(icerikDenetle('.nbt', NBT_HAM), null)
  assert.equal(icerikDenetle('.litematic', NBT_GZ), null)
  assert.equal(icerikDenetle('.PNG', PNG), null)
  assert.equal(icerikDenetle('.jpeg', JPG), null)
  assert.equal(icerikDenetle('.zip', zipSync({ 'a.txt': strToU8('a') })), null)
  assert.equal(icerikDenetle('.txt', HTML), null) // metin türünde HTML serbest (.txt olarak saklanır)
  assert.equal(icerikDenetle('.json', new Uint8Array(0)), null)
})

// --- İndirici: başarılı yol ----------------------------------------------------------------------

test('indir: başarılı indirme, sha256 doğru, .part kalmaz, log satırı alanları', async (t) => {
  const icerik = new Uint8Array(5000)
  icerik.set(NBT_GZ)
  for (let i = NBT_GZ.length; i < icerik.length; i++) icerik[i] = i % 251
  const url = 'https://ornek.com/yapilar/ev.schem?imza=GIZLIIMZA123&son=99'
  const { ind, kok, loglar } = kur(t, { yollar: { [url]: akis([icerik.subarray(0, 100), icerik.subarray(100, 3000), icerik.subarray(3000)]) } })
  const r = basarili(await ind.indir({ url, isteyen: 'danisman' }))
  assert.equal(r.dosya, 'ev.schem')
  assert.equal(r.boyut, 5000)
  assert.equal(r.sha256, sha(icerik))
  assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(kok, 'ev.schem'))), icerik)
  assert.equal(partVar(kok), false)
  assert.equal(r.zip, undefined)

  assert.equal(loglar.length, 1)
  const l = loglar[0]!
  assert.equal(l.t, 'indirme')
  assert.equal(l.ok, true)
  assert.equal(l.url, 'https://ornek.com/yapilar/ev.schem?[kırpıldı]')
  assert.equal(l.dosya, 'ev.schem')
  assert.equal(l.boyut, 5000)
  assert.equal(l.sha256, sha(icerik))
  assert.equal(l.isteyen, 'danisman')
  assert.equal(typeof l.ms, 'number')
  assert.equal('hata' in l, false)

  const satirlar = fs.readFileSync(path.join(kok, '_indirmeler.jsonl'), 'utf8').trim().split('\n')
  assert.equal(satirlar.length, 1)
  const d = JSON.parse(satirlar[0]!)
  assert.equal(d.zaman, '2026-12-15T12:00:00.000Z')
  assert.equal(d.url, l.url)
  assert.equal(d.sha256, l.sha256)
  assert.doesNotMatch(satirlar[0]!, /GIZLIIMZA123/)
})

test('indir: dosyaAdi verilirse temizlenir; istek başlıkları ve redirect:manual', async (t) => {
  const url = 'https://ornek.com/indir?id=5'
  const { ind, kok, ag } = kur(t, { yollar: { [url]: govde(PNG) } })
  const r = basarili(await ind.indir({ url, dosyaAdi: 'Küçük Ev Önizleme.png', isteyen: 'danisman' }))
  assert.equal(r.dosya, 'Kucuk_Ev_Onizleme.png')
  assert.ok(fs.existsSync(path.join(kok, 'Kucuk_Ev_Onizleme.png')))
  assert.equal(ag.cagrilar[0]!.init?.redirect, 'manual')
  assert.ok(ag.cagrilar[0]!.init?.signal instanceof AbortSignal)
})

test("indir: URL yolunda ad yoksa ad_gecersiz; kök yoksa oluşturulur", async (t) => {
  const ust = geciciKok(t)
  const kok = path.join(ust, 'yeni', 'indirilenler')
  const { ind, ag } = kur(t, { kok, yollar: { 'https://ornek.com/a/plan.json': govde('{"a":1}') } })
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/', isteyen: 'd' })), 'ad_gecersiz')
  basarili(await ind.indir({ url: 'https://ornek.com/a/plan.json', isteyen: 'd' }))
  assert.ok(fs.existsSync(path.join(kok, 'plan.json')))
  assert.equal(ag.cagrilar.length, 1)
})

test('indir: ad çakışmasında -1, -2 eklenir (üzerine yazma yok), eşzamanlı da', async (t) => {
  const url = 'https://ornek.com/ev.schem'
  let n = 0
  const { ind, kok } = kur(t, { yollar: { [url]: () => new Response(Buffer.from(gzipSync(Uint8Array.from([0x0a, n++]))) as unknown as BodyInit) } })
  const r1 = basarili(await ind.indir({ url, isteyen: 'd' }))
  const r2 = basarili(await ind.indir({ url, isteyen: 'd' }))
  assert.equal(r1.dosya, 'ev.schem')
  assert.equal(r2.dosya, 'ev-1.schem')
  assert.notEqual(r1.sha256, r2.sha256)
  assert.equal(sha(fs.readFileSync(path.join(kok, 'ev.schem'))), r1.sha256)
  const es = await Promise.all([1, 2, 3].map(() => ind.indir({ url, isteyen: 'd' })))
  const adlar = es.map((r) => basarili(r).dosya).sort()
  assert.deepEqual(adlar, ['ev-2.schem', 'ev-3.schem', 'ev-4.schem'])
  for (const r of es) assert.equal(sha(fs.readFileSync(path.join(kok, basarili(r).dosya))), basarili(r).sha256)
})

// --- İndirici: retler (ağa çıkmadan) -------------------------------------------------------------

test('indir: uzantı reddi ve https zorunluluğu ağa çıkmadan, saatlik sayaca girmeden', async (t) => {
  const { ind, ag, loglar } = kur(t)
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/kur.exe', isteyen: 'd' })), 'uzanti_yasak')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/KUR.EXE', isteyen: 'd' })), 'uzanti_yasak')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/kur.exe.txt', isteyen: 'd' })), 'uzanti_yasak')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/a.txt', dosyaAdi: 'ev.schem.exe', isteyen: 'd' })), 'uzanti_yasak')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/a.txt', dosyaAdi: '../../kacis.txt', isteyen: 'd' })), 'yol_kacisi')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/x/%2e%2e%2fkacis.txt', isteyen: 'd' })), 'yol_kacisi')
  assert.equal(hata(await ind.indir({ url: 'http://ornek.com/ev.schem', isteyen: 'd' })), 'https_degil')
  assert.equal(hata(await ind.indir({ url: 'file:///C:/ev.schem', isteyen: 'd' })), 'https_degil')
  assert.equal(ag.cagrilar.length, 0)
  assert.equal(ind.sonSaattekiIndirme(), 0)
  assert.equal(loglar.length, 8)
  assert.ok(loglar.every((l) => l.ok === false && typeof l.hata === 'string' && !('dosya' in l)))
})

test('indir: gizli bilgi URL/ad → gizli_bilgi, log URL yazılmaz', async (t) => {
  const { ind, ag, loglar, kok } = kur(t)
  const token = 'A'.repeat(26) + '.' + 'B'.repeat(6) + '.' + 'C'.repeat(30)
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/gizli/oyun-adi.txt', isteyen: 'd' })), 'gizli_bilgi')
  assert.equal(hata(await ind.indir({ url: `https://ornek.com/a.txt?tok=${token}`, isteyen: 'd' })), 'gizli_bilgi')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/a.txt?e=owner@ornek.com', isteyen: 'd' })), 'gizli_bilgi')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/a.txt', dosyaAdi: 'gizli/plan.txt', isteyen: 'd' })), 'gizli_bilgi')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/a.txt', dosyaAdi: '.env.txt', isteyen: 'd' })), 'gizli_bilgi')
  assert.equal(ag.cagrilar.length, 0)
  for (const l of loglar) assert.match(String(l.url), /^\[gizli/)
  const dosya = fs.readFileSync(path.join(kok, '_indirmeler.jsonl'), 'utf8')
  assert.doesNotMatch(dosya, /owner@|AAAAAAAAAAAAAAAAAAAAAAAAAA|oyun-adi/)
})

// --- SSRF: DNS ve yönlendirme --------------------------------------------------------------------

test('indir: DNS yerel/özel adrese çözülürse yerel_adres (fetch çağrılmaz)', async (t) => {
  const { ind, ag } = kur(t, {
    dns: { 'ic.ornek.com': '10.0.0.5', 'v6.ornek.com': '::1', 'karma.ornek.com': [GENEL_IP, '192.168.1.1'], 'meta.ornek.com': '169.254.169.254' },
  })
  for (const h of ['ic', 'v6', 'karma', 'meta'])
    assert.equal(hata(await ind.indir({ url: `https://${h}.ornek.com/ev.schem`, isteyen: 'd' })), 'yerel_adres', h)
  assert.equal(hata(await ind.indir({ url: 'https://127.0.0.1/ev.schem', isteyen: 'd' })), 'yerel_adres')
  assert.equal(ag.cagrilar.length, 0)
})

test('indir: yönlendirme http\'ye, yerel IP\'ye ya da yerele çözülen ada gidiyorsa reddedilir', async (t) => {
  const { ind, ag } = kur(t, {
    dns: { 'kotu.ornek.com': '192.168.1.5' },
    yollar: {
      'https://ornek.com/a/ev.schem': yonlendir('http://ornek.com/ev.schem'),
      'https://ornek.com/b/ev.schem': yonlendir('https://127.0.0.1/ev.schem', 301),
      'https://ornek.com/c/ev.schem': yonlendir('https://kotu.ornek.com/ev.schem', 307),
      'https://ornek.com/d/ev.schem': yonlendir('https://ornek.com/gizli/ev.schem', 308),
      'https://ornek.com/e/ev.schem': () => new Response(null, { status: 302 }),
    },
  })
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/a/ev.schem', isteyen: 'd' })), 'https_degil')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/b/ev.schem', isteyen: 'd' })), 'yerel_adres')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/c/ev.schem', isteyen: 'd' })), 'yerel_adres')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/d/ev.schem', isteyen: 'd' })), 'gizli_bilgi')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/e/ev.schem', isteyen: 'd' })), 'http_302')
  // yönlendirme hedefleri hiç istenmedi
  assert.deepEqual(ag.cagrilar.map((c) => new URL(c.url).pathname), ['/a/ev.schem', '/b/ev.schem', '/c/ev.schem', '/d/ev.schem', '/e/ev.schem'])
})

test('indir: göreli yönlendirme izlenir; en çok 5 yönlendirme', async (t) => {
  const yollar: Record<string, Uretici> = {
    'https://ornek.com/r/ev.schem': yonlendir('/cdn/ev.schem'),
    'https://ornek.com/cdn/ev.schem': govde(NBT_GZ),
  }
  // 5 yönlendirmelik zincir (izin verilir) ve 6'lık zincir (cok_yonlendirme)
  for (let i = 0; i < 5; i++) yollar[`https://ornek.com/z5/${i}/plan.json`] = yonlendir(i < 4 ? `/z5/${i + 1}/plan.json` : '/hedef/plan.json')
  for (let i = 0; i < 6; i++) yollar[`https://ornek.com/z6/${i}/plan.json`] = yonlendir(i < 5 ? `/z6/${i + 1}/plan.json` : '/hedef/plan.json')
  yollar['https://ornek.com/hedef/plan.json'] = govde('{"ok":true}')
  const { ind, ag } = kur(t, { yollar })
  const r = basarili(await ind.indir({ url: 'https://ornek.com/r/ev.schem', isteyen: 'd' }))
  assert.equal(r.dosya, 'ev.schem')
  basarili(await ind.indir({ url: 'https://ornek.com/z5/0/plan.json', isteyen: 'd' }))
  const once = ag.cagrilar.length
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/z6/0/plan.json', isteyen: 'd' })), 'cok_yonlendirme')
  assert.equal(ag.cagrilar.length - once, 6) // 1 + 5 yönlendirme istendi, 6. izlenmedi
})

test('guvenliFetch: bağlantı anında yerel adres engellenir (DNS rebinding)', async (t) => {
  const f = guvenliFetch(async () => [{ address: '127.0.0.1', family: 4 }])
  await assert.rejects(f('https://ornek.test/a.txt'), (e: any) => e?.code === 'YEREL_ADRES')
  await assert.rejects(f('http://ornek.test/a.txt'), TypeError)
  // Ön denetimde genel IP, bağlantıda yerel IP döndüren DNS: varsayılan fetch ile yerel_adres
  let n = 0
  const kok = geciciKok(t)
  const ind = new Indirici({ kok, lookup: async () => [{ address: n++ === 0 ? GENEL_IP : '10.0.0.1', family: 4 }] })
  assert.equal(hata(await ind.indir({ url: 'https://degisken.ornek.test/ev.schem', isteyen: 'd' })), 'yerel_adres')
  assert.equal(n, 2)
})

// --- boyut, zaman aşımı, HTTP/ağ hataları --------------------------------------------------------

test('indir: content-length sınırı aşarsa hiç indirilmez', async (t) => {
  const url = 'https://ornek.com/buyuk.txt'
  const { ind, kok } = kur(t, { ayar: { enCokBayt: 1000 }, yollar: { [url]: govde('x'.repeat(10), { 'content-length': '2000' }) } })
  assert.equal(hata(await ind.indir({ url, isteyen: 'd' })), 'boyut_asimi')
  assert.deepEqual(tumDosyalar(kok), ['_indirmeler.jsonl'])
})

test('indir: akış sırasında sınır aşılırsa iptal, .part silinir', async (t) => {
  const url = 'https://ornek.com/akan.txt'
  const parca = strToU8('a'.repeat(600))
  const { ind, kok } = kur(t, { ayar: { enCokBayt: 1000 }, yollar: { [url]: akis([parca, parca, parca]) } })
  const r = await ind.indir({ url, isteyen: 'd' })
  assert.equal(hata(r), 'boyut_asimi')
  assert.equal(partVar(kok), false)
  assert.deepEqual(tumDosyalar(kok), ['_indirmeler.jsonl'])
  // tam sınırda (1000 bayt) geçer
  const { ind: ind2 } = kur(t, { ayar: { enCokBayt: 1000 }, yollar: { [url]: akis([strToU8('b'.repeat(1000))]) } })
  assert.equal(basarili(await ind2.indir({ url, isteyen: 'd' })).boyut, 1000)
})

test('indir: zaman aşımı (asılı gövde ve asılı istek), .part silinir', async (t) => {
  const url = 'https://ornek.com/yavas.txt'
  const { ind, kok } = kur(t, { ayar: { zamanAsimiMs: 80 }, yollar: { [url]: akis([strToU8('c'.repeat(700))], true) } })
  const t0 = Date.now()
  assert.equal(hata(await ind.indir({ url, isteyen: 'd' })), 'zaman_asimi')
  assert.ok(Date.now() - t0 < 5000)
  assert.equal(partVar(kok), false)
  assert.deepEqual(tumDosyalar(kok), ['_indirmeler.jsonl'])

  const url2 = 'https://ornek.com/hic.txt'
  const { ind: ind2 } = kur(t, { ayar: { zamanAsimiMs: 80 }, yollar: { [url2]: () => new Promise<Response>(() => {}) } })
  assert.equal(hata(await ind2.indir({ url: url2, isteyen: 'd' })), 'zaman_asimi')
})

test('indir: HTTP hata kodu ve ağ hatası', async (t) => {
  const { ind } = kur(t, {
    yollar: {
      'https://ornek.com/sunucu.txt': govde('hata', {}, 500),
      'https://ornek.com/patla.txt': () => {
        throw new TypeError('fetch failed')
      },
    },
  })
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/yok.txt', isteyen: 'd' })), 'http_404')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/sunucu.txt', isteyen: 'd' })), 'http_500')
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/patla.txt', isteyen: 'd' })), 'ag_hatasi')
  const ind2 = new Indirici({ kok: geciciKok(t), lookup: async () => { throw new Error('ENOTFOUND') } })
  assert.equal(hata(await ind2.indir({ url: 'https://yok.ornek.com/a.txt', isteyen: 'd' })), 'ag_hatasi')
})

// --- içerik sihirli baytları (indirme) -----------------------------------------------------------

test('indir: MZ içerikli .png, HTML içerikli .schem, ELF içerikli .txt → icerik_yasak, dosya yazılmaz', async (t) => {
  const buyukHtml = strToU8('<!doctype html>' + '<p>hata</p>'.repeat(200))
  const { ind, kok } = kur(t, {
    yollar: {
      'https://ornek.com/resim.png': govde(MZ),
      'https://ornek.com/ev.schem': govde(HTML),
      'https://ornek.com/buyuk.schem': akis([buyukHtml.subarray(0, 300), buyukHtml.subarray(300)]),
      'https://ornek.com/not.txt': govde(ELF),
      'https://ornek.com/betik.md': govde('#!/usr/bin/env node\nconsole.log(1)'),
      'https://ornek.com/bos.png': govde(new Uint8Array(0)),
    },
  })
  for (const a of ['resim.png', 'ev.schem', 'buyuk.schem', 'not.txt', 'betik.md', 'bos.png'])
    assert.equal(hata(await ind.indir({ url: `https://ornek.com/${a}`, isteyen: 'd' })), 'icerik_yasak', a)
  assert.deepEqual(tumDosyalar(kok), ['_indirmeler.jsonl'])
})

// --- saatlik sınır -------------------------------------------------------------------------------

test('indir: saatlik sınır (kayan 60 dk, enjekte saat); ağa çıkan başarısız deneme de sayılır', async (t) => {
  const url = 'https://ornek.com/plan.json'
  const { ind, saat, ag } = kur(t, { ayar: { saatlikEnCok: 3 }, yollar: { [url]: govde('{}') } })
  basarili(await ind.indir({ url, isteyen: 'd' }))
  saat.now += 10 * 60_000
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/yok.json', isteyen: 'd' })), 'http_404') // sayılır
  assert.equal(hata(await ind.indir({ url: 'https://ornek.com/kur.exe', isteyen: 'd' })), 'uzanti_yasak') // sayılmaz
  basarili(await ind.indir({ url, isteyen: 'd' }))
  assert.equal(ind.sonSaattekiIndirme(), 3)
  const once = ag.cagrilar.length
  assert.equal(hata(await ind.indir({ url, isteyen: 'd' })), 'saatlik_sinir')
  assert.equal(ag.cagrilar.length, once)
  saat.now += 50 * 60_000 + 1 // ilk deneme pencereden çıktı
  assert.equal(ind.sonSaattekiIndirme(), 2)
  basarili(await ind.indir({ url, isteyen: 'd' }))
  assert.equal(hata(await ind.indir({ url, isteyen: 'd' })), 'saatlik_sinir')
})

// --- zip -----------------------------------------------------------------------------------------

test('zip: izinli dosyalar açılır; exe, ../, \\, mutlak yol, iç içe zip, sahte png atlanır', async (t) => {
  const zip = zipSync({
    'ev.schem': NBT_GZ,
    'alt/plan.json': strToU8('{"blok":"oak_planks"}'),
    'notlar/Ağaç Ev.md': [strToU8('# ağaç ev'), { level: 0 }], // saklanmış (sıkıştırmasız) girdi
    'kotu.exe': MZ,
    '../kacis.txt': strToU8('kaçtım'),
    '../../kacis2.txt': strToU8('kaçtım'),
    'a\\b.txt': strToU8('ters bölü'),
    '/mutlak.txt': strToU8('mutlak'),
    'C:/surucu.txt': strToU8('sürücü'),
    'ic.zip': zipSync({ 'x.txt': strToU8('x') }),
    'sahte.png': MZ,
    'html.schem': HTML,
    'kur.exe.txt': strToU8('sosyal mühendislik'),
    '__MACOSX/._ev.schem': Uint8Array.from([0, 5, 22, 7]),
  })
  const url = 'https://ornek.com/paket/ev.zip'
  const { ind, kok, loglar } = kur(t, { yollar: { [url]: govde(zip) } })
  const r = basarili(await ind.indir({ url, isteyen: 'danisman' }))
  assert.equal(r.dosya, 'ev.zip')
  assert.ok(fs.existsSync(path.join(kok, 'ev.zip')), 'zip dosyası kalır')
  assert.ok(r.zip)
  assert.equal(r.zip.klasor, 'ev')
  const cik = Object.fromEntries(r.zip.cikarilan.map((c) => [c.ad, c]))
  assert.deepEqual(Object.keys(cik).sort(), ['ev/alt/plan.json', 'ev/ev.schem', 'ev/notlar/Agac_Ev.md'])
  assert.equal(cik['ev/ev.schem']!.sha256, sha(NBT_GZ))
  assert.equal(cik['ev/ev.schem']!.boyut, NBT_GZ.length)
  assert.equal(sha(fs.readFileSync(path.join(kok, 'ev', 'notlar', 'Agac_Ev.md'))), sha(strToU8('# ağaç ev')))
  const atl = Object.fromEntries(r.zip.atlanan.map((a) => [a.ad, a.neden]))
  assert.deepEqual(atl, {
    'kotu.exe': 'uzanti_yasak',
    '../kacis.txt': 'yol_kacisi',
    '../../kacis2.txt': 'yol_kacisi',
    'a\\b.txt': 'yol_kacisi',
    '/mutlak.txt': 'yol_kacisi',
    'C:/surucu.txt': 'yol_kacisi',
    'ic.zip': 'ic_ice_zip',
    'sahte.png': 'icerik_yasak',
    'html.schem': 'icerik_yasak',
    'kur.exe.txt': 'uzanti_yasak',
    '__MACOSX/._ev.schem': 'macos_artigi',
  })
  // kök dışına hiçbir şey yazılmadı
  const ust = path.dirname(kok)
  assert.equal(fs.existsSync(path.join(ust, 'kacis.txt')), false)
  assert.equal(fs.existsSync(path.join(path.dirname(ust), 'kacis2.txt')), false)
  assert.equal(partVar(kok), false)
  assert.deepEqual(loglar[0]!.zip, { klasor: 'ev', cikarilan: 3, atlanan: 11 })
  // ikinci kez: zip ev-1.zip, klasör ev-1 (var olan klasör kullanılmaz)
  const r2 = basarili(await ind.indir({ url, isteyen: 'd' }))
  assert.equal(r2.dosya, 'ev-1.zip')
  assert.equal(r2.zip?.klasor, 'ev-1')
  // dosyalar(): alt klasörler dahil, log hariç
  const liste = (await ind.dosyalar()).map((d) => d.dosya)
  assert.ok(liste.includes('ev.zip') && liste.includes('ev/ev.schem') && liste.includes('ev-1/alt/plan.json'))
  assert.ok(!liste.includes('_indirmeler.jsonl'))
  assert.equal((await ind.dosyalar()).find((d) => d.dosya === 'ev/ev.schem')?.boyut, NBT_GZ.length)
})

/** İlk yerel başlıktaki "açılmış boyut" alanını yalan bir değerle değiştirir (beyana güvenilmediğini sınamak için). */
function boyutBeyaniniYalanla(zip: Uint8Array, deger: number): Uint8Array {
  const z = new Uint8Array(zip)
  assert.equal(new DataView(z.buffer).getUint32(0, true), 0x04034b50)
  new DataView(z.buffer).setUint32(22, deger, true)
  return z
}

test('zip bombası: açılan toplam sınırı aşarsa iptal; zip ve klasör silinir (beyan edilen boyuta güvenilmez)', async (t) => {
  const bomba = boyutBeyaniniYalanla(zipSync({ 'sifir.txt': new Uint8Array(3_000_000) }, { level: 9 }), 10)
  assert.ok(bomba.length < 20_000)
  const url = 'https://ornek.com/bomba.zip'
  const { ind, kok, loglar } = kur(t, { ayar: { zipEnCokAcikBayt: 1_000_000 }, yollar: { [url]: govde(bomba) } })
  const r = await ind.indir({ url, isteyen: 'd' })
  assert.equal(hata(r), 'zip_bombasi')
  assert.deepEqual(tumDosyalar(kok), ['_indirmeler.jsonl'])
  assert.equal(loglar[0]!.hata, 'zip_bombasi')
})

test('zip: tek girdi enCokBayt sınırını aşarsa yalnız o atlanır; girdi sayısı sınırı', async (t) => {
  const zip = boyutBeyaniniYalanla(
    zipSync({ 'buyuk.txt': new Uint8Array(3_000_000), 'kucuk.txt': strToU8('küçük') }, { level: 9 }),
    10,
  )
  const url = 'https://ornek.com/karisik.zip'
  const { ind, kok } = kur(t, { ayar: { enCokBayt: 1_000_000, zipEnCokAcikBayt: 10_000_000 }, yollar: { [url]: govde(zip) } })
  const r = basarili(await ind.indir({ url, isteyen: 'd' }))
  assert.deepEqual(r.zip?.atlanan, [{ ad: 'buyuk.txt', neden: 'boyut_asimi' }])
  assert.deepEqual(r.zip?.cikarilan.map((c) => c.ad), ['karisik/kucuk.txt'])
  assert.equal(fs.existsSync(path.join(kok, 'karisik', 'buyuk.txt')), false)
  assert.equal(partVar(kok), false)

  const cok: Record<string, Uint8Array> = {}
  for (let i = 0; i < 6; i++) cok[`d${i}.txt`] = strToU8(`dosya ${i}`)
  const url2 = 'https://ornek.com/cok.zip'
  const { ind: ind2 } = kur(t, { ayar: { zipEnCokDosya: 4 }, yollar: { [url2]: govde(zipSync(cok)) } })
  const r2 = basarili(await ind2.indir({ url: url2, isteyen: 'd' }))
  assert.equal(r2.zip?.cikarilan.length, 4)
  assert.deepEqual(r2.zip?.atlanan, [{ ad: '(kalan girdiler)', neden: 'zip_dosya_siniri' }])
})

/** fflate akış Zip'i: girdiler veri tanımlayıcılı (boyut başlıkta yok) yazılır. */
function akisZip(girdiler: [string, Uint8Array][]): Uint8Array {
  const parcalar: Uint8Array[] = []
  const z = new Zip((err, dat) => {
    if (err) throw err
    parcalar.push(dat)
  })
  for (const [ad, veri] of girdiler) {
    const g = new ZipDeflate(ad, { level: 6 })
    z.add(g)
    g.push(veri, true)
  }
  z.end()
  return Buffer.concat(parcalar)
}

test('zip: veri tanımlayıcılı (akış) zip açılır; kesik zip .part bırakmaz', async (t) => {
  const plan = strToU8(JSON.stringify({ bloklar: new Array(2000).fill('oak_planks') }))
  const zip = akisZip([
    ['plan.json', plan],
    ['ev.schem', NBT_GZ],
    ['kotu.ps1', strToU8('Remove-Item C:\\ -Recurse')],
  ])
  const url = 'https://ornek.com/akis.zip'
  const url2 = 'https://ornek.com/kesik.zip'
  const { ind, kok } = kur(t, { yollar: { [url]: govde(zip), [url2]: govde(zip.subarray(0, Math.floor(zip.length / 3))) } })
  const r = basarili(await ind.indir({ url, isteyen: 'd' }))
  assert.deepEqual(r.zip?.cikarilan.map((c) => c.ad).sort(), ['akis/ev.schem', 'akis/plan.json'])
  assert.equal(r.zip?.cikarilan.find((c) => c.ad === 'akis/plan.json')?.sha256, sha(plan))
  assert.deepEqual(r.zip?.atlanan, [{ ad: 'kotu.ps1', neden: 'uzanti_yasak' }])
  // kesik zip: tamamı gelen girdi açılabilir (hash'i doğru), yarım kalan yazılmaz, .part kalmaz
  const r2 = basarili(await ind.indir({ url: url2, isteyen: 'd' }))
  const ozet = JSON.stringify(r2.zip)
  for (const c of r2.zip?.cikarilan ?? []) assert.equal(c.sha256, c.ad.endsWith('plan.json') ? sha(plan) : sha(NBT_GZ), ozet)
  assert.ok((r2.zip?.cikarilan.length ?? 0) < 2, ozet)
  // verinin ortasında kesilen girdi: .part açılmıştı, bozuk sayılıp silinir
  const rastgele = new Uint8Array(randomBytes(40_000))
  rastgele.set(strToU8('baslik: '))
  const yarim = akisZip([['veri.txt', rastgele]])
  const url3 = 'https://ornek.com/yarim.zip'
  const { ind: ind3, kok: kok3 } = kur(t, { yollar: { [url3]: govde(yarim.subarray(0, 25_000)) } })
  const r3 = basarili(await ind3.indir({ url: url3, isteyen: 'd' }))
  assert.equal(r3.zip?.cikarilan.length, 0, JSON.stringify(r3.zip))
  assert.ok(r3.zip?.atlanan.some((a) => a.neden === 'bozuk_girdi' || a.neden === 'zip_bozuk'), JSON.stringify(r3.zip))
  assert.equal(partVar(kok), false)
  assert.equal(partVar(kok3), false)
  assert.deepEqual(fs.readdirSync(path.join(kok3, 'yarim')), [])
})

test('indir: kök bir bağ (junction/symlink) ise yazılmaz', async (t) => {
  const ust = geciciKok(t)
  const hedef = path.join(ust, 'baska-yer')
  fs.mkdirSync(hedef)
  const bag = path.join(ust, 'indirilenler')
  try {
    fs.symlinkSync(hedef, bag, 'junction')
  } catch {
    t.skip('bu sistemde bağ oluşturulamadı')
    return
  }
  const url = 'https://ornek.com/plan.json'
  const { ind } = kur(t, { kok: bag, yollar: { [url]: govde('{}') } })
  assert.equal(hata(await ind.indir({ url, isteyen: 'd' })), 'yol_kacisi')
  assert.deepEqual(fs.readdirSync(hedef), []) // log dahil hiçbir şey bağ üzerinden yazılmadı
})
