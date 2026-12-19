// Görev 20 (A12/C08/C09/C10): standalone enforcement of settings that had no effect before:
//   playHours[]                       → outside the windows no new turn starts (gate 'oyun saati'); a running turn ends normally
//   budgets.dailyUsd / monthlyUsd     → persistent spend ledger (spend-ledger.ts); on the limit:
//   budgets.onLimit                   →   'pause' (default): gate closed until the day/month changes; 'stop': supervisor stops
//   advisor.maxUsdPerHour             → rolling 60 min advisor spend; above it the advisor is skipped (danisma_atla neden:butce)
//   privacy.persistModelTranscripts   → false: model text, tool inputs and result excerpts are not written to the jsonl
//   logging.level                     → 'quiet': model text and tool lines are not written at all
// It hooks into the supervisor from outside (index.ts attachRuntimePolicy): every jsonl line passes through write(),
// so spend is read from the existing `sonuc.usdFark` and `danisma.usd` lines; no change in the turn/event code.
// Nothing configured → no gate change and lines pass unchanged (old behaviour).
//
// Release fix 26:
//   Y07  a spend ledger that cannot be trusted (spend-ledger.ts `fault`) closes the gate: block() → 'ledgerFault'.
//   Y08  any line that adds spend is followed by a gate check in the same call (not only `sonuc` / `danisma`).
//   Y13  mid-turn spend (estimates of a running turn, gateway cost not yet booked) counts as `pending` on top of the
//        ledger; the supervisor asks through `turIciButce` and cuts the running turn when a day/month limit is hit.
//   Y05  privacy.persistModelTranscripts=false is an ALLOW list now (LOG_SAFE_FIELDS): unknown line types keep only
//        numbers and booleans. MCMATE_LOG_FILTER_LEGACY=1: the old deny list.
//   Y10  the limit notice has two texts: a short one without amounts for the shared channel, one with amounts for the
//        owner. MCMATE_BUDGET_NOTICE_LEGACY=1: the old single text (with the amount).
//   B1   a `kimlik_uyusmazligi` line (turns.ts identity trap) closes the gate like a budget limit.
// Round 3 (adversarial review K4): a turn that ends without a result writes `sonuc_tahmini` (turns.ts
//        flushTurnEstimate); the line is booked as player spend and ends the pending amount, like `sonuc`.
import { playHoursState, localClock, policyTimeZone, type PlayWindow } from './play-hours.js'
import { SpendLedger } from './spend-ledger.js'
import type { Settings } from './settings/schema.js'

export interface PolicyOptions {
  playHours?: readonly PlayWindow[]
  tz?: string
  dailyUsd?: number
  monthlyUsd?: number
  onLimit: 'pause' | 'stop'
  advisorUsdPerHour?: number
  persistTranscripts: boolean
  logLevel: 'quiet' | 'normal' | 'debug'
  /** Required when dailyUsd/monthlyUsd is set. */
  ledger?: SpendLedger
  now?: () => Date
}

export type PolicyBlockKind = 'playHours' | 'dailyUsd' | 'monthlyUsd' | 'ledgerFault' | 'identityMismatch'
export type PolicyBlock = { kind: PolicyBlockKind; reason: string; ms: number | null; stop: boolean }

/** Gate reason of a spend ledger that cannot be trusted (Y07). */
export const LEDGER_FAULT_REASON = 'bütçe defteri'
/** Gate reason of the runtime identity trap (B1 layer 3). */
export const IDENTITY_MISMATCH_REASON = 'kimlik uyuşmazlığı'

/**
 * Gate reasons the policy uses, and the short model-free reply a human request gets while the gate is closed for
 * that reason (turns.ts kotaDoluysaBildir; at most one per 10 min). The request stays queued.
 */
export const POLICY_GATE_NOTICE: Readonly<Record<string, string>> = Object.freeze({
  'oyun saati': 'Şu an oyun saatim dışında; oyun saati başlayınca cevap veririm.',
  'günlük bütçe': 'Bugünkü harcama sınırım doldu; yarın devam ederim.',
  'aylık bütçe': 'Bu ayın harcama sınırı doldu; sahibim sınırı değiştirene kadar bekliyorum.',
  [LEDGER_FAULT_REASON]: 'Harcama kaydımda bir sorun var; sahibim düzeltene kadar bekliyorum.',
  [IDENTITY_MISMATCH_REASON]: 'Bir yapılandırma sorunu nedeniyle durdum; sahibimin bakması gerekiyor.',
})

/** Discord user id of the configured owner (`people[]` entry with role 'owner'), for the private limit notice (Y10). */
export function ownerDiscordId(s: { people?: ReadonlyArray<{ role?: string; discordId?: string | undefined }> | undefined }): string | undefined {
  const id = (s.people ?? []).find((p) => p.role === 'owner' && typeof p.discordId === 'string' && /^\d{15,22}$/.test(p.discordId))?.discordId
  return id || undefined
}

/** Settings → policy options (ledger file only needed with a day/month budget). */
export function policyOptionsFrom(s: Pick<Settings, 'playHours' | 'budgets' | 'advisor' | 'privacy' | 'logging'>, ledgerFile: string, env: NodeJS.ProcessEnv = process.env): PolicyOptions {
  const tz = policyTimeZone(env)
  const b = s.budgets
  const needLedger = b.dailyUsd !== undefined || b.monthlyUsd !== undefined
  return {
    ...(s.playHours?.length ? { playHours: s.playHours } : {}),
    ...(tz ? { tz } : {}),
    ...(b.dailyUsd !== undefined ? { dailyUsd: b.dailyUsd } : {}),
    ...(b.monthlyUsd !== undefined ? { monthlyUsd: b.monthlyUsd } : {}),
    onLimit: b.onLimit ?? 'pause',
    ...(s.advisor.maxUsdPerHour !== undefined ? { advisorUsdPerHour: s.advisor.maxUsdPerHour } : {}),
    persistTranscripts: s.privacy.persistModelTranscripts,
    logLevel: s.logging.level,
    ...(needLedger ? { ledger: new SpendLedger(ledgerFile, { ...(tz ? { tz } : {}) }) } : {}),
  }
}

/** Old deny list (MCMATE_LOG_FILTER_LEGACY=1): line types that carry model-written text, and the fields that hold it. */
const TEXT_LINES = new Set(['metin', 'arac', 'arac_sonuc', 'say', 'danisma', 'danisma_plan', 'danisma_atla'])
const TEXT_FIELDS = ['text', 'girdi', 'ozet', 'cikti', 'gerekce', 'plan', 'metin']
const QUIET_DROP = new Set(['metin', 'arac', 'arac_sonuc'])
const HOUR = 3600_000

/**
 * Release fix 26 (Y05/C10): what a jsonl line may keep when privacy.persistModelTranscripts=false.
 *  - Numbers, booleans and null always stay (lengths, counters, durations, flags).
 *  - A string stays only when the line type is listed here AND the field is an identifier / code field: one of
 *    LOG_CODE_FIELDS or a `~field` of the type (both must be a single token, no white space), or a plain `field` of
 *    the type (names set by the supervisor or the install, any shape).
 *  - Arrays and objects stay only as a plain `field` of the type, or as LOG_NUMERIC_OBJECTS with number-only leaves.
 *  - Everything else is replaced by `<field>Len` (string length, array item count, JSON length of an object).
 *  - A line type that is NOT listed keeps only the numbers and booleans: a new line type is text-free by default.
 * Every line type written in supervisor/src must be listed (test g26-notice-privacy scans the source).
 */
export const LOG_CODE_FIELDS: ReadonlySet<string> = new Set([
  'id', 'olayId', 'istekId', 'jobId', 'hash', 'kaynak', 'source', 'priority', 'kanal', 'channel', 'karar', 'kind', 'subtype', 'model', 'skill', 'code',
  'tool', 'name', 'durum', 'davranis', 'costSource', 'tetik', 'planTetik', 'mod', 'yol', 'faz', 'profil', 'saat', 'status', 'type', 'state', 'harness',
  'server', 'stage', 'hook', 'olay', 'adim', 'asama', 'trigger', 'activity', 'connectionState', 'how',
])
export const LOG_NUMERIC_OBJECTS: ReadonlySet<string> = new Set(['usage', 'modelUsage'])
const N: readonly string[] = []
export const LOG_SAFE_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  acil_cikis: N, acil_kesme: N, api_retry: N, arac: N, arac_listesi_uyari: ['yeni', 'eksik'], arac_sonuc: N, assistant_error: N,
  basla: ['botAdi', '~danisman'], bekleme: ['~sebep'], beyin_sync: N, bildirim_ozel: N, bildirim_ozel_yok: N, bildirim_say: N, bildirim_tablosu_hata: N, bot_adi: ['ad'],
  butce_denetim_hata: N, butce_tahmin_hata: N, butce_tahmin_yok: N, butce_tur_kesme: ['~neden'], calisma_siniri: ['~neden', '~onceki', '~ariza'], calisma_siniri_bildirim: ['~neden'], calisma_siniri_bildirim_hata: ['~neden'],
  calisma_siniri_bildirimi: ['neden'], cift_giris: N, compact: N,
  danisma: N, danisma_atla: ['~neden'], danisma_bildirim: N, danisma_geri_cagri_hata: ['yer'], danisma_iletim_hata: N, danisma_maliyet: ['~neden'], danisma_plan: N, danisma_plana_bagli: N,
  danisma_saatlik: N, danisma_sira: N, danisma_sira_dustu: ['~neden', 'kisi'], danisma_temizlik: N, dur_kuyruk_temizle: ['user'], durduruluyor: N,
  durtu_sonuc: N, fiyat_bilinmiyor: N, gateway: ['~stop'], guvenli_cikis: N,
  harness_compact_hata: N, harness_guard_hata: N, harness_hook_hata: N, harness_mcp_atla: N, harness_mcp_hata: N, harness_now_kesme: N, harness_olay_hata: N,
  harness_resume_yok: N, harness_retry_durdur: N, hizli_is: N, indir_temizlik_hata: ['kod'], indirme: ['~sha256'],
  init: ['tools', 'mcp_servers', '~permissionMode', 'skills', 'plugins', 'slash_commands', 'agents', '~apiKeySource', 'cwd', '~claude_code_version'],
  is_bitti_uyandirma: N, is_sonuc: N, istek_cakisma: N, izin_red: N, kimlik_uyusmazligi: ['~kip', '~imza'],
  kota: ['~abonelik', '~fiveHourResetsAt', '~sevenDayResetsAt'], kota_bildirim: N, kota_doldu_bildirimi: N, kota_hata: N, ledger_kurtarma: ['~neden'],
  mcp_baglandi: N, mcp_bekci: N, metin: N, model_degisti: ['~from', '~to'], modele: N, modelsiz_dur: N, modelsiz_iptal: N, olay: N, otonom_atla: N,
  otonom_atla_ozet: N, otonom_durtu: N, oturum_baglam: N, oturum_baglam_hata: N, oturum_devam: ['~neden', '~resume', '~kayitSorunu'], oturum_kayit_hata: N,
  oturum_ozeti: N, oturum_sifirla: ['~eski'], oyun_olayi: ['user', '~neden'], player_roles_unresolved: N, pre_compact: N, query_basla: ['~resume'],
  query_bitti: N, query_hata: N, rate_limit: N, saatlik_sayac_uyari: N, saatlik_sinir: ['~neden'], say: N,
  sema_alan_istisna: ['~beceri'], sema_alan_red: ['~beceri'], sema_bitti: N, sema_donus: ['~beceri'], sema_ikame: N, sema_insa: N, sema_iptal: N,
  sema_koken: N, sema_koken_korundu: N, sema_onay: ['kisi'], ses_hata: N, session_start: N, sonuc: N, sonuc_tahmini: ['~neden'], stderr: N, stop_gate: ['~reason'],
  tempo: ['~danismanYolu'], tur_ipucu: N, tur_kapat: ['~neden'], tur_kesme: N, tur_kesme_hata: N, tur_siniri: N, yapilandirma: N, yerler: ['hedef'],
})

const SINGLE_WORD = /^\S{1,160}$/
function numericOnly(v: unknown, depth = 0): boolean {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return true
  if (!v || typeof v !== 'object' || depth > 3) return false
  return Object.values(v as Record<string, unknown>).every((x) => numericOnly(x, depth + 1))
}
function lengthOf(v: unknown): number {
  if (typeof v === 'string') return v.length
  if (Array.isArray(v)) return v.length
  try {
    return JSON.stringify(v ?? null)?.length ?? 0
  } catch {
    return 0
  }
}

/** One line through the allow list (see LOG_SAFE_FIELDS). */
export function privateLogLine(line: Record<string, unknown>): Record<string, unknown> {
  const t = typeof line.t === 'string' && SINGLE_WORD.test(line.t) ? line.t : ''
  const spec = Object.prototype.hasOwnProperty.call(LOG_SAFE_FIELDS, t) ? LOG_SAFE_FIELDS[t]! : undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(line)) {
    if (v === undefined) continue
    if (k === 't') {
      out.t = t || 'unknown'
      continue
    }
    if (v === null || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v
      continue
    }
    let keep = false
    if (spec) {
      if (spec.includes(k)) keep = true
      else if (typeof v === 'string') keep = (LOG_CODE_FIELDS.has(k) || spec.includes(`~${k}`)) && SINGLE_WORD.test(v)
      else keep = LOG_NUMERIC_OBJECTS.has(k) && numericOnly(v)
    }
    if (keep) out[k] = v
    else out[`${k}Len`] = lengthOf(v)
  }
  return out
}

export class RuntimePolicy {
  private readonly now: () => Date
  private advisorSpend: { at: number; usd: number }[] = []
  /** Y13: spend of a running turn that is not in the ledger yet, per source ('tahmin' estimates, 'gecit' gateway). */
  private readonly pending = new Map<string, number>()
  /** B1 layer 3: set by a `kimlik_uyusmazligi` line; stays until the process ends. */
  private identityTripped = false
  constructor(
    readonly o: PolicyOptions,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.now = o.now ?? (() => new Date())
  }

  /** Is any gate-changing rule configured (play hours, day/month budget, advisor USD) or tripped (identity trap)? */
  get gating(): boolean {
    return !!(this.o.playHours?.length || this.o.dailyUsd !== undefined || this.o.monthlyUsd !== undefined || this.o.advisorUsdPerHour !== undefined || this.identityTripped)
  }

  /** Is a day or month budget configured? */
  get budgeted(): boolean {
    return this.o.dailyUsd !== undefined || this.o.monthlyUsd !== undefined
  }

  /** Spend of the running turn that the ledger does not hold yet (USD). */
  get pendingUsd(): number {
    let s = 0
    for (const v of this.pending.values()) s += v
    return s
  }

  /**
   * Y13: sets the not-yet-booked spend of one source (absolute value for the running turn). False: nothing to check
   * (no day/month budget, switched off with MCMATE_BUDGET_MIDTURN=0, or a bad number).
   */
  setPending(source: string, usd: number): boolean {
    if (!this.budgeted || this.env.MCMATE_BUDGET_MIDTURN === '0') return false
    if (!(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)) return false
    if (usd > 0) this.pending.set(source, usd)
    else this.pending.delete(source)
    return true
  }

  /**
   * Reads spend from a jsonl line before it is written. True: the line added spend or changed a rule, so the caller
   * must check the gate now (Y08: also for the late `danisma_maliyet` line).
   */
  observe(line: Record<string, unknown>): boolean {
    const at = this.now()
    let changed = false
    if (line.t === 'sonuc') {
      // The turn's real cost is in this line: the mid-turn estimates end here.
      this.pending.clear()
      if (typeof line.usdFark === 'number' && line.usdFark > 0) {
        this.o.ledger?.add('player', line.usdFark, at)
        changed = true
      }
    }
    // Round 3: a turn that ended without a result. Its estimate (or the gateway's un-booked cost) is spend now and
    // the pending amount ends with the turn; the gate is re-checked either way (it may open or close).
    if (line.t === 'sonuc_tahmini') {
      this.pending.clear()
      if (typeof line.usd === 'number' && Number.isFinite(line.usd) && line.usd > 0) this.o.ledger?.add('player', line.usd, at)
      changed = true
    }
    // Görev 21 EK 2: 'danisma_maliyet' = zaman aşımında yarışı kaybeden çağrının geç gelen (çoğu kez tahmini) maliyeti.
    if ((line.t === 'danisma' || line.t === 'danisma_maliyet') && typeof line.usd === 'number' && line.usd > 0) {
      this.o.ledger?.add('advisor', line.usd, at)
      this.advisorSpend.push({ at: at.getTime(), usd: line.usd })
      changed = true
    }
    if (line.t === 'kimlik_uyusmazligi' && this.env.MCMATE_IDENTITY_TRAP !== '0' && !this.identityTripped) {
      this.identityTripped = true
      changed = true
    }
    return changed
  }

  /** The line to write (privacy / log level), or null to drop it. */
  filter(line: Record<string, unknown>): Record<string, unknown> | null {
    const t = typeof line.t === 'string' ? line.t : ''
    if (this.o.logLevel === 'quiet' && QUIET_DROP.has(t)) return null
    if (this.o.persistTranscripts) return line
    if (this.env.MCMATE_LOG_FILTER_LEGACY !== '1') return privateLogLine(line)
    if (!TEXT_LINES.has(t)) return line
    const out: Record<string, unknown> = { ...line }
    for (const k of TEXT_FIELDS) {
      const v = out[k]
      if (v === undefined) continue
      delete out[k]
      out[`${k}Len`] = typeof v === 'string' ? v.length : JSON.stringify(v ?? null)?.length ?? 0
    }
    return out
  }

  /**
   * Why no new turn may start now (null: free). Order: identity trap, ledger fault, month/day budget (ledger total
   * plus the running turn's pending spend), then play hours.
   */
  block(at: Date = this.now()): PolicyBlock | null {
    const stop = this.o.onLimit === 'stop'
    if (this.identityTripped) return { kind: 'identityMismatch', reason: IDENTITY_MISMATCH_REASON, ms: null, stop }
    const l = this.o.ledger
    if (l && this.budgeted) {
      // Y07: a ledger that cannot be read or written cannot enforce the limit: no paid turn (MCMATE_LEDGER_FAIL_OPEN=1
      // restores the old behaviour inside the ledger). A write problem heals by itself, so it never stops the process.
      const fault = l.fault
      if (fault) return { kind: 'ledgerFault', reason: LEDGER_FAULT_REASON, ms: null, stop: stop && fault !== 'write-failed' }
      const pending = this.pendingUsd
      if (this.o.monthlyUsd !== undefined && l.thisMonth(at) + pending >= this.o.monthlyUsd) return { kind: 'monthlyUsd', reason: 'aylık bütçe', ms: null, stop }
      if (this.o.dailyUsd !== undefined && l.today(at) + pending >= this.o.dailyUsd)
        return { kind: 'dailyUsd', reason: 'günlük bütçe', ms: (1440 - localClock(at, this.o.tz).minute) * 60_000, stop }
    }
    const ph = playHoursState(this.o.playHours, at, this.o.tz)
    if (!ph.open) return { kind: 'playHours', reason: 'oyun saati', ms: ph.msUntilChange, stop: false }
    return null
  }

  /**
   * Y10: the numbers behind a block for the LOCAL log line and /health (never for a chat channel): the configured
   * limit and what is spent, or the ledger's fault code.
   */
  limitDetail(b: Pick<PolicyBlock, 'kind'>, at: Date = this.now()): Record<string, unknown> {
    const l = this.o.ledger
    const usd = (v: number) => Number(v.toFixed(4))
    if (b.kind === 'dailyUsd' && this.o.dailyUsd !== undefined) return { sinirUsd: this.o.dailyUsd, harcananUsd: usd((l?.today(at) ?? 0) + this.pendingUsd) }
    if (b.kind === 'monthlyUsd' && this.o.monthlyUsd !== undefined) return { sinirUsd: this.o.monthlyUsd, harcananUsd: usd((l?.thisMonth(at) ?? 0) + this.pendingUsd) }
    if (b.kind === 'ledgerFault') return { ariza: l?.fault ?? 'unknown' }
    return {}
  }

  /** Advisor veto (Danisman `engel`): text → the consultation is skipped. */
  advisorVeto(at: Date = this.now()): string | null {
    const lim = this.o.advisorUsdPerHour
    if (lim === undefined) return null
    const t = at.getTime()
    this.advisorSpend = this.advisorSpend.filter((x) => t - x.at < HOUR)
    const used = this.advisorSpend.reduce((a, x) => a + x.usd, 0)
    return used >= lim ? `advisor_usd:${used.toFixed(3)}/${lim}` : null
  }
}

/** The parts of Supervisor the policy touches (kept small so tests can pass a fake). */
export interface PolicyHost {
  write(o: Record<string, unknown>): void
  readonly gate: { blockFor(ms: number, reason: string): void }
  readonly danisman?: unknown
  /**
   * Y13: installed by attachRuntimePolicy. The supervisor reports the running turn's not-yet-booked spend (absolute
   * USD per source); the answer is the limit that is hit now (the turn must be cut) or null.
   */
  turIciButce?: ((kaynak: string, usd: number) => PolicyBlockKind | null) | undefined
  /**
   * Y10: installed by attachRuntimePolicy for /health: the active block with its numbers (limit, spent), or null.
   * Local only; the chat channels get the amount-free text.
   */
  politikaDurumu?: (() => Record<string, unknown> | null) | undefined
  /** Round 3: installed by attachRuntimePolicy: is a day/month budget configured? */
  butceAyarli?: (() => boolean) | undefined
}

/** Gate is closed in short slices and re-checked; when the rule clears the gate opens within one slice. */
export const POLICY_SLICE_MS = 60_000

/** Görev 21 EK 2: onLimit=stop'ta sahibe bildirim en çok bu kadar beklenir; sonra bildirim takılsa da kapanılır. */
export const POLICY_NOTIFY_TIMEOUT_MS = 5_000

/** A flapping ledger fault is announced at most this often. */
const FAULT_NOTICE_GAP_MS = 10 * 60_000

/**
 * Görev 21 EK 2: the model-free text sent when a limit is first hit. Release fix 26 (Y10): two audiences.
 *  - 'public' (default): short, no amounts; goes to the shared channel.
 *  - 'owner': with the configured amount / the technical reason; goes to the owner only (private message).
 */
export function budgetLimitNotice(b: Pick<PolicyBlock, 'kind' | 'stop'> & { fault?: string }, o: Pick<PolicyOptions, 'dailyUsd' | 'monthlyUsd'>, audience: 'public' | 'owner' = 'public'): string {
  const sahip = audience === 'owner'
  const kapanis = '; güvenli şekilde oyundan çıkıp kapanıyorum.'
  if (b.kind === 'ledgerFault') {
    // Görev 29 Z01: a held ledger is readable; the owner has to confirm the totals and delete the hold marker.
    const bas = !sahip
      ? 'Harcama kaydımda bir sorun var'
      : b.fault === 'held'
        ? 'Bütçe defteri beklemede (data/spend-ledger.json.hold var): toplamlar doğrulanana kadar ücretli turları durdurdum; toplamları sağlayıcı panosundan doğrulayıp gerekirse defteri düzeltin, sonra .hold dosyasını silin (ayrıntı: mcmate doctor)'
        : 'Bütçe defteri (data/spend-ledger.json) okunamıyor ya da yazılamıyor; harcama sınırı uygulanamadığı için ücretli turları durdurdum (ayrıntı: mcmate doctor)'
    return b.stop ? `${bas}${kapanis}` : `${bas}; sahibim düzeltene kadar yeni tur başlatmıyorum.`
  }
  if (b.kind === 'identityMismatch') {
    const bas = sahip
      ? 'Kimlik uyuşmazlığı: ayarlanan API anahtarı ya da geçit yerine abonelik girişi kullanılıyor görünüyor; ücretli turları durdurdum (ayrıntı: mcmate doctor ve günlükteki kimlik_uyusmazligi satırı)'
      : 'Bir yapılandırma sorunu nedeniyle durdum'
    return b.stop ? `${bas}${kapanis}` : `${bas}; sahibimin bakması gerekiyor.`
  }
  const gunluk = b.kind === 'dailyUsd'
  const tutar = gunluk ? o.dailyUsd : o.monthlyUsd
  const bas = sahip
    ? `${gunluk ? 'Bugünkü' : 'Bu ayın'} harcama sınırı${tutar !== undefined ? ` (${tutar} $)` : ''} doldu (${gunluk ? 'günlük' : 'aylık'} bütçe)`
    : `${gunluk ? 'Bugünkü' : 'Bu ayın'} harcama sınırı doldu`
  if (b.stop) return `${bas}${kapanis}`
  return gunluk ? `${bas}; yeni tur başlatmıyorum, yarın devam ederim.` : `${bas}; sınır değişene ya da ay dönene kadar bekliyorum.`
}

/** Second argument of `notify`: the owner-only text and what happened. */
export interface PolicyNoticeDetail {
  /** Text with amounts / technical detail; must reach the owner only. */
  owner: string
  kind: PolicyBlockKind
  stop: boolean
}

/**
 * Hooks the policy into a running supervisor: wraps write() (spend + filter), adds the advisor veto, and checks the
 * gate after every line that adds spend and every `tickMs`. Returns a detach function (stops the timer).
 */
export function attachRuntimePolicy(
  sup: PolicyHost,
  p: RuntimePolicy,
  o: {
    onStop: (reason: string) => void
    tickMs?: number
    /**
     * Görev 21 EK 2: günlük/aylık sınır İLK dolduğunda (kapı kapanış geçişinde; dilimli yeniden kontrolde değil) sahibe
     * modelsiz bildirim (index.ts). Oyun saati kapısı bildirilmez. Verilmezse eski davranış.
     * Release fix 26 (Y10): `text` is the amount-free public text; `detail.owner` holds the amounts and must only be
     * sent to the owner. Also called for a ledger fault and for the identity trap.
     */
    notify?: (text: string, detail: PolicyNoticeDetail) => void | Promise<void>
    /** stop'ta bildirimin en uzun bekleme süresi (vars. POLICY_NOTIFY_TIMEOUT_MS). */
    notifyTimeoutMs?: number
    /** Flags (default process.env). */
    env?: NodeJS.ProcessEnv
  },
): () => void {
  const env = o.env ?? process.env
  const write = sup.write.bind(sup)
  let last: string | null = null
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined
  const noticed = new Map<string, number>()
  /** Bildirim sözü: hata yutulur, en çok notifyTimeoutMs beklenir (kapanış hiçbir durumda takılmaz). */
  const bildir = (b: PolicyBlock): Promise<void> => {
    const n = o.notify
    if (!n) return Promise.resolve()
    write({ t: 'calisma_siniri_bildirim', neden: b.kind, davranis: b.stop ? 'stop' : 'pause' })
    const owner = budgetLimitNotice(b.kind === 'ledgerFault' ? { ...b, ...(p.o.ledger?.fault ? { fault: p.o.ledger.fault } : {}) } : b, p.o, 'owner')
    const eski = env.MCMATE_BUDGET_NOTICE_LEGACY === '1' && (b.kind === 'dailyUsd' || b.kind === 'monthlyUsd')
    const hata = () => write({ t: 'calisma_siniri_bildirim_hata', neden: b.kind })
    let sz: Promise<void>
    try {
      sz = Promise.resolve(n(eski ? owner : budgetLimitNotice(b, p.o, 'public'), { owner, kind: b.kind, stop: b.stop })).catch(hata)
    } catch {
      hata()
      sz = Promise.resolve()
    }
    let t: ReturnType<typeof setTimeout> | undefined
    const zaman = new Promise<void>((r) => {
      t = setTimeout(r, o.notifyTimeoutMs ?? POLICY_NOTIFY_TIMEOUT_MS)
      t.unref?.()
    })
    return Promise.race([sz, zaman]).finally(() => clearTimeout(t))
  }
  const check = () => {
    const b = p.block()
    const key = b ? b.kind : null
    const yeni = key !== last
    if (yeni) {
      write({ t: 'calisma_siniri', durum: b ? 'kapali' : 'acik', ...(b ? { neden: b.kind, ms: b.ms, davranis: b.stop ? 'stop' : 'pause', ...p.limitDetail(b) } : { onceki: last }) })
      last = key
    }
    if (!b) return
    if (b.stop) {
      if (!stopped) {
        stopped = true
        const neden = `${b.kind} sınırı (budgets.onLimit=stop)`
        // Bildirim yoksa eski davranış (eşzamanlı); varsa önce bildirim (zaman aşımlı), sonra güvenli kapanış.
        if (!o.notify) o.onStop(neden)
        else {
          // Bildirim beklenirken yeni tur başlamasın (kapanışa kadar kapı kapalı).
          sup.gate.blockFor(POLICY_SLICE_MS, b.reason)
          void bildir(b).then(() => o.onStop(neden))
        }
      }
      return
    }
    // One notice per closing transition; play hours are not announced. A flapping ledger fault is rate limited.
    if (yeni && b.kind !== 'playHours') {
      const t = Date.now()
      if (b.kind !== 'ledgerFault' || t - (noticed.get(b.kind) ?? 0) >= FAULT_NOTICE_GAP_MS) {
        noticed.set(b.kind, t)
        void bildir(b)
      }
    }
    sup.gate.blockFor(Math.min(POLICY_SLICE_MS, b.ms ?? POLICY_SLICE_MS), b.reason)
  }
  /** The slice timer also starts late: a rule can trip after start (identity trap without any budget). */
  const ensureTimer = () => {
    if (timer || !p.gating) return
    timer = setInterval(check, o.tickMs ?? 15_000)
    timer.unref?.()
  }
  sup.write = (line: Record<string, unknown>) => {
    const changed = p.observe(line)
    const f = p.filter(line)
    if (f) write(f)
    // Y08: every line that added spend is checked in the same call (not only `sonuc` / `danisma`).
    if (p.gating && (changed || line.t === 'sonuc' || line.t === 'danisma')) {
      check()
      ensureTimer()
    }
  }
  sup.politikaDurumu = () => {
    const b = p.block()
    return b ? { neden: b.kind, davranis: b.stop ? 'stop' : 'pause', ...p.limitDetail(b) } : null
  }
  sup.butceAyarli = () => p.budgeted
  // Y13: mid-turn spend of the running turn. The supervisor cuts the turn when a limit is returned.
  if (env.MCMATE_BUDGET_MIDTURN !== '0') {
    sup.turIciButce = (kaynak, usd) => {
      if (!p.setPending(kaynak, usd)) return null
      const b = p.block()
      if (!b || b.kind === 'playHours') return null
      check()
      return b.kind
    }
  }
  // Advisor: add the USD veto in front of the existing gate check (advisor.ts calls o.engel before every consultation).
  const d = (sup.danisman as { o?: { engel?: () => string | null } } | undefined)?.o
  if (d && p.o.advisorUsdPerHour !== undefined) {
    const old = d.engel
    d.engel = () => p.advisorVeto() ?? old?.() ?? null
  }
  const detach = () => {
    if (timer) clearInterval(timer)
    timer = undefined
  }
  if (!p.gating) return detach
  const kurtarma = p.o.ledger?.recoveredFrom
  if (kurtarma) write({ t: 'ledger_kurtarma', kaynak: 'bak', neden: p.o.ledger?.recoveredReason ?? 'corrupt' })
  check()
  ensureTimer()
  return detach
}
