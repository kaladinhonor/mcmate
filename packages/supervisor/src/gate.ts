// Kota/hata kapısı + saatlik tur/süre logu.
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'

export class Gate {
  private until = 0
  private consecutiveErrors = 0
  private reason = ''
  constructor(
    private readonly baseMs = 5_000,
    private readonly maxMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Başarılı tur: hata sayacı sıfırlanır. */
  success() {
    this.consecutiveErrors = 0
  }

  /** Hata: üstel bekleme (5s, 10s, 20s ... en çok 30 dk). Bekleme süresini döner. */
  failure(reason: string): number {
    this.consecutiveErrors++
    const ms = Math.min(this.maxMs, this.baseMs * 2 ** (this.consecutiveErrors - 1))
    this.blockFor(ms, reason)
    return ms
  }

  /** Kota reddinde sıfırlanma zamanına kadar (bilinmiyorsa üstel) bekle. */
  rateLimited(resetsAtSec: number | undefined, reason: string): number {
    if (resetsAtSec && resetsAtSec * 1000 > this.now()) {
      const ms = Math.min(6 * 3600_000, resetsAtSec * 1000 - this.now() + 5_000)
      this.blockFor(ms, reason)
      return ms
    }
    return this.failure(reason)
  }

  blockFor(ms: number, reason: string) {
    const t = this.now() + ms
    if (t > this.until) {
      this.until = t
      this.reason = reason
    }
  }

  get errors() {
    return this.consecutiveErrors
  }

  state(): { blocked: boolean; remainingMs: number; reason: string } {
    const remainingMs = Math.max(0, this.until - this.now())
    return { blocked: remainingMs > 0, remainingMs, reason: remainingMs > 0 ? this.reason : '' }
  }

  /** Kapı açılana kadar bekler. Görev 20 A37(3b): signal iptal edilince hemen döner (stop() run döngüsünü bekletmez). */
  async wait(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) return
      const { remainingMs } = this.state()
      if (remainingMs <= 0) return
      const uyku = this.sleep(Math.min(remainingMs, 5_000))
      if (!signal) {
        await uyku
        continue
      }
      let birak: (() => void) | undefined
      await Promise.race([uyku, new Promise<void>((r) => { birak = () => r(); signal.addEventListener('abort', birak, { once: true }) })])
      if (birak) signal.removeEventListener('abort', birak)
    }
  }
}

export interface TurKullanimi {
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
}

/** SDK result.usage (tur başı, ana döngü) → sade sayılar. */
export function kullanimOzeti(u: unknown): TurKullanimi {
  const o = (u ?? {}) as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return {
    input: n(o.input_tokens),
    output: n(o.output_tokens),
    cacheRead: n(o.cache_read_input_tokens),
    cacheCreation: n(o.cache_creation_input_tokens),
  }
}

/**
 * total_cost_usd query() çağrısı içinde KÜMÜLATİF (resume'da kayıtlı toplamdan devam eder; sdk.d.ts).
 * Saatlik fark için son kümülatif değer tutulur; 0 (çökme/başlangıç hatası) değeri yok sayılır.
 */
export class MaliyetFarki {
  private son = 0
  /** Yeni oturum (resume yok): sayaç sıfırdan başlar. */
  yeniOturum() {
    this.son = 0
  }
  /** Görev 21 EK 4: diskten resume edilen oturumda sayaç kayıtlı kümülatif toplamdan başlar (çift sayım yok). */
  taban(kumulatif: number | undefined) {
    this.son = typeof kumulatif === 'number' && Number.isFinite(kumulatif) && kumulatif > 0 ? kumulatif : 0
  }
  fark(kumulatif: number | undefined): number {
    if (typeof kumulatif !== 'number' || !Number.isFinite(kumulatif) || kumulatif <= 0) return 0
    const d = kumulatif >= this.son ? kumulatif - this.son : kumulatif // azaldıysa (sıfırlanmış) baştan say
    this.son = kumulatif
    return d
  }
}

/**
 * Saatlik sayaçlar: loglar/saatlik-YYYY-MM-DD.jsonl (saat başına TEK satır; süreç yeniden başlarsa
 * aynı saatin satırı okunup birleştirilir ve yeniden yazılır). A02-10:
 *  - apiCagri: model API çağrısı (benzersiz assistant mesajı) — saatlik sınır bunu sayar,
 *  - sonuc: SDK result sayısı (eski "tur"),
 *  - usd: saat içi maliyet FARKI (kümülatif değil),
 *  - usage: tur başı token toplamı.
 */
export class HourlyStats {
  private hourKey = ''
  private sonuc = 0
  private apiCagri = 0
  private durationMs = 0
  private apiMs = 0
  private errors = 0
  private usd = 0
  private usage: TurKullanimi = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }
  /** Görev 7 (S1 devri): Sonnet danışma sayacı; yalnız rapor, Haiku kapısına (currentUsd) EKLENMEZ. */
  private danisma = { cagri: 0, usd: 0 }
  /** Görev 20 A37(1b): son diske yazım anı ve o zamandan beri yazılmamış değişiklik sayısı. */
  private sonFlush = 0
  private yazilmamis = 0
  /**
   * Release fix 26: with an hourly limit configured every record is written at once (a killed process restarts with
   * the real count, not one that is up to 25 calls / 60 s behind). Set by the supervisor; false = the old cadence.
   */
  strictFlush = false
  /**
   * Release fix 26: the hour file existed but could not be trusted at start (counters began at zero); for one log
   * line. An error code of the read (EISDIR, EACCES, ...), 'corrupt' (content that is not the counter format) or
   * 'invalid-counters' (this hour's row holds something that is not a finite number >= 0).
   */
  loadProblem: string | undefined
  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    fs.mkdirSync(dir, { recursive: true })
    this.yukle(this.key(this.now()))
  }

  private key(d: Date) {
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}`
  }

  private dosya(k: string) {
    return path.join(this.dir, `saatlik-${k.slice(0, 10)}.jsonl`)
  }

  /** Aynı saate ait (yeni biçim) satır varsa sayaçlara yükle: sınır yeniden başlatmada sıfırlanmasın. */
  private yukle(k: string) {
    let raw = ''
    try {
      raw = fs.readFileSync(this.dosya(k), 'utf8')
    } catch (e) {
      // A missing file is a fresh day. Anything else means the hourly limit restarts from zero: say so.
      const code = (e as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        this.loadProblem = String(code ?? 'read-error')
        console.warn(`WARNING: hourly counter file could not be read (${this.loadProblem}); the hourly limit counts from zero for this hour.`)
      }
      return
    }
    // Release fix 26, round 3: a row is only loaded when every counter is a finite number >= 0 (a negative call
    // count or a string USD value used to switch the hourly limits off for that hour), and content that cannot be
    // parsed is reported instead of silently counting from zero. MCMATE_HOURLY_LOAD_LEGACY=1: the old unchecked load.
    const legacy = process.env.MCMATE_HOURLY_LOAD_LEGACY === '1'
    const sayac = (v: unknown): v is number | undefined => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0)
    const sayaclar = (o: unknown, alanlar: readonly string[]): boolean =>
      o === undefined || (!!o && typeof o === 'object' && !Array.isArray(o) && alanlar.every((a) => sayac((o as Record<string, unknown>)[a])))
    let unparsed = 0
    let unparsedThisHour = false
    let invalid = false
    let partial = false // this hour's row held an invalid counter: the valid ones were kept
    let loaded = false
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue
      let j: Record<string, any>
      try {
        j = JSON.parse(l) as Record<string, any>
        if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not a row')
      } catch {
        unparsed++
        if (l.includes(k)) unparsedThisHour = true
        continue
      }
      if (j.saat !== k) continue
      if (!legacy) {
        if (j.apiCagri === undefined) continue // old format (before the API call counter): nothing to load
        const ok =
          typeof j.apiCagri === 'number' &&
          sayaclar(j, ['apiCagri', 'sonuc', 'sureSn', 'apiSn', 'hata', 'usd']) &&
          sayaclar(j.usage, ['input', 'output', 'cacheRead', 'cacheCreation']) &&
          sayaclar(j.danisma, ['cagri', 'usd'])
        if (!ok) {
          invalid = true
          // Second review: the row is not dropped as a whole (a bad USD value would start the call count from zero
          // too, the open side). Every counter that is valid is kept; an invalid one counts as 0 and is reported.
          // A good row of this hour that was read before stays as it is.
          if (loaded) continue
          const gecerli = (o: unknown, alanlar: readonly string[]): Record<string, number> => {
            const r: Record<string, number> = {}
            if (o && typeof o === 'object' && !Array.isArray(o))
              for (const a of alanlar) {
                const v = (o as Record<string, unknown>)[a]
                if (typeof v === 'number' && Number.isFinite(v) && v >= 0) r[a] = v
              }
            return r
          }
          j = {
            apiCagri: 0,
            ...gecerli(j, ['apiCagri', 'sonuc', 'sureSn', 'apiSn', 'hata', 'usd']),
            usage: gecerli(j.usage, ['input', 'output', 'cacheRead', 'cacheCreation']),
            danisma: gecerli(j.danisma, ['cagri', 'usd']),
          }
          partial = true
        }
      } else if (typeof j.apiCagri !== 'number') continue
      loaded = true
      this.hourKey = k
      this.sonuc = j.sonuc ?? 0
      this.apiCagri = j.apiCagri
      this.durationMs = (j.sureSn ?? 0) * 1000
      this.apiMs = (j.apiSn ?? 0) * 1000
      this.errors = j.hata ?? 0
      this.usd = j.usd ?? 0
      const u = (j.usage ?? {}) as Partial<TurKullanimi>
      this.usage = legacy
        ? { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, ...u }
        : { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheCreation: u.cacheCreation ?? 0 }
      this.danisma = { cagri: j.danisma?.cagri ?? 0, usd: j.danisma?.usd ?? 0 }
    }
    if (legacy) return
    // 'corrupt': unreadable content that is (or may be) this hour's count: a line naming this hour, or unparsable
    // lines with no usable row of this hour. A torn line of an earlier hour next to a good row of this hour is fine.
    if (unparsedThisHour || (unparsed > 0 && !loaded)) this.loadProblem = 'corrupt'
    else if (invalid) this.loadProblem = 'invalid-counters'
    if (this.loadProblem)
      console.warn(`WARNING: hourly counter file holds content that cannot be used (${this.loadProblem}); the hourly limit counts from ${partial ? 'the valid counters of the row' : loaded ? 'an older row' : 'zero'} for this hour.`)
  }

  private saatDegisti() {
    const k = this.key(this.now())
    if (this.hourKey && k !== this.hourKey) {
      this.flush()
      this.sonuc = this.apiCagri = this.durationMs = this.apiMs = this.errors = this.usd = 0
      this.usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }
      this.danisma = { cagri: 0, usd: 0 }
    }
    this.hourKey = k
  }

  /** Bir model API çağrısı (benzersiz assistant mesajı). */
  recordApiCall() {
    this.saatDegisti()
    this.apiCagri++
    this.periyodikFlush()
  }

  /**
   * Görev 20 A37(1b): sayaçlar eskiden yalnız saat değişiminde ve stop()'ta yazılıyordu; süreç öldürülünce o saatin
   * sayacı kayboluyor, yeniden başlayınca saatlik sınır sıfırdan sayıyordu. 60 sn'de ya da 25 değişiklikte bir yazılır.
   */
  private flushFailed = false
  private periyodikFlush() {
    this.yazilmamis++
    const t = this.now().getTime()
    if (!this.sonFlush) this.sonFlush = t
    if (!this.strictFlush && this.yazilmamis < 25 && t - this.sonFlush < 60_000) return
    try {
      this.flush()
      this.flushFailed = false
    } catch (e) {
      // Disk full / locked: the counter goes on in memory and is written at the next try. Warned once per streak.
      if (!this.flushFailed) console.warn(`WARNING: hourly counter file could not be written (${(e as NodeJS.ErrnoException)?.code ?? 'write-error'}); a restart would lose this hour's count.`)
      this.flushFailed = true
    }
  }

  record(r: { durationMs: number; apiMs: number; error: boolean; usdFark?: number; usage?: TurKullanimi }) {
    this.saatDegisti()
    this.sonuc++
    this.durationMs += r.durationMs
    this.apiMs += r.apiMs
    if (r.error) this.errors++
    if (typeof r.usdFark === 'number' && r.usdFark > 0) this.usd += r.usdFark
    if (r.usage) for (const k of Object.keys(this.usage) as (keyof TurKullanimi)[]) this.usage[k] += r.usage[k]
    this.periyodikFlush()
  }

  /**
   * Release fix 26, round 3: estimated USD of a player turn that ended without a result (turns.ts flushTurnEstimate).
   * Counts for the hourly USD limit like a result's cost; the result counter is not touched.
   */
  recordEstimate(usd: number) {
    if (!(typeof usd === 'number' && Number.isFinite(usd) && usd > 0)) return
    this.saatDegisti()
    this.usd += usd
    this.periyodikFlush()
  }

  /** Görev 7: bir Sonnet danışma çağrısı (saatlik dosyada ayrı alan; sınırlara girmez). */
  recordDanisma(usd: number | null | undefined) {
    this.saatDegisti()
    this.danisma.cagri++
    if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) this.danisma.usd += usd
    this.periyodikFlush()
  }

  private buSaat() {
    return this.hourKey === this.key(this.now())
  }

  /** Bu saatteki SDK result sayısı (eski "tur"). */
  get currentTurns() {
    return this.buSaat() ? this.sonuc : 0
  }

  /** Bu saatteki model API çağrısı. */
  get currentApiCalls() {
    return this.buSaat() ? this.apiCagri : 0
  }

  /** Bu saatteki maliyet farkı ($). */
  get currentUsd() {
    return this.buSaat() ? this.usd : 0
  }

  flush() {
    if (!this.hourKey) return
    this.sonFlush = this.now().getTime()
    this.yazilmamis = 0
    const line = JSON.stringify({
      saat: this.hourKey,
      apiCagri: this.apiCagri,
      sonuc: this.sonuc,
      sureSn: Math.round(this.durationMs / 1000),
      apiSn: Math.round(this.apiMs / 1000),
      hata: this.errors,
      usd: Number(this.usd.toFixed(4)),
      usage: this.usage,
      ...(this.danisma.cagri > 0 ? { danisma: { cagri: this.danisma.cagri, usd: Number(this.danisma.usd.toFixed(4)) } } : {}),
    })
    const f = this.dosya(this.hourKey)
    let eski: string[] = []
    try {
      eski = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim())
    } catch {}
    // Aynı saatin önceki (yeni biçim) satırı yer değiştirir; eski biçim satırlara dokunulmaz.
    const kalan = eski.filter((l) => {
      try {
        const j = JSON.parse(l)
        return !(j.saat === this.hourKey && typeof j.apiCagri === 'number')
      } catch {
        return true
      }
    })
    // Sayaçlar burada sıfırlanmaz (aynı saatte ikinci flush satırı küçültmesin); saat değişince sıfırlanır.
    // Görev 20 A37(1b): tmp + rename (yarım yazılmış dosya kalmaz; AV/indeksleyici kilidinde yeniden dener).
    atomicWriteFileSync(f, [...kalan, line].join('\n') + '\n')
  }
}

/** Ö6: model başına tur kullanımı (sonuc.modelUsage). */
export interface ModelKullanimi {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUSD: number
}

/**
 * SDK result.modelUsage query() içinde KÜMÜLATİF (total_cost_usd ile aynı yaşam döngüsü; sdk.d.ts). Ana döngü,
 * alt ajan ve yardımcı çağrıları model başına kapsar (result.usage yalnız ana döngü). Tur başı fark tutulur;
 * bir modelin sayacı azalırsa (yeni oturum) değer baştan sayılır.
 */
export class ModelKullanimFarki {
  private son = new Map<string, ModelKullanimi>()
  yeniOturum() {
    this.son.clear()
  }
  /** Görev 21 EK 4: diskten resume edilen oturumun kayıtlı kümülatif modelUsage'ı taban olur. */
  taban(mu: unknown) {
    this.son.clear()
    this.fark(mu)
  }
  fark(mu: unknown): Record<string, ModelKullanimi> {
    const out: Record<string, ModelKullanimi> = {}
    if (!mu || typeof mu !== 'object') return out
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    for (const [model, u0] of Object.entries(mu as Record<string, Record<string, unknown>>)) {
      const u: ModelKullanimi = {
        input: n(u0?.inputTokens),
        output: n(u0?.outputTokens),
        cacheRead: n(u0?.cacheReadInputTokens),
        cacheWrite: n(u0?.cacheCreationInputTokens),
        costUSD: n(u0?.costUSD),
      }
      const s = this.son.get(model)
      const azaldi = s && (u.input < s.input || u.output < s.output || u.costUSD < s.costUSD - 1e-9)
      const d: ModelKullanimi =
        s && !azaldi
          ? { input: u.input - s.input, output: u.output - s.output, cacheRead: u.cacheRead - s.cacheRead, cacheWrite: u.cacheWrite - s.cacheWrite, costUSD: u.costUSD - s.costUSD }
          : u
      this.son.set(model, u)
      if (d.input || d.output || d.cacheRead || d.cacheWrite || d.costUSD > 0) out[model] = { ...d, costUSD: Number(d.costUSD.toFixed(6)) }
    }
    return out
  }
}
