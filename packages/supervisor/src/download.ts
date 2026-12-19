// Görev 8 md. 2: Sonnet danışmanın kullandığı GÜVENLİ İNDİRME modülü.
//
// Koruma katmanları (her biri testli: test/download.test.ts):
//  1) URL: yalnız https, kullanıcı adı/parola yok, yalnız 443; URL ve dosya adında gizli bilgi yok
//     (permissions.mentionsSecret + e-posta + Discord token kalıbı) → gizli_bilgi.
//  2) SSRF: IP sabiti ya da DNS çözümü loopback/özel/link-local/CGNAT/multicast/ayrılmış adrese gidiyorsa
//     → yerel_adres. Varsayılan fetch (guvenliFetch) bağlantı ANINDA da çözülen adresi denetler (DNS rebinding).
//  3) Yönlendirmeler elle izlenir (en çok 5); her atlamada 1-2 yeniden uygulanır.
//  4) Dosya adı temizlenir; son uzantı izin listesinde olmalı, yasak uzantı adın hiçbir parçasında geçemez.
//  5) Yazma yalnız kök altında (guvenliYol), önce .part geçici dosya, sonra benzersiz ada taşıma (üzerine yazma yok).
//  6) Boyut sınırı (content-length + akış sayacı), zaman aşımı (AbortController); hatada .part silinir.
//  7) İçerik sihirli baytları: PE/ELF/Mach-O/#! her zaman yasak; ikili uzantılarda imza zorunlu (HTML hata sayfası yakalanır).
//  8) Zip: aynı kurallarla, bayt sayarak akışla açılır (zip bombası, yol kaçışı, iç içe zip, girdi sayısı).
//  9) Saatlik sınır (kayan 60 dk). 10) Her deneme loglanır (sorgu dizesi kırpılır).
// 11) İndirilen hiçbir dosya çalıştırılmaz/açılmaz; bu modül yalnız okur, hashler ve yazar (alt süreç modülü yok).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { Unzip, type UnzipFile } from 'fflate'
import { INDIRME_KOKU, type IndirAyar, type IndirSonucu, type Cozumleyici, type IndiriciSecenek, LOG_DOSYASI, SAAT_MS, ILK_BAYT, ZIP_EN_DERIN, UA, gizliBilgiVar, ozelAdresMi, hostAdi, urlKontrol, dosyaAdiTemizle, guvenliYol, goreliYaz, logUrl, icerikDenetle } from './download/checks.js'
import { renameWithRetrySync } from './atomic-write.js'
import { birlestir, uzantiOf, guvenliFetch, varsayilanLookup, SinirliInflate, type ZipSonucu, gosterAd, zipGirdiYolu, CAKISMA_EN_COK, cakismaMi, adAyir, adAyirSync, tamYazSync, partAdi, IndirHatasi, IptalHatasi, yarisIptal, hataKodu, ayarBirlestir, YONLENDIRME, type Baglam, diskte, tamYaz, yenidenAdlandir } from './download/io.js'

export { INDIRME_KOKU, IZINLI_UZANTILAR, YASAK_UZANTILAR, type IndirAyar, INDIR_VARSAYILAN, type IndirSonucu, type Cozumleyici, type IndiriciSecenek, LOG_DOSYASI, ozelAdresMi, urlKontrol, dosyaAdiTemizle, guvenliYol, logUrl, icerikDenetle } from './download/checks.js'
export { guvenliFetch } from './download/io.js'

export class Indirici {
  readonly kok: string
  readonly ayar: Readonly<IndirAyar>
  private readonly yaz: (satir: Record<string, unknown>) => void
  private readonly fetchImpl: typeof fetch
  private readonly lookup: Cozumleyici
  private readonly saat: () => number
  private denemeler: number[] = []

  constructor(o: IndiriciSecenek = {}) {
    this.kok = path.resolve(o.kok ?? INDIRME_KOKU)
    this.ayar = Object.freeze(ayarBirlestir(o.ayar))
    this.yaz = o.yaz ?? (() => {})
    this.lookup = o.lookup ?? varsayilanLookup
    this.fetchImpl = o.fetchImpl ?? guvenliFetch(this.lookup)
    this.saat = o.saat ?? Date.now
  }

  /** Kayan son 60 dakikadaki (ağa çıkan) indirme denemesi sayısı. */
  sonSaattekiIndirme(): number {
    const sinir = this.saat() - SAAT_MS
    this.denemeler = this.denemeler.filter((t) => t > sinir)
    return this.denemeler.length
  }

  async indir(g: { url: string; dosyaAdi?: string; isteyen: string }): Promise<IndirSonucu> {
    const t0 = performance.now()
    const isteyen = typeof g?.isteyen === 'string' && g.isteyen.trim() ? g.isteyen.trim().slice(0, 64) : 'bilinmiyor'
    const ham = typeof g?.url === 'string' ? g.url : ''
    const b: Baglam = { url: logUrl(ham) }
    let sonuc: IndirSonucu
    try {
      sonuc = await this.indirIc(ham, g?.dosyaAdi, b)
    } catch (e) {
      if (e instanceof IndirHatasi) sonuc = { ok: false, hata: e.kod, mesaj: e.message }
      else sonuc = { ok: false, hata: 'yazma_hatasi', mesaj: `Beklenmeyen hata: ${String((e as Error)?.message ?? e).slice(0, 200)}` }
    }
    if (!sonuc.ok && sonuc.hata === 'gizli_bilgi') b.url = '[gizli bilgi içerdiği için yazılmadı]'
    const satir: Record<string, unknown> = {
      t: 'indirme',
      ok: sonuc.ok,
      url: b.url,
      ...(sonuc.ok ? { dosya: sonuc.dosya, boyut: sonuc.boyut, sha256: sonuc.sha256 } : {}),
      isteyen,
      ms: Math.round(performance.now() - t0),
      ...(sonuc.ok ? {} : { hata: sonuc.hata }),
      ...(b.zip ? { zip: b.zip } : {}),
    }
    try {
      this.yaz(satir)
    } catch {
      /* log çağırıcısının hatası indirmeyi etkilemez */
    }
    try {
      await this.kokHazirla()
      await fsp.appendFile(path.join(this.kok, LOG_DOSYASI), JSON.stringify({ ...satir, zaman: new Date(this.saat()).toISOString() }) + '\n')
    } catch {
      /* log dosyası yazılamadıysa (ya da kök bağ ise) yaz() satırı yine de gitti */
    }
    return sonuc
  }

  /** Kökteki indirilmiş dosyalar (alt klasörler dahil; log ve .part hariç; sembolik bağ izlenmez). */
  async dosyalar(): Promise<{ dosya: string; boyut: number }[]> {
    const sonuc: { dosya: string; boyut: number }[] = []
    const gez = async (klasor: string, derinlik: number): Promise<void> => {
      if (derinlik > ZIP_EN_DERIN + 1 || sonuc.length >= 5000) return
      let girdiler: fs.Dirent[]
      try {
        girdiler = await fsp.readdir(klasor, { withFileTypes: true })
      } catch {
        return
      }
      for (const d of girdiler) {
        const tam = path.join(klasor, d.name)
        if (d.isDirectory()) await gez(tam, derinlik + 1)
        else if (d.isFile()) {
          if (d.name.endsWith('.part')) continue
          if (derinlik === 0 && d.name === LOG_DOSYASI) continue
          try {
            const st = await fsp.lstat(tam)
            sonuc.push({ dosya: goreliYaz(this.kok, tam), boyut: st.size })
          } catch {
            /* arada silinmiş */
          }
        }
      }
    }
    await gez(this.kok, 0)
    return sonuc.sort((a, b) => a.dosya.localeCompare(b.dosya))
  }

  // -------------------------------------------------------------------------------------------

  private async kokHazirla(): Promise<void> {
    await fsp.mkdir(this.kok, { recursive: true })
    const st = await fsp.lstat(this.kok)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new IndirHatasi('yol_kacisi', 'İndirme kökü gerçek bir klasör değil (bağ/junction).')
  }

  private async dnsDenetle(u: URL, signal: AbortSignal): Promise<void> {
    const h = hostAdi(u)
    if (net.isIP(h)) return // IP sabiti urlKontrol'de denetlendi
    let liste: { address: string; family: number }[]
    try {
      liste = await yarisIptal(this.lookup(h), signal)
    } catch (e) {
      if (e instanceof IptalHatasi) throw e
      throw new IndirHatasi('ag_hatasi', `Ad çözülemedi (${h}).`)
    }
    if (!liste?.length) throw new IndirHatasi('ag_hatasi', `Ad çözülemedi (${h}).`)
    const ozel = liste.find((a) => ozelAdresMi(a.address))
    if (ozel) throw new IndirHatasi('yerel_adres', `${h} yerel/özel adrese çözülüyor (${ozel.address}).`)
  }

  private async indirIc(ham: string, dosyaAdi: string | undefined, b: Baglam): Promise<IndirSonucu> {
    // 1) Ağsız denetimler (sayılmaz)
    const k = urlKontrol(ham)
    if (!k.ok) throw new IndirHatasi(k.hata, k.mesaj)
    let adHam: string
    if (dosyaAdi !== undefined && dosyaAdi !== null && String(dosyaAdi).trim() !== '') {
      adHam = String(dosyaAdi)
      if (gizliBilgiVar(adHam)) throw new IndirHatasi('gizli_bilgi', 'Dosya adı gizli/kişisel bilgi içeriyor.')
    } else {
      const son = k.url.pathname.split('/').pop() ?? ''
      try {
        adHam = decodeURIComponent(son)
      } catch {
        adHam = son
      }
      if (!adHam) throw new IndirHatasi('ad_gecersiz', "URL'den dosya adı çıkarılamadı; dosyaAdi verin.")
    }
    const ad = dosyaAdiTemizle(adHam)
    if (!ad.ok) throw new IndirHatasi(ad.hata, ad.mesaj)
    const ext = uzantiOf(ad.ad)

    // 2) Saatlik sınır: buradan sonrası ağa çıkar ve sayılır
    if (this.sonSaattekiIndirme() >= this.ayar.saatlikEnCok)
      throw new IndirHatasi('saatlik_sinir', `Saatlik indirme sınırı (${this.ayar.saatlikEnCok}) doldu.`)
    this.denemeler.push(this.saat())

    await this.kokHazirla()

    // 3) Ağ (DNS + yönlendirmeler + gövde), tek zaman aşımı altında
    const ac = new AbortController()
    let zamanAsti = false
    const zamanlayici = setTimeout(() => {
      zamanAsti = true
      ac.abort()
    }, this.ayar.zamanAsimiMs)
    let indirilen: { yol: string; boyut: number; sha256: string }
    try {
      const res = await this.istek(k.url, ac.signal)
      indirilen = await this.govdeYaz(res, ad.ad, ext, ac.signal)
    } catch (e) {
      if (zamanAsti) throw new IndirHatasi('zaman_asimi', `İndirme ${this.ayar.zamanAsimiMs} ms içinde bitmedi.`)
      if (e instanceof IndirHatasi) throw e
      if (hataKodu(e) === 'YEREL_ADRES') throw new IndirHatasi('yerel_adres', 'Bağlantı anında yerel/özel adres engellendi.')
      throw new IndirHatasi('ag_hatasi', `Ağ hatası: ${String((e as Error)?.message ?? e).slice(0, 160)}`)
    } finally {
      clearTimeout(zamanlayici)
      ac.abort()
    }

    const dosya = goreliYaz(this.kok, indirilen.yol)
    b.dosya = dosya
    b.boyut = indirilen.boyut
    b.sha256 = indirilen.sha256
    const sonuc: IndirSonucu = { ok: true, dosya, boyut: indirilen.boyut, sha256: indirilen.sha256 }

    // 4) Zip ise aynı kurallarla aç
    if (ext === '.zip') {
      let z: ZipSonucu
      try {
        z = await this.zipAc(indirilen.yol)
      } catch (e) {
        z = { cikarilan: [], atlanan: [{ ad: '(zip)', neden: 'zip_hatasi' }], klasor: '', bomba: false, klasorYol: '' }
        if (e instanceof IndirHatasi) z.atlanan[0]!.neden = e.kod
      }
      b.zip = { klasor: z.klasor, cikarilan: z.cikarilan.length, atlanan: z.atlanan.length }
      if (z.bomba) {
        if (z.klasorYol) await this.temizle(z.klasorYol, { recursive: true, force: true })
        await this.temizle(indirilen.yol, { force: true })
        throw new IndirHatasi(
          'zip_bombasi',
          `Zip açılınca sınırı aşıyor (toplam ${this.ayar.zipEnCokAcikBayt} bayt); zip ve açılanlar silindi.`,
        )
      }
      sonuc.zip = { cikarilan: z.cikarilan, atlanan: z.atlanan, klasor: z.klasor }
    }
    return sonuc
  }

  /** Yönlendirmeleri elle izleyerek yanıtı getirir; her atlamada URL + DNS denetimi yeniden yapılır. */
  private async istek(ilk: URL, signal: AbortSignal): Promise<Response> {
    let u = ilk
    for (let atlama = 0; ; atlama++) {
      await this.dnsDenetle(u, signal)
      const res = await yarisIptal(
        this.fetchImpl(u.href, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { 'user-agent': UA, accept: '*/*', 'accept-encoding': 'identity' },
        }),
        signal,
      )
      if (YONLENDIRME.has(res.status)) {
        res.body?.cancel().catch(() => { /* cleanup: response body already abandoned; a failed cancel leaves nothing open */ })
        if (atlama >= this.ayar.enCokYonlendirme)
          throw new IndirHatasi('cok_yonlendirme', `En çok ${this.ayar.enCokYonlendirme} yönlendirme izlenir.`)
        const yer = res.headers.get('location')
        if (!yer) throw new IndirHatasi(`http_${res.status}`, `Yönlendirme (${res.status}) hedefsiz.`)
        let yeni: string
        try {
          yeni = new URL(yer, u).href
        } catch {
          throw new IndirHatasi('url_gecersiz', 'Yönlendirme hedefi ayrıştırılamadı.')
        }
        const k = urlKontrol(yeni)
        if (!k.ok) throw new IndirHatasi(k.hata, `Yönlendirme reddedildi: ${k.mesaj}`)
        u = k.url
        continue
      }
      if (res.status < 200 || res.status > 299) {
        res.body?.cancel().catch(() => { /* cleanup: response body already abandoned; a failed cancel leaves nothing open */ })
        throw new IndirHatasi(`http_${res.status}`, `Sunucu ${res.status} döndü.`)
      }
      return res
    }
  }

  /** Cleanup removal: never throws, but a file that could not be removed is logged (an undeleted zip bomb can fill the disk). */
  private async temizle(yol: string, secenek: { recursive?: boolean; force: boolean }): Promise<void> {
    try {
      await fsp.rm(yol, secenek)
    } catch (e) {
      try {
        this.yaz({ t: 'indir_temizlik_hata', yol: goreliYaz(this.kok, yol), kod: (e as NodeJS.ErrnoException)?.code })
      } catch {
        /* the log sink is the caller's; cleanup must not throw */
      }
    }
  }

  /** Gövdeyi sayarak .part'a akıtır, içerik imzasını denetler, benzersiz ada taşır. */
  private async govdeYaz(res: Response, ad: string, ext: string, signal: AbortSignal): Promise<{ yol: string; boyut: number; sha256: string }> {
    const sinir = this.ayar.enCokBayt
    const cl = res.headers.get('content-length')
    if (cl !== null && /^\s*\d+\s*$/.test(cl) && Number(cl) > sinir) {
      res.body?.cancel().catch(() => { /* cleanup: response body already abandoned; a failed cancel leaves nothing open */ })
      throw new IndirHatasi('boyut_asimi', `Dosya ${Number(cl)} bayt; sınır ${sinir}.`)
    }
    const okuyucu = res.body ? res.body.getReader() : null
    const hash = createHash('sha256')
    const d: { fh: fsp.FileHandle | null; part: string | null; ilk: Uint8Array[]; ilkBoyut: number; toplam: number; bitti: boolean } = {
      fh: null,
      part: null,
      ilk: [],
      ilkBoyut: 0,
      toplam: 0,
      bitti: false,
    }
    const partAc = async (b: Uint8Array) => {
      const neden = icerikDenetle(ext, b)
      if (neden) throw new IndirHatasi('icerik_yasak', neden)
      const part = guvenliYol(this.kok, partAdi(ad))
      if (!part) throw new IndirHatasi('yol_kacisi', 'Geçici dosya yolu kök dışına çıkıyor.')
      d.fh = await diskte(() => fsp.open(part, 'wx'))
      d.part = part
      await diskte(() => tamYaz(d.fh!, b))
    }
    try {
      while (okuyucu) {
        const r = await yarisIptal(okuyucu.read(), signal)
        if (r.done) break
        const parca = r.value
        if (!parca || parca.length === 0) continue
        d.toplam += parca.length
        if (d.toplam > sinir) throw new IndirHatasi('boyut_asimi', `Akış ${sinir} bayt sınırını aştı; iptal edildi.`)
        hash.update(parca)
        if (d.fh) await diskte(() => tamYaz(d.fh!, parca))
        else {
          d.ilk.push(parca)
          d.ilkBoyut += parca.length
          if (d.ilkBoyut >= ILK_BAYT) {
            await partAc(birlestir(d.ilk))
            d.ilk = []
          }
        }
      }
      if (!d.fh) await partAc(birlestir(d.ilk))
      const fh = d.fh!
      d.fh = null
      await diskte(() => fh.close())
      const hedef = await diskte(() => adAyir(this.kok, ad))
      try {
        await diskte(() => yenidenAdlandir(d.part!, hedef))
      } catch (e) {
        await this.temizle(hedef, { force: true })
        throw e
      }
      d.bitti = true
      return { yol: hedef, boyut: d.toplam, sha256: hash.digest('hex') }
    } finally {
      if (!d.bitti) {
        okuyucu?.cancel().catch(() => { /* cleanup: the reader is already abandoned; a failed cancel leaves nothing open */ })
        if (d.fh) await d.fh.close().catch(() => { /* cleanup: the handle may already be closed; the .part removal below does not depend on it */ })
        if (d.part) await this.temizle(d.part, { force: true })
      }
    }
  }

  /** Zip'i kök/<ad-uzantısız>[-n]/ klasörüne aynı kurallarla açar. Bomba sınırında bomba:true döner (silmeyi çağıran yapar). */
  private async zipAc(zipYol: string): Promise<ZipSonucu> {
    const zipAdi = path.basename(zipYol)
    const taban = zipAdi.slice(0, zipAdi.lastIndexOf('.'))
    let klasorYol = ''
    for (let n = 0; n < CAKISMA_EN_COK && !klasorYol; n++) {
      const aday = guvenliYol(this.kok, n === 0 ? taban : `${taban}-${n}`)
      if (!aday) throw new IndirHatasi('yol_kacisi', 'Zip klasörü kök dışına çıkıyor.')
      try {
        await fsp.mkdir(aday) // özyinelemesiz: var olan (ya da bağ olan) klasör kullanılmaz
        klasorYol = aday
      } catch (e) {
        if (!cakismaMi(e)) throw e
      }
    }
    if (!klasorYol) throw new IndirHatasi('ad_cakismasi', 'Zip için boş klasör adı bulunamadı.')

    const z: ZipSonucu = { cikarilan: [], atlanan: [], klasor: goreliYaz(this.kok, klasorYol), bomba: false, klasorYol }
    const { enCokBayt, zipEnCokDosya, zipEnCokAcikBayt } = this.ayar
    let dosyaSayisi = 0
    let toplam = 0
    let durdur = false
    /** Bitmemiş girdilerin iptal işlevleri (veri tanımlayıcılı zip'te önceki girdi, sonraki başlıktan sonra biter). */
    const aktif = new Set<(neden: string) => void>()

    const unzip = new Unzip()
    unzip.register(SinirliInflate)
    unzip.onfile = (f: UnzipFile) => {
      if (z.bomba || durdur) return
      const ham = f.name
      if (ham.endsWith('/')) return // klasör girdisi: dosyalar için gerektiğinde oluşturulur
      dosyaSayisi++
      if (dosyaSayisi > zipEnCokDosya) {
        durdur = true
        z.atlanan.push({ ad: '(kalan girdiler)', neden: 'zip_dosya_siniri' })
        return
      }
      const gor = zipGirdiYolu(ham)
      const goster = gosterAd(ham)
      if (!gor.ok) {
        z.atlanan.push({ ad: goster, neden: gor.neden })
        return
      }
      if (f.compression !== 0 && f.compression !== 8) {
        z.atlanan.push({ ad: goster, neden: 'desteklenmeyen_sikistirma' })
        return
      }
      if (typeof f.originalSize === 'number' && f.originalSize > enCokBayt) {
        z.atlanan.push({ ad: goster, neden: 'boyut_asimi' }) // büyük beyana güvenip erken atla (küçük beyana güvenilmez)
        return
      }
      const ext = uzantiOf(gor.ad)
      const altKlasor = gor.parcalar.length ? guvenliYol(klasorYol, gor.parcalar.join('/')) : klasorYol
      if (!altKlasor) {
        z.atlanan.push({ ad: goster, neden: 'yol_kacisi' })
        return
      }
      const s = { boyut: 0, ilk: [] as Uint8Array[], ilkBoyut: 0, fd: -1, part: '', hash: createHash('sha256'), bitti: false }
      const iptal = (neden: string) => {
        if (s.bitti) return
        s.bitti = true
        aktif.delete(iptal)
        try {
          f.terminate()
        } catch {
          /* yok say */
        }
        if (s.fd >= 0) {
          try {
            fs.closeSync(s.fd)
          } catch {
            /* yok say */
          }
          s.fd = -1
        }
        if (s.part) fs.rmSync(s.part, { force: true })
        z.atlanan.push({ ad: goster, neden })
      }
      const ac = (): boolean => {
        const b = birlestir(s.ilk)
        if (icerikDenetle(ext, b)) {
          iptal('icerik_yasak')
          return false
        }
        try {
          fs.mkdirSync(altKlasor, { recursive: true })
          const part = guvenliYol(altKlasor, partAdi(gor.ad))
          if (!part) throw new Error('yol')
          s.fd = fs.openSync(part, 'wx')
          s.part = part
          tamYazSync(s.fd, b)
          s.ilk = []
          return true
        } catch {
          iptal('yazma_hatasi')
          return false
        }
      }
      const bitir = () => {
        try {
          fs.closeSync(s.fd)
          s.fd = -1
          const hedef = adAyirSync(altKlasor, gor.ad)
          try {
            // Release fix 26 (A40 remainder): a scanner briefly locking the fresh file no longer drops the entry.
            renameWithRetrySync(s.part, hedef)
          } catch (e) {
            fs.rmSync(hedef, { force: true })
            throw e
          }
          s.part = ''
          s.bitti = true
          aktif.delete(iptal)
          z.cikarilan.push({ ad: goreliYaz(this.kok, hedef), boyut: s.boyut, sha256: s.hash.digest('hex') })
        } catch {
          iptal('yazma_hatasi')
        }
      }
      f.ondata = (err, dat, final) => {
        if (s.bitti) return
        if (err) return iptal('bozuk_girdi')
        if (dat && dat.length) {
          s.boyut += dat.length
          toplam += dat.length
          if (toplam > zipEnCokAcikBayt) {
            z.bomba = true
            return iptal('zip_bombasi')
          }
          if (s.boyut > enCokBayt) return iptal('boyut_asimi')
          s.hash.update(dat)
          if (s.fd >= 0) {
            try {
              tamYazSync(s.fd, dat)
            } catch {
              return iptal('yazma_hatasi')
            }
          } else {
            s.ilk.push(dat)
            s.ilkBoyut += dat.length
            if (s.ilkBoyut >= ILK_BAYT && !ac()) return
          }
        }
        if (final) {
          if (s.fd < 0 && !ac()) return
          bitir()
        }
      }
      aktif.add(iptal)
      try {
        f.start()
      } catch {
        iptal('bozuk_girdi')
      }
    }

    let bozuk = false
    const akis = fs.createReadStream(zipYol, { highWaterMark: 64 * 1024 })
    try {
      for await (const parca of akis) {
        unzip.push(parca as Buffer, false)
        if (z.bomba || durdur) break
      }
      if (!z.bomba && !durdur) unzip.push(new Uint8Array(0), true)
    } catch {
      bozuk = true
    } finally {
      akis.destroy()
    }
    for (const yarim of [...aktif]) yarim(z.bomba ? 'zip_bombasi' : 'bozuk_girdi')
    if (bozuk && !z.bomba) z.atlanan.push({ ad: '(zip)', neden: 'zip_bozuk' })
    return z
  }
}
