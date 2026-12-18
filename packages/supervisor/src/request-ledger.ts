// Görev 7 E6: istek defteri ve çakışma eki (3 kişilik oyun). Tek arka plan iş yuvası var; yeni run_skill eskisini
// sessizce durdurur ve ilk isteyene haber vermek tamamen modele kalıyordu. Defter, doğrulanmış her insan isteğini
// kişi başına son istek olarak tutar; durum ucundan (5 sn) iş başlangıcını izler ve işi o an pencere içindeki son
// isteğe bağlar. Başka bir arkadaşın isteğiyle başlamış iş sürerken yeni bir arkadaş isteği gelirse olaya kısa ek:
//   [açık istek / süren iş: Alice «odun getir», 2 dk önce; iş: resource.harvest_connected_tree, 1 dk'dır]
// İş bitince/iptal edilince kapanır. Koordinat yazılmaz (istek metnindeki sayı üçlüleri silinir). Yalnız bilgi
// eki; eylem yok. Log: {t:'istek_cakisma'}. MCMATE_REQUEST_LEDGER=0 kapatır. Saf sınıf (e6.test.ts).

export const ISTEK_PENCERE_MS = 10 * 60_000
const METIN_EN_COK = 60
const BOS = new Set(['idle', 'login_quiet'])

export interface IsDurumuGirdi {
  connected?: boolean
  activity: string | null
  job?: { id?: string; skillId?: string; state?: string } | null
}

interface Istek {
  kim: string
  metin: string
  an: number
}
interface SurenIs {
  etiket: string
  jobId?: string
  since: number
  sahip?: Istek
}

export function istekDefteriAcik(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCMATE_REQUEST_LEDGER !== '0'
}

/** Koordinatsız, tek satır, ≤60 karakter. */
export function kisaMetin(s: string): string {
  const t = s
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/~?-?\d+(?:\.\d+)?(?:\s*[,;/ ]\s*~?-?\d+(?:\.\d+)?){1,2}/g, '…')
    .replace(/[«»\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > METIN_EN_COK ? `${t.slice(0, METIN_EN_COK - 1)}…` : t
}

export function sureMetni(ms: number): string {
  const sn = Math.max(0, Math.round(ms / 1000))
  if (sn < 60) return `${sn} sn`
  return `${Math.round(sn / 60)} dk`
}

function isEtiketi(d: IsDurumuGirdi): string | null {
  if (!d.connected) return null
  const a = d.activity
  if (!a || BOS.has(a)) return null
  return (d.job?.skillId ?? a).replace(/^job:/, '').slice(0, 60)
}

export class IstekDefteri {
  private istekler = new Map<string, Istek>()
  private sonIstek: Istek | undefined
  private is: SurenIs | undefined
  constructor(private readonly o: { env?: NodeJS.ProcessEnv; pencereMs?: number; yaz?: (satir: Record<string, unknown>) => void } = {}) {}

  private get pencere(): number {
    return this.o.pencereMs ?? ISTEK_PENCERE_MS
  }

  /** Test/health. */
  durum(): { is?: { etiket: string; sahip?: string }; acik: number } {
    return { ...(this.is ? { is: { etiket: this.is.etiket, sahip: this.is.sahip?.kim } } : {}), acik: this.istekler.size }
  }

  /**
   * Doğrulanmış insan isteği (Discord arkadaşı ya da oyun içi doğrulanmış arkadaş). Çakışma varsa eki döndürür.
   * Önce kaydedilir ki bu isteğin başlatacağı iş ona bağlansın.
   */
  istek(kim: string | undefined, metin: string, now = Date.now()): string | undefined {
    if (!istekDefteriAcik(this.o.env) || !kim) return undefined
    const ad = kim.trim()
    const anahtar = ad.toLowerCase()
    let ek: string | undefined
    const is = this.is
    const sahip = is?.sahip
    if (is && sahip && sahip.kim.toLowerCase() !== anahtar && now - sahip.an <= this.pencere) {
      ek = `[açık istek / süren iş: ${sahip.kim} «${sahip.metin}», ${sureMetni(now - sahip.an)} önce; iş: ${is.etiket}, ${sureMetni(now - is.since)}'dır]`
      this.o.yaz?.({ t: 'istek_cakisma', yeni: ad, onceki: sahip.kim, is: is.etiket, isSureSn: Math.round((now - is.since) / 1000), istekYasSn: Math.round((now - sahip.an) / 1000) })
    }
    const k: Istek = { kim: ad, metin: kisaMetin(metin), an: now }
    this.istekler.set(anahtar, k)
    this.sonIstek = k
    this.buda(now)
    return ek
  }

  /** Zamanlayıcıdan (5 sn) durum ucu cevabı. İş başlayınca son isteğe bağlanır; bitince/iptalde kapanır. */
  isDurumu(d: IsDurumuGirdi | null, now = Date.now()): void {
    if (!d) return // durum ucu cevapsız: bilinmiyor, dokunma
    if (d.activity === 'reflex') return // refleks süresince iş korunur (isTakip ile aynı)
    const etiket = isEtiketi(d)
    if (!etiket) {
      if (this.is) this.isKapandi()
      return
    }
    const jobId = d.job?.id
    const yeni = !this.is || (jobId && this.is.jobId && jobId !== this.is.jobId) || (!jobId && etiket !== this.is.etiket)
    if (!yeni) {
      if (jobId && !this.is!.jobId) this.is!.jobId = jobId
      return
    }
    if (this.is) this.isKapandi()
    const son = this.sonIstek
    this.is = { etiket, jobId, since: now, sahip: son && now - son.an <= this.pencere ? son : undefined }
  }

  /** Modelsiz "dur" ya da /cancel: süren iş ve sahibinin açık isteği kapanır. */
  kapat(): void {
    if (this.is) this.isKapandi()
  }

  private isKapandi(): void {
    const s = this.is?.sahip
    if (s) {
      const k = s.kim.toLowerCase()
      if (this.istekler.get(k) === s) this.istekler.delete(k)
      if (this.sonIstek === s) this.sonIstek = undefined
    }
    this.is = undefined
  }

  private buda(now: number): void {
    for (const [k, v] of this.istekler) if (now - v.an > this.pencere) this.istekler.delete(k)
  }
}
