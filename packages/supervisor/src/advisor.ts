// Sonnet danışman (Görev 7, mimari B'): olayları HER ZAMAN Haiku karşılar ve oynar. Sonnet yalnız
// süpervizör kodundaki deterministik tetiklerde (ya da Haiku'nun ask_advisor isteğiyle) ayrı, tek atışlık,
// araçsız bir query() ile çağrılır ve kısa yapılandırılmış bir plan döner; plan Haiku'ya iç olay olarak gider.
//
// Bu modül süpervizörden bağımsızdır (saf tetik izleyici + bütçe + çağrı + plan durumu). Süpervizöre
// bağlama Aşama 2'de yapılır (notlar/gorev7/A-danisman.md "Aşama 2 bağlama talimatı").
//
// Log sözleşmesi (notlar/gorev7/KURALLAR-AJAN.md): danisma, danisma_atla, danisma_plan.
//
// Görev 8: ARAŞTIRMALI danışma ayrı bir moddur (aynı sınıf, aynı saatlik bütçe, aynı tek-danışma kilidi):
// yalnız `karmasik_istek` (arkadaş metni arastirmaGerekliMi) ve `haiku_istegi` (ask_advisor {research:true})
// araştırmalı olabilir; diğer tetikler eski hızlı (araçsız, tek tur) yoldan gider. Araştırma query() seçenekleri,
// izin kararı ve ölçüm advisor-research.ts'te. Her iki yolda planAyristir sonrası planTemizle (kod düzeyinde
// enjeksiyon savunması) uygulanır. Araştırmalı `danisma` satırına ek alanlar: arastirma, araclar, webArama,
// turlar, kaynakSayisi, dosyalar (+ indirilen); hızlı yolun satırı değişmez.
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { arastirmaGerekliMi, goreliAd, olcumOzeti, yeniOlcum, type ArastirmaCagrisi } from './advisor-research.js'
import { isSuruyor, type McpDurum } from './status.js'
import { turArastirmaIzni } from './permissions.js'
import { type Tetik, ARALIK_ISTISNASI, type AtlaNedeni, type DanismanAyar, SAYILMAYAN_KOD, BUYUK_HEDEF_BECERILERI, KILOMETRE_TASLARI, karmasikIstekMi, onayMesajiMi, kirp, koordinatSil } from './advisor/rules.js'
import { type Plan, PLAN_JSON_SCHEMA, PLAN_METNI_EN_COK, planAyristir, planTemizleAyrintili, planMetni } from './advisor/plan.js'
import { DANISMAN_SISTEM_ISTEMI, ARASTIRMA_SISTEM_ISTEMI, type IsKaydi, type IstemGirdisi, danismaIstemi, danismaDegiskenIstemi, danismanSistemi, eskiBaglamDuzeni, type Kullanim, type CagriSonucu, type Cagirici, sdkCagirici, advisorDisabledReason, type DanismaBaglami, type DanismanSecenek, type DanismaSonucu, type TetikSonucu, onayEki, ARASTIRMA_TETIKLERI, varsayilanZamanla, type AktifPlan, ONAY_TETIKLERI, SAAT_MS } from './advisor/prompt.js'

export { arastirmaGerekliMi, type ArastirmaAraclari } from './advisor-research.js'
export { OyuncuTurlari, turSatiri, turTetigi, type TurOzeti, type TurAraci } from './advisor/player-turns.js'
export { danismanSecenekleri, sonucKullanimi } from './provider/claude-agent.js'
export { TETIKLER, type Tetik, ARALIK_ISTISNASI, type AtlaNedeni, type DanismanAyar, DANISMAN_VARSAYILAN, danismanAyari, SAYILMAYAN_KOD, BUYUK_HEDEF_BECERILERI, KILOMETRE_TASLARI, VARSAYILAN_BECERILER, karmasikIstekMi, onayMesajiMi, kirp, koordinatSil } from './advisor/rules.js'
export { type PlanAdimi, type Plan, PLAN_JSON_SCHEMA, PLAN_EN_COK_ADIM, PLAN_METNI_EN_COK, PLAN_EN_COK_KAYNAK, PLAN_EN_COK_DOSYA, planAyristir, SEMA_BECERILERI, BECERI_ALANLARI, planBecerisiGecerli, kaynakGecerli, type PlanTemizligi, planTemizleAyrintili, planTemizle, kaynakKisa, planMetni } from './advisor/plan.js'
export { istemDoldur, DANISMAN_SISTEM_ISTEMI, ARASTIRMA_SISTEM_ISTEMI, ARASTIRMA_EK_BECERILER, type IsKaydi, type IstemGirdisi, ISTEM_EN_COK, danismaIstemi, danismaDegiskenIstemi, danismanSistemi, eskiBaglamDuzeni, type Kullanim, type CagriSonucu, type Cagirici, sdkCagirici, saglayiciCagirici, type DanismaBaglami, type DanismanSecenek, type DanismaSonucu, type TetikSonucu, planUygulamaYonergesi, planaBagliEki, ARASTIRMA_TETIKLERI } from './advisor/prompt.js'

export class Danisman {
  readonly ayar: DanismanAyar
  private readonly saat: () => number
  private readonly cagirici: Cagirici
  /** Gerçek (ya da kapalıyken benzetilen) danışma başlangıçları, kayan 60 dk. */
  private baslangiclar: number[] = []
  private _mesgul = false
  private ac: AbortController | undefined
  private kapandi = false
  private aktif: AktifPlan | undefined
  /** Görev 11: süren danışmanın tetiği ve o sırada gelen onay (plan gelince plana eklenir). */
  private surenTetik: Tetik | undefined
  private onayBekliyor: { kisi?: string; metin: string; zaman: number } | undefined
  /**
   * Görev 11 demo bulgusu: arkadaşın karmaşık isteği, o an süren (ör. kilometre taşı hedef_bitti) danışma yüzünden
   * 'mesgul' diye düşüyordu; Haiku planı beklemeden build_house başlattı. Artık tek yerlik sıraya alınır ve süren
   * danışma bitince (bütçe uygunsa) çağrılır. Eski: MCMATE_ADVISOR_QUEUE=0.
   * Görev 20 C27: tek yer yerine kişi başına tekilleştirilmiş küçük FIFO (varsayılan 3). Eskiden her yeni istek
   * öncekinin üzerine yazıyordu (Bob'un isteği sessizce düşüyordu). Sıra taşınca düşen istek ve yeniden tetiklemede
   * reddedilen / bayat istek için oyuncu modele kısa not gider. Eski tek yer: MCMATE_ADVISOR_QUEUE_SIZE=1.
   */
  private sira: SiraKaydi[] = []
  private isler: IsKaydi[] = []
  // tetik durumu
  private sonHataKodu: string | undefined
  private ayniKodSayisi = 0
  private beceriHatalari = new Map<string, number[]>()
  private sonBasari = 0
  private sonInsan = 0
  private bagli = false
  private bagliSince = 0
  private sonSikismaDenemesi = 0
  private sonPeriyodikDenemesi = 0
  private olumBekliyor = 0
  private envanterTabani: Set<string> | undefined
  /** Sayaçlar (/health ve rapor için). arastirma: başlatılan araştırmalı danışma sayısı. */
  readonly sayac = { tetik: 0, cagri: 0, plan: 0, atla: 0, arastirma: 0 }
  private readonly zamanla: (f: () => void, ms: number) => () => void
  /**
   * Release fix 26 (class 5): set when the caller is the refusing one from advisor/caller-select.ts (the advisor role
   * could not be resolved). The advisor is then closed: no call, no ask_advisor tool, one `yapilandirma` error line.
   */
  readonly yapilandirmaHatasi: string | undefined

  /**
   * Görev 19 B3: `bildir` verilirse, oyuncuya "plan gelecek, bekle" notu verilen tetiklerde (karmasik_istek,
   * haiku_istegi) danışma başarısız olunca / zaman aşımında kısa bilgi iletilir; oyuncu planı beklemeye devam etmez.
   * Kapatma: MCMATE_ADVISOR_FAIL_NOTE=0.
   */
  constructor(private readonly o: DanismanSecenek & { bildir?: (metin: string, tetik: Tetik) => void }) {
    this.ayar = o.ayar
    this.saat = o.saat ?? Date.now
    this.cagirici = o.cagirici ?? sdkCagirici()
    this.zamanla = o.zamanla ?? varsayilanZamanla
    this.yapilandirmaHatasi = advisorDisabledReason(o.cagirici)
    if (this.yapilandirmaHatasi && this.ayar.acik) {
      try {
        o.yaz({ t: 'yapilandirma', hatalar: [`advisor disabled: role configuration error: ${kirp(this.yapilandirmaHatasi, 200)}`], uyarilar: [] })
      } catch {
        /* the log sink is the caller's; the advisor stays closed either way */
      }
    }
  }

  get acik(): boolean {
    return this.ayar.acik && !this.yapilandirmaHatasi
  }
  /** Görev 11: arkadaş isteği (karmasik_istek / haiku_istegi) için danışma sürüyor ya da sırada mı. */
  arkadasPlaniHazirlaniyor(): boolean {
    return this.sira.length > 0 || (this._mesgul && (this.surenTetik === 'karmasik_istek' || this.surenTetik === 'haiku_istegi'))
  }
  get mesgul(): boolean {
    return this._mesgul
  }
  /** Son 60 dk'daki (gerçek ya da kapalıyken benzetilen) danışma sayısı. */
  sonSaattekiDanisma(now = this.saat()): number {
    this.budama(now)
    return this.baslangiclar.length
  }

  private budama(now: number) {
    this.baslangiclar = this.baslangiclar.filter((t) => now - t < SAAT_MS)
  }

  /** null: bütçe uygun. Saatlik sınır her tetik için; aralık yalnız istisna olmayanlar için. */
  private butceKarari(tetik: Tetik, now: number): 'butce' | 'aralik' | null {
    this.budama(now)
    if (this.baslangiclar.length >= this.ayar.saatlikEnCok) return 'butce'
    const son = this.baslangiclar[this.baslangiclar.length - 1]
    if (!ARALIK_ISTISNASI.has(tetik) && son !== undefined && now - son < this.ayar.aralikSn * 1000) return 'aralik'
    return null
  }

  private atla(tetik: Tetik, neden: AtlaNedeni, gerekce: string, ek: Record<string, unknown> = {}, arastirma = false): TetikSonucu {
    this.sayac.atla++
    this.o.yaz({ t: 'danisma_atla', tetik, neden, gerekce: kirp(gerekce, 120), ...ek, ...(arastirma ? { arastirma: true } : {}) })
    return { tetik, karar: 'atlandi', neden, ...(arastirma ? { arastirma: true } : {}) }
  }

  /**
   * Tetik → bütçe → (gerekirse) danışma. Kapalıyken bütçe benzetilir (`olsaydi`: B' olsaydı ne olurdu).
   * Görev 8: `o.arastirma` yalnız karmasik_istek / haiku_istegi için ve ayar arastirmaAcik iken geçerlidir;
   * araştırmalı danışma da AYNI saatlik bütçeden, aralıktan ve tek-danışma kilidinden geçer.
   */
  tetikle(tetik: Tetik, gerekce: string, istek?: IstemGirdisi['istek'], o: { arastirma?: boolean } = {}): TetikSonucu {
    const now = this.saat()
    const arastirma = o.arastirma === true && this.ayar.arastirmaAcik && ARASTIRMA_TETIKLERI.has(tetik)
    this.sayac.tetik++
    if (this.kapandi) return { tetik, karar: 'atlandi', neden: 'kapali' }
    if (!this.acik) {
      const sim = this.butceKarari(tetik, now)
      if (!sim) this.baslangiclar.push(now)
      return this.atla(tetik, 'kapali', gerekce, { olsaydi: sim ?? 'cagrilirdi' }, arastirma)
    }
    if (this._mesgul) {
      if (tetik === 'karmasik_istek' && process.env.MCMATE_ADVISOR_QUEUE !== '0') {
        this.siraya({ tetik, gerekce, istek, o, zaman: now })
        this.o.yaz({ t: 'danisma_sira', tetik, suren: this.surenTetik ?? null, gerekce: kirp(gerekce, 120), sira: this.sira.length, ...(arastirma ? { arastirma: true } : {}) })
        return { tetik, karar: 'sirada', ...(arastirma ? { arastirma: true } : {}) }
      }
      return this.atla(tetik, 'mesgul', gerekce, {}, arastirma)
    }
    const engel = this.o.engel?.()
    if (engel) return this.atla(tetik, 'butce', gerekce, { ayrinti: kirp(engel, 60) }, arastirma)
    const karar = this.butceKarari(tetik, now)
    if (karar) return this.atla(tetik, karar, gerekce, karar === 'butce' ? { sonSaat: this.baslangiclar.length } : {}, arastirma)
    this.baslangiclar.push(now)
    this._mesgul = true
    this.surenTetik = tetik
    this.onayBekliyor = undefined
    this.sayac.cagri++
    if (arastirma) this.sayac.arastirma++
    const is = this.danis(tetik, gerekce, istek, arastirma).finally(() => {
      this._mesgul = false
      this.surenTetik = undefined
      this.onayBekliyor = undefined
      this.siradakiniBaslat()
    })
    return { tetik, karar: 'cagrildi', ...(arastirma ? { arastirma: true } : {}), is }
  }

  /** C27: sıra boyutu (MCMATE_ADVISOR_QUEUE_SIZE, 1..10; varsayılan 3). */
  private siraBoyutu(): number {
    const n = Number(process.env.MCMATE_ADVISOR_QUEUE_SIZE)
    return Number.isInteger(n) && n >= 1 ? Math.min(10, n) : 3
  }

  /** C27: kişi başına tekil; aynı kişinin yeni isteği eskisinin yerini alır, sıra taşarsa en eski düşer (not gider). */
  private siraya(k: SiraKaydi): void {
    const boy = this.siraBoyutu()
    const kisi = k.istek?.kisi?.toLowerCase()
    const i = boy > 1 && kisi ? this.sira.findIndex((x) => x.istek?.kisi?.toLowerCase() === kisi) : -1
    if (i >= 0) {
      this.sira[i] = k
      return
    }
    if (boy === 1) {
      this.sira = [k] // eski davranış: tek yer, son gelen kazanır
      return
    }
    while (this.sira.length >= boy) this.siraNotu(this.sira.shift()!, 'sira_dolu')
    this.sira.push(k)
  }

  /** C27: süren danışma bitti; sıradaki geçerli isteği başlat, bayat ya da reddedilenler için not. */
  private siradakiniBaslat(): void {
    while (this.sira.length && !this.kapandi && !this._mesgul) {
      const s = this.sira.shift()!
      // Sıradaki arkadaş isteği 10 dk'dan eskiyse bayattır (arkadaş başka şey istemiş olabilir).
      if (this.saat() - s.zaman >= 10 * 60_000) {
        this.siraNotu(s, 'bayat')
        continue
      }
      const r = this.tetikle(s.tetik, s.gerekce, s.istek, s.o)
      if (r.karar === 'atlandi') this.siraNotu(s, r.neden ?? 'atlandi')
    }
  }

  private siraNotu(s: SiraKaydi, neden: string): void {
    this.o.yaz({ t: 'danisma_sira_dustu', tetik: s.tetik, neden, ...(s.istek?.kisi ? { kisi: kirp(s.istek.kisi, 40) } : {}) })
    if (this.kapandi || !this.o.bildir || process.env.MCMATE_ADVISOR_FAIL_NOTE === '0') return
    const kim = s.istek?.kisi ? kirp(s.istek.kisi, 40) : 'arkadaş'
    const ne = s.istek?.metin ? ` ("${kirp(koordinatSil(s.istek.metin), 60)}")` : ''
    const neden2 = neden === 'sira_dolu' ? 'danışman sırası doldu' : neden === 'bayat' ? 'istek 10 dakikadan uzun sırada bekledi' : `danışma yapılamadı (${neden})`
    try {
      this.o.bildir(`[danışman] ${kim} isteği${ne} için plan gelmeyecek: ${neden2}. Planı bekleme; isteği kendin kısa adımlarla ele al.`, s.tetik)
    } catch (e) {
      this.geriCagriHatasi('bildir', e)
    }
  }

  /** A caller callback threw: the advisor carries on, but the failure is logged (the log sink itself may throw too). */
  private geriCagriHatasi(yer: string, e: unknown): void {
    try {
      this.o.yaz({ t: 'danisma_geri_cagri_hata', yer, hata: kirp(String(e), 120) })
    } catch {
      /* the log sink is the caller's; a failing sink must not take the advisor down */
    }
  }

  private async danis(tetik: Tetik, gerekce: string, istek: IstemGirdisi['istek'] | undefined, arastirma: boolean): Promise<DanismaSonucu> {
    const t0 = Date.now()
    const now = this.saat()
    let b: DanismaBaglami = { durum: null }
    try {
      b = this.o.baglam?.() ?? b
    } catch (e) {
      this.geriCagriHatasi('baglam', e)
    }
    const a = this.aktifPlanGecerli(now)
    const araclar = arastirma ? this.o.arastirmaAraclari : undefined
    const girdi: IstemGirdisi = {
      tetik,
      gerekce,
      durum: b.durum,
      isler: this.isler,
      olaylar: b.olaylar,
      plan: a ? { plan: a.plan, adim: a.adim, yasDk: (now - a.zaman) / 60_000 } : undefined,
      istek,
      hedefler: this.o.hedefler,
      beceriler: this.o.beceriler,
      ...(arastirma ? { arastirma: { indirme: !!araclar } } : {}),
    }
    // Görev 22 D: önbellek dostu düzen. Sabit kısım (kurallar + beceriler + otonom hedefler) sistem isteminde, kullanıcı
    // isteminde yalnız değişkenler + oyuncunun son N turu. Eski istem ve sıra: MCMATE_ADVISOR_CONTEXT_LEGACY=1.
    const eski = eskiBaglamDuzeni()
    const n = this.ayar.sonTurSayisi ?? 6
    const turlar = !eski && n > 0 ? (b.turlar ?? []).slice(-n) : []
    const istem = eski ? danismaIstemi(girdi) : danismaDegiskenIstemi({ ...girdi, ...(turlar.length ? { turlar } : {}) })
    const sistem = eski
      ? arastirma
        ? ARASTIRMA_SISTEM_ISTEMI
        : DANISMAN_SISTEM_ISTEMI
      : danismanSistemi({ arastirma, beceriler: this.o.beceriler, hedefler: this.o.hedefler })
    const olcum = arastirma ? yeniOlcum() : undefined
    const cagri: ArastirmaCagrisi | undefined = arastirma
      ? {
          enCokTur: this.ayar.arastirmaEnCokTur,
          araclar,
          isteyen: `danisman:${tetik}${istek?.kisi ? `:${kirp(istek.kisi, 40)}` : ''}`,
          olcum,
        }
      : undefined
    /** Araştırmalı danışma satırının ek alanları (log sözleşmesi; hızlı yolda boş). */
    const ek = (plan: Plan | null): Record<string, unknown> =>
      olcum
        ? {
            arastirma: true,
            ...olcumOzeti(olcum),
            kaynakSayisi: plan?.kaynaklar?.length ?? 0,
            dosyalar: plan?.dosyalar ?? [],
            indirilen: [...olcum.indirilen],
          }
        : {}
    const ac = new AbortController()
    this.ac = ac
    const zamanAsimiMs = (arastirma ? this.ayar.arastirmaZamanAsimiSn : this.ayar.zamanAsimiSn) * 1000
    let iptal: (() => void) | undefined
    let r: CagriSonucu
    let zamanAsti = false
    let cagriSozu: Promise<CagriSonucu> | undefined
    try {
      r = await Promise.race([
        (cagriSozu = this.cagirici({
          sistem,
          istem,
          model: this.ayar.model,
          effort: this.ayar.effort,
          signal: ac.signal,
          ...(cagri ? { arastirma: cagri } : {}),
          // Görev 21 EK 2/3: yapılandırılmış çıktı yalnız hızlı yolda (araştırma izin zinciri StructuredOutput'u tanımaz);
          // USD tavanı her iki yolda (oyuncunun uzun ömürlü query'sine değil).
          ...(!arastirma && this.ayar.yapilandirilmisCikti ? { jsonSchema: PLAN_JSON_SCHEMA } : {}),
          ...((arastirma ? this.ayar.arastirmaUsdTavani : this.ayar.cagriUsdTavani) > 0
            ? { maxBudgetUsd: arastirma ? this.ayar.arastirmaUsdTavani : this.ayar.cagriUsdTavani }
            : {}),
        })),
        new Promise<never>((_, red) => {
          iptal = this.zamanla(() => {
            zamanAsti = true
            red(new Error('zaman_asimi')) // önce: yarışı zaman aşımı kazansın
            ac.abort()
          }, zamanAsimiMs)
        }),
      ])
    } catch (e: any) {
      const k = e?.kullanim as { usage?: Kullanim; usd?: number | null; tahmini?: boolean } | undefined
      const hata = this.kapandi ? 'kapandi' : String(e?.message ?? e).slice(0, 120)
      // Görev 21 EK 2: zaman aşımında yarışı kaybeden çağrı iptalden sonra biter; maliyeti (complete() iptalde
      // assistant usage'ından tahmini kullanim.usd verir) ayrı satırla yazılır, RuntimePolicy deftere ekler.
      // Release fix 26 (class 6): the same holds on EVERY failure path, not only when the timer won. Whenever the
      // `danisma` line below carries no cost and the call promise exists, its eventual result or rejection is read
      // once and a positive cost is written as one `danisma_maliyet` line (reason: timeout / shutdown / error). A cost
      // that is already on the `danisma` line is never written a second time.
      // Old condition (timeout only): MCMATE_ADVISOR_LATE_COST_LEGACY=1.
      const satirdaMaliyet = typeof k?.usd === 'number' && Number.isFinite(k.usd) && k.usd > 0
      const eskiKosul = process.env.MCMATE_ADVISOR_LATE_COST_LEGACY === '1'
      if (cagriSozu && (eskiKosul ? zamanAsti && !k : !satirdaMaliyet)) {
        const neden = zamanAsti ? 'zaman_asimi' : this.kapandi ? 'kapandi' : 'hata'
        let yazildi = false
        const gecMaliyet = (usd: unknown, tahmini: boolean) => {
          if (yazildi || !(typeof usd === 'number' && Number.isFinite(usd) && usd > 0)) return
          yazildi = true
          try {
            this.o.yaz({ t: 'danisma_maliyet', tetik, usd, ...(tahmini ? { tahmini: true } : {}), neden, ...(arastirma ? { arastirma: true } : {}) })
          } catch {
            /* the log sink is the caller's; a late cost line must not become an unhandled rejection */
          }
        }
        cagriSozu.then(
          (x) => gecMaliyet(x?.usd, false),
          (x: any) => gecMaliyet(x?.kullanim?.usd, x?.kullanim?.tahmini === true),
        )
      }
      this.o.yaz({
        t: 'danisma',
        tetik,
        ok: false,
        ms: Date.now() - t0,
        model: this.ayar.model,
        usage: k?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        usd: k?.usd ?? null,
        ...(k?.tahmini ? { tahmini: true } : {}),
        ozet: '',
        hata,
        ...ek(null),
      })
      this.basarisizBildir(tetik, hata, zamanAsimiMs)
      return { ok: false, hata, ...(arastirma ? { arastirma } : {}) }
    } finally {
      iptal?.()
      if (this.ac === ac) this.ac = undefined
    }
    const ham = planAyristir(r.metin)
    const temizlik = planTemizleAyrintili(ham, this.o.beceriler)
    let plan = temizlik.plan
    // Araştırmada plandaki dosyalar gerçekten indirilenler klasöründe mi (yoksa Haiku'ya hayali dosya gitmesin).
    if (plan?.dosyalar?.length && araclar) {
      try {
        const mevcut = new Set((await araclar.dosyalar()).map(goreliAd))
        const d = plan.dosyalar.filter((x) => mevcut.has(x))
        if (d.length < plan.dosyalar.length) temizlik.silinen.push(`dosyalar:yok:${plan.dosyalar.length - d.length}`)
        plan = { ...plan }
        if (d.length) plan.dosyalar = d
        else delete plan.dosyalar
      } catch (e) {
        this.geriCagriHatasi('dosyalar', e)
      }
    }
    if (temizlik.silinen.length)
      this.o.yaz({ t: 'danisma_temizlik', tetik, sayi: temizlik.silinen.length, silinen: temizlik.silinen.slice(0, 24), planKaldi: !!plan })
    const hataKodu = ham ? 'temizlikte_dustu' : 'gecersiz_plan'
    this.o.yaz({
      t: 'danisma',
      tetik,
      ok: !!plan,
      ms: Date.now() - t0,
      model: r.model,
      usage: r.usage,
      usd: r.usd,
      ozet: plan ? kirp(plan.hedef, 80) : '',
      ...(plan ? {} : { hata: hataKodu, cikti: kirp(r.metin, 160) }),
      ...ek(plan),
    })
    if (!plan) {
      this.basarisizBildir(tetik, hataKodu, zamanAsimiMs)
      return { ok: false, hata: hataKodu, ...(arastirma ? { arastirma } : {}) }
    }
    if (this.kapandi) return { ok: false, plan, hata: 'kapandi', ...(arastirma ? { arastirma } : {}) }
    this.aktif = { plan, tetik, zaman: this.saat(), adim: 0 }
    let metin = planMetni(plan, tetik, PLAN_METNI_EN_COK, { arastirma })
    // Görev 11: danışma sürerken arkadaş onay verdiyse plan onaylı gelir (yeniden onay sorulmaz).
    const onay = this.onayBekliyor
    this.onayBekliyor = undefined
    if (onay) {
      this.aktif.onayli = true
      metin += ` ${onayEki(plan, onay.kisi, onay.metin)}`
      try {
        this.o.planOnayi?.({ plan, kisi: onay.kisi })
      } catch (e) {
        this.geriCagriHatasi('planOnayi', e)
      }
    }
    this.sayac.plan++
    this.o.ilet(metin, tetik)
    this.o.yaz({
      t: 'danisma_plan',
      tetik,
      adimSayisi: plan.adimlar.length,
      uzunluk: metin.length,
      ...(arastirma ? { arastirma: true } : {}),
      ...(onay ? { onayli: true } : {}),
    })
    return { ok: true, plan, metin, ...(arastirma ? { arastirma } : {}) }
  }

  /** Görev 19 B3: bekleme notu verilmiş danışma düştü → oyuncuya kısa bilgi (koordinatsız, sabit metin). */
  private basarisizBildir(tetik: Tetik, hata: string, zamanAsimiMs: number): void {
    if (this.kapandi || !this.o.bildir || process.env.MCMATE_ADVISOR_FAIL_NOTE === '0') return
    if (tetik !== 'karmasik_istek' && tetik !== 'haiku_istegi') return
    const neden = hata === 'zaman_asimi' ? `${Math.round(zamanAsimiMs / 1000)} sn içinde plan gelmedi (zaman aşımı)` : 'plan alınamadı'
    this.o.yaz({ t: 'danisma_bildirim', tetik, hata: hata.slice(0, 40) })
    try {
      this.o.bildir(`[danışman] Bu istek için ${neden}. Planı bekleme: isteği kendin kısa adımlarla planla; gerekirse arkadaşa tek cümleyle söyle.`, tetik)
    } catch (e) {
      this.geriCagriHatasi('bildir', e)
    }
  }

  // ---- gözlemler (süpervizör çağırır) ----

  /** Arka plan iş sonucu (is_sonuc satırıyla aynı yer). ayni_hata / hedef_bitti tetikleri ve plan ilerlemesi. */
  isSonucu(r: IsKaydi): TetikSonucu | null {
    const now = this.saat()
    if (r.code && SAYILMAYAN_KOD.test(r.code) && !r.ok) return null // iptal / ilerleme: sonuç değil
    this.isler.push({ ok: r.ok, skill: r.skill, code: r.code, sureSn: r.sureSn })
    if (this.isler.length > 10) this.isler.shift()
    if (r.ok) {
      this.sonBasari = now
      this.sonHataKodu = undefined
      this.ayniKodSayisi = 0
      if (r.skill) this.beceriHatalari.delete(r.skill)
      this.planIlerlet(r.skill, now)
      if (r.skill && BUYUK_HEDEF_BECERILERI.has(r.skill)) return this.tetikle('hedef_bitti', `${r.skill} başarıyla bitti`)
      return null
    }
    if (r.code) {
      if (this.sonHataKodu === r.code) this.ayniKodSayisi++
      else {
        this.sonHataKodu = r.code
        this.ayniKodSayisi = 1
      }
    }
    let beceriSayisi = 0
    if (r.skill) {
      const l = (this.beceriHatalari.get(r.skill) ?? []).filter((t) => now - t < 30 * 60_000)
      l.push(now)
      this.beceriHatalari.set(r.skill, l)
      beceriSayisi = l.length
    }
    if (r.code && this.ayniKodSayisi >= 2) {
      const n = this.ayniKodSayisi
      this.sonHataKodu = undefined
      this.ayniKodSayisi = 0
      if (r.skill) this.beceriHatalari.delete(r.skill)
      return this.tetikle('ayni_hata', `${r.code} art arda ${n} kez (son beceri ${r.skill ?? '?'})`)
    }
    if (r.skill && beceriSayisi >= 3) {
      this.beceriHatalari.delete(r.skill)
      return this.tetikle('ayni_hata', `${r.skill} son 30 dk'da ${beceriSayisi} kez başarısız (son kod ${r.code ?? '?'})`)
    }
    return null
  }

  /** Dürtü turu sonucu (durtu_sonuc satırıyla aynı yer). Art arda 3, 6, 9... eylemsiz dürtü → sikisma. */
  durtuSonucu(r: { eylem: number; bosSeri: number }): TetikSonucu | null {
    if (r.eylem > 0 || r.bosSeri < 3 || r.bosSeri % 3 !== 0) return null
    return this.tetikle('sikisma', `art arda ${r.bosSeri} dürtüde oyunda eylem yok`)
  }

  /** Ölüm olayı: eski plan geçersiz; yeniden doğunca (durumGozlem, can > 0) olum tetiği. */
  olum(): void {
    this.olumBekliyor = this.saat()
    this.aktif = undefined
  }

  /**
   * İnsan isteği (pushEvent'te, kimlik belirlendikten sonra). Yalnız doğrulanmış arkadaşın karmaşık/inşa
   * isteği ya da açık "Sonnet'e sor / danış / plan yap" tetikler. Doğrulanmış istek sıkışma sayacını da sıfırlar.
   */
  insanIstegi(e: { text: string; user?: string; dogrulandi?: boolean; source?: string; izinler?: ReadonlySet<string> }): TetikSonucu | null {
    if (e.dogrulandi !== true) return null
    const now = this.saat()
    this.sonInsan = now
    // Görev 20 A2(1)/C20: rol tablosu verildiyse 'advisor' izni olmayan istek danışma açmaz (verilmezse eski yol).
    if (e.izinler && !e.izinler.has('advisor')) return null
    // Görev 11 md. 1: onay/takip mesajı bekleyen plana bağlanır; yeni danışma açılmaz, aktif plan ezilmez.
    // Görev 31: kapatma bayrağı (MCMATE_APPROVAL_PLAN_BIND=0, her karmaşık metin yeni danışma) kaldırıldı; yok sayılır.
    if (!this.kapandi && onayMesajiMi(e.text)) {
      const bag = this.onayaBagla(e, now)
      if (bag) return bag
    }
    if (!karmasikIstekMi(e.text)) return null
    // Görev 8: araştırma/plan dosyası isteği ("ev planı bul", "şunu araştır") araştırmalı; "ev yap" hızlı yol.
    // 'research' izni yoksa (varsayılan friend) araştırmasız hızlı plan; karar bütçe ayrılmadan önce verilir.
    const arastirma = arastirmaGerekliMi(e.text) && (!e.izinler || e.izinler.has('research'))
    return this.tetikle(
      'karmasik_istek',
      `doğrulanmış arkadaş ${e.user ?? '?'} ${arastirma ? 'araştırma/plan bulma' : 'çok adımlı/inşa'} isteği`,
      { metin: e.text, kisi: e.user, kaynak: e.source },
      { arastirma },
    )
  }

  /** Onay mesajını geçerli plana ya da süren danışmaya bağlar; bağlanacak yer yoksa null (eski yol). */
  private onayaBagla(e: { text: string; user?: string; source?: string }, now: number): TetikSonucu | null {
    const ozet = kirp(koordinatSil(e.text), 80)
    const a = this.aktifPlanGecerli(now)
    if (a && (ONAY_TETIKLERI.has(a.tetik) || !!a.plan.dosyalar?.length)) {
      a.onayli = true
      try {
        this.o.planOnayi?.({ plan: a.plan, kisi: e.user })
      } catch (err) {
        this.geriCagriHatasi('planOnayi', err)
      }
      this.o.yaz({
        t: 'danisma_plana_bagli',
        tetik: 'karmasik_istek',
        planTetik: a.tetik,
        hedef: kirp(a.plan.hedef, 80),
        dosyalar: a.plan.dosyalar ?? [],
        adim: a.adim,
        kisi: e.user,
        metin: ozet,
      })
      return { tetik: 'karmasik_istek', karar: 'plana_bagli', plan: a.plan, adim: a.adim }
    }
    if (this._mesgul && this.surenTetik && ONAY_TETIKLERI.has(this.surenTetik)) {
      this.onayBekliyor = { kisi: e.user, metin: e.text, zaman: now }
      this.o.yaz({ t: 'danisma_plana_bagli', tetik: 'karmasik_istek', planTetik: this.surenTetik, bekliyor: true, kisi: e.user, metin: ozet })
      return { tetik: 'karmasik_istek', karar: 'plana_bagli', bekliyor: true }
    }
    return null
  }

  /** Bağlantı değişimi (durumGozlem de çağırır). Yeniden bağlanınca sıkışma/periyodik sayacı baştan. */
  baglanti(connected: boolean, now = this.saat()): void {
    if (connected && !this.bagli) this.bagliSince = now
    this.bagli = connected
  }

  /** Büyük hedef bitti (isSonucu ve kilometre taşları zaten çağırır; elle çağırma gerekmez). */
  hedefBitti(neden: string): TetikSonucu {
    return this.tetikle('hedef_bitti', neden)
  }

  /**
   * Durum yoklaması (süpervizör zamanlayıcısı, 5 sn): bağlantı, kilometre taşı, ölüm sonrası, sıkışma
   * (bağlıyken N dk başarılı beceri yok, iş sürmüyorken), periyodik plan gözden geçirme. En çok bir tetik.
   */
  durumGozlem(d: McpDurum | null, now = this.saat()): TetikSonucu | null {
    this.baglanti(!!d?.connected, now)
    if (!d?.connected) return null
    const yeni = this.kilometreTasi(d)
    if (yeni) return this.tetikle('hedef_bitti', `ilk kez envanterde: ${yeni}`)
    if (this.olumBekliyor && (typeof d.health !== 'number' || d.health > 0)) {
      this.olumBekliyor = 0
      return this.tetikle('olum', 'öldü ve yeniden doğdu; yeni plan gerekli')
    }
    if (isSuruyor(d.activity)) return null
    const sikismaMs = this.ayar.sikismaDk * 60_000
    const ref = Math.max(this.sonBasari, this.bagliSince, this.sonInsan, this.sonSikismaDenemesi)
    if (now - ref >= sikismaMs) {
      this.sonSikismaDenemesi = now
      return this.tetikle('sikisma', `bağlıyken ${this.ayar.sikismaDk} dk'dır başarılı beceri yok`)
    }
    const periyotMs = this.ayar.periyodikDk * 60_000
    const sonDanisma = this.baslangiclar[this.baslangiclar.length - 1] ?? 0
    if (now - Math.max(sonDanisma, this.bagliSince, this.sonPeriyodikDenemesi) >= periyotMs) {
      this.sonPeriyodikDenemesi = now
      return this.tetikle('periyodik', `${this.ayar.periyodikDk} dk'lık plan gözden geçirme`)
    }
    return null
  }

  private kilometreTasi(d: McpDurum): string | null {
    if (!Array.isArray(d.inventorySummary)) return null
    const simdi = new Set<string>()
    for (const [ad, re] of KILOMETRE_TASLARI) if (d.inventorySummary.some((i) => re.test(i.name))) simdi.add(ad)
    if (!this.envanterTabani) {
      this.envanterTabani = simdi
      return null
    }
    for (const ad of simdi)
      if (!this.envanterTabani.has(ad)) {
        this.envanterTabani.add(ad)
        return ad
      }
    return null
  }

  /** Haiku'nun ask_advisor isteği: bütçeden geçer. `research` aracı alanı: web araştırması/plan dosyası (Görev 8). Dönen metin araç sonucudur. */
  haikuIstegi(neden: string, arastir = false): { kabul: boolean; mesaj: string } {
    const r = this.tetikle('haiku_istegi', kirp(String(neden ?? ''), 200), undefined, { arastirma: arastir === true })
    if (r.karar === 'cagrildi')
      return {
        kabul: true,
        mesaj: r.arastirma
          ? 'Danışman araştırıyor; plan 1-3 dk içinde "[danışman planı]" olayı olarak gelecek. Beklerken güvenli bir iş yap ya da turu bitir; arkadaşa "araştırıyorum" diyebilirsin.'
          : 'Danışman çağrıldı; plan birkaç saniye içinde "[danışman planı]" olayı olarak gelecek. Beklerken güvenli bir iş yap ya da turu bitir.',
      }
    const neden2 =
      r.neden === 'kapali'
        ? 'danışman kapalı'
        : r.neden === 'mesgul'
          ? 'danışman şu an başka bir planı hazırlıyor (o plan olay olarak gelecek)'
          : r.neden === 'aralik'
            ? 'az önce danışıldı'
            : 'saatlik danışma bütçesi dolu'
    return { kabul: false, mesaj: `${neden2}; kendin karar ver ve devam et.` }
  }

  /**
   * SDK aracı: mcp__bot__ask_advisor (bot MCP sunucusuna Aşama 2'de eklenir). Görev 8: isteğe bağlı `research`.
   * Dönüş `<any>`: SDK InferShape isteğe bağlı alanı zorunlu (`research: boolean | undefined`) yapıyor; `{reason}` ile
   * çağıran mevcut kod/testler bozulmasın (bot-tools ekAraclar zaten SdkMcpToolDefinition<any>[]).
   */
  danismanAraciTanimi(): SdkMcpToolDefinition<any> {
    return tool(
      'ask_advisor',
      process.env.MCMATE_ADVISOR_CONTEXT_LEGACY === '1'
        ? 'Ask the Sonnet advisor for a short plan. Only for a complex/multi-step request, after seeing the same error twice, or when you do not know what to do; do not call it for simple work. The plan arrives later as a "[danışman planı]" event. research:true only if web research or a plan file (download) is needed (e.g. a friend said "find the plan for this" or "how do I do X best"); a research plan takes 1-3 min.'
        : DANISMAN_ARACI_ACIKLAMASI,
      { reason: z.string().min(1).max(200), research: z.boolean().optional() },
      // Görev 20 A2(1)/C20: araç otomatik onaylı (canUseTool çağrılmaz); research yalnız turda 'research' izinli
      // doğrulanmış gönderici varken geçer (permissions.ts turArastirmaIzni; Görev 31: eski bayrak kaldırıldı). Görev 31: parametreler reason/research.
      async ({ reason, research }) => ({ content: [{ type: 'text' as const, text: this.haikuIstegi(reason, research === true && turArastirmaIzni()).mesaj }] }),
    )
  }

  // ---- aktif plan ----

  private aktifPlanGecerli(now = this.saat()): AktifPlan | undefined {
    const a = this.aktif
    if (!a) return undefined
    if (now - a.zaman > this.ayar.planOmruDk * 60_000 || a.adim >= a.plan.adimlar.length) return undefined
    return a
  }

  private planIlerlet(skill: string | undefined, now: number) {
    const a = this.aktifPlanGecerli(now)
    if (!a || !skill) return
    const adim = a.plan.adimlar[a.adim]
    if (adim && adim.beceri.split(/\s/)[0] === skill) a.adim++
  }

  /** Plan yaşı (sn); geçerli plan yoksa null. */
  planYasiSn(now = this.saat()): number | null {
    const a = this.aktifPlanGecerli(now)
    return a ? Math.round((now - a.zaman) / 1000) : null
  }

  /** Dürtü metnine eklenecek tek satır; geçerli plan yoksa ''. */
  planOzeti(now = this.saat()): string {
    const a = this.aktifPlanGecerli(now)
    if (!a) return ''
    const adim = a.plan.adimlar[a.adim]!
    const dk = Math.max(0, Math.round((now - a.zaman) / 60_000))
    return kirp(
      `Aktif danışman planı (${dk} dk önce): ${a.plan.hedef}; sıradaki adım ${a.adim + 1}/${a.plan.adimlar.length}: ${adim.beceri}${adim.basari ? ` (${adim.basari})` : ''}.`,
      240,
    )
  }

  /** /health için kısa durum. */
  ozet(now = this.saat()) {
    return {
      acik: this.acik,
      ...(this.yapilandirmaHatasi ? { hata: 'yapilandirma' } : {}),
      mesgul: this._mesgul,
      sonSaat: this.sonSaattekiDanisma(now),
      planYasiSn: this.planYasiSn(now),
      ...this.sayac,
      arastirmaAcik: this.ayar.arastirmaAcik,
      indirme: !!this.o.arastirmaAraclari,
    }
  }

  /** Süpervizör durunca: süren çağrıyı iptal et, sonraki planları iletme. */
  kapat(): void {
    this.kapandi = true
    this.sira = []
    this.ac?.abort()
  }
}

/**
 * Görev 22 D: ask_advisor açıklaması, ne zaman çağrılır / çağrılmaz (bot/CLAUDE.md Plan sözleşmesiyle aynı koşullar;
 * kısa tutulur, araç tanımı her oyuncu turunda gider). Danışmanın bağlamında oyuncunun son turları zaten var.
 */
export const DANISMAN_ARACI_ACIKLAMASI =
  'Ask the advisor for a short plan (it sees a summary of your recent turns; keep the reason short). CALL: a verified friend\'s multi-step/build/research request; the same skill/method failed twice with the same error code; the active plan finished or was dropped and the next goal is unclear; recovering items after death or being stuck for long. DO NOT CALL: work one skill finishes; a moment of danger (reflex/flee first); while an advisor plan is active (follow it); right after the advisor said busy/budget used up. The plan arrives as a "[danışman planı]" event. research:true only if web research or a plan file is needed (1-3 min).'

/** C27: danışman sırasındaki istek. */
interface SiraKaydi {
  tetik: Tetik
  gerekce: string
  istek?: IstemGirdisi['istek']
  o: { arastirma?: boolean }
  zaman: number
}
