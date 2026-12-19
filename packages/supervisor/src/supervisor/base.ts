// Süpervizör taban sınıfı: alanlar, kurucu, log yazımı, danışman sayacı, /health (supervisor.ts'ten bölündü).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { type HookCallback, type HookInput, type HookJSONOutput, type Query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { BOT_DIR, LOG_DIR, installSettings, readBotName, userProfileDir } from '../config.js'
import { maskSecrets } from '../env.js'
import { arkadasKumesi, loadKisiler, type Kisi } from '../people.js'
import { permissionsOf, type AccessRole } from '../access.js'
import { BildirimYonlendirici, loadTablo } from '../notifications.js'
import { EventQueue, parseEvent, type BotEvent } from '../event-queue.js'
import { Gate, HourlyStats, MaliyetFarki, ModelKullanimFarki } from '../gate.js'
import { type McpDurum } from '../status.js'
import { MINECRAFT_SERVER, lockShapesLegacy, preToolUseGuard, setPermissionLogger, setRoleCheck, setSikiProfil } from '../permissions.js'
import { callsForLocks, flattenRunSkillCalls, matchesSkill } from '../run-skill-calls.js'
import { StopGate } from '../stop-gate.js'
import { Danisman, danismanAyari, OyuncuTurlari, type Tetik } from '../advisor.js'
import type { ArastirmaAraclari } from '../advisor-research.js'
import { INDIRME_KOKU, Indirici } from '../download.js'
import { semaDosyaOku, semaOzeti } from '../schematic.js'
import { SemaInsa } from '../schematic-build.js'
import { McpBekci, baglantiDosyasi, kaliciDurdurmaOku } from '../mcp-watchdog.js'
import { IstekDefteri } from '../request-ledger.js'
import type { Tempo } from '../provider/pace.js'
import { policyTimeZone } from '../play-hours.js'
import { isHarnessAdapter } from '../provider/harness/index.js'
import { playerClaudeConfigDir } from '../provider/claude-agent.js'
import { devamKarari, oturumKaydiSil, oturumKaydiYaz, sessionContextCheckEnabled, sessionContextDigest, TRANSKRIPT_VARSAYILAN_MB, urlHost, type SessionContextDigest } from '../player-session.js'
import { CevapHedefleri, type HedefCozumu } from './reply-targets.js'
import { type SupervisorConfig, buildSystemPrompt, indirMesaji, maskEmail, type State, EYLEM_ARACLARI, yerelGun } from './setup.js'

type PreToolUseInput = Extract<HookInput, { hook_event_name: 'PreToolUse' }>
type HookCtx = Parameters<HookCallback>[2]

const PLAN_BEKLEME_REDDI =
  "Danışman arkadaşın isteği için plan hazırlıyor ('[danışman planı]' birazdan gelecek); o gelene kadar building.build_house başlatma. Beklerken kısa güvenli iş yap ya da turu bitir."

export abstract class SupervisorBase {
  // Alt sınıflarda (events/turns) tanımlı, burada kullanılan üyeler.
  abstract rolBul(name: string | undefined): AccessRole
  abstract get saatlikInsanModu(): boolean
  abstract pushEvent(e0: BotEvent): { accepted: boolean; merged?: boolean; dropped?: string; yonlendirme?: unknown; modelsizDur?: true }

  readonly queue = new EventQueue(50)
  readonly gate = new Gate()
  readonly stats: HourlyStats
  state: State = 'idle'
  /** Görev 19 B: oyuncu temposu (provider/pace.ts; index.ts verir). Verilmezse hepsi kapalı (Haiku/test davranışı). */
  readonly tempo: Tempo
  /** Görev 19 B: süren turun başlangıcı (ms) ve bu turdaki araç çağrısı sayısı (assistant tool_use blokları). */
  protected turBaslangic = 0
  protected turArac = 0
  /** Yumuşak sınır ipucunun bir sonraki eşiği (araç sayısı) ve sert kesmenin bu turda istenip istenmediği. */
  protected turIpucuEsigi = 0
  protected turKesmeIstendi = false
  /** Görev 19: son kasıtlı kesmenin ('now' yükseltme / tur sınırı) modele verildiği an; kesilen turun hata sonucu sayılmaz. */
  protected sonKasitliKesme = 0
  sessionId: string | undefined
  protected q: Query | undefined
  protected stopping = false
  protected log: fs.WriteStream | undefined
  protected logGun = ''
  protected logKapandi = false
  protected recent: string[] = []
  /** Görev 20 A15(d): danışman/araştırma bağlamına giren olaylar (misafir ve doğrulanmamış insan olayı yok; events.ts). */
  protected guvenilirRecent: string[] = []
  protected lastDupNotice = 0
  protected quotaNotified = false
  protected resumeFailures = 0
  readonly logDir: string
  initInfo: unknown
  protected sonInitHash = ''
  readonly listeners: ((m: SDKMessage) => void)[] = []
  readonly botAdi: string
  readonly router: BildirimYonlendirici
  readonly kisiler: Kisi[]
  protected yerlerTimer: NodeJS.Timeout | undefined
  protected otonomTimer: NodeJS.Timeout | undefined
  /** Son model etkinliği (olay modele verildi ya da tur bitti). */
  lastActivity = Date.now()
  otonomSayac = 0
  protected readonly maliyet = new MaliyetFarki()
  /** Ö6: sonuc.modelUsage tur başı fark (model başına). */
  protected readonly modelKullanim = new ModelKullanimFarki()
  /** Ö6: asistan mesajlarında en son görülen model (model_degisti satırı için). */
  protected sonGorulenModel = ''
  protected sonKotaOkuma = 0
  protected sonAsistanId = ''
  /** Modele en son verilen olay (sonuc satırında korelasyon için, A08-2c). */
  protected aktifOlay: { id: string; kaynak: string; sorgulu: boolean; istekId?: string; insanZamani?: number } | undefined
  /** Görev 20 C14: `say` cevap hedefleri (olay başına; reply-targets.ts). */
  protected readonly cevapHedefleri = new CevapHedefleri()
  /** Görev 20 C30: bu saatte maliyeti bilinmeyen oyuncu turu (cost_source 'unknown'). */
  protected fiyatBilinmiyor = { saat: '', tur: 0 }
  /** Durum ucunun POST /cancel yolu için süreç başına anahtar (A02-9). MCP'ye ortamla verilir. */
  readonly iptalAnahtari = crypto.randomBytes(16).toString('hex')
  protected readonly baslangic = Date.now()
  /** --sure-dk ile verilen kapanış zamanı (ms, index.ts); /health'te kalan süre. */
  sureBitis: number | undefined
  /**
   * Görev 7 B': Sonnet danışmanı. Kendi query()'sini açar; mesajları handle()'dan GEÇMEZ (Haiku API sayacı,
   * MaliyetFarki ve state bozulmaz). Maliyeti ayrı sayaçta (danismaSaat), Haiku saatlik kapısına girmez.
   */
  readonly danisman: Danisman
  /** Görev 22 D: oyuncunun son turlarının özeti (danışman bağlamı; turns.ts/jobs.ts besler). */
  readonly oyuncuTurlari = new OyuncuTurlari()
  /** Görev 8: danışmanın güvenli indiricisi (indirilenler/ altına, https, uzantı/boyut/saatlik sınır, log). */
  readonly indirici: Indirici
  /** Görev 8: Haiku'nun sema_bilgi / sema_insa araçları ve run_skill yerleşim genişletmesi. */
  readonly semaInsa: SemaInsa
  /** Danışma sayacı (yerel saat): /health ve `danisma_saatlik` satırı. Haiku `saatlikUsdSiniri`'na eklenmez. */
  protected danismaSaat = { saat: '', cagri: 0, ok: 0, usd: 0, ms: 0, bilinmeyen: 0 }
  protected sonDanismaMs = 0
  /**
   * C riski 2: doğrulanmış insan isteğiyle (≤10 dk önce) başlatılan arka plan işleri (jobId → isteğin anı).
   * Saatlik sınır dolu (insan modu) iken bu işlerin job_done/failed olayı da insan sayılır. Eski: MCMATE_HUMAN_JOB_RESULT=0.
   */
  protected insanIsleri = new Map<string, number>()
  /** İnsan işi sonucu olarak kuyruğa giren olay → kök insan isteğinin anı (zincir 10 dk ile sınırlı). */
  protected insanOlayZamani = new Map<string, number>()
  protected zaman: { sonOlay: number; sonModeleOlay: number; sonSonuc: number; queryBaslangic: number } = {
    sonOlay: 0,
    sonModeleOlay: 0,
    sonSonuc: 0,
    queryBaslangic: 0,
  }
  /** Görev 13: index.ts bağlar (süreç kapanışı: stop() = güvenli çıkış + MCP kapanışı, sonra exit). Yoksa yalnız stop(). */
  acilCikisKancasi?: (neden: string) => void
  /** Test: son modelsiz dur işleminin (iptal + bildirim) bitişi. */
  sonModelsizDur: Promise<void> | undefined
  /** Ö2: saatlik sınır doldu, insan tavanı dolmadı: yalnız insan isteği (ve tur açmayan bağlam) modele gider. */
  protected saatlikInsanBitis = 0
  protected sonKotaBildirimi = 0
  /**
   * Boşta sürücü (Görev 4): süpervizör yalnız olayla çalışıyordu; istek yokken model hiç çağrılmadığı için
   * bot "kendi hedefine" hiç çalışmıyordu. Boşta, kuyruk boş ve kapı açıkken boslukSn sonra tek dürtü.
   */
  protected otonomKontrol = false
  /** Son durum ucu yoklaması (d=null: cevap yok). /health ve [ses] özeti bunu kullanır. */
  sonMcpDurum: { ts: number; d: McpDurum | null } | undefined
  protected mcpSonCevap = 0
  /** E2 (Görev 7): MCP bekçisi; MCP failed/cevapsız kalırsa reconnectMcpServer (≤3/sa, stopped_* asla). */
  protected readonly mcpBekci = new McpBekci({
    sdkDurum: async () => {
      const q = this.q
      if (!q) return null
      const s = (await q.mcpServerStatus()).find((x) => x.name === MINECRAFT_SERVER)
      return s ? s.status : 'yok'
    },
    yenidenBaglan: async () => {
      if (!this.q) throw new Error('query_yok')
      await this.q.reconnectMcpServer(MINECRAFT_SERVER)
    },
    yaz: (s) => this.write(s),
    kaliciDurdurma: () =>
      this.cfg.mcp && 'profil' in this.cfg.mcp
        ? kaliciDurdurmaOku(baglantiDosyasi(this.cfg.mcp.profil.env, this.cfg.botDir ?? BOT_DIR))
        : null,
  })
  /** E6 (Görev 7): istek defteri (başka arkadaşın işi sürerken yeni isteğe çakışma eki). */
  readonly istekDefteri = new IstekDefteri({ yaz: (s) => this.write(s) })
  protected sonAtlamaNedeni = ''
  /** Model boştayken gözlenen arka plan işi (A02-3): bitince modele kısa olay. */
  protected isTakibi: { activity: string; since: number; modelBosGordu: boolean } | undefined
  protected sonIsOlayi = 0
  /** Yoklamanın modeli en son "İş bitti" ile uyandırdığı an (MCP itmesiyle çift uyandırmayı önler). */
  protected sonIsUyandirma = 0
  /** Son yazılan is_sonuc satırının iş kimliği (itme + yoklama aynı işi iki kez saymasın). */
  protected sonIsSonucId = ''
  /**
   * P9: sonucu modele zaten verilmiş işler (jobId → an): MCP itmesi kuyruğa girdi, araç sonucuna eklendi
   * ya da yoklama uyandırdı. Aynı iş için ikinci uyandırma/olay gitmez (zaman penceresine bağlı değil).
   */
  protected bildirilenIsler = new Map<string, number>()
  /** P9: PostToolUse'ta sonucu beklenen background işler (jobId → teslim). */
  protected isBekleyenler = new Map<string, (metin: string) => void>()
  /**
   * §10-8: otonom_atla yalnız neden değişince yazılıyordu (gerçek sayı yoktu). Nedene göre sayaç; 10 dk'da bir
   * `otonom_atla_ozet` satırı (yalnız sayaç doluysa) ve kapanışta son özet.
   */
  protected atlamaSayaci: Record<string, number> = {}
  protected atlamaOzetZamani = Date.now()
  durtuTuru = false
  durtuEylem = 0
  bosDurtuSerisi = 0
  /**
   * Task 26 C13: stop gate (stop-gate.ts). Closed by a verified "stop" (events.ts), checked first in the PreToolUse
   * hook below, opened when the stopped turn ends or a new request arrives. The gate is always on (Görev 31).
   */
  readonly stopGate = new StopGate()

  /**
   * Görev 8: run_skill {skillId: building.place_blueprint(_resilient), params:{sema, parca}} → o parçanın mutlak
   * placements listesi (Haiku yerleşimleri kopyalamaz). Genişletilmiş girdi yine preToolUseGuard kurallarından geçer.
   * Görev 11: sema inşası sürerken uzaklaştıran beceriler (SemaInsa.alanDenetimi) burada reddedilir.
   * Task 26: the stop gate (C13) runs first, for every tool; the run_skill locks read the input through the shared
   * flattener (B5). A failing check refuses the call (fail closed) instead of surfacing as a hook error.
   */
  readonly semaGenisletKancasi: HookCallback = async (input, toolUseID, ctx) => {
    if (input.hook_event_name !== 'PreToolUse') return preToolUseGuard(input, toolUseID, ctx)
    const red = (m: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: m } })
    try {
      const dur = this.stopGate.refusal(input.tool_name)
      if (dur) {
        this.write({ t: 'izin_red', tool: input.tool_name, msg: dur.slice(0, 200), neden: 'stop_gate' })
        return red(dur)
      }
      const karar =
        input.tool_name !== `mcp__${MINECRAFT_SERVER}__run_skill`
          ? await preToolUseGuard(input, toolUseID, ctx)
          : lockShapesLegacy(process.env)
            ? await this.runSkillHookLegacy(input, toolUseID, ctx, red)
            : await this.runSkillHook(input, toolUseID, ctx, red)
      // An action call that passed: a stop arriving right after re-sends the cancel once (see events.ts stopGateClose).
      if ((karar as { hookSpecificOutput?: { permissionDecision?: string } })?.hookSpecificOutput?.permissionDecision !== 'deny' && SupervisorBase.eylemAraci(input.tool_name))
        this.stopGate.noteActionAllowed()
      return karar
    } catch (e) {
      try {
        this.write({ t: 'izin_red', tool: input.tool_name, msg: String((e as Error)?.message ?? e).slice(0, 200), neden: 'hook_error' })
      } catch { /* the refusal below does not depend on the log */ }
      return red('The permission check failed, so the call was not run. Try again with a plain { skillId, params } call.')
    }
  }

  /** run_skill locks over the flattened input (Task 26 B5): plan part expansion, build area limit, plan wait, then decide(). */
  private async runSkillHook(input: PreToolUseInput, toolUseID: string | undefined, ctx: HookCtx, red: (m: string) => HookJSONOutput): Promise<HookJSONOutput> {
    const g = (input.tool_input ?? {}) as Record<string, unknown>
    const flat = flattenRunSkillCalls(input.tool_input)
    // A shape the MCP server refuses, or one too deep to scan: decide() refuses it (after the item and GUI locks).
    if (flat.tooDeep || flat.rejected) return preToolUseGuard(input, toolUseID, ctx)
    const calls = callsForLocks(flat)
    const disarida = this.semaInsa.planCallOutsideTopLevel(flat)
    if (disarida) {
      this.write({ t: 'izin_red', tool: input.tool_name, msg: disarida.slice(0, 200), neden: 'plan_call_nested' })
      return red(disarida)
    }
    const ust = flat.shape === 'single' && flat.calls[0]?.path === '$' ? flat.calls[0] : undefined
    const r = ust ? this.semaInsa.genislet(ust.skillId, ust.rawParams) : null
    if (r === null) {
      // Görev 11 md. 2: aktif sema inşası sürerken alandan uzaklaştıran beceri reddedilir (MCMATE_BLUEPRINT_AREA=0 kapatır).
      const alan = this.semaInsa.areaCheckCalls(calls)
      if (alan) {
        this.write({ t: 'izin_red', tool: input.tool_name, msg: alan.slice(0, 200) })
        return red(alan)
      }
      // Görev 11 demo 3: plan gelene kadar building.build_house kodla reddedilir (her biçimde: iç içe, çıplak kimlik).
      // Eski: MCMATE_PLAN_WAIT_REQUIRED=0.
      if (process.env.MCMATE_PLAN_WAIT_REQUIRED !== '0' && calls.some((c) => matchesSkill(c, ['building.build_house'])) && this.danisman.arkadasPlaniHazirlaniyor()) {
        this.write({ t: 'izin_red', tool: input.tool_name, msg: PLAN_BEKLEME_REDDI.slice(0, 200), neden: 'plan_bekleniyor' })
        return red(PLAN_BEKLEME_REDDI)
      }
      return preToolUseGuard(input, toolUseID, ctx)
    }
    if (!r.ok) {
      this.write({ t: 'izin_red', tool: input.tool_name, msg: r.mesaj.slice(0, 200) })
      return red(r.mesaj)
    }
    const updatedInput = { ...g, params: r.params }
    const k = await preToolUseGuard({ ...input, tool_input: updatedInput }, toolUseID, ctx)
    if ((k as any)?.hookSpecificOutput?.permissionDecision === 'deny') return k
    return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const, updatedInput } }
  }

  /** MCMATE_LOCKS_LEGACY_SHAPES=1 (diagnosis only): the run_skill hook as it was before Task 26 (top-level call and steps, exact ids). */
  private async runSkillHookLegacy(input: PreToolUseInput, toolUseID: string | undefined, ctx: HookCtx, red: (m: string) => HookJSONOutput): Promise<HookJSONOutput> {
    const g = (input.tool_input ?? {}) as Record<string, unknown>
    const r = this.semaInsa.genislet(g.skillId, g.params)
    if (r === null) {
      const alan = this.semaInsa.alanDenetimi(g.skillId, g.params, g.steps)
      if (alan) {
        this.write({ t: 'izin_red', tool: input.tool_name, msg: alan.slice(0, 200) })
        return red(alan)
      }
      const adimlar = [g.skillId, ...(Array.isArray(g.steps) ? g.steps.map((s: any) => s?.skillId) : [])]
      if (process.env.MCMATE_PLAN_WAIT_REQUIRED !== '0' && adimlar.includes('building.build_house') && this.danisman.arkadasPlaniHazirlaniyor()) {
        this.write({ t: 'izin_red', tool: input.tool_name, msg: PLAN_BEKLEME_REDDI.slice(0, 200), neden: 'plan_bekleniyor' })
        return red(PLAN_BEKLEME_REDDI)
      }
      return preToolUseGuard(input, toolUseID, ctx)
    }
    if (!r.ok) {
      this.write({ t: 'izin_red', tool: input.tool_name, msg: r.mesaj.slice(0, 200) })
      return red(r.mesaj)
    }
    const updatedInput = { ...g, params: r.params }
    const k = await preToolUseGuard({ ...input, tool_input: updatedInput }, toolUseID, ctx)
    if ((k as any)?.hookSpecificOutput?.permissionDecision === 'deny') return k
    return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const, updatedInput } }
  }

  /**
   * Dürtü turunda oyunu değiştiren araç mı (Ö4, Z4). İzin listesi: okuma araçları (query_*, knowledge_*,
   * quick_status, katalog, durum, notes_*) eylem sayılmaz. Görev 5'te 154 dürtünün 6'sı yalnız okuma yaptığı
   * hâlde "eylemli" sayılıyor ve geri çekilmeyi sıfırlıyordu. Eski kara liste: MCMATE_ACTION_LEGACY=1.
   */
  static eylemAraci(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
    const p = `mcp__${MINECRAFT_SERVER}__`
    if (!name.startsWith(p)) return false
    if (env.MCMATE_ACTION_LEGACY === '1') return !/(status|catalog|search|observe|inspect|recall|memory|list|get_|describe|help)/.test(name)
    return EYLEM_ARACLARI.has(name.slice(p.length))
  }
  /** Dürtü mü (Ö5): iç bayrak; eski yol (MCMATE_TURN_SOURCE_LEGACY=1) metin önekine bakar. */
  static durtuMu(e: BotEvent, env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.MCMATE_TURN_SOURCE_LEGACY === '1') return e.source === 'system' && e.text.startsWith('Boştasın')
    return e.durtu === true
  }

  // ---- Görev 21 EK 4: oyuncu oturum kaydı (player-session.ts) ----

  /** The last record write failed (a failing disk is reported once per streak, not on every turn). */
  private oturumKayitHatasi = false
  private oturumKayitUyarildi = false
  /**
   * Release fix 26 (Y14): digest of the context the current session was created or resumed under. undefined: not
   * known (check switched off, context unreadable, or it changed while the session was being created); the record
   * then carries no digest and the next start opens a new session.
   */
  private sessionCtx: SessionContextDigest | undefined
  /** Session id the digest above has been settled for (sessionContextSettle). */
  private sessionCtxFor: string | undefined

  /** Kayıt etkin mi: dosya verildi, transkript saklanıyor, session.resume kapalı değil, oyuncu Claude SDK'sı (harness değil). */
  protected oturumKaydiEtkin(): boolean {
    const a = this.cfg.ayarlar
    if (!this.cfg.oturumDosyasi || a.transkriptSakla === false || a.oturumDevam === false) return false
    const id = a.roles?.player?.provider
    return !isHarnessAdapter(id ? a.providers?.[id]?.adapter : undefined)
  }

  /**
   * Release fix 26 (Y14): the context a player session is bound to, derived from this.cfg and the install settings
   * (player-session.ts SessionContext). Names, hosts and digests only: no key, no token, no session start time, no
   * per-start gateway port. null: it could not be worked out (logged); the caller then does not resume.
   */
  protected sessionContextNow(): SessionContextDigest | null {
    try {
      const a = this.cfg.ayarlar
      const mcp = this.cfg.mcp
      const profil = mcp && 'profil' in mcp ? mcp.profil : undefined
      const id = a.roles?.player?.provider
      const p = id ? a.providers?.[id] : undefined
      const extra = this.cfg.extraEnv ?? {}
      const configDir = playerClaudeConfigDir(a, extra)
      // Same arguments as buildOptions() (setup.ts). Element 0 is the static part, the one the SDK stores with the
      // session (snapshot) and keeps using on resume; the dynamic part (session start time) stays out.
      const statik = buildSystemPrompt(this.cfg.botDir ?? BOT_DIR, new Date(), this.cfg.botAdi ?? readBotName(), a.otonom?.acik ? a.otonom.hedefler : [])[0] ?? ''
      return sessionContextDigest({
        profile: mcp ? (profil ? profil.ad : 'sahte') : 'yok',
        serverHost: profil ? (profil.env.MINECRAFT_HOST ?? '127.0.0.1').trim().toLowerCase() : '',
        serverPort: profil ? (profil.env.MINECRAFT_PORT ?? '25565').trim() : '',
        botName: this.botAdi,
        ownerName: installSettings().settings.owner?.minecraftName ?? '',
        provider: id ?? '',
        adapter: p?.adapter ?? '',
        auth: p?.auth ?? 'claude-login',
        // The provider's own endpoint; else an endpoint handed to the child directly (translation gateway on a
        // loopback port that changes at every start, hence no port).
        baseUrlHost: urlHost(p?.baseUrl) || urlHost(extra.ANTHROPIC_BASE_URL, { port: false }),
        configDir: configDir ? (process.platform === 'win32' ? path.resolve(configDir).toLowerCase() : path.resolve(configDir)) : '',
        promptDigest: crypto.createHash('sha256').update(statik, 'utf8').digest('hex'),
      })
    } catch (e) {
      this.write({ t: 'oturum_baglam_hata', msg: String((e as Error)?.message ?? e).slice(0, 200) })
      return null
    }
  }

  /**
   * A session id this process has not settled yet was created by the query that has just started. Its system prompt
   * was built somewhere between the digest taken before that query (start-up or reset) and now. The digest is kept
   * only when the context is still the same; otherwise the record gets none (new session at the next start).
   */
  private sessionContextSettle(): void {
    if (this.sessionId === this.sessionCtxFor) return
    this.sessionCtxFor = this.sessionId
    if (!this.sessionCtx) return
    const simdi = sessionContextCheckEnabled() ? this.sessionContextNow() : null
    if (simdi?.digest === this.sessionCtx.digest) return
    this.sessionCtx = undefined
    this.write({ t: 'oturum_baglam', durum: 'changed_during_start' })
  }

  /** A record that could not be written or deleted: a log line, and one console warning per process. */
  private oturumKayitSorunu(asama: 'write' | 'delete', msg: string): void {
    this.write({ t: 'oturum_kayit_hata', asama, msg: msg.slice(0, 200) })
    if (this.oturumKayitUyarildi) return
    this.oturumKayitUyarildi = true
    console.warn(`WARNING: the player session record could not be ${asama === 'write' ? 'written' : 'deleted'} (${msg.slice(0, 120)}); the session may not continue after a restart.`)
  }

  /** init (yeni kimlik) ve her result sonrası: kimlik + kümülatif toplamlar atomik yazılır. */
  protected oturumKaydiGuncelle(m?: { total_cost_usd?: unknown; modelUsage?: unknown }): void {
    if (!this.oturumKaydiEtkin() || !this.sessionId) return
    this.sessionContextSettle()
    try {
      const yazildi = oturumKaydiYaz(this.cfg.oturumDosyasi!, {
        sessionId: this.sessionId,
        cwd: this.cfg.botDir ?? BOT_DIR,
        model: this.cfg.ayarlar.model,
        ...(typeof m?.total_cost_usd === 'number' && Number.isFinite(m.total_cost_usd) ? { totalCostUsd: m.total_cost_usd } : {}),
        ...(m?.modelUsage && typeof m.modelUsage === 'object' ? { modelUsage: m.modelUsage as Record<string, unknown> } : {}),
        ...(this.sessionCtx ? { baglam: this.sessionCtx.digest, baglamAlanlari: this.sessionCtx.fields } : {}),
      })
      // A session id of an unexpected shape is not written (it could not be looked up safely later): say so.
      if (!yazildi) throw new Error('invalid-session-id')
      this.oturumKayitHatasi = false
    } catch (e) {
      if (!this.oturumKayitHatasi) this.oturumKayitSorunu('write', String((e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e))
      this.oturumKayitHatasi = true
    }
  }

  /** oturum_sifirla (art arda 3 açılamama) ya da transkript saklanmıyorsa: kayıt silinir. */
  protected oturumKaydiSifirla(): void {
    // The next query creates a new session: take its context now, before buildOptions() builds its prompt.
    this.sessionCtxFor = undefined
    this.sessionCtx = this.oturumKaydiEtkin() && sessionContextCheckEnabled() ? (this.sessionContextNow() ?? undefined) : undefined
    if (!this.cfg.oturumDosyasi) return
    // A record that stays behind would be resumed at the next start: report it instead of failing silently.
    const hata = oturumKaydiSil(this.cfg.oturumDosyasi)
    if (hata) this.oturumKayitSorunu('delete', hata)
  }

  /** run() başında bir kez: kayıtlı oturum uygunsa resume edilir; fark sayaçları kayıtlı kümülatif tabandan başlar. */
  protected oturumDevamHazirla(): void {
    if (!this.cfg.oturumDosyasi) return
    if (!this.oturumKaydiEtkin()) {
      if (this.cfg.ayarlar.transkriptSakla === false) this.oturumKaydiSifirla()
      return
    }
    const mb = this.cfg.ayarlar.devamTranskriptMb ?? TRANSKRIPT_VARSAYILAN_MB
    // Y14: undefined = check switched off (MCMATE_SESSION_CONTEXT_CHECK=0), null = context unknown (no resume).
    const baglam = sessionContextCheckEnabled() ? this.sessionContextNow() : undefined
    this.sessionCtx = baglam ?? undefined
    this.sessionCtxFor = undefined
    let profilDir: string
    let configDir: string | undefined
    try {
      // B1 layer 2: the folder the player's Claude child really uses (isolated for key / gateway logins, the OS
      // profile's own for the subscription), from the same helper that builds the child's environment.
      configDir = playerClaudeConfigDir(this.cfg.ayarlar, this.cfg.extraEnv ?? {})
      profilDir = this.cfg.oturumProfilDir ?? userProfileDir()
    } catch (e) {
      this.write({ t: 'oturum_devam', neden: 'profil_bilinmiyor', msg: String((e as Error)?.message ?? e).slice(0, 200) })
      return
    }
    const k = devamKarari(this.cfg.oturumDosyasi, {
      cwd: this.cfg.botDir ?? BOT_DIR,
      model: this.cfg.ayarlar.model,
      profilDir,
      ...(configDir ? { configDir } : {}),
      enCokBayt: Math.round(mb * 1024 * 1024),
      ...(baglam !== undefined ? { baglam } : {}),
    })
    // A record that exists but cannot be used (unreadable, corrupt, wrong shape): new session, and a line that says why.
    if (k.kayitSorunu) this.write({ t: 'oturum_kayit_hata', asama: 'read', msg: k.kayitSorunu })
    this.write({
      t: 'oturum_devam',
      neden: k.neden,
      ...(k.bayt !== undefined ? { bayt: k.bayt } : {}),
      ...(k.kayit ? { resume: k.kayit.sessionId } : {}),
      ...(k.kayitSorunu ? { kayitSorunu: k.kayitSorunu } : {}),
      ...(k.degisen ? { degisen: k.degisen } : {}),
    })
    if (!k.kayit) return
    this.sessionId = k.kayit.sessionId
    this.sessionCtxFor = k.kayit.sessionId
    this.maliyet.taban(k.kayit.totalCostUsd)
    this.modelKullanim.taban(k.kayit.modelUsage)
  }

  constructor(readonly cfg: SupervisorConfig) {
    this.logDir = cfg.logDir ?? LOG_DIR
    const botDir = cfg.botDir ?? BOT_DIR
    this.botAdi = cfg.botAdi ?? readBotName()
    const { tablo, hata } = loadTablo(botDir)
    this.kisiler = loadKisiler(botDir)
    this.router = new BildirimYonlendirici(tablo, arkadasKumesi(this.kisiler))
    fs.mkdirSync(this.logDir, { recursive: true })
    this.stats = new HourlyStats(this.logDir)
    setPermissionLogger((tool, msg) => this.write({ t: 'izin_red', tool, msg }))
    // Görev 15 EK 2: grant (owner-only) and give locks consult the role table.
    setRoleCheck((user, perm) => permissionsOf(this.rolBul(user), user).has(perm))
    // E3 (Görev 7): GUI/ekonomi kilidi MCP profilinin strict olup olmadığını bilsin (gercek: public_strict).
    setSikiProfil(cfg.mcp && 'profil' in cfg.mcp ? cfg.mcp.profil.env : undefined)
    if (hata) {
      this.write({ t: 'bildirim_tablosu_hata', msg: hata })
      console.error(`UYARI: bot/notifications.json okunamadı, varsayılan tablo: ${hata}`)
    }
    this.tempo = cfg.tempo ?? { kaynak: 'anthropic', acilKesme: false, turAracSiniri: 0, turSureSn: 0 }
    const dAyar = danismanAyari(cfg.ayarlar.danisman)
    const indirmeKoku = cfg.indirmeKoku ?? INDIRME_KOKU
    this.indirici = new Indirici({ kok: indirmeKoku, yaz: (o) => this.write(o) })
    this.semaInsa = new SemaInsa({ kok: indirmeKoku, durum: () => this.sonMcpDurum?.d ?? null, yaz: (o) => this.write(o) })
    const arastirmaAraclari: ArastirmaAraclari = {
      indir: async (g) => indirMesaji(await this.indirici.indir(g)),
      semaOzet: async (dosya) => semaOzeti(await semaDosyaOku(indirmeKoku, dosya), dosya, this.sonMcpDurum?.d?.inventorySummary),
      dosyalar: async () => (await this.indirici.dosyalar()).map((d) => d.dosya),
    }
    this.danisman = new Danisman({
      arastirmaAraclari,
      // Çağırıcı verilmezse kapalı (testler gerçek API çağırmaz); yedek çağırıcı da asla gerçek API'ye gitmez.
      ayar: cfg.danismanCagirici ? dAyar : { ...dAyar, acik: false },
      cagirici:
        cfg.danismanCagirici ??
        (async () => {
          throw new Error('cagirici_yok')
        }),
      yaz: (o) => this.danismanYaz(o),
      ilet: (metin, tetik) => this.danismanPlaniIlet(metin, tetik),
      bildir: (metin, tetik) => this.danismanBildir(metin, tetik),
      // Görev 11: arkadaş onayı plandaki yapı dosyalarının büyük yapı onayını da verir.
      planOnayi: ({ plan, kisi }) => {
        for (const d of plan.dosyalar ?? []) this.semaInsa.onayVer(d, kisi)
      },
      baglam: () => ({ durum: this.sonMcpDurum?.d ?? null, olaylar: this.guvenilirRecent.slice(-8), turlar: this.oyuncuTurlari.son() }),
      engel: () => {
        const g = this.gate.state()
        return g.blocked ? `kapi:${g.reason ?? '?'}` : this.saatlikInsanModu ? 'saatlik_sinir' : null
      },
      hedefler: cfg.ayarlar.otonom?.hedefler ?? [],
    })
    this.write({ t: 'bot_adi', ad: this.botAdi })
  }

  protected simdi(): Date {
    return this.cfg.saat ? this.cfg.saat() : new Date()
  }

  /** jsonl satırı; dosya Europe/Istanbul gününe göre seçilir, gün değişince yeni dosyaya geçilir (A05-11). */
  write(obj: Record<string, unknown>) {
    if (this.logKapandi) return // stop() sonrası geç gelen async işler (ör. notifyVoice) yazmasın
    const d = this.simdi()
    const gun = yerelGun(d)
    if (gun !== this.logGun || !this.log) {
      const eski = this.log
      this.log = fs.createWriteStream(path.join(this.logDir, `supervisor-${gun}.jsonl`), { flags: 'a' })
      this.logGun = gun
      eski?.end()
    }
    // Görev 20 A35(2): e-postaya ek olarak anahtar/token değerleri de maskelenir (env.ts maskSecrets).
    this.log.write(maskSecrets(maskEmail(JSON.stringify({ ts: d.toISOString(), ...obj }))) + '\n')
  }

  /** Yerel saat anahtarı (HourlyStats ile aynı biçim). */
  protected saatAnahtari(d = this.simdi()): string {
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}`
  }

  /** Saat değişince (ya da kapanışta) önceki saatin danışma özetini yaz: `{t:'danisma_saatlik', saat, cagri, ok, usd, ms}`. */
  protected danismaSaatDevret(zorla = false): void {
    const k = this.saatAnahtari()
    const d = this.danismaSaat
    if (d.saat && (zorla || d.saat !== k) && d.cagri > 0)
      this.write({ t: 'danisma_saatlik', saat: d.saat, cagri: d.cagri, ok: d.ok, usd: Number(d.usd.toFixed(4)), ms: d.ms })
    if (d.saat !== k) this.danismaSaat = { saat: k, cagri: 0, ok: 0, usd: 0, ms: 0, bilinmeyen: 0 }
  }

  /** Danışman log satırları: ayrı maliyet sayacı (Haiku stats/kapısına girmez), sonra jsonl. */
  protected danismanYaz(o: Record<string, unknown>): void {
    if (o.t === 'danisma') {
      this.danismaSaatDevret()
      this.stats.recordDanisma(typeof o.usd === 'number' ? o.usd : null)
      const d = this.danismaSaat
      d.cagri++
      if (o.ok === true) d.ok++
      if (typeof o.usd === 'number' && Number.isFinite(o.usd)) d.usd += o.usd
      // Görev 20 A37(1c): maliyeti bilinmeyen çağrı (zaman aşımı / fiyatsız sağlayıcı) 0 sayılmaz, ayrıca sayılır.
      else d.bilinmeyen++
      if (typeof o.ms === 'number') {
        d.ms += o.ms
        this.sonDanismaMs = o.ms
      }
    } else if (o.t === 'danisma_maliyet' && typeof o.usd === 'number' && Number.isFinite(o.usd) && o.usd > 0) {
      // Görev 21 EK 2: zaman aşımına uğrayan çağrının geç gelen (tahmini) maliyeti: aynı saatin sayacına eklenir ve
      // o çağrı artık "maliyeti bilinmeyen" sayılmaz.
      this.danismaSaatDevret()
      const d = this.danismaSaat
      d.usd += o.usd
      if (d.bilinmeyen > 0) d.bilinmeyen--
    }
    this.write(o)
  }

  /**
   * Plan → Haiku: system/next iç olay (Aşama 2 adım 3). formatEvent "(saat …)" üretim anını ekler; tetikten bu yana
   * geçen süre ve "durum değiştiyse uyarla" notu bayat plan riskini (E §3.1) azaltır.
   */
  protected danismanPlaniIlet(metin: string, tetik: Tetik): void {
    const sn = Math.round(this.sonDanismaMs / 1000)
    const now = Date.now()
    const uretim = new Date(now).toLocaleTimeString('tr-TR', { timeZone: policyTimeZone(), hour12: false })
    const text = `${metin} (üretim ${uretim}, tetikten ~${sn} sn sonra; durum değiştiyse uyarlayarak uygula)`
    try {
      this.pushEvent(parseEvent({ source: 'system', priority: 'next', text }, now, { internal: true }))
    } catch (e: any) {
      this.write({ t: 'danisma_iletim_hata', tetik, msg: String(e?.message ?? e).slice(0, 120) })
    }
  }

  /** Görev 19 B3: danışma başarısız/zaman aşımı → oyuncuya kısa bilgi (plan beklemesin). */
  protected danismanBildir(metin: string, tetik: Tetik): void {
    try {
      this.pushEvent(parseEvent({ source: 'system', priority: 'next', text: metin }, Date.now(), { internal: true }))
    } catch (e: any) {
      this.write({ t: 'danisma_iletim_hata', tetik, msg: String(e?.message ?? e).slice(0, 120) })
    }
  }

  /** MCP profili (gerçek MCP süreci + durum ucu) var mı. */
  protected get mcpProfilli(): boolean {
    return !!(this.cfg.mcp && 'profil' in this.cfg.mcp)
  }

  protected get statusPort(): number {
    return this.cfg.mcp && 'profil' in this.cfg.mcp ? Number(this.cfg.mcp.profil.env.STATUS_PORT ?? 47814) : 0
  }

  /**
   * Gerçek sağlık (A05-5). MCP durumu önbellekten (çağrı başına fetch yok). ok:false:
   * durduruluyor; query yok ve kapı açık (açılıştan 60 sn sonra); MCP profili var ve durum ucu 10 dk'dır
   * cevapsız; kuyrukta olay var, kapı açık, model boşta ama 5 dk'dır olay modele verilmedi (takılı).
   */
  /** Release fix 26: policy state for /health; the fields live on the subclass and on the attached runtime policy. */
  private politikaSaglik(): Record<string, unknown> {
    const pd = this as unknown as { politikaDurumu?: () => Record<string, unknown> | null; kimlikUyusmazligi?: boolean }
    let durum: Record<string, unknown> | null = null
    try {
      durum = pd.politikaDurumu?.() ?? null
    } catch (e) {
      durum = { hata: e instanceof Error ? e.message : String(e) }
    }
    return { ...(durum ? { calismaSiniri: durum } : {}), ...(pd.kimlikUyusmazligi ? { kimlikUyusmazligi: true } : {}) }
  }

  health() {
    const now = Date.now()
    const m = this.sonMcpDurum
    const gate = this.gate.state()
    const sn = (t: number) => (t ? Math.round((now - t) / 1000) : null)
    const queryAktif = !!this.q
    const sorunlar: string[] = []
    if (this.stopping) sorunlar.push('durduruluyor')
    if (!queryAktif && !gate.blocked && now - this.baslangic > 60_000) sorunlar.push('query_yok')
    if (this.mcpProfilli && now - (this.mcpSonCevap || this.baslangic) > 10 * 60_000) sorunlar.push('mcp_cevapsiz_10dk')
    if (this.queue.size > 0 && !gate.blocked && !this.saatlikInsanModu && this.state === 'idle' && now - Math.max(this.zaman.sonModeleOlay, this.baslangic) > 5 * 60_000)
      sorunlar.push('kuyruk_takili')
    // MCP kalıcı/geçici durdurma (stopped_*: duplicate_login, real_server_locked, patches_missing, idle, throttled...):
    // kendiliğinden düzelmez, insan gerekir (A05-2, P2a devri).
    const cs = m?.d?.connectionState
    if (this.mcpProfilli && typeof cs === 'string' && cs.startsWith('stopped')) sorunlar.push(`mcp_durdu:${cs}`)
    return {
      ok: sorunlar.length === 0,
      sorunlar,
      state: this.state,
      model: this.cfg.ayarlar.model,
      // A10-6 (P5 devri): başlatıcı HAZIR satırında ve bot adında bunu kullanır.
      profil: this.cfg.mcp ? ('profil' in this.cfg.mcp ? this.cfg.mcp.profil.ad : 'sahte') : 'yok',
      botAdi: this.botAdi,
      ...(this.sureBitis ? { sureBitisSn: Math.max(0, Math.round((this.sureBitis - now) / 1000)) } : {}),
      pid: process.pid,
      // Release fix 26: the running limit (budget, ledger fault) and an identity mismatch are visible in /health.
      ...this.politikaSaglik(),
      uptimeSn: Math.round((now - this.baslangic) / 1000),
      bellekMB: Math.round(process.memoryUsage().rss / 1048576),
      queryAktif,
      queryBaslangicSn: sn(this.zaman.queryBaslangic),
      sonOlaySn: sn(this.zaman.sonOlay),
      sonModeleOlaySn: sn(this.zaman.sonModeleOlay),
      sonSonucSn: sn(this.zaman.sonSonuc),
      queue: this.queue.size,
      gate,
      ...(this.saatlikInsanModu ? { saatlikSinir: 'yalniz_insan' } : {}),
      turnsThisHour: this.stats.currentTurns,
      apiCallsThisHour: this.stats.currentApiCalls,
      usdThisHour: Number(this.stats.currentUsd.toFixed(4)),
      // Görev 20 C30: maliyeti bilinmeyen tur varsa saatlik USD sınırı bu turları sayamaz (durum satırında uyarı).
      ...(this.fiyatBilinmiyorBuSaat() > 0 ? { fiyatBilinmiyor: { turBuSaat: this.fiyatBilinmiyorBuSaat(), uyari: 'fiyat bilinmiyor: USD sınırı bu turları sayamaz' } } : {}),
      // Görev 7 B': danışman ayrı sayaçta (Haiku usdThisHour/apiCallsThisHour'a girmez).
      danisman: { ...this.danisman.ozet(), ...this.danismaBuSaat() },
      // Görev 8: inşa planı durumu ve son 60 dk indirme sayısı.
      sema: this.semaInsa.ozet(),
      indirmeSonSaat: this.indirici.sonSaattekiIndirme(),
      mcp: this.mcpProfilli
        ? m
          ? {
              yasSn: sn(m.ts),
              connected: m.d?.connected ?? null,
              connectionState: m.d?.connectionState ?? (m.d ? null : 'cevap_yok'),
              activity: m.d?.activity ?? null,
            }
          : { yasSn: null, connectionState: 'henuz_yoklanmadi' }
        : null,
    }
  }

  /** Bu saatteki danışma çağrısı, $ ve maliyeti bilinmeyen çağrı (ayrı sayaç). */
  danismaBuSaat(): { cagriBuSaat: number; usdBuSaat: number; bilinmeyenUsdBuSaat: number } {
    const d = this.danismaSaat
    const bu = d.saat === this.saatAnahtari()
    return { cagriBuSaat: bu ? d.cagri : 0, usdBuSaat: bu ? Number(d.usd.toFixed(4)) : 0, bilinmeyenUsdBuSaat: bu ? d.bilinmeyen : 0 }
  }

  /** Görev 20 C30: bu saatte maliyeti bilinmeyen oyuncu turu sayısı. */
  fiyatBilinmiyorBuSaat(): number {
    return this.fiyatBilinmiyor.saat === this.saatAnahtari() ? this.fiyatBilinmiyor.tur : 0
  }

  /**
   * Görev 20 C14: `say` aracının hedefi (istekId + sohbet replyTo). Turda farklı hedefler varsa `to` istenir (hata
   * döner); hedef yoksa varsayılan kanal. Eski (turun tek aktif olayının istekId'si): MCMATE_REPLY_FALLBACK_DISCORD=1.
   */
  sayHedefi(to?: string): HedefCozumu {
    if (process.env.MCMATE_REPLY_FALLBACK_DISCORD === '1') return this.aktifOlay?.istekId ? { istekId: this.aktifOlay.istekId } : {}
    return this.cevapHedefleri.coz(to)
  }
}
