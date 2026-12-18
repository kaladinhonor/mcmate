// SDK'nın başlattığı claude sürecinin ortamı.
// The Claude subscription login lives in one OS profile (settings: providers.<id>.claudeProfileDir; default: current user).
// API anahtarı / token alt sürece geçirilmez.
import { createRequire } from 'node:module'
import { childEnv, isLoginSwitch, isSecretName, stripHostMarkers, ROLE_TABLE } from './child-env.js'
import { installSettings, userProfileDir } from './config.js'

/** Sızıntı testi için: CLAUDE_CODE_USER_EMAIL denendi, Claude Code bağlamdaki hesap e-postasını DEĞİŞTİRMEDİ
 * (test-sonuclari/sizinti-*.json). Bu yüzden alt sürece verilmiyor; koruma PreToolUse e-posta filtresinde. */
export const EMAIL_YER_TUTUCU = 'bot@mcmate.invalid'

/**
 * Product name and version the Claude child reports to the API (CLAUDE_AGENT_SDK_CLIENT_APP, part of its User-Agent).
 * The version is this package's own (package.json next to dist/ and src/); the fixed fallback covers a missing file.
 */
export const SDK_CLIENT_APP = `mcmate-supervisor/${packageVersion()}`

function packageVersion(): string {
  try {
    const v = (createRequire(import.meta.url)('../package.json') as { version?: unknown }).version
    if (typeof v === 'string' && /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(v)) return v
  } catch {
    // no package.json beside the build: the fallback below
  }
  return '0.1.0'
}

/**
 * Deny list used before release fix 26. Kept only for the MCMATE_CHILD_ENV_LEGACY=1 rollback path: the default path
 * is the per-role selection in child-env.ts (secret name shape + configured key names + role table).
 */
const LEGACY_BLOCKED = [
  /^ANTHROPIC_API_KEY$/i,
  /^ANTHROPIC_AUTH_TOKEN$/i,
  /^CLAUDE_CODE_OAUTH_TOKEN$/i,
  /^ANTHROPIC_BASE_URL$/i,
  /^CLAUDE_CONFIG_DIR$/i,
  /^DISCORD_TOKEN$/i,
  /TOKEN$/i,
  /SECRET/i,
  /PASSWORD/i,
  /^MCAI_.*ANAHTAR/i,
]

function legacyFiltered(base: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (LEGACY_BLOCKED.some((re) => re.test(k))) continue
    out[k] = v
  }
  return out
}

/** Settings keys whose VALUE is the name of an environment variable that holds a secret. */
const SECRET_NAME_SETTING = /^(?:apiKey|token|password)Env$/

/**
 * Every environment variable name the settings point at for a secret (providers.<id>.apiKeyEnv, channel tokenEnv,
 * login passwordEnv). These names are free text: `MY_OPENROUTER` does not look like a secret, so the name shape alone
 * would let it through. Child processes drop them unless the caller passes the value on purpose (`extra`).
 */
export function configuredSecretNames(settings?: unknown): string[] {
  let root = settings
  if (root === undefined) {
    try {
      root = installSettings().settings
    } catch {
      // Unreadable settings: the supervisor refuses to start elsewhere. The name-shape filter still applies here.
      return []
    }
  }
  const names = new Set<string>()
  const walk = (v: unknown, depth: number): void => {
    if (!v || typeof v !== 'object' || depth > 8) return
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === 'string') {
        if (SECRET_NAME_SETTING.test(k) && x.trim()) names.add(x.trim())
      } else walk(x, depth + 1)
    }
  }
  walk(root, 0)
  return [...names]
}

/** Anahtar/token desenleri ve yardımcıları: tek kaynak secret-patterns.ts (eski içe aktarmalar için yeniden dışa aktarılır). */
export { SECRET_VALUE_PATTERNS, maskSecrets, hasSecretValue } from './secret-patterns.js'

/** Otomatik sıkıştırma penceresinin CLI'ın kabul ettiği en küçük değeri (Haiku 100K fiyat eşiği). */
export const SIKISTIRMA_PENCERESI_VARSAYILAN = 100_000

/**
 * Görev 21 EK 2: miras ortamdan anahtar/token/parola değişkenlerini süzer.
 * Model çağırmayan yardımcı süreçler (oturum özeti aracı, hooks.onSessionEnd) bunu kullanır: süpervizöre
 * `node --env-file` ile gelen bot anahtarı onlara geçmez. HOME/APPDATA vb. değiştirilmez.
 *
 * Release fix 26 (B4d): selection is child-env.ts role `helper` (secret name shape, wider than the old deny list:
 * CREDENTIAL, PASSWD, *_KEY_*, ...) plus the configured key names from the settings. ANTHROPIC_BASE_URL and
 * CLAUDE_CONFIG_DIR stay out as before. Rollback: MCMATE_CHILD_ENV_LEGACY=1 (the pre-fix deny list).
 */
export function secretFreeEnv(base: NodeJS.ProcessEnv = process.env, opts: { secretNames?: readonly string[] } = {}): Record<string, string> {
  if (base.MCMATE_CHILD_ENV_LEGACY === '1') return legacyFiltered(base)
  const out = childEnv('helper', base, { legacy: false, secretNames: opts.secretNames ?? configuredSecretNames() })
  for (const k of Object.keys(out)) if (/^(?:ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR)$/i.test(k)) delete out[k]
  return out
}

/**
 * Model sağlayıcı kimlik değişkeni adı (Anthropic kimliği + *_API_KEY). Kept for importers; modelKeyBlanks() itself
 * uses the wider child-env secret name shape since release fix 26.
 */
export const MODEL_KEY_NAME = /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$|(?:^|_)API_?KEY$/i

/** Secrets the MCP server itself needs (event / cancel keys): never blanked. */
const MCP_OWN_SECRETS = new Set(ROLE_TABLE.mcp.secrets.map((s) => s.toUpperCase()))

/**
 * Görev 21 EK 2: claude çocuğunun başlattığı stdio MCP sunucularına verilecek "ez" değerleri. Claude CLI stdio MCP'ye
 * kendi ortamını (anahtar dahil) miras verebilir (SDK d.ts bunu tanımlamıyor); bu yüzden Anthropic kimlikleri ve
 * çocuğa `extra` ile verilen her model anahtarı boş dizeyle ezilir. MCP model çağırmaz.
 *
 * Release fix 26 (B4d): a name in `childExtra` is blanked when it has the child-env secret name shape (tokens,
 * secrets, credentials, not only *_API_KEY). MCMATE_CHILD_ENV_LEGACY=1 in `env`: the old *_API_KEY-only rule.
 */
export function modelKeyBlanks(childExtra: Record<string, string> = {}, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' }
  const legacy = env.MCMATE_CHILD_ENV_LEGACY === '1'
  for (const k of Object.keys(childExtra)) {
    if (legacy ? MODEL_KEY_NAME.test(k) : MODEL_KEY_NAME.test(k) || (isSecretName(k) && !MCP_OWN_SECRETS.has(k.toUpperCase()))) out[k] = ''
  }
  return out
}

/**
 * Environment of the Claude child the Agent SDK starts.
 *
 * Release fix 26:
 *  - B1 layer 1: host markers inherited from whatever started the supervisor (desktop app, editor extension, remote
 *    session: CLAUDE_CODE_ENTRYPOINT, CLAUDE_CODE_REMOTE, CLAUDECODE, session / messaging names) are removed and
 *    CLAUDE_CODE_ENTRYPOINT is always written as 'sdk-ts'. With such a marker the child switches to the host's
 *    managed login and ignores the configured key. Rollback: MCMATE_CHILD_HOST_ENV=inherit.
 *  - B4d: the base is child-env.ts role `sdk-child` (secret name shape + configured key names) instead of a deny
 *    list. Rollback: MCMATE_CHILD_ENV_LEGACY=1 (pre-fix deny list; the host markers are still removed).
 *  - B1 class (N0): inherited provider / login switches (CLAUDE_CODE_USE_BEDROCK | _VERTEX | _FOUNDRY, their auth
 *    skips, endpoints and projects, ANTHROPIC_UNIX_SOCKET, ANTHROPIC_CUSTOM_HEADERS, host-managed login names; the
 *    list is child-env.ts LOGIN_SWITCHES) are removed too. With one of them the child ignores the configured key and
 *    uses the machine's cloud credentials. Same rollback as layer 1: MCMATE_CHILD_HOST_ENV=inherit.
 * `extra` is applied last, unfiltered: the login (claudeChildExtraEnv) and CLAUDE_CONFIG_DIR arrive only that way.
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
  opts: { sikistirmaPenceresi?: number; secretNames?: readonly string[] } = {},
): Record<string, string> {
  let out: Record<string, string>
  if (base.MCMATE_CHILD_ENV_LEGACY === '1') {
    out = legacyFiltered(base)
    if (base.MCMATE_CHILD_HOST_ENV !== 'inherit') {
      out = stripHostMarkers(out)
      for (const k of Object.keys(out)) if (isLoginSwitch(k)) delete out[k]
      out.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'
    }
  } else {
    out = childEnv('sdk-child', base, { legacy: false, secretNames: opts.secretNames ?? configuredSecretNames() })
  }
  const USER_PROFILE = userProfileDir()
  out.HOME = USER_PROFILE
  out.USERPROFILE = USER_PROFILE
  out.APPDATA = `${USER_PROFILE}\\AppData\\Roaming`
  out.LOCALAPPDATA = `${USER_PROFILE}\\AppData\\Local`
  // Haiku 100K fiyat eşiği için (ARASTIRMA §2.3). En küçük kabul edilen değer. Kaynak: ayarlar.json
  // otomatikSikistirmaPenceresi (A02-10d; önceden okunmuyordu, sabit 100000'di). Ortamda açıkça verilen değer önceliklidir.
  out.CLAUDE_CODE_AUTO_COMPACT_WINDOW =
    out.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? String(opts.sikistirmaPenceresi ?? SIKISTIRMA_PENCERESI_VARSAYILAN)
  // Prompt önbelleği TTL'i 5 dk (A02-5). Abonelikte varsayılan 1 sa ve yazma 2x fiyat; Görev 4'te ardışık
  // istek boşluğu medyan 2,6 sn, 300 sn'yi aşan 1. Değerler "5m" | "1h" (sdk.d.ts Settings.promptCacheTtl;
  // "CLAUDE_CODE_PROMPT_CACHE_TTL environment variable takes precedence"). Geri dönüş: MCMATE_PROMPT_CACHE_TTL=1h.
  const ttl = base.MCMATE_PROMPT_CACHE_TTL
  out.CLAUDE_CODE_PROMPT_CACHE_TTL = out.CLAUDE_CODE_PROMPT_CACHE_TTL ?? (ttl === '1h' || ttl === '5m' ? ttl : '5m')
  // Otomatik hafıza (~/.claude/projects/*/memory) bota girmesin. Değişken adı doğrulanmadı;
  // asıl kilit settingSources:[] + özel systemPrompt, sızıntı testiyle ölçülür.
  out.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
  // claude.ai hesabındaki bağlayıcı MCP'ler (Gmail, Drive...) yüklenmesin. Doğrulanmadı;
  // asıl kilit strictMcpConfig + izin listesi.
  out.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'
  out.CLAUDE_AGENT_SDK_CLIENT_APP = SDK_CLIENT_APP
  for (const [k, v] of Object.entries(extra)) out[k] = v
  return out
}
