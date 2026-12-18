// Süpervizör tur işleme: SDK hook'ları, mesaj işleme (handle), saatlik sınır ve kota bildirimi (supervisor.ts'ten bölündü).
import { type HookCallback, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { parseEvent, type BotEvent } from '../event-queue.js'
import { kullanimOzeti } from '../gate.js'
import { aracSonucAlanlari } from '../status.js'
import { MINECRAFT_SERVER, lockShapesLegacy, minecraftAracFarki } from '../permissions.js'
import { flattenRunSkillCalls } from '../run-skill-calls.js'
import { type Channel } from '../bot-tools.js'
import { IDENTITY_MISMATCH_REASON, LEDGER_FAULT_REASON, POLICY_GATE_NOTICE, POLICY_SLICE_MS, type PolicyBlockKind } from '../runtime-policy.js'
import { tahminiMaliyet } from '../provider/claude-agent.js'
import { hizliIsPencereMs, DUP_LOGIN, initHash, playerIdentityMode, playerMaxTurns, subscriptionSignature } from './setup.js'
import { SupervisorEvents } from './events.js'
import { SupervisorBase } from './base.js'

/**
 * Task 26 B5 (telemetry): which skill a run_skill input runs and whether it starts a background job, read the way
 * the MCP server unwraps the input (nested params wrapper, batch shapes, aliases). `label` is for the turn summary:
 * the first skill, plus "+N" for a batch. MCMATE_LOCKS_LEGACY_SHAPES=1: the old top-level read.
 */
export function runSkillSummary(input: unknown, env: NodeJS.ProcessEnv = process.env): { skillId: string | undefined; label: string | undefined; background: boolean } {
  if (lockShapesLegacy(env)) {
    const g = (input ?? {}) as { skillId?: unknown; background?: unknown }
    const skillId = typeof g.skillId === 'string' ? g.skillId : undefined
    return { skillId, label: skillId, background: g.background === true }
  }
  let flat: ReturnType<typeof flattenRunSkillCalls>
  try {
    flat = flattenRunSkillCalls(input)
  } catch {
    return { skillId: undefined, label: undefined, background: false }
  }
  const skillId = flat.calls[0]?.skillId
  const label = skillId && flat.calls.length > 1 ? `${skillId} +${flat.calls.length - 1}` : skillId
  return { skillId, label, background: flat.background }
}

/** B1 layer 3: the gate stays closed this long after the identity trap (in practice until the restart). */
const IDENTITY_BLOCK_MS = 24 * 3600_000

export abstract class SupervisorTurns extends SupervisorEvents {
  // Alt sınıfta (jobs) tanımlı, burada kullanılan üyeler.
  abstract hizliIsSonucu(jobId: string, pencereMs: number): Promise<string | null>
  abstract modelGozle(model: string | undefined, kaynak: string): void
  abstract kotaOku(now?: number): Promise<void>

  /**
   * Release fix 26 (Y13): installed by attachRuntimePolicy (runtime-policy.ts). Gets the running turn's spend that
   * is not in the ledger yet (absolute USD per source) and answers with the limit that is hit, or null.
   */
  turIciButce: ((kaynak: string, usd: number) => PolicyBlockKind | null) | undefined
  /** Y10: installed by attachRuntimePolicy: the active policy block with its numbers, for /health (local only). */
  politikaDurumu: (() => Record<string, unknown> | null) | undefined
  /** Y13: estimated USD of the running turn's model calls (from assistant message usage); 0 after the result. */
  protected turTahminiUsd = 0
  /** Y13: the running turn was already cut for a budget (one cut per turn). */
  protected butceKesildi = false
  /** Round 3: installed by attachRuntimePolicy: is a day/month budget configured (for the one-time no-estimate warning)? */
  butceAyarli: (() => boolean) | undefined
  /**
   * Round 3: an estimate that was booked (flushTurnEstimate) while its query was still alive. If that same query
   * still delivers the turn's `result`, the real cost is reduced by this amount so the turn is not paid twice.
   */
  protected tahminYazilan: { q: unknown; usd: number } | undefined
  /** Round 3: the "no mid-turn estimate for this model" line was written (once per process). */
  protected tahminYokUyarildi = false
  /** B1 layer 3: the identity trap fired (once per process). */
  kimlikUyusmazligi = false

  /**
   * Round 3: stop() writes `guvenli_cikis` after the running turn was interrupted and the safe exit ran. A turn that
   * still has no `result` at that point gets its estimate booked here, before the process goes down (the run loop
   * does not close the turn while stopping).
   */
  override write(obj: Record<string, unknown>): void {
    if (obj.t === 'guvenli_cikis') this.flushTurnEstimate('stop')
    super.write(obj)
  }

  hooks(): Options['hooks'] {
    const sessionStart: HookCallback = async (input) => {
      if (input.hook_event_name !== 'SessionStart') return {}
      this.write({ t: 'session_start', source: input.source })
      if (input.source === 'compact' || input.source === 'resume') {
        return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: this.compactSummary() } }
      }
      return {}
    }
    // Görev 19 B2: her araç sonucundan sonra tur sınırları (yumuşak ipucu bağlama eklenir, sert sınır turu keser).
    const postToolUse: HookCallback = async (input, id, o) => {
      const r = (await postToolUseIc(input, id, o)) as { hookSpecificOutput?: { hookEventName: 'PostToolUse'; additionalContext?: string } }
      const ek = input.hook_event_name === 'PostToolUse' ? this.turSiniriKontrol() : undefined
      if (!ek) return r
      const onceki = r.hookSpecificOutput?.additionalContext
      return { ...r, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: onceki ? `${onceki}\n${ek}` : ek } }
    }
    const postToolUseIc: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PostToolUse') return {}
      if (!input.tool_name.startsWith(`mcp__${MINECRAFT_SERVER}__`)) return {}
      let s = ''
      try {
        s = JSON.stringify(input.tool_response) ?? ''
      } catch {}
      // Teşhis: korelasyon kimliği + ayrıştırılmış sonuç alanları (A08-2); ozet kırpılmış ham metin olarak kalır.
      const alan = aracSonucAlanlari(input.tool_response)
      this.write({ t: 'arac_sonuc', id: input.tool_use_id, name: input.tool_name, ...alan, ozet: s.slice(0, 300) })
      this.oyuncuTurlari.aracSonuc(input.tool_use_id, alan) // Görev 22 D: tur özeti
      if (input.tool_name === `mcp__${MINECRAFT_SERVER}__grant_permission`) this.izinBildir(input.tool_input, input.tool_response)
      if (input.tool_name === `mcp__${MINECRAFT_SERVER}__run_skill` && alan.jobId) this.insanIsiKaydet(alan.jobId)
      if (DUP_LOGIN.test(s)) {
        const now = Date.now()
        this.write({ t: 'cift_giris' })
        if (now - this.lastDupNotice > 10 * 60_000) {
          this.lastDupNotice = now
          void this.notifyVoice('Hesaba başka yerden girildi, oyundan çıktım. Yeniden girmiyorum.')
        }
        return {
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext:
              '[sistem] Hesaba başka yerden girildi (paylaşımlı hesap). Yeniden bağlanmaya zorlama, oyun eylemi deneme. Kısa bilgi verildi; olay gelene kadar bekle.',
          },
        }
      }
      // P9 hızlı iş: background işin anlık sonucu araç sonucuyla birlikte gitsin (ayrı uyandırma turu yok).
      const girdi = input.tool_name === `mcp__${MINECRAFT_SERVER}__run_skill` ? runSkillSummary(input.tool_input) : undefined
      if (girdi?.background && alan.jobId) {
        const t0 = Date.now()
        const skillId = girdi.skillId ?? ''
        const metin = await this.hizliIsSonucu(alan.jobId, hizliIsPencereMs(this.cfg, process.env, skillId))
        // Ölçüm (sonraki döngü): eklendi oranı ve aracın kaç ms bekletildiği.
        this.write({ t: 'hizli_is', jobId: alan.jobId, eklendi: !!metin, ms: Date.now() - t0, ...(skillId ? { skill: skillId } : {}) })
        if (metin)
          return {
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: `[süpervizör] Bu arka plan işi araç dönmeden bitti (ayrı "İş bitti" olayı gelmeyecek): ${metin}`,
            },
          }
      }
      return {}
    }
    const postModelSwitch: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PostModelSwitch') return {}
      // Ö6/Z7: model değişimi (ör. yedek modele otomatik geçiş) ve önbelleğin yeniden yazım tahmini.
      this.write({
        t: 'model_degisti',
        kaynak: 'hook',
        from: input.from_model,
        to: input.to_model,
        source: input.source,
        contextTokens: input.context_tokens,
        tahminiUsd: input.estimated_cache_write_usd,
      })
      this.sonGorulenModel = input.to_model
      return {}
    }
    const preCompact: HookCallback = async (input) => {
      if (input.hook_event_name === 'PreCompact') this.write({ t: 'pre_compact', trigger: input.trigger })
      return {}
    }
    return {
      PreToolUse: [{ hooks: [this.semaGenisletKancasi] }],
      PostToolUse: [{ hooks: [postToolUse] }],
      SessionStart: [{ hooks: [sessionStart] }],
      PreCompact: [{ hooks: [preCompact] }],
      PostModelSwitch: [{ hooks: [postModelSwitch] }],
    }
  }

  protected handle(m: SDKMessage) {
    for (const l of this.listeners) l(m)
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          if (m.session_id !== this.sessionId) {
            this.sessionId = m.session_id
            this.oturumKaydiGuncelle()
          }
          this.initInfo = {
            model: m.model,
            tools: m.tools,
            mcp_servers: m.mcp_servers,
            permissionMode: m.permissionMode,
            skills: m.skills,
            plugins: m.plugins,
            slash_commands: m.slash_commands,
            agents: m.agents,
            apiKeySource: m.apiKeySource,
            cwd: m.cwd,
            claude_code_version: m.claude_code_version,
          }
          // init her kullanıcı mesajında tekrar geliyor (Görev 4: log hacminin %43'ü). Yalnız değişince tam yaz.
          const hash = initHash(this.initInfo)
          if (hash === this.sonInitHash) this.write({ t: 'init', hash })
          else {
            this.sonInitHash = hash
            this.write({ t: 'init', hash, ...(this.initInfo as object) })
            // Açık araç listesiyle karşılaştır (A06-5): yeni araç sessizce reddedilmesin, görünür uyarı.
            const fark = minecraftAracFarki(Array.isArray(m.tools) ? m.tools : [])
            const mcBagli = (m.mcp_servers ?? []).some((x) => x.name === MINECRAFT_SERVER && x.status === 'connected')
            if (fark.yeni.length || (mcBagli && fark.eksik.length)) {
              this.write({ t: 'arac_listesi_uyari', yeni: fark.yeni, eksik: mcBagli ? fark.eksik : [] })
              if (fark.yeni.length)
                console.warn(`UYARI: minecraft MCP izin listesinde olmayan araç(lar) sunuyor, reddedilecek: ${fark.yeni.join(', ')} (permissions.ts MINECRAFT_TOOL_NAMES)`)
            }
          }
        } else if (m.subtype === 'api_retry') {
          this.write({ t: 'api_retry', attempt: m.attempt, max: m.max_retries, error: m.error, status: m.error_status })
          if (m.error === 'rate_limit' || m.error === 'billing_error' || m.error === 'authentication_failed') {
            this.gate.blockFor(m.retry_delay_ms + 1000, m.error)
            // Görev 17: harness oyuncuları (OpenCode/Codex) kota/ücretsiz katman reddini yalnız bu yoldan bildirir
            // (rate_limit_event gelmez). Uzun beklemede sahibe bir kez haber ver; yoksa bot saatlerce sessiz kalır.
            if (m.retry_delay_ms >= 60_000 && !this.quotaNotified) {
              this.quotaNotified = true
              this.write({ t: 'kota_bildirim', yol: 'api_retry', error: m.error, ms: m.retry_delay_ms })
              void this.notifyVoice(
                m.error === 'rate_limit'
                  ? `Model sağlayıcısı sınır bildirdi, yaklaşık ${Math.ceil(m.retry_delay_ms / 60000)} dakika bekleyeceğim.`
                  : `Model sağlayıcısına erişemiyorum (${m.error}); ayarların kontrol edilmesi gerekiyor.`,
              )
            }
          }
        } else if (m.subtype === 'compact_boundary') {
          this.write({ t: 'compact' })
        }
        break
      case 'rate_limit_event': {
        const info = m.rate_limit_info
        // Ö6: ham utilization ve surpassedThreshold (varsa).
        this.write({
          t: 'rate_limit',
          status: info.status,
          type: info.rateLimitType,
          resetsAt: info.resetsAt,
          util: info.utilization,
          ...(info.surpassedThreshold !== undefined ? { surpassedThreshold: info.surpassedThreshold } : {}),
          ...(info.isUsingOverage !== undefined ? { overage: info.isUsingOverage } : {}),
        })
        // Release fix 26 (B1 layer 3): a subscription window on a key / gateway player → wrong identity, stop paying.
        if (this.kimlikTuzagi('rate_limit', subscriptionSignature('rate_limit', info))) break
        if (info.status === 'rejected') {
          const ms = this.gate.rateLimited(info.resetsAt, `kota: ${info.rateLimitType ?? '?'}`)
          if (!this.quotaNotified) {
            this.quotaNotified = true
            void this.notifyVoice(`Kotam doldu, yaklaşık ${Math.ceil(ms / 60000)} dakika bekleyeceğim.`)
          }
        } else this.quotaNotified = false
        break
      }
      case 'assistant': {
        this.state = 'busy'
        // API çağrısı sayımı (A02-10): aynı yanıtın blokları aynı message.id ile art arda gelir.
        const mid = (m.message as { id?: string }).id ?? ''
        if (!mid || mid !== this.sonAsistanId) {
          this.sonAsistanId = mid
          this.stats.recordApiCall()
          // Release fix 26 (Y13): day/month budget inside a running turn (estimate; the result books the real cost).
          this.turIciHarcamaGozle(m.message as { model?: string; usage?: unknown })
          // Görev 20 A37(1a): saatlik sınır tur ortasında da denetlenir (eskiden yalnız `result`ta; tek uzun tur sınırı
          // tur bitene kadar aşabiliyordu). Tam tavan dolarsa süren tur kesilir. Eski: MCMATE_HOURLY_MIDTURN=0.
          if (process.env.MCMATE_HOURLY_MIDTURN !== '0') this.saatlikSinirKontrol(true)
        }
        if (m.error) this.write({ t: 'assistant_error', error: m.error })
        this.modelGozle((m.message as { model?: string }).model, 'assistant')
        for (const b of m.message.content) {
          if (b.type === 'text' && b.text.trim()) this.write({ t: 'metin', text: b.text.slice(0, 500) })
          if (b.type === 'tool_use') {
            let girdi = ''
            try {
              girdi = JSON.stringify(b.input ?? {}).slice(0, 300)
            } catch {}
            this.write({ t: 'arac', id: b.id, name: b.name, girdi })
            const beceri = b.name === `mcp__${MINECRAFT_SERVER}__run_skill` ? runSkillSummary(b.input).label : undefined
            this.oyuncuTurlari.arac(b.id, b.name, beceri) // Görev 22 D
            this.turArac++
            if (this.durtuTuru && SupervisorBase.eylemAraci(b.name)) this.durtuEylem++
          }
        }
        break
      }
      case 'result': {
        this.state = 'idle'
        this.stopGateTurnEnded('result') // Task 26 C13: the stopped turn is over
        this.lastActivity = Date.now()
        // Görev 19 B: tur içinde verilmiş ('now' kesme, 'next'/'later') mesajlar SDK'da sonraki turu kendisi açar;
        // modeleVerildi o an meşgul gördüğü için sayaçları sıfırlamaz. Sonraki tur bu andan sayılır.
        this.turSifirla(this.lastActivity)
        this.turTahminiUsd = 0 // Y13: the real cost of this turn is booked below
        this.butceKesildi = false
        this.zaman.sonSonuc = this.lastActivity
        if (this.durtuTuru) {
          // Dürtüye eylemsiz cevap ("bekliyorum") → sonraki dürtü daha geç (tur israfını keser); eylem → sıfırla.
          this.bosDurtuSerisi = this.durtuEylem > 0 ? 0 : this.bosDurtuSerisi + 1
          this.durtuTuru = false
          this.write({ t: 'durtu_sonuc', eylem: this.durtuEylem, bosSeri: this.bosDurtuSerisi })
          this.danisman.durtuSonucu({ eylem: this.durtuEylem, bosSeri: this.bosDurtuSerisi })
        }
        // Görev 19 (K4-3): 'now' kesmesi model isteği sürerken gelirse SDK turu error_during_execution ile bitirir
        // (araç sırasında gelirse success). Kendi kesmemiz hata sayılmaz: kapı geri çekilmez, ardışık hata artmaz.
        const kasitli = m.subtype === 'error_during_execution' && this.sonKasitliKesme > 0 && Date.now() - this.sonKasitliKesme < 10_000
        if (kasitli) this.sonKasitliKesme = 0
        // Release fix 26 (Y13): our own maxTurns ceiling ended the request. Like our own interrupt it is not a failure:
        // the gate does not back off, the error streak does not grow, the session goes on with the next event.
        const turSiniri = m.subtype === 'error_max_turns' ? playerMaxTurns(this.cfg) : undefined
        const isErr = !kasitli && turSiniri === undefined && (m.is_error || m.subtype !== 'success')
        if (!isErr) this.quotaNotified = false // başarılı tur: sonraki kota reddi yine bildirilir (G17)
        const usage = kullanimOzeti(m.usage)
        const cliUsdFark = this.maliyet.fark(m.total_cost_usd)
        // Görev 15: gateway player → cost from the gateway ledger (provider pricing); the CLI prices non-Claude names wrongly.
        const hamUsdFark = this.cfg.playerCost ? this.cfg.playerCost.takeDelta() : cliUsdFark
        // Round 3: the part of this cost that was already booked as an estimate through this same query (stop path).
        const tahminDusulen = this.tahminMahsubu(hamUsdFark)
        const usdFark = hamUsdFark - tahminDusulen
        const modelUsage = this.modelKullanim.fark((m as { modelUsage?: unknown }).modelUsage)
        this.oturumKaydiGuncelle(m)
        this.oyuncuTurlari.bitir(this.lastActivity, isErr || turSiniri !== undefined ? m.subtype : undefined) // Görev 22 D: tur özeti
        this.stats.record({ durationMs: m.duration_ms, apiMs: m.duration_api_ms, error: isErr, usdFark, usage })
        this.write({
          t: 'sonuc',
          subtype: m.subtype,
          is_error: m.is_error,
          ms: m.duration_ms,
          turns: m.num_turns,
          cost: m.total_cost_usd,
          usdFark: Number(usdFark.toFixed(5)),
          ...(this.cfg.playerCost ? { costSource: this.cfg.playerCost.source } : {}),
          ...(tahminDusulen > 0 ? { tahminDusulen: Number(tahminDusulen.toFixed(5)) } : {}),
          usage,
          ...(Object.keys(modelUsage).length ? { modelUsage } : {}),
          ...(this.aktifOlay ? { olayId: this.aktifOlay.id, kaynak: this.aktifOlay.kaynak } : {}),
          ...(kasitli ? { kasitliKesme: true } : {}),
        })
        if (turSiniri !== undefined) this.write({ t: 'tur_siniri', turns: m.num_turns, sinir: turSiniri, ...(this.aktifOlay ? { olayId: this.aktifOlay.id } : {}) })
        // Ö5: tur kapandı; sonraki turun kaynağı yeniden ilk olaydan alınır.
        if (process.env.MCMATE_TURN_SOURCE_LEGACY !== '1') this.aktifOlay = undefined
        this.cevapHedefleri.turKapandi()
        this.fiyatGozle((m as { cost_source?: unknown }).cost_source ?? this.cfg.playerCost?.source)
        if (isErr) {
          const text = 'errors' in m ? m.errors.join(' | ') : 'result' in m ? String(m.result) : ''
          const quota = /rate.?limit|usage limit|quota|kota|limit reached/i.test(text)
          const ms = quota ? this.gate.rateLimited(undefined, 'kota/limit') : this.gate.failure(m.subtype)
          this.write({ t: 'bekleme', ms, sebep: m.subtype, ardisikHata: this.gate.errors })
        } else if (turSiniri === undefined) this.gate.success()
        this.saatlikSinirKontrol()
        void this.kotaOku()
        break
      }
    }
  }

  /**
   * Release fix 26 (Y13): one model call of the running turn → estimated USD (list prices, provider/claude-agent.ts
   * tahminiMaliyet) added to the turn's pending spend, then the day/month budget is asked. Skipped for a gateway
   * player (its cost comes from the gateway ledger and is checked before every upstream call, index.ts) and for model
   * names without a list price that are not Claude models (harness players: no price, no estimate).
   * MCMATE_BUDGET_MIDTURN=0: off (old behaviour: budgets only see finished turns).
   */
  protected turIciHarcamaGozle(msg: { model?: string; usage?: unknown }): void {
    if (process.env.MCMATE_BUDGET_MIDTURN === '0' || this.cfg.playerCost) return
    const model = typeof msg.model === 'string' && msg.model ? msg.model : this.cfg.ayarlar.model
    const u = kullanimOzeti(msg.usage)
    const t = tahminiMaliyet(model, { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheCreation })
    if (t.fiyat === 'varsayilan' && !/^claude/i.test(model)) return this.tahminYokUyar(model)
    if (!(t.usd > 0)) return
    this.turTahminiUsd += t.usd
    this.turIciButceDenetimi('tahmin', this.turTahminiUsd)
  }

  /**
   * Round 3 (K4): a model name without a list price that is not a Claude model gets no mid-turn estimate, so a
   * day/month limit only sees its turns when they end (maxTurns and the hourly call ceiling still bound one turn).
   * With such a limit configured this is said once per process: `{ t: 'butce_tahmin_yok', model }`. No behaviour change.
   */
  protected tahminYokUyar(model: string): void {
    if (this.tahminYokUyarildi) return
    let ayarli = false
    try {
      ayarli = this.butceAyarli?.() === true
    } catch {
      // the warning is best effort
    }
    if (!ayarli) return
    this.tahminYokUyarildi = true
    this.write({ t: 'butce_tahmin_yok', model: String(model).slice(0, 80) })
  }

  /**
   * Round 3 (K4 new issues 1 + 2): the running turn ends WITHOUT a `result` (the query ended or crashed: turKapat;
   * the supervisor stops: the `guvenli_cikis` line). Its cost so far was only an in-memory estimate: nothing reached
   * the ledger (every restart opened new room under the day/month limit) and the policy's pending amount stayed for
   * good (a budget cut without a result kept the gate closed across the day and month change).
   * Now the amount is written as `{ t: 'sonuc_tahmini', usd, tahmini, neden }`; the runtime policy books that line as
   * 'player' spend and drops the pending amount, and the hourly USD counter gets it too.
   *  - Direct SDK player: the summed list-price estimate of the turn's model calls (`tahmini: true`).
   *  - Gateway player: the gateway ledger's un-booked cost (`tahmini: false`); taking it here means a later result
   *    only gets what came after.
   * No double booking: the amount is zeroed here, and when the query is still alive (stop path) it is remembered so
   * that a `result` arriving through that same query books only the part above it (`sonuc.tahminDusulen`).
   * The ledger can end up at max(estimate, real cost) for such a turn, never at their sum.
   * Returns the booked USD. MCMATE_BUDGET_BOOK_ESTIMATE=0: old behaviour (the estimate is dropped, pending stays).
   */
  flushTurnEstimate(neden: string): number {
    if (process.env.MCMATE_BUDGET_BOOK_ESTIMATE === '0') return 0
    const gecit = this.cfg.playerCost
    let ham = 0
    if (gecit) {
      try {
        ham = gecit.takeDelta()
      } catch (e) {
        ham = 0
        // A money path must not lose an amount without a trace.
        this.safeWrite({ t: 'butce_tahmin_hata', neden, msg: String((e as Error)?.message ?? e).slice(0, 200) })
      }
    } else ham = this.turTahminiUsd
    this.turTahminiUsd = 0
    const usd = typeof ham === 'number' && Number.isFinite(ham) && ham > 0 ? Number(ham.toFixed(5)) : 0
    if (!(usd > 0)) {
      // Nothing to book, but no pending amount may outlive the turn (it would keep the gate closed).
      try {
        this.turIciButce?.('tahmin', 0)
        this.turIciButce?.('gecit', 0)
      } catch {
        // the policy's own write failed: the next result or estimate line clears the pending amount
      }
      return 0
    }
    if (!gecit && this.q) this.tahminYazilan = { q: this.q, usd: (this.tahminYazilan?.q === this.q ? this.tahminYazilan.usd : 0) + usd }
    this.stats.recordEstimate(usd)
    this.write({
      t: 'sonuc_tahmini',
      usd,
      tahmini: !gecit,
      neden: String(neden).replace(/\s+/g, '_').slice(0, 40),
      ...(gecit ? { costSource: gecit.source } : {}),
      ...(this.aktifOlay ? { olayId: this.aktifOlay.id } : {}),
    })
    return usd
  }

  /** Round 3: how much of a result's cost was already booked as an estimate through the same, still living query. */
  protected tahminMahsubu(usdFark: number): number {
    const y = this.tahminYazilan
    this.tahminYazilan = undefined
    if (!y || !this.q || y.q !== this.q || this.cfg.playerCost) return 0
    return Math.max(0, Math.min(usdFark, y.usd))
  }

  /**
   * Release fix 26 (Y13): asks the runtime policy whether the running turn's not-yet-booked spend hits a limit; if
   * so the turn is cut (same path as the hourly ceiling). Returns the limit, or null. Without an attached policy:
   * null. Also called by the player gateway's admit check (index.ts) with the gateway's un-booked cost.
   */
  turIciButceDenetimi(kaynak: 'tahmin' | 'gecit', usd: number): PolicyBlockKind | null {
    let neden: PolicyBlockKind | null = null
    try {
      neden = this.turIciButce?.(kaynak, usd) ?? null
    } catch (e: any) {
      // Round 3 (K4 new issue 8): a budget check that throws cannot say "within the limit". Fail closed: the turn is
      // cut, the gate closes for one policy slice (then the check is tried again) and the gateway refuses the call.
      // MCMATE_BUDGET_CHECK_FAIL_OPEN=1: old behaviour (one log line, the turn goes on).
      const msg = String(e?.message ?? e).slice(0, 120)
      if (process.env.MCMATE_BUDGET_CHECK_FAIL_OPEN === '1') {
        this.safeWrite({ t: 'butce_tur_kesme', neden: 'hata', kaynak, msg })
        return null
      }
      // Announced once per turn; the gate slice is renewed on every failed check.
      if (!this.butceKesildi) {
        console.warn(`WARNING: the spend limit check failed (${msg}); paid turns pause until it works again. MCMATE_BUDGET_CHECK_FAIL_OPEN=1 restores the old behaviour.`)
        this.safeWrite({ t: 'butce_denetim_hata', kaynak, msg, kapali: true })
      }
      this.gate.blockFor(POLICY_SLICE_MS, LEDGER_FAULT_REASON)
      neden = 'ledgerFault'
    }
    if (neden) this.butceTurKes(neden, kaynak, usd)
    return neden
  }

  /** A log line on a failure path: a write that throws (it may be what failed) must not undo the fail-closed step. */
  protected safeWrite(obj: Record<string, unknown>): void {
    try {
      this.write(obj)
    } catch {
      // nothing more to do here
    }
  }

  /** Y13: cuts the running turn for a budget (once per turn). The gate is already closed by the policy. */
  protected butceTurKes(neden: string, kaynak: string, usd: number): void {
    if (this.butceKesildi) return
    this.butceKesildi = true
    const kesildi = !!this.q && this.state === 'busy'
    this.safeWrite({ t: 'butce_tur_kesme', neden, kaynak, bekleyenUsd: Number(usd.toFixed(5)), turArac: this.turArac, kesildi })
    if (!kesildi) return
    this.sonKasitliKesme = Date.now()
    try {
      void this.q!.interrupt().catch(() => {})
    } catch {
      // the query is already closing: the result (or query end) closes the turn
    }
  }

  /**
   * Release fix 26 (B1 layer 3, runtime trap): the player is configured for an API key, a base URL or the
   * translation gateway, but an SDK answer carries a subscription signature (see subscriptionSignature). The key was
   * then not what paid for the call. One `kimlik_uyusmazligi` line, gate closed, running turn cut; the runtime
   * policy sees the line and notifies the owner / stops like a budget limit (budgets.onLimit).
   * Never fires for a subscription player. MCMATE_IDENTITY_TRAP=0: off.
   */
  kimlikTuzagi(kaynak: 'kota' | 'rate_limit', imza: string | null): boolean {
    if (!imza || this.kimlikUyusmazligi || process.env.MCMATE_IDENTITY_TRAP === '0') return false
    const kip = playerIdentityMode(this.cfg)
    if (kip === 'subscription') return false
    this.kimlikUyusmazligi = true
    this.gate.blockFor(IDENTITY_BLOCK_MS, IDENTITY_MISMATCH_REASON)
    console.warn(`WARNING: identity mismatch: the player is configured for '${kip}' but the Claude child reports a subscription login (${kaynak}: ${imza}). Paid turns are stopped; check the provider settings and run mcmate doctor. MCMATE_IDENTITY_TRAP=0 turns this check off.`)
    this.write({ t: 'kimlik_uyusmazligi', kaynak, kip, imza })
    if (this.q && this.state === 'busy') {
      this.sonKasitliKesme = Date.now()
      try {
        void this.q.interrupt().catch(() => {})
      } catch {
        // closing query: nothing to cut
      }
    }
    return true
  }

  /**
   * Görev 20 C30: oyuncu turunun maliyet kaynağı (harness `result.cost_source`, geçitte defterin son fark kaynağı)
   * 'unknown' ise saatlik sayaç artar, saatte bir `fiyat_bilinmiyor` satırı yazılır (USD sınırı ayarlıysa
   * `usdSiniriUygulanamaz`: bu turlar saatlik/günlük USD sınırına sayılamaz). /health `fiyatBilinmiyor` gösterir.
   */
  protected fiyatGozle(kaynak: unknown): void {
    if (kaynak !== 'unknown') return
    const k = this.saatAnahtari()
    if (this.fiyatBilinmiyor.saat !== k) this.fiyatBilinmiyor = { saat: k, tur: 0 }
    this.fiyatBilinmiyor.tur++
    if (this.fiyatBilinmiyor.tur > 1) return
    const usdSinir = this.cfg.ayarlar.saatlikUsdSiniri
    this.write({ t: 'fiyat_bilinmiyor', saat: k, ...(typeof usdSinir === 'number' && usdSinir > 0 ? { usdSiniriUygulanamaz: true, usdSinir } : {}) })
  }

  /**
   * Görev 20 A25(2): tur kapanmadan query çöktü/bitti. `result` gelmediği için state 'busy', aktif olay ve dürtü turu
   * asılı kalıyor, dürtü ve iş uyandırması ilk insan olayına kadar duruyordu. Tur kapatılır (sayaçlar sıfırlanır).
   */
  turKapat(neden: string): void {
    const acik = this.state === 'busy' || this.aktifOlay !== undefined || this.durtuTuru
    this.flushTurnEstimate(neden) // round 3: a turn without a result still cost money
    if (this.state !== 'stopped') this.state = 'idle'
    this.stopGateTurnEnded(neden) // Task 26 C13
    this.aktifOlay = undefined
    this.durtuTuru = false
    this.durtuEylem = 0
    this.turTahminiUsd = 0
    this.butceKesildi = false
    this.cevapHedefleri.temizle()
    this.lastActivity = Date.now()
    this.turSifirla(this.lastActivity)
    if (acik) this.write({ t: 'tur_kapat', neden })
    this.oyuncuTurlari.bitir(this.lastActivity, 'kapandı') // Görev 22 D (açık tur yoksa etkisiz)
  }

  /** Task 26 C13: the model turn ended (result / closed after a crash): a stop gate held for that turn opens. */
  protected stopGateTurnEnded(how: string): void {
    const acildi = this.stopGate.turnEnded()
    if (acildi) this.write({ t: 'stop_gate', state: 'open', reason: acildi, how })
  }

  /** Görev 19 B: yeni turun başlangıcı (modeleVerildi boştan meşgule geçerken çağırır). */
  turSifirla(now = Date.now()): void {
    this.turBaslangic = now
    this.turArac = 0
    this.turIpucuEsigi = this.tempo.turAracSiniri
    this.turKesmeIstendi = false
  }

  /**
   * Görev 19 B2 (provider/pace.ts): Anthropic dışı oyuncu bir turda çok uzun araç zinciri kuruyor (K4: 10-56 araç,
   * tur p50 95-249 s). Yumuşak sınır: turAracSiniri araçtan sonra (ve her katında) bağlama "turu kısa bitir" notu.
   * Sert sınır: tur turSureSn'yi aştıysa (≥2 araçtan sonra, turda bir kez) 'now' öncelikli devam olayı kuyruğa girer;
   * SDK süren turu bitirir ve aynı oturumda yeni tur bu olayla başlar (kesme sonucu hata sayılmaz, kapı geri çekilmez).
   * Dönüş: bağlama eklenecek metin ya da undefined. Haiku'da (tempo kapalı) hiçbir şey yapmaz.
   */
  turSiniriKontrol(now = Date.now()): string | undefined {
    const t = this.tempo
    if (this.state !== 'busy' || !this.turBaslangic) return undefined
    const sureSn = (now - this.turBaslangic) / 1000
    if (t.turSureSn > 0 && !this.turKesmeIstendi && this.turArac >= 2 && sureSn >= t.turSureSn) {
      this.turKesmeIstendi = true
      const text = `[süpervizör] Bu tur ${Math.round(sureSn)} sn sürdü (${this.turArac} araç); tur sınırı nedeniyle burada kesildi. Kaldığın yerden devam et: bekleyen arkadaş isteği varsa önce onu cevapla, sonra işini kısa adımlarla sürdür.`
      try {
        const e = parseEvent({ source: 'system', priority: 'next', text }, now, { internal: true })
        e.priority = 'now'
        e.acil = true
        this.queue.push(e)
        this.write({ t: 'tur_kesme', id: e.id, turSn: Math.round(sureSn), turArac: this.turArac, sinirSn: t.turSureSn })
      } catch (err: any) {
        this.write({ t: 'tur_kesme_hata', msg: String(err?.message ?? err).slice(0, 120) })
      }
      return undefined
    }
    if (t.turAracSiniri > 0 && this.turArac >= this.turIpucuEsigi && this.turIpucuEsigi > 0) {
      this.turIpucuEsigi = this.turArac + t.turAracSiniri
      this.write({ t: 'tur_ipucu', turArac: this.turArac, turSn: Math.round(sureSn) })
      return `[süpervizör] Bu turda ${this.turArac} araç çağrısı oldu (${Math.round(sureSn)} sn). Turu kısa tut: şu anki adımı bitir, gerekiyorsa arkadaşa tek cümle durum söyle ve turu bitir; sonraki adımı yeni turda yap (uzun işleri background:true ile başlat).`
    }
    return undefined
  }

  /**
   * Saatlik sınır (A02-10): model API çağrısı sayısı (eskiden SDK result sayılıyordu, hiç tetiklenmedi) ve
   * isteğe bağlı saatlik $ farkı. Alan eksikse sınır kapanmaz (400 varsayılan; şema da eksik alanı reddeder).
   */
  protected saatlikSinirKontrol(turOrtasi = false) {
    const a = this.cfg.ayarlar
    const poz = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
    const sinir = poz(a.saatlikTurSiniri) ?? 400
    const usdSinir = poz(a.saatlikUsdSiniri)
    const cagri = this.stats.currentApiCalls
    // Release fix 26 (Y13): the hourly USD limit also sees the running turn's estimate (0 after the result).
    const usd = this.stats.currentUsd + this.turTahminiUsd
    const neden = cagri >= sinir ? 'api_cagri' : usdSinir !== undefined && usd >= usdSinir ? 'usd' : null
    if (!neden) return
    const d = new Date()
    const ms = (60 - d.getMinutes()) * 60_000 - d.getSeconds() * 1000
    const kapiDolu = () => this.gate.state().reason === 'saatlik sınır' && this.gate.state().blocked
    const tamKapat = (n: string, ek: Record<string, unknown> = {}) => {
      if (kapiDolu()) return
      this.gate.blockFor(ms, 'saatlik sınır')
      this.write({ t: 'saatlik_sinir', ms, neden: n, apiCagri: cagri, usd: Number(usd.toFixed(4)), ...ek, ...(turOrtasi ? { turOrtasi: true } : {}) })
      // A37(1a): tur ortasında tam tavan → süren tur kesilir (kapı kapalı olduğu için 'now' olayı da modele gidemez).
      if (turOrtasi && this.q) {
        this.sonKasitliKesme = Date.now()
        try {
          void this.q.interrupt().catch(() => {})
        } catch {}
      }
    }
    // Eski davranış: sınır dolunca kapı tüm olaylara saat sonuna kadar kapanır.
    if (process.env.MCMATE_HOURLY_HUMAN === '0') return tamKapat(neden)
    // Ö2: insan tavanı (toplam). Dolarsa kapı herkese kapanır; insan isteğine modelsiz "kotam doldu" (10 dk'da bir).
    const insanSinir = Math.max(sinir, poz(a.saatlikInsanCagriSiniri) ?? Math.round(sinir * 1.5))
    const insanUsd = usdSinir !== undefined ? Math.max(usdSinir, poz(a.saatlikInsanUsdSiniri) ?? usdSinir * 1.5) : undefined
    const tamNeden = cagri >= insanSinir ? 'insan_api_cagri' : insanUsd !== undefined && usd >= insanUsd ? 'insan_usd' : null
    if (tamNeden) return tamKapat(tamNeden, { mod: 'tam', insanSinir, insanUsd })
    if (this.saatlikInsanModu) return
    this.saatlikInsanBitis = Date.now() + ms
    this.write({ t: 'saatlik_sinir', ms, neden, mod: 'insan', apiCagri: cagri, usd: Number(usd.toFixed(4)), insanSinir, insanUsd })
  }

  get saatlikInsanModu(): boolean {
    return this.saatlikInsanBitis > Date.now()
  }

  /** eventStream filtresi (Ö2). undefined: tüm olaylar. Dürtü ve iş/oyun olayları sınırda bekler. */
  modeleFiltre(): ((e: BotEvent) => boolean) | undefined {
    return this.saatlikInsanModu ? (e) => e.insan === true || !e.shouldQuery : undefined
  }

  /**
   * Ö2: insan tavanı da doluysa (kapı 'saatlik sınır' ile kapalı) modelsiz kısa bildirim, 10 dk'da en çok bir.
   * Olay kuyrukta kalır (saat başında cevaplanır).
   */
  protected kotaDoluysaBildir(e: BotEvent): void {
    const g = this.gate.state()
    // Görev 20: oyun saati / günlük-aylık bütçe kapısında da (runtime-policy.ts) modelsiz kısa cevap; olay kuyrukta kalır.
    const politika = g.blocked ? POLICY_GATE_NOTICE[g.reason] : undefined
    if (!g.blocked || (g.reason !== 'saatlik sınır' && !politika)) return
    const now = Date.now()
    if (now - this.sonKotaBildirimi < 10 * 60_000) return
    this.sonKotaBildirimi = now
    if (politika) {
      const kanal: Channel = e.source === 'discord_voice' ? 'voice' : 'text'
      this.write({ t: 'calisma_siniri_bildirimi', id: e.id, kanal, neden: g.reason })
      void this.notifyVoice(politika, kanal, e.istekId, e.replyTo)
      return
    }
    const dk = Math.max(1, Math.ceil(g.remainingMs / 60_000))
    const kanal: Channel = e.source === 'discord_voice' ? 'voice' : 'text'
    this.write({ t: 'kota_doldu_bildirimi', id: e.id, kanal, dk })
    // Görev 20 A37(2c): uyarı soran kanala gider (istekId + sohbet hedefi; eskiden varsayılan Discord yazısına düşüyordu).
    void this.notifyVoice(`Şu an saatlik kotam doldu, yaklaşık ${dk} dakika sonra cevap verebilirim.`, kanal, e.istekId, e.replyTo)
  }
}
