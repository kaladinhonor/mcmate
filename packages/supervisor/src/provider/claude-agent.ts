// claude-agent adapter (TASARIM §2.3.1): Claude Agent SDK query() behind the ModelProvider contract.
// complete() is the former advisor.ts `sdkCagirici` body, unchanged in behaviour (tool-less fast path +
// research path via advisor-research.ts arastirmaSecenekleri). advisor.ts keeps `sdkCagirici`,
// `danismanSecenekleri`, `sonucKullanimi` as thin re-exports/wrappers so existing tests stay untouched.
// startAgent() (player) is not moved yet: supervisor.ts still owns buildOptions/handle (later step).
import fs from 'node:fs'
import path from 'node:path'
import { query, type CanUseTool, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { BOT_DIR, INSTALL_ROOT } from '../config.js'
import {
  aracKullaniminiSay,
  arastirmaSecenekleri,
  webAramaSayisi,
  type AdresCozucu,
  type ArastirmaCagrisi,
} from '../advisor-research.js'
import type { DanismanAyar, Kullanim } from '../advisor.js'
import { buildChildEnv } from '../env.js'
import { DISALLOWED_TOOLS } from '../permissions.js'
import type { ModelInfo } from './model-info.js'
import { defineProvider } from './registry.js'
import { requireSubscriptionOptIn } from './subscription.js'
import {
  ProviderError,
  type CompleteRequest,
  type CompleteResult,
  type CostSource,
  type ModelProvider,
  type ProviderCapabilities,
  type ProviderConfig,
  type ProviderKind,
  type TurnEnd,
} from './types.js'

// ---------------------------------------------------------------------------------------------
// Options + result parsing (moved from advisor.ts, verbatim)
// ---------------------------------------------------------------------------------------------

/** SDK'nın outputFormat için oturuma eklediği araç (code.claude.com/docs/en/agent-sdk/structured-outputs). */
export const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput'

const danismanAracYok: CanUseTool = async () => ({ behavior: 'deny', message: 'Danışmanın aracı yok.' })
/** Görev 21 EK 2: yapılandırılmış çıktıda yalnız SDK'nın StructuredOutput aracı geçer; başka her şey reddedilir. */
const yalnizYapilandirilmisCikti: CanUseTool = async (ad, girdi) =>
  ad === STRUCTURED_OUTPUT_TOOL ? { behavior: 'allow', updatedInput: girdi } : { behavior: 'deny', message: 'Danışmanın aracı yok.' }

/**
 * Danışman query() seçenekleri: araç yok, MCP yok, ayar dosyası yok, alt ajan yok, tek tur, oturum kaydı yok.
 * Görev 21: `outputFormat` (json_schema) verilirse SDK StructuredOutput aracını ekler; başarılı yolda araç sonucu turu
 * bitirir (ek model çağrısı yok, maxTurns:1 yeter). Şema uyuşmazlığındaki yeniden deneme ek tur ister: maxTurns:1'de
 * error_max_turns ile biter ve complete() modelin son StructuredOutput girdisini yedek metin olarak kullanır.
 * `maxBudgetUsd`: bu tek danışmanın USD tavanı (SDK error_max_budget_usd).
 */
export function danismanSecenekleri(o: {
  model: string
  effort: DanismanAyar['effort']
  sistem: string
  abortController: AbortController
  cwd?: string
  env?: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
  outputFormat?: Options['outputFormat']
  maxBudgetUsd?: number
}): Options {
  return {
    model: o.model,
    effort: o.effort,
    cwd: o.cwd ?? BOT_DIR,
    settingSources: [],
    systemPrompt: o.sistem,
    tools: [],
    allowedTools: [],
    disallowedTools: [...DISALLOWED_TOOLS.filter((t) => t !== 'Agent' && t !== 'Task'), 'Agent', 'Task'],
    mcpServers: {},
    strictMcpConfig: true,
    permissionMode: 'default',
    canUseTool: o.outputFormat ? yalnizYapilandirilmisCikti : danismanAracYok,
    ...(o.outputFormat ? { outputFormat: o.outputFormat } : {}),
    ...(typeof o.maxBudgetUsd === 'number' && o.maxBudgetUsd > 0 ? { maxBudgetUsd: o.maxBudgetUsd } : {}),
    maxTurns: 1,
    persistSession: false,
    env: buildChildEnv(o.env ?? process.env, o.extraEnv ?? {}),
    verbatimPrompts: true,
    settingsDelivery: 'initialize',
    abortController: o.abortController,
    title: 'mcmate advisor',
  }
}

function sayi(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** result mesajından kullanım: modelUsage (tüm çağrılar) varsa o, yoksa usage. */
export function sonucKullanimi(m: any, istenenModel: string): { usage: Kullanim; usd: number | null; model: string } {
  const mu = m?.modelUsage && typeof m.modelUsage === 'object' ? (m.modelUsage as Record<string, any>) : undefined
  const anahtar = mu ? Object.keys(mu) : []
  let usage: Kullanim
  let usd: number | null = typeof m?.total_cost_usd === 'number' && m.total_cost_usd > 0 ? m.total_cost_usd : null
  if (anahtar.length) {
    usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    let toplam = 0
    for (const k of anahtar) {
      const u = mu![k]
      usage.input += sayi(u?.inputTokens)
      usage.output += sayi(u?.outputTokens)
      usage.cacheRead += sayi(u?.cacheReadInputTokens)
      usage.cacheWrite += sayi(u?.cacheCreationInputTokens)
      toplam += sayi(u?.costUSD)
    }
    if (usd === null && toplam > 0) usd = toplam
  } else {
    const u = m?.usage ?? {}
    usage = { input: sayi(u.input_tokens), output: sayi(u.output_tokens), cacheRead: sayi(u.cache_read_input_tokens), cacheWrite: sayi(u.cache_creation_input_tokens) }
  }
  return { usage, usd: usd === null ? null : Number(usd.toFixed(6)), model: anahtar.length ? anahtar.join(',') : istenenModel }
}

// ---------------------------------------------------------------------------------------------
// Görev 21 EK 2: yarıda kalan çağrının tahmini maliyeti (iptal / zaman aşımı: SDK result mesajı gelmez)
// ---------------------------------------------------------------------------------------------

/** $/MTok: girdi, çıktı, önbellek okuma, önbellek yazma (5 dk). */
interface Fiyat { in: number; out: number; cr: number; cw: number; uzunIstem?: { esik: number; kat: number } }
/**
 * Anthropic liste fiyatları (claude-api başvurusu, 2026-11; notlar/acik-kaynak/_taslak/saglayicilar.md ile aynı).
 * Sıra önemli (ilk eşleşen). Yalnız TAHMİN içindir (bütçe koruması): kesin tutar SDK total_cost_usd'dir.
 * Belirsiz yerde pahalı taraf seçildi (Sonnet 5.x önbellek okuma 0,20).
 */
const FIYATLAR: readonly [RegExp, Fiyat][] = [
  [/haiku-4/i, { in: 1, out: 5, cr: 0.1, cw: 1.25 }],
  [/haiku/i, { in: 0.1, out: 0.5, cr: 0.01, cw: 0.125, uzunIstem: { esik: 100_000, kat: 5 } }],
  [/sonnet-4/i, { in: 3, out: 15, cr: 0.3, cw: 3.75 }],
  [/sonnet/i, { in: 2, out: 10, cr: 0.2, cw: 2.5 }],
  [/opus-5-5/i, { in: 4, out: 20, cr: 0.2, cw: 5 }],
  [/opus/i, { in: 5, out: 25, cr: 0.5, cw: 6.25 }],
  [/fable|mythos/i, { in: 10, out: 50, cr: 1, cw: 12.5 }],
]
/** Tanınmayan model: listedeki en pahalı satır (bütçe korumasında az değil çok sayılsın). */
const VARSAYILAN_FIYAT: Fiyat = { in: 10, out: 50, cr: 1, cw: 12.5 }

/** Tek API çağrısının (bir assistant mesajı) kullanımından tahmini USD. Haiku'da 100K üstü istem 5 kat. */
export function tahminiMaliyet(model: string, u: Kullanim): { usd: number; fiyat: 'liste' | 'varsayilan' } {
  const satir = FIYATLAR.find(([re]) => re.test(model))
  const p = satir?.[1] ?? VARSAYILAN_FIYAT
  const istem = u.input + u.cacheRead + u.cacheWrite
  const kat = p.uzunIstem && istem > p.uzunIstem.esik ? p.uzunIstem.kat : 1
  const usd = ((u.input * p.in + u.output * p.out + u.cacheRead * p.cr + u.cacheWrite * p.cw) * kat) / 1e6
  return { usd, fiyat: satir ? 'liste' : 'varsayilan' }
}

/** assistant mesajı → (model, kullanım). Aynı mesajın blokları aynı id ile gelir: son kullanım geçerli. */
function mesajKullanimi(m: any, istenenModel: string): { model: string; usage: Kullanim } | null {
  const u = m?.message?.usage
  if (!u || typeof u !== 'object') return null
  return {
    model: typeof m.message.model === 'string' && m.message.model ? m.message.model : istenenModel,
    usage: { input: sayi(u.input_tokens), output: sayi(u.output_tokens), cacheRead: sayi(u.cache_read_input_tokens), cacheWrite: sayi(u.cache_creation_input_tokens) },
  }
}

/** Kısmi (result'suz) çağrının toplamı; maliyet yoksa undefined. `tahmini: true` her zaman (SDK fiyatı değil). */
export function kismiKullanim(
  mesajlar: Iterable<{ model: string; usage: Kullanim }>,
  istenenModel: string,
): { usage: Kullanim; usd: number; model: string; tahmini: true } | undefined {
  const usage: Kullanim = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const modeller = new Set<string>()
  let usd = 0
  for (const x of mesajlar) {
    usage.input += x.usage.input
    usage.output += x.usage.output
    usage.cacheRead += x.usage.cacheRead
    usage.cacheWrite += x.usage.cacheWrite
    usd += tahminiMaliyet(x.model, x.usage).usd
    modeller.add(x.model)
  }
  if (!(usd > 0)) return undefined
  return { usage, usd: Number(usd.toFixed(6)), model: modeller.size ? [...modeller].join(',') : istenenModel, tahmini: true }
}

/** SDK result subtype → provider error kind (for TurnEnd.error). */
export function hataTuru(sonuc: any): NonNullable<TurnEnd['error']>['kind'] {
  const st = String(sonuc?.subtype ?? '')
  const metin = `${st} ${typeof sonuc?.result === 'string' ? sonuc.result : ''} ${Array.isArray(sonuc?.errors) ? sonuc.errors.join(' ') : ''}`
  if (st === 'error_max_turns') return 'max_turns'
  if (/rate.?limit|usage limit|quota/i.test(metin)) return 'rate_limit'
  if (/authenticat|unauthori[sz]ed|invalid.*api.?key|\b401\b|\b403\b/i.test(metin)) return 'auth'
  if (/billing|credit balance/i.test(metin)) return 'billing'
  return 'other'
}

/**
 * SDK `result` message → TurnEnd. One query() per complete(), so totals are already the delta.
 * costSource: 'provider' (Anthropic total_cost_usd), 'estimated' when a baseUrl gateway is used (the CLI
 * prices tokens with its own table), 'unknown' when no cost is reported.
 */
export function turnEndFromResult(
  sonuc: any,
  istenenModel: string,
  o: { apiCalls: number; startedAt: number; viaGateway?: boolean; now?: number },
): TurnEnd {
  const k = sonucKullanimi(sonuc, istenenModel)
  const costSource: CostSource = k.usd === null ? 'unknown' : o.viaGateway ? 'estimated' : 'provider'
  const end: TurnEnd = {
    usage: k.usage,
    costUsd: k.usd,
    costSource,
    model: k.model,
    apiCalls: o.apiCalls,
    durationMs: typeof sonuc?.duration_ms === 'number' ? sonuc.duration_ms : Math.max(0, (o.now ?? Date.now()) - o.startedAt),
  }
  if (sonuc?.subtype !== 'success' || sonuc?.is_error) end.error = { kind: hataTuru(sonuc), message: `sdk_${sonuc?.subtype ?? 'hata'}` }
  return end
}

// ---------------------------------------------------------------------------------------------
// Cumulative → delta cost (copy of gate.ts MaliyetFarki; gate.ts original stays until supervisor.ts moves)
// ---------------------------------------------------------------------------------------------

/**
 * total_cost_usd is CUMULATIVE within one query() (continues from the stored total on resume). Keeps the
 * last cumulative value and returns the per-turn delta; 0/invalid (crash/startup error) is ignored.
 */
export class CumulativeCost {
  private last = 0
  /** New session (no resume): counter restarts from zero. */
  reset(): void {
    this.last = 0
  }
  delta(cumulative: number | undefined): number {
    if (typeof cumulative !== 'number' || !Number.isFinite(cumulative) || cumulative <= 0) return 0
    const d = cumulative >= this.last ? cumulative - this.last : cumulative // decreased (reset): count from start
    this.last = cumulative
    return d
  }
}

// ---------------------------------------------------------------------------------------------
// Auth → child env (env.ts untouched: keys are added to buildChildEnv output via `extra`)
// ---------------------------------------------------------------------------------------------

export type ClaudeAgentConfig = Pick<ProviderConfig, 'auth' | 'apiKeyEnv' | 'baseUrl'> & { kind?: ProviderKind }

/** Isolated Claude Code config folder of key / gateway logins, relative to the install root. */
export const CLAUDE_CONFIG_SUBDIR = path.join('.runtime', 'claude-config')

/**
 * Release fix 26 (B1 layer 2): CLAUDE_CONFIG_DIR for a Claude child, decided in ONE place.
 *  - Subscription login (no `auth` or `claude-login`, no `baseUrl`, no translation gateway): undefined. The child
 *    must keep reading the profile's own `~/.claude` (an isolated folder there means "Not logged in").
 *  - API key, `baseUrl` or translation gateway: `<install root>/.runtime/claude-config` (created on demand). The
 *    child then cannot see the subscription login of the OS profile at all, so a host marker or a future CLI rule
 *    cannot make it send that login instead of the configured key (to Anthropic or to a third-party base URL).
 * Any `auth` value other than `claude-login` counts as "not the subscription" (fail closed).
 *
 * MCMATE_CLAUDE_CONFIG_DIR (read from `o.env`, default process.env): `home` = old behaviour (never isolate);
 * an absolute path = use that folder instead of the default one.
 * Throws ProviderError when the folder cannot be created (the child is not started with a broken login setup).
 */
export function claudeConfigDirFor(
  cfg: Pick<ProviderConfig, 'auth' | 'baseUrl'> | undefined,
  o: { gateway?: boolean; env?: NodeJS.ProcessEnv; root?: string; create?: boolean } = {},
): string | undefined {
  const flag = (o.env ?? process.env).MCMATE_CLAUDE_CONFIG_DIR?.trim()
  if (flag === 'home') return undefined
  const subscription = !o.gateway && !cfg?.baseUrl && (cfg?.auth ?? 'claude-login') === 'claude-login'
  if (subscription) return undefined
  const dir = flag && path.isAbsolute(flag) ? flag : path.join(o.root ?? INSTALL_ROOT, CLAUDE_CONFIG_SUBDIR)
  if (o.create !== false) {
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (e) {
      throw new ProviderError('other', `cannot create the isolated Claude config folder ${dir}: ${(e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e}`)
    }
  }
  return dir
}

/**
 * Extra child-process env for the configured auth.
 *  - claude-login (default): nothing (env.ts strips keys; subscription profile login) — today's behaviour.
 *  - api-key: ANTHROPIC_API_KEY (from `apiKeyEnv`, default ANTHROPIC_API_KEY) is passed to the child.
 *  - baseUrl: ANTHROPIC_BASE_URL (+ ANTHROPIC_AUTH_TOKEN from `apiKeyEnv` when set, or from ANTHROPIC_API_KEY with explicit api-key auth) for Anthropic-compatible gateways.
 *  - api-key and baseUrl also get CLAUDE_CONFIG_DIR (claudeConfigDirFor): the child never reads the subscription
 *    login of the OS profile in those modes. Subscription mode never gets it.
 * Throws ProviderError('auth') when api-key auth has no key in the environment.
 */
export function authEnv(cfg: ClaudeAgentConfig, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  const keyName = cfg.apiKeyEnv ?? 'ANTHROPIC_API_KEY'
  const key = env[keyName]?.trim()
  if (cfg.baseUrl) {
    out.ANTHROPIC_BASE_URL = cfg.baseUrl
    // Gateway token only from an explicitly configured key (or explicit api-key auth): never forward the
    // default ANTHROPIC_API_KEY to a third-party base URL implicitly.
    if (key && (cfg.apiKeyEnv || cfg.auth === 'api-key')) out.ANTHROPIC_AUTH_TOKEN = key
    else if (cfg.auth === 'api-key') throw new ProviderError('auth', `api key env ${keyName} is empty`)
  } else if (cfg.auth === 'api-key') {
    if (!key) throw new ProviderError('auth', `api key env ${keyName} is empty`)
    out.ANTHROPIC_API_KEY = key
  }
  const configDir = claudeConfigDirFor(cfg, { env })
  if (configDir) out.CLAUDE_CONFIG_DIR = configDir
  return out
}

/**
 * Görev 21 EK 5/6: claude-agent çocuk sürecinin kimlik ortamı için TEK yer (oyuncu buildOptions + danışman/araştırma
 * ClaudeAgentProvider). `extra` (çeviri geçidi, sızıntı testi vb.) korunur, sonra kurala göre düzeltilir:
 *  - ANTHROPIC_API_KEY yalnız `auth: api-key` (geçitsiz) seçiliyse geçer; abonelikte `extra` taşısa bile düşürülür
 *    (miras ortamdaki anahtarı buildChildEnv zaten süzer).
 *  - `promptCache1h` yalnız API anahtarı modunda: ana konuşma CLAUDE_CODE_PROMPT_CACHE_TTL=1h (buildChildEnv'in 5m
 *    sabitini ezer; sdk.d.ts Settings.promptCacheTtl: ortam önceliklidir) + ENABLE_PROMPT_CACHING_1H=1 (ana konuşma
 *    dışı istekler; Settings.subagentPromptCacheTtl). Abonelikte ve geçitte etkisizdir.
 * api-key seçili ve anahtar boşsa ProviderError('auth') (sessizce abonelik girişine düşmesin).
 */
export function claudeChildExtraEnv(
  cfg: ClaudeAgentConfig | undefined,
  extra: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
  o: { promptCache1h?: boolean } = {},
): Record<string, string> {
  const a = authEnv(cfg ?? {}, env)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(extra)) if (k.toUpperCase() !== 'ANTHROPIC_API_KEY' || a.ANTHROPIC_API_KEY) out[k] = v
  Object.assign(out, a)
  if (o.promptCache1h && a.ANTHROPIC_API_KEY) {
    out.CLAUDE_CODE_PROMPT_CACHE_TTL = '1h'
    out.ENABLE_PROMPT_CACHING_1H = '1'
  }
  return out
}

/** Ayarlardaki rol → claude-agent kimlik ayarı (sağlayıcı claude-agent değilse ya da rol yoksa undefined = claude-login). */
export function claudeAgentAuthFor(
  a: { roles?: { [rol: string]: { provider?: string } | undefined }; providers?: Record<string, Partial<ProviderConfig>> },
  rol: 'player' | 'advisor' = 'player',
): ClaudeAgentConfig | undefined {
  const id = a.roles?.[rol]?.provider
  const p = id ? a.providers?.[id] : undefined
  if (!p || p.adapter !== 'claude-agent') return undefined
  return { ...(p.kind ? { kind: p.kind } : {}), ...(p.auth ? { auth: p.auth } : {}), ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}), ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) }
}

/**
 * CLAUDE_CONFIG_DIR the player's Claude child runs with, for code that must look at the same files as the child
 * (session transcripts live in `<dir>/projects`). undefined = the OS profile's `~/.claude`.
 * `extraEnv` is the supervisor's player extra env (player gateway output); it wins because the child gets exactly it.
 */
export function playerClaudeConfigDir(
  a: Parameters<typeof claudeAgentAuthFor>[0],
  extraEnv: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const given = extraEnv.CLAUDE_CONFIG_DIR?.trim()
  if (given) return given
  return claudeConfigDirFor(claudeAgentAuthFor(a, 'player'), { env, create: false })
}

// ---------------------------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------------------------

/** Claude-specific complete() extension: research mode (WebSearch/WebFetch + download MCP). */
export interface ClaudeCompleteRequest extends CompleteRequest {
  research?: ArastirmaCagrisi
}

export interface ClaudeAgentProviderOptions extends ClaudeAgentConfig {
  cwd?: string
  extraEnv?: Record<string, string>
  /** Test injection: fake SDK query(). */
  queryImpl?: typeof query
  /** Research WebFetch/download DNS check (null: off; tests only). */
  cozumle?: AdresCozucu | null
  /** Env source for keys (default process.env). */
  env?: NodeJS.ProcessEnv
  /** Test injection for listModels(). */
  fetchImpl?: typeof fetch
  /** Görev 21 EK 6: session.promptCache1h (yalnız api-key modunda etkili; claudeChildExtraEnv). */
  promptCache1h?: boolean
}

export const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models?limit=1000'

export class ClaudeAgentProvider implements ModelProvider {
  readonly id = 'claude-agent'
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities

  constructor(private readonly o: ClaudeAgentProviderOptions = {}) {
    this.kind = o.kind ?? 'anthropic'
    this.capabilities = {
      webSearch: true,
      promptCache: true,
      streamingInputPriority: true,
      subscriptionQuota: (o.auth ?? 'claude-login') === 'claude-login' && !o.baseUrl,
    }
  }

  private childExtraEnv(): Record<string, string> {
    return claudeChildExtraEnv(this.o, this.o.extraEnv ?? {}, this.o.env ?? process.env, { promptCache1h: this.o.promptCache1h })
  }

  async complete(req: ClaudeCompleteRequest): Promise<CompleteResult> {
    const { system: sistem, prompt: istem, model, signal, research: arastirma } = req
    const effort = req.effort as DanismanAyar['effort']
    const o = this.o
    const extraEnv = this.childExtraEnv()
    const t0 = Date.now()
    const ac = new AbortController()
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', () => ac.abort(), { once: true })
    const options = arastirma
      ? arastirmaSecenekleri({
          model,
          effort,
          sistem,
          abortController: ac,
          cwd: o.cwd,
          extraEnv,
          enCokTur: arastirma.enCokTur,
          araclar: arastirma.araclar,
          isteyen: arastirma.isteyen,
          olcum: arastirma.olcum,
          ...(o.cozumle !== undefined ? { cozumle: o.cozumle } : {}),
          ...(req.maxBudgetUsd ? { maxBudgetUsd: req.maxBudgetUsd } : {}),
        })
      : danismanSecenekleri({
          model,
          effort,
          sistem,
          abortController: ac,
          cwd: o.cwd,
          extraEnv,
          ...(req.jsonSchema ? { outputFormat: { type: 'json_schema', schema: req.jsonSchema as Record<string, unknown> } } : {}),
          ...(req.maxBudgetUsd ? { maxBudgetUsd: req.maxBudgetUsd } : {}),
        })
    const q = (o.queryImpl ?? query)({ prompt: istem, options })
    const parca: string[] = []
    const kimlikler = new Set<string>()
    let kimliksiz = 0
    /** Görev 21 EK 2: mesaj kimliği → son bilinen kullanım (result gelmezse tahmini maliyet için). */
    const kullanimlar = new Map<string, { model: string; usage: Kullanim }>()
    const kismi = () => kismiKullanim(kullanimlar.values(), model)
    /** Hata nesnesine kısmi (tahmini) kullanımı ekler; nesne değilse sarar. Maliyet yoksa dokunmaz. */
    const kismiEkle = (e: unknown): unknown => {
      const k = kismi()
      if (!k) return e
      const h = (e && typeof e === 'object' ? e : new Error(String(e))) as Error & { kullanim?: unknown }
      try {
        h.kullanim = k
      } catch {
        return Object.assign(new Error(String((h as Error).message ?? h)), { kullanim: k })
      }
      return h
    }
    let sonuc: any
    /** Görev 21 EK 2: modelin son StructuredOutput girdisi (doğrulama/tur sınırında düşerse yedek). */
    let sonYapilandirilmis: unknown
    try {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (m.type === 'assistant') {
          for (const b of m.message.content) {
            if (b.type === 'text') parca.push(b.text)
            else if (b.type === 'tool_use' && b.name === STRUCTURED_OUTPUT_TOOL) sonYapilandirilmis = b.input
          }
          if (arastirma?.olcum) aracKullaniminiSay(arastirma.olcum, m)
          const id = (m.message as { id?: unknown }).id
          if (typeof id === 'string') kimlikler.add(id)
          else kimliksiz++
          const mk = mesajKullanimi(m, model)
          if (mk) kullanimlar.set(typeof id === 'string' ? id : `kimliksiz-${kimliksiz}`, mk)
        }
        if (m.type === 'result') sonuc = m
      }
    } catch (e) {
      // Görev 21: tek atışlık query() hata sonucunu (error_max_turns, error_max_budget_usd, ...) verdikten SONRA da
      // fırlatır. Sonuç geldiyse aşağıda işlenir (kullanım/harcama hataya eklenir); gelmediyse hata aynen fırlatılır.
      // Görev 21 EK 2: sonuç yoksa (iptal / zaman aşımı / süreç düştü) assistant usage'ından tahmini maliyet eklenir.
      if (!sonuc) throw kismiEkle(e)
    }
    if (!sonuc) throw kismiEkle(new Error('sonuc_yok'))
    if (arastirma?.olcum) {
      arastirma.olcum.turlar = sayi(sonuc.num_turns)
      arastirma.olcum.webArama = webAramaSayisi(sonuc)
    }
    const k = sonucKullanimi(sonuc, model)
    const end = turnEndFromResult(sonuc, model, { apiCalls: kimlikler.size + kimliksiz, startedAt: t0, viaGateway: !!o.baseUrl })
    // Görev 21 EK 2: yapılandırılmış çıktı. Doğrulanmış nesne varsa metin onun JSON'u. Şema doğrulaması / tek tur
    // sınırı yüzünden düştüyse (error_max_structured_output_retries / error_max_turns) modelin son girdisi yedek metin
    // olur: plan yine planAyristir + planTemizle'den geçer (harcama da sayılır). Diğer hatalar eskisi gibi fırlatılır.
    if (req.jsonSchema && !arastirma) {
      const so = sonuc.structured_output
      if (!sonuc.is_error && so && typeof so === 'object') return { text: JSON.stringify(so), end }
      const yedekHata = sonuc.subtype === 'error_max_structured_output_retries' || sonuc.subtype === 'error_max_turns'
      if (sonYapilandirilmis && typeof sonYapilandirilmis === 'object' && (sonuc.subtype === 'success' || yedekHata)) {
        const { error: _e, ...temiz } = end
        void _e
        return { text: JSON.stringify(sonYapilandirilmis), end: temiz }
      }
    }
    if (sonuc.subtype !== 'success' || sonuc.is_error) {
      const e = new Error(`sdk_${sonuc.subtype ?? 'hata'}`) as Error & { kullanim?: unknown; end?: TurnEnd }
      // Sonuç maliyetsizse (sıfırlanmış hata sonucu) kısmi tahmin kullanılır.
      e.kullanim = k.usd === null ? (kismi() ?? k) : k
      e.end = end
      throw e
    }
    // Araştırmada ara metinler (araç öncesi açıklamalar) olabilir: yedek olarak yalnız son metin.
    const yedek = arastirma ? (parca[parca.length - 1] ?? '') : parca.join('\n')
    const text = typeof sonuc.result === 'string' && sonuc.result.trim() ? sonuc.result : yedek
    return {
      text,
      end,
      ...(arastirma?.olcum ? { webSearches: arastirma.olcum.webArama, toolCounts: { ...arastirma.olcum.araclar } } : {}),
    }
  }

  /**
   * api-key (no gateway): GET Anthropic /v1/models. claude-login / gateway: [] (the catalog takes Anthropic
   * models from enrichment data; the subscription login must not be used for listing — TASARIM §3).
   */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (this.o.auth !== 'api-key' || this.o.baseUrl) return []
    const keyName = this.o.apiKeyEnv ?? 'ANTHROPIC_API_KEY'
    const key = (this.o.env ?? process.env)[keyName]?.trim()
    if (!key) throw new ProviderError('auth', `api key env ${keyName} is empty`)
    const res = await (this.o.fetchImpl ?? fetch)(ANTHROPIC_MODELS_URL, {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal,
    })
    if (res.status === 401 || res.status === 403) throw new ProviderError('auth', `anthropic models: HTTP ${res.status}`)
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'))
      throw new ProviderError('rate_limit', 'anthropic models: HTTP 429', Number.isFinite(ra) && ra > 0 ? Date.now() + ra * 1000 : undefined)
    }
    if (!res.ok) throw new ProviderError('other', `anthropic models: HTTP ${res.status}`)
    return anthropicModelList(await res.json(), this.kind)
  }
}

/** Anthropic `/v1/models` body → ModelInfo[] (invalid rows skipped). */
export function anthropicModelList(body: unknown, provider = 'anthropic', now = new Date()): ModelInfo[] {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return []
  const fetchedAt = now.toISOString()
  const out: ModelInfo[] = []
  for (const r of data as Array<Record<string, unknown>>) {
    if (!r || typeof r.id !== 'string' || !/^[A-Za-z0-9._:@/-]{1,128}$/.test(r.id)) continue
    const m: ModelInfo = { id: r.id, provider, fetchedAt }
    if (typeof r.display_name === 'string') m.displayName = r.display_name
    if (typeof r.created_at === 'string') m.createdAt = r.created_at
    if (typeof r.max_input_tokens === 'number') m.contextWindow = r.max_input_tokens
    out.push(m)
  }
  return out
}

export const claudeAgentProviderPlugin = defineProvider(
  { id: 'claude-agent', stability: 'stable', capabilities: { complete: true, startAgent: false, subscriptionLogin: true } },
  (cfg) => {
    // claude-login (subscription) is opt-in (TASARIM §20.B); the legacy-derived default is grandfathered.
    requireSubscriptionOptIn(cfg)
    return new ClaudeAgentProvider({ kind: cfg.kind, auth: cfg.auth, apiKeyEnv: cfg.apiKeyEnv, baseUrl: cfg.baseUrl, cwd: BOT_DIR })
  },
)
