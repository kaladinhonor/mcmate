// Süpervizör yardımcıları: sistem istemi, MCP ortamı/sunucuları, SDK seçenekleri, sabitler (supervisor.ts'ten bölündü).
import crypto from 'node:crypto'
import fs from 'node:fs'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY, type McpServerConfig, type Options } from '@anthropic-ai/claude-agent-sdk'
import { BILINMIYOR, BOT_DIR, GERCEK_IZIN_FILE, INSTALL_ROOT, PACKAGED, botDosyasi, forbiddenAccounts, installSettings, ownerName, readBotName, type Ayarlar, type ProfilSecimi } from '../config.js'
import { mergeProtectedCenters, settingsMcpEnv } from '../settings/runtime.js'
import { loadKisiler } from '../people.js'
import { buildChildEnv, modelKeyBlanks } from '../env.js'
import { EMAIL_PATTERN } from '../secret-patterns.js'
import { RENAMED_ENV } from '../env-compat.js'
import { BUILTIN_TOOLS, DISALLOWED_TOOLS, MINECRAFT_SERVER, BOT_SERVER, allowedToolList, canUseTool, insaatciAcik, type MINECRAFT_TOOL_NAMES } from '../permissions.js'
import { DISCORD_SERVER, discordMcpAcik, discordMcpServer } from '../discord-mcp.js'
import { istemDoldur, type Cagirici } from '../advisor.js'
import { type IndirSonucu } from '../download.js'
import { claudeAgentAuthFor, claudeChildExtraEnv, playerClaudeConfigDir } from '../provider/claude-agent.js'
import type { Tempo } from '../provider/pace.js'
import { grantLimits } from '../access.js'
import { textChannelPromptNote } from '../bot-tools.js'
import { policyTimeZone } from '../play-hours.js'

export interface SupervisorConfig {
  ayarlar: Ayarlar
  /** null: MCP'siz çalış (test). */
  mcp: { profil: ProfilSecimi } | { sahte: { command: string; args: string[] } } | null
  logDir?: string
  botDir?: string
  /** Oturum sonunda beyin.py sync çalıştır. */
  syncOnExit?: boolean
  /** Sızıntı testi: claude sürecine ek ortam (örn. ANTHROPIC_BASE_URL yerel yakalayıcı). */
  extraEnv?: Record<string, string>
  /** Görev 15: translation-gateway player cost (provider/player-gateway.ts); replaces the CLI's total_cost_usd delta. */
  playerCost?: { takeDelta(): number; readonly source: string }
  /** Test override of the player's maxTurns (wins over session.maxTurnsPerQuery; see playerMaxTurns). */
  maxTurnsPerQuery?: number
  /**
   * Test (Görev 20 W9): oyuncu sorgusu yerine sahte akış (gerçek SDK/CLI süreci açılmaz). Verilmezse playerQuery.
   */
  oyuncuSorgusu?: (p: { prompt: AsyncIterable<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>; options: Options }) => import('@anthropic-ai/claude-agent-sdk').Query
  /** Botun oyun adı; verilmezse gizli/oyun-adi.txt okunur ('bilinmiyor' olabilir). */
  botAdi?: string
  /** yerler.md dışa aktarım aralığı (ms). 0: kapalı. Varsayılan 1 saat. */
  yerlerAraligiMs?: number
  /** Test: log gün değişimi için saat. */
  saat?: () => Date
  /**
   * P9: background run_skill'in araç sonucu modele verilmeden önce işin anlık bitmesini bekleme süresi (ms).
   * Verilmezse MCMATE_QUICK_JOB_MS, o da yoksa 3000. 0: kapalı (eski davranış).
   */
  hizliIsPencereMs?: number
  /** Ö10: /event anahtarı; MCP'ye MCMATE_EVENT_KEY ortamıyla verilir (event-push başlığa koyar). */
  olayAnahtari?: string
  /** §10-8: MCP log satırlarına süreç/oturum etiketi (MCMATE_SESSION_LABEL); verilmezse sup-<pid>. */
  oturumEtiketi?: string
  /**
   * Görev 7 B': Sonnet danışman çağırıcısı. Verilmezse danışman KAPALI davranır (testler gerçek API çağırmaz;
   * `danisma_atla neden:kapali`). Yalnız index.ts gerçek çalışmada sdkCagirici() verir. MCMATE_ADVISOR=0: kapalı (A kolu).
   */
  danismanCagirici?: Cagirici
  /** Görev 19 B: oyuncu temposu (provider/pace.ts oyuncuTemposu). Verilmezse acil kesme ve tur sınırları kapalı. */
  tempo?: Tempo
  /** Görev 8: the advisor's download folder (tests: a temp folder). Default: <install root>/indirilenler. */
  indirmeKoku?: string
  /**
   * Görev 21 EK 4: oyuncu oturum kaydı (player-session.ts). Verilmezse kapalı (testler .runtime'a yazmaz); index.ts
   * <kurulum>/.runtime/player-session.json verir. Yalnız Claude SDK oyuncusunda (harness değil) ve transkript saklanırken.
   */
  oturumDosyasi?: string
  /** Test: transkriptin arandığı profil klasörü (varsayılan userProfileDir(), çocuk sürecin HOME'u). */
  oturumProfilDir?: string
}

/** Görev 8: danışma başlatan insan isteğine eklenen not (Haiku planı beklesin, işi ikinci kez başlatmasın). */
export function danismaBeklemeEki(arastirma: boolean): string {
  return arastirma
    ? "[danışman bu isteği araştırıyor (web/plan dosyası); plan ~1 dk içinde '[danışman planı]' olarak gelecek. Bu istek için kendin inşa/plan başlatma, ask_advisor çağırma; arkadaşa kısaca 'bakıyorum' de, plan gelene kadar yalnız kısa güvenli iş yap]"
    : "[danışman bu istek için plan hazırlıyor; birkaç saniye içinde '[danışman planı]' gelecek. ask_advisor çağırma; büyük işi plan gelince başlat]"
}

/** Görev 8: Indirici sonucu → danışman araç metni (zip'te okunacak dosya adları da). */
export function indirMesaji(r: IndirSonucu): { ok: boolean; mesaj: string; dosya?: string } {
  if (!r.ok) return { ok: false, mesaj: `İndirilmedi (${r.hata}): ${r.mesaj}` }
  const kb = Math.max(1, Math.round(r.boyut / 1024))
  let mesaj = `İndirildi: ${r.dosya} (${kb} KB, sha256 ${r.sha256.slice(0, 12)}…).`
  if (r.zip) {
    const ad = r.zip.cikarilan.map((c) => c.ad)
    mesaj += ` Zip açıldı (${ad.length} dosya${r.zip.atlanan.length ? `, ${r.zip.atlanan.length} atlandı` : ''}): ${ad.slice(0, 20).join(', ')}${ad.length > 20 ? ' …' : ''}`
  }
  return { ok: true, mesaj, dosya: r.dosya }
}

/**
 * Ö7: [ses] olayına eklenen canlı durum özetinin en çok yaşı. Durum ucu 5 sn'de bir yoklanıyor; 15 sn eşiği
 * yoklama aksadığında (MCP meşgul) eki düşürüyordu. 30 sn (koordinatsız özet). MCMATE_STATUS_EXTRA_SEC ile değişir (15 eski).
 */
export function durumEkiTazelikMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.MCMATE_STATUS_EXTRA_SEC)
  return env.MCMATE_STATUS_EXTRA_SEC && Number.isFinite(v) && v > 0 ? Math.min(300, v) * 1000 : 30_000
}

/** P9: hızlı iş penceresi (ms). Döngü 1'de background işlerin %66'sı ≤3 sn'de bitti. */
export function hizliIsPencereMs(
  cfg: Pick<SupervisorConfig, 'hizliIsPencereMs'>,
  env: NodeJS.ProcessEnv = process.env,
  skillId?: string,
): number {
  if (typeof cfg.hizliIsPencereMs === 'number') return Math.max(0, Math.min(10_000, cfg.hizliIsPencereMs))
  const v = Number(env.MCMATE_QUICK_JOB_MS)
  if (env.MCMATE_QUICK_JOB_MS !== undefined && env.MCMATE_QUICK_JOB_MS !== '' && Number.isFinite(v)) return Math.max(0, Math.min(10_000, v))
  // Ö12: beceri türüne göre pencere (MCMATE_QUICK_JOB_MS verilmediyse). Anlık türler 3 sn, diğerleri 1 sn.
  if (skillId === undefined) return 3000
  if (ANLIK_BECERILER.has(skillId)) return 3000
  const d = Number(env.MCMATE_QUICK_JOB_OTHER_MS)
  return env.MCMATE_QUICK_JOB_OTHER_MS && Number.isFinite(d) ? Math.max(0, Math.min(10_000, d)) : 1000
}

/**
 * Ö12 (Z11): genelde birkaç sn içinde biten beceri türleri. D2-D5 (79 aday iş): 3 sn pencere 10 işi ekledi ama
 * 69 işte toplam 207 sn boşa bekledi. Anlık türlerde 5 işin 4'ü ≤3 sn; diğer 74 işin yalnız 6'sı ≤3 sn, 3'ü ≤1 sn.
 * Karar: anlık türler 3000 ms, diğerleri 1000 ms (tahmini bekleme 219 → ~79 sn, eklenen 10 → 7).
 * Eski (tek pencere): MCMATE_QUICK_JOB_MS=3000.
 */
export const ANLIK_BECERILER: ReadonlySet<string> = new Set([
  'crafting.craft',
  'processing.smelt',
  'resource.hunt_food',
  'survival.eat',
  'navigation.hand_stair_up',
  'navigation.follow_player',
  'utility.fish',
])

/** Log ve test çıktılarında e-posta kalıbı maskelenir (Claude Code bağlama hesap e-postası ekliyor). */
export const EMAIL_GLOBAL = new RegExp(EMAIL_PATTERN.source, 'g')
export function maskEmail(s: string): string {
  return s.replace(EMAIL_GLOBAL, '<e-posta-gizlendi>')
}

export const DUP_LOGIN = /stopped_duplicate_login|duplicate_login|logged in from another location|başka (bir )?yerden giriş/i

export function readBotInstructions(botDir = BOT_DIR): string {
  return fs.readFileSync(botDosyasi('CLAUDE.md', botDir), 'utf8').replace(/^\uFEFF/, '')
}

/** {{BOT_ADI}} yer tutucusu botun oyun adıyla doldurulur; ad bilinmiyorsa açıkça "bilinmiyor" yazılır. */
export function fillBotName(text: string, botAdi: string): string {
  const ad = botAdi && botAdi !== BILINMIYOR ? botAdi : 'bilinmiyor (henüz öğrenilmedi; quick_status içindeki kullanıcı adına bak)'
  return text.replace(/\{\{BOT_ADI\}\}/g, ad)
}

/**
 * hedefler: ayarlar.otonom.hedefler. Dürtü metninden çıkarıldı (A02-1: 600 karakter sınırında kesiliyordu);
 * sistem isteminin statik kısmına (önbellek sınırının önüne) bir kez konur.
 */
export function buildSystemPrompt(botDir = BOT_DIR, now = new Date(), botAdi = readBotName(), hedefler: string[] = [], kanalNotu = ''): string[] {
  const dyn = `Oturum başlangıcı: ${now.toLocaleString('tr-TR', { timeZone: policyTimeZone() })}`
  let statik = fillBotName(readBotInstructions(botDir), botAdi)
  // Görev 37 B2: Discord'suz kurulumda kanal notu (bot-tools.ts textChannelPromptNote; Discord açıkken boş, istem aynen)
  if (kanalNotu) statik += `\n\n${kanalNotu}\n`
  if (hedefler.length)
    statik += `\n\n## Otonom hedefler (boşta dürtüsünde sıradaki eksik olanı seç)\n${hedefler.map((h, i) => `${i + 1}. ${h}`).join('\n')}\n`
  return [statik, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, dyn]
}

/**
 * MCP'ye arkadaş adlarını da ver (A3/A5 için; MCP kullanmıyorsa zararsız). Profilde varsa dokunulmaz.
 * iptalAnahtari: durum ucunun POST /cancel yolu için süreç başına rastgele anahtar (A02-9).
 * profilAd: MCMATE_REAL_SERVER_PERMIT (eski adı MCAI_GERCEK_IZIN; MCP gerçek sunucu kilidi, A06-8) YALNIZ 'gercek' profilinde verilir; bu profil
 * selectProfile'da --gercek bayrağı ve bot/GERCEK-IZIN.txt kontrolünden geçmeden seçilemez. Diğer
 * profillerde değer boşaltılır (profil dosyasına ya da dış ortama yazılmış olsa bile).
 */
export function mcpEnv(
  profilEnv: Record<string, string>,
  botDir = BOT_DIR,
  iptalAnahtari?: string,
  profilAd?: string,
  izinDosyasi = GERCEK_IZIN_FILE,
): Record<string, string> {
  const env = { ...profilEnv }
  // Görev 31: renamed names are written under both names for one release (an MCP build one release older reads the old
  // one; a profile value under the old name keeps its precedence over an inherited value under the new name).
  for (const [o, n] of Object.entries(RENAMED_ENV)) {
    if (env[n] === undefined && env[o] !== undefined) env[n] = env[o]
    else if (env[o] === undefined && env[n] !== undefined) env[o] = env[n]
  }
  if (iptalAnahtari) env.MCMATE_CANCEL_KEY = env.MCAI_IPTAL_ANAHTARI = iptalAnahtari
  env.MCMATE_REAL_SERVER_PERMIT = env.MCAI_GERCEK_IZIN = profilAd === 'gercek' ? izinDosyasi : ''
  // Görev 30: a packaged MCP server writes its file log and knowledge library below the data root; it gets the root
  // this supervisor resolved (it may come from --root), not a second guess from its own environment.
  if (PACKAGED && env.MCMATE_ROOT === undefined) env.MCMATE_ROOT = INSTALL_ROOT
  // Görev 7 (M1 devri): setback_storm oyun olayı; tabloda model:'baglam' (tur açmaz). Profil açıkça verdiyse dokunulmaz;
  // MCMATE_SETBACK_EVENT=0 (eski adı MCAI_SETBACK_OLAY; süpervizör ortamı) eski davranış (olay gönderilmez).
  const setback = env.MCMATE_SETBACK_EVENT ?? env.MCAI_SETBACK_OLAY ?? ((process.env.MCMATE_SETBACK_EVENT ?? process.env.MCAI_SETBACK_OLAY) === '0' ? '0' : '1')
  env.MCMATE_SETBACK_EVENT = env.MCAI_SETBACK_OLAY = setback
  if (!env.FRIENDS) {
    const adlar = loadKisiler(botDir).filter((k) => k.arkadas !== false).map((k) => k.mc)
    if (adlar.length) env.FRIENDS = adlar.join(',')
  }
  // Task 12 B3a: the owner lock and owner name come from the settings (MCP defaults are empty). The profile's own
  // FORBIDDEN_ACCOUNTS is kept and extended, never shrunk.
  const yasak = [...(env.FORBIDDEN_ACCOUNTS ?? '').split(','), ...forbiddenAccounts()].map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== 'none')
  if (yasak.length) env.FORBIDDEN_ACCOUNTS = [...new Map(yasak.map((s) => [s.toLowerCase(), s])).values()].join(',')
  if (!env.MCMATE_OWNER_NAME) {
    const sahip = ownerName()
    if (sahip) env.MCMATE_OWNER_NAME = sahip
  }
  // Görev 20: settings → MCP env (same mapping as plugin mode, settings/runtime.ts). safeZones extend the profile's
  // PROTECTED_CENTERS (never shrink); other keys only when the profile did not set them.
  const ek = settingsMcpEnv(installSettings().settings, 'standalone')
  for (const [k, v] of Object.entries(ek)) {
    if (k === 'PROTECTED_CENTERS') env.PROTECTED_CENTERS = mergeProtectedCenters(env.PROTECTED_CENTERS, v)
    else if (env[k] === undefined) env[k] = v
  }
  // Görev 20 (W5 devri B1): permissions.grant → MCMATE_GRANT_LIMITS (tek satır JSON; MCP grant_permission sınırları ve
  // sahip adları). Yalnız ayar verildiyse; profil açıkça verdiyse dokunulmaz.
  if (env.MCMATE_GRANT_LIMITS === undefined) {
    const g = grantLimitsEnv()
    if (g) env.MCMATE_GRANT_LIMITS = g
  }
  return env
}

/** permissions.grant ayarı → `{"defaultMinutes","maxMinutes","maxLongMinutes","maxRadius","owners":[...]}`; ayar yoksa undefined. */
export function grantLimitsEnv(s = installSettings().settings): string | undefined {
  const l = grantLimits(s)
  const sayilar = Object.fromEntries(Object.entries(l).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)))
  if (!Object.keys(sayilar).length) return undefined
  const owners = [...new Map([...(s.people ?? []).filter((p) => p.role === 'owner').map((p) => p.minecraftName), s.owner?.minecraftName].filter((x): x is string => !!x).map((x) => [x.toLowerCase(), x])).values()]
  return JSON.stringify({ ...sayilar, owners })
}

/**
 * Görev 21 EK 2: claude çocuğunun başlattığı stdio MCP'lerin env'inin son katmanı. Claude CLI stdio MCP'ye kendi
 * ortamını miras verip vermediğini SDK d.ts tanımlamıyor (McpStdioServerConfig.env yalnız "ek" alan); bu yüzden
 * claude çocuğunda bulunabilecek model kimlikleri (api-key modunda ANTHROPIC_API_KEY, geçitte ANTHROPIC_AUTH_TOKEN,
 * `extraEnv`teki *_API_KEY) boş dizeyle ezilir. Minecraft ve Discord MCP model çağırmaz (minecraft-agent-mcp/src'de
 * model SDK'sı, model API adresi ya da KEY/TOKEN env okuması yok). Profilin kendi değeri de ezilir.
 */
function mcpAnahtarEzme(cfg: SupervisorConfig): Record<string, string> {
  // authEnv'in koyabildiği adlar modelKeyBlanks'in sabit listesinde; `extraEnv` (geçit vb.) ayrıca taranır.
  return modelKeyBlanks(cfg.extraEnv ?? {})
}

export function buildMcpServers(cfg: SupervisorConfig, botServer: McpServerConfig, iptalAnahtari?: string): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = { [BOT_SERVER]: botServer }
  const ezme = mcpAnahtarEzme(cfg)
  if (cfg.mcp && 'profil' in cfg.mcp) {
    servers[MINECRAFT_SERVER] = {
      type: 'stdio',
      command: cfg.mcp.profil.komut,
      args: cfg.mcp.profil.argumanlar,
      env: {
        ...mcpEnv(cfg.mcp.profil.env, cfg.botDir ?? BOT_DIR, iptalAnahtari, cfg.mcp.profil.ad, cfg.mcp.profil.izinDosyasi ?? GERCEK_IZIN_FILE),
        ...(cfg.olayAnahtari ? { MCMATE_EVENT_KEY: cfg.olayAnahtari, MCAI_OLAY_ANAHTARI: cfg.olayAnahtari } : {}),
        MCMATE_SESSION_LABEL: cfg.oturumEtiketi ?? `sup-${process.pid}`,
        MCAI_OTURUM_ETIKETI: cfg.oturumEtiketi ?? `sup-${process.pid}`,
        ...ezme,
      },
      alwaysLoad: false,
      // Sert üst sınır; fast profilde çağrılar ~18 sn, quick_status waitJobSec en çok 25 sn.
      timeout: 120_000,
    }
  } else if (cfg.mcp && 'sahte' in cfg.mcp) {
    // Release fix 26: the fake MCP (tests, --sahte-mcp) gets the same model-key blanks as the real one.
    servers[MINECRAFT_SERVER] = { type: 'stdio', command: cfg.mcp.sahte.command, args: cfg.mcp.sahte.args, ...(Object.keys(ezme).length ? { env: { ...ezme } } : {}) }
  }
  // discord-mcp.ts: varsayılan kapalı; bot/ayarlar.json "discordMcp": true ile açılır (yalnız MCP'li gerçek çalışmada).
  // Görev 20: channels.discord.mcpTools ayarlıysa (true/false) o karar verir.
  const discordAcik = cfg.ayarlar.discordMcpAraclari ?? discordMcpAcik(cfg.botDir ?? BOT_DIR)
  if (cfg.mcp && 'profil' in cfg.mcp && discordAcik) {
    const d = discordMcpServer() as McpServerConfig & { env?: Record<string, string> }
    servers[DISCORD_SERVER] = { ...d, env: { ...(d.env ?? {}), ...ezme } } as McpServerConfig
  }
  return servers
}

/**
 * Default of session.maxTurnsPerQuery (Release fix 26, Y13). Chosen from measured play: of 710 finished player turns
 * the median took 3 model round trips, the 99th percentile 71 and the longest 113, so 200 ends only a runaway chain
 * (the money guard is the mid-turn budget check; this is the second belt).
 */
export const PLAYER_MAX_TURNS_DEFAULT = 200

/**
 * Release fix 26 (Y13 / A37(1a)): maxTurns of the player's query. The SDK counts turns per user message (measured
 * with SDK 0.3.351: the counter restarts for every message of a long-lived streaming query and the session stays
 * usable after `error_max_turns`), so one runaway tool chain ends after this many model round trips.
 * Order: test override (cfg.maxTurnsPerQuery), settings session.maxTurnsPerQuery, 200. 0 = no limit.
 * MCMATE_PLAYER_MAX_TURNS=0: old behaviour (no limit unless a test override is given).
 */
export function playerMaxTurns(cfg: Pick<SupervisorConfig, 'ayarlar' | 'maxTurnsPerQuery'>, env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (env.MCMATE_PLAYER_MAX_TURNS === '0') return cfg.maxTurnsPerQuery
  const v = cfg.maxTurnsPerQuery ?? cfg.ayarlar.maxTurnsPerQuery ?? PLAYER_MAX_TURNS_DEFAULT
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined
}

/** How the player's Claude child is meant to authenticate (B1 layer 3). */
export type PlayerIdentityMode = 'subscription' | 'api-key' | 'base-url'

/**
 * Release fix 26 (B1 layer 3): the configured identity of the player's Claude child, read from the same inputs as
 * buildOptions (settings role + the player gateway's extra env). 'base-url' covers an Anthropic-compatible base URL
 * and the loopback translation gateway. Any auth other than the subscription login counts as a key (fail closed).
 *
 * Round 3 (adversarial review K1 N2): a base URL with the subscription login (`auth` missing or 'claude-login'), no
 * key or token at all and the isolated config folder switched off (MCMATE_CLAUDE_CONFIG_DIR=home, so the child reads
 * the profile's own login on purpose) IS a subscription player: its subscription signature is expected and must not
 * trip the trap. With the isolation on (the default) the same settings stay 'base-url': that child cannot see the
 * login, so a subscription signature there is a real mismatch. MCMATE_IDENTITY_MODE_LEGACY=1: the old rule.
 */
export function playerIdentityMode(cfg: Pick<SupervisorConfig, 'ayarlar' | 'extraEnv'>, env: NodeJS.ProcessEnv = process.env): PlayerIdentityMode {
  const auth = claudeAgentAuthFor(cfg.ayarlar)
  const x = cfg.extraEnv ?? {}
  if (x.ANTHROPIC_BASE_URL || auth?.baseUrl) {
    const noKey = !x.ANTHROPIC_API_KEY && !x.ANTHROPIC_AUTH_TOKEN && !(auth?.apiKeyEnv && env[auth.apiKeyEnv]?.trim())
    const login = (auth?.auth ?? 'claude-login') === 'claude-login'
    if (env.MCMATE_IDENTITY_MODE_LEGACY !== '1' && noKey && login && playerClaudeConfigDir(cfg.ayarlar, x, env) === undefined) return 'subscription'
    return 'base-url'
  }
  if (x.ANTHROPIC_API_KEY || x.ANTHROPIC_AUTH_TOKEN) return 'api-key'
  if (auth?.auth && auth.auth !== 'claude-login') return 'api-key'
  return 'subscription'
}

const SUBSCRIPTION_LIMIT_TYPE = /^(?:five_hour|seven_day|overage)/

/**
 * Release fix 26 (B1 layer 3): does this SDK answer carry the signature of a SUBSCRIPTION login? Returns a short
 * code for the log, or null.
 *  - 'kota' (the raw usage answer): `subscription_type` is set and `rate_limits_available` is not false. Measured: a
 *    real API key answers without subscription_type and with rate_limits_available=false.
 *  - 'rate_limit' (rate_limit_event info): a subscription window (five_hour, seven_day*, overage) or overage fields.
 *    Key logins report limits through api_retry, not through this event.
 */
export function subscriptionSignature(kaynak: 'kota' | 'rate_limit', v: unknown): string | null {
  const o = (v ?? {}) as Record<string, unknown>
  if (kaynak === 'kota') return typeof o.subscription_type === 'string' && o.subscription_type.trim() && o.rate_limits_available !== false ? 'subscription_type' : null
  if (typeof o.rateLimitType === 'string' && SUBSCRIPTION_LIMIT_TYPE.test(o.rateLimitType)) return `rate_limit_type:${o.rateLimitType}`.slice(0, 60)
  if (o.isUsingOverage !== undefined || o.overageStatus !== undefined || o.overageInUse !== undefined) return 'overage'
  return null
}

/** Botun SDK seçenekleri (tek kaynak: süpervizör, sızıntı ve uçtan uca testleri aynı fonksiyonu kullanır). */
export function buildOptions(
  cfg: SupervisorConfig,
  extra: { botServer: McpServerConfig; hooks: Options['hooks']; resume?: string; stderr?: (s: string) => void; iptalAnahtari?: string },
): Options {
  const a = cfg.ayarlar
  const botDir = cfg.botDir ?? BOT_DIR
  return {
    model: a.model,
    effort: a.effort,
    // Görev 7 B': yedek model yalnız ayarlarda açıkça verilirse (varsayılan yok; Sonnet'e sessiz geçiş önbelleği sıfırlar).
    ...(a.yedekModel ? { fallbackModel: a.yedekModel } : {}),
    cwd: botDir,
    // No settings file and no CLAUDE.md is loaded (neither the user's global one nor the install root's).
    settingSources: [],
    systemPrompt: {
      type: 'custom',
      prompt: buildSystemPrompt(botDir, new Date(), cfg.botAdi ?? readBotName(), a.otonom?.acik ? a.otonom.hedefler : [], textChannelPromptNote(installSettings().settings)),
      snapshot: true,
    },
    tools: BUILTIN_TOOLS,
    allowedTools: allowedToolList(),
    disallowedTools: DISALLOWED_TOOLS,
    permissionMode: 'default',
    canUseTool,
    strictMcpConfig: true,
    mcpServers: buildMcpServers(cfg, extra.botServer, extra.iptalAnahtari),
    // Görev 7 B': insaatci alt ajanı kaldırıldı (Sonnet danışmanı ayrı query; advisor.ts). Eski: MCMATE_BUILDER=1.
    ...(insaatciAcik()
      ? {
          agents: {
            insaatci: {
              description:
                'Zor plan ve inşa işleri: ev/üs tasarımı, çok adımlı yapı, tarla/çiftlik düzeni, büyük proje planı. Hedefi, konumu ve sınırları kısa ver.',
              prompt:
                'Sen Minecraft botunun inşa ve plan yardımcısısın. Yalnız minecraft MCP araçlarını kullan. ' +
                istemDoldur('Arkadaşların{{friends}} yapılarına ve sandıklarına dokunma; kimsenin üssünü yağmalama, grief yapma, PvP başlatma. ') +
                'Oyun içi sohbete koordinat yazma. ' +
                'Anti-cheat muafiyeti yok: temkinli varsayılanları gevşetme. Önce kısa bir plan yap, sonra parça parça uygula, ' +
                'her adımda ok:true doğrula. Bitince ana bota 3-5 satırlık Türkçe özet ver (ne yapıldı, nerede, eksikler).',
              model: a.altAjanModeli,
              effort: 'medium',
              disallowedTools: ['Agent', ...DISALLOWED_TOOLS, `mcp__${BOT_SERVER}__say`],
              omitClaudeMd: true,
              maxTurns: 60,
            },
          },
        }
      : {}),
    hooks: extra.hooks,
    // Görev 21 EK 5/6: kimlik ortamı danışmanla aynı yerden (claudeChildExtraEnv): anahtar yalnız auth: api-key iken.
    env: buildChildEnv(process.env, claudeChildExtraEnv(claudeAgentAuthFor(a), cfg.extraEnv ?? {}, process.env, { promptCache1h: a.promptOnbellek1sa }), {
      sikistirmaPenceresi: a.otomatikSikistirmaPenceresi,
    }),
    // Görev 20 C10: privacy.persistModelTranscripts=false → SDK oturumu diske yazılmaz; kayıtlı oturum olmadığından resume da yok.
    resume: a.transkriptSakla === false ? undefined : extra.resume,
    persistSession: a.transkriptSakla !== false,
    // Release fix 26 (Y13): the player has a per-request turn ceiling (session.maxTurnsPerQuery, default 200).
    maxTurns: playerMaxTurns(cfg),
    stderr: extra.stderr,
    settingsDelivery: 'initialize',
    // Olay metinleri dışarıdan (ses/sohbet) gelir: '@yol' dosya eklemesi ve '/komut' çalıştırılmasın.
    verbatimPrompts: true,
    // Başlık üretmek için ayrı model çağrısı yapılmasın (sızıntı testinde görüldü).
    title: 'mcmate player',
  }
}

export type State = 'idle' | 'busy' | 'stopped'

/**
 * Oyunda kalıcı bir şey değiştiren minecraft araçları (Ö4; adlar permissions.ts MINECRAFT_TOOL_NAMES'ten).
 * Eşya verme/atma, inşa, kazma vb. run_skill içinden yapılır. export_locations_markdown yalnız dosya yazar.
 */
export const EYLEM_ARACLARI: ReadonlySet<string> = new Set<(typeof MINECRAFT_TOOL_NAMES)[number]>([
  'run_skill',
  'cancel_action',
  'mark_location',
  'grant_permission',
  'revoke_permission',
])

/**
 * Ö6: SDK /usage yanıtı → log sözleşmesi `{t:'kota', fiveHourPct, sevenDayPct, kaynak:'sdk'}` (+ sıfırlanma zamanları).
 * rate_limits yoksa (API anahtarı vb.) yüzdeler null.
 */
export function kotaSatiri(r: any): Record<string, unknown> {
  const rl = r?.rate_limits
  const pct = (w: any) => (typeof w?.utilization_precise === 'number' ? w.utilization_precise : typeof w?.utilization === 'number' ? w.utilization : null)
  return {
    t: 'kota',
    fiveHourPct: pct(rl?.five_hour),
    sevenDayPct: pct(rl?.seven_day),
    kaynak: 'sdk',
    ...(rl?.five_hour?.resets_at ? { fiveHourResetsAt: rl.five_hour.resets_at } : {}),
    ...(rl?.seven_day?.resets_at ? { sevenDayResetsAt: rl.seven_day.resets_at } : {}),
    ...(typeof r?.subscription_type === 'string' ? { abonelik: r.subscription_type } : {}),
    ...(r?.rate_limits_available === false ? { mevcutDegil: true } : {}),
  }
}

/**
 * Yerel gün (YYYY-MM-DD): jsonl dosyası bu güne göre adlanır (A05-11). Görev 20 A40(6): saat dilimi MCMATE_TIMEZONE,
 * yoksa sistem dilimi (eskiden sabit Europe/Istanbul; eski davranış: MCMATE_TIMEZONE=Europe/Istanbul).
 */
export function yerelGun(d: Date): string {
  return d.toLocaleDateString('sv-SE', { timeZone: policyTimeZone() })
}

/** init bilgisinin kısa özeti (A08-2d): değişmediyse yalnız hash yazılır. */
export function initHash(info: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(info ?? null)).digest('hex').slice(0, 16)
}
