// Per-role environment selection for child processes (release fix 26, class 3: environment forwarding).
//
// TWIN of tools/child-env.mjs (the master copy; see the notes there). Same tables, same algorithm: edit the master
// first, then mirror the change here and in packages/voice/src/child-env.js.
// tools/test/g26-child-env-contract.test.mjs fails on drift. No dependencies, no I/O.

/** Every role `childEnv` accepts. */
export const ROLES = Object.freeze(['supervisor', 'voice-bridge', 'event-hub', 'mcp', 'tts-python', 'worker', 'sdk-child', 'harness-cli', 'helper'] as const)
export type ChildRole = (typeof ROLES)[number]

export interface RoleSpec {
  readonly mode: 'allow' | 'broad'
  readonly names: readonly string[]
  readonly prefixes: readonly string[]
  readonly secrets: readonly string[]
  readonly dropNames: readonly string[]
  readonly dropPrefixes: readonly string[]
  readonly stripHost: boolean
  readonly keepHost: readonly string[]
  readonly stripLogin: boolean
  readonly set: Readonly<Record<string, string>>
}

export interface ChildEnvOptions {
  /** Extra names this call may pass, secret-shaped or not (e.g. the selected provider's key name). */
  allow?: readonly string[]
  /** Configured secret names (settings apiKeyEnv / tokenEnv): dropped unless the role lists them or `allow` names them. */
  secretNames?: readonly string[]
  /** Applied last, unfiltered (the caller's deliberate values). */
  extra?: Readonly<Record<string, string | undefined>>
  /** Default process.platform; 'win32' compares names without case and folds duplicates. */
  platform?: string
  /** Force the legacy switch on/off instead of reading MCMATE_CHILD_ENV_LEGACY from base. */
  legacy?: boolean
}

type EnvLike = Readonly<Record<string, string | undefined>>

/**
 * Name shape of a secret. Deliberately wide: a non-secret that looks like one is listed in NOT_SECRET instead.
 * `TOKEN(?!S|IZ)` keeps limits such as MAX_THINKING_TOKENS and TOKENIZERS_PARALLELISM out of the match.
 */
export const SECRET_NAME = /API[_-]?KEY|KEYS?$|(?:^|_)KEYS?_|TOKEN(?!S|IZ)|SECRET|PASSWORD|PASSWD|CREDENTIAL|(?:^|_)PAT(?:_|$)|ANAHTAR|(?:^|_)(?:SIFRE|PAROLA)|^ANTHROPIC_AUTH|^CLAUDE_CODE_OAUTH/i

/**
 * Names that look like a secret but are not one (switches and file paths). Dropping them would silently turn a
 * protection off (MCMATE_SAY_REQUIRE_KEY) or hide a key file from the process that must read it.
 */
export const NOT_SECRET: ReadonlySet<string> = new Set([
  'MCMATE_SAY_REQUIRE_KEY',
  'MCMATE_EVENT_NO_KEY',
  'MCMATE_EVENT_HUB_KEY_FILE',
  'MCMATE_SECRETS_FILE',
  'SERVER_LOGIN_PASSWORD_FILE',
])

/** Provider, channel and process key names that are secrets whatever SECRET_NAME says. */
export const KNOWN_SECRETS: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_TTS_API_KEY',
  'ELEVENLABS_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
  'DISCORD_TOKEN',
  'MCMATE_TELEGRAM_TOKEN',
  'MCMATE_LOGIN_PASSWORD',
  'MCMATE_HARNESS_MCP_TOKEN',
  'MCAI_OLAY_ANAHTARI',
  'MCAI_IPTAL_ANAHTARI',
  'HF_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
])

/**
 * Markers a host application (desktop app, editor extension, remote session) leaves in the environment. A Claude
 * child that inherits them can switch to the host's managed login and ignore the configured key.
 * CLAUDE_CODE_GIT_BASH_PATH, CLAUDE_CODE_AUTO_COMPACT_WINDOW and CLAUDE_CODE_PROMPT_CACHE_TTL are settings, not markers.
 */
export const HOST_MARKERS = Object.freeze({
  names: Object.freeze(['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_REMOTE', 'CLAUDECODE', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT']),
  prefixes: Object.freeze(['CLAUDE_CODE_REMOTE_', 'CLAUDE_CODE_SESSION_', 'CLAUDE_CODE_CHILD_', 'CLAUDE_CODE_MESSAGING_', 'CLAUDE_CODE_STARTER_']),
})

/**
 * Names that make a Claude child use another provider or another login than the one it is handed: cloud provider
 * switches (CLAUDE_CODE_USE_BEDROCK / _VERTEX / _FOUNDRY / ...), their auth skips, endpoints, projects and resources,
 * the host-managed login hand-over, workload identity selection, the secure-storage folder, the API socket and
 * extra request headers. None of them is secret-shaped, so a broad role would forward them; with an inherited
 * CLAUDE_CODE_USE_BEDROCK=1 the child ignores the configured key and walks the cloud credential chain instead.
 * Roles with `stripLogin` drop them: that child's login arrives through opts.extra only.
 * Model choice (ANTHROPIC_MODEL, ANTHROPIC_DEFAULT_*_MODEL, CLAUDE_CODE_SUBAGENT_MODEL) is a setting, not a login,
 * and is not listed. The cloud SDKs' own names (AWS_PROFILE, CLOUD_ML_REGION, ...) do nothing without a switch.
 */
export const LOGIN_SWITCHES = Object.freeze({
  names: Object.freeze([
    'ANTHROPIC_UNIX_SOCKET', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_PROFILE', 'ANTHROPIC_CONFIG_DIR', 'ANTHROPIC_ORGANIZATION_ID',
    'ANTHROPIC_WORKSPACE_ID', 'ANTHROPIC_FEDERATION_RULE_ID', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'CLAUDE_CODE_CUSTOM_OAUTH_URL',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  ]),
  prefixes: Object.freeze([
    'CLAUDE_CODE_USE_', 'CLAUDE_CODE_SKIP_', 'CLAUDE_CODE_HOST_',
    'ANTHROPIC_BEDROCK_', 'ANTHROPIC_VERTEX_', 'ANTHROPIC_FOUNDRY_', 'ANTHROPIC_AWS_', 'ANTHROPIC_GOOGLE_CLOUD_',
  ]),
})

/** Baseline every role receives: what a process needs to start, find programs, write temp files and reach the network. */
export const SYSTEM_ENV = Object.freeze({
  names: Object.freeze([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
    'PSMODULEPATH', 'USERNAME', 'USER', 'LOGNAME', 'USERDOMAIN', 'COMPUTERNAME', 'HOSTNAME', 'OS', 'NUMBER_OF_PROCESSORS',
    'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'SHELL', 'NO_COLOR', 'FORCE_COLOR',
    'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'DYLD_FALLBACK_LIBRARY_PATH',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_NO_WARNINGS',
  ]),
  prefixes: Object.freeze(['LC_', 'XDG_', 'PROCESSOR_']),
})

// Project settings and rollback flags. They pass by prefix (when not secret-shaped) so a flag added later is not
// silently lost on its way to the process that reads it.
const PROJECT = ['MCMATE_', 'MCAI_']
// Names the MCP server reads besides the project prefixes (static scan of its sources).
const GAME_PREFIXES = ['MINECRAFT_', 'MCP_']
const GAME_NAMES = ['AGENT_DB', 'EVENT_PUSH_URL', 'FORBIDDEN_ACCOUNTS', 'FRIENDS', 'PERCEPTION_MODE', 'PROTECTED_CENTERS', 'PROTECTION', 'PROTECT_DENSITY_RADIUS', 'PROTECT_DENSITY_THRESHOLD', 'SERVER_PROFILE', 'SERVER_LOGIN_PASSWORD_FILE', 'STATUS_PORT']
// Local speech server (Python): interpreter, model cache and math library settings. HF_TOKEN stays out (secret-shaped).
const TTS_PREFIXES = ['PYTHON', 'HF_', 'HUGGINGFACE_', 'TRANSFORMERS_', 'TOKENIZERS_', 'TORCH_', 'PYTORCH_', 'OMP_', 'MKL_', 'KMP_', 'OPENBLAS_', 'CUDA_', 'NVIDIA_', 'MCMATE_TTS_']
const TTS_NAMES = ['VIRTUAL_ENV', 'CONDA_PREFIX', 'CONDA_DEFAULT_ENV']
// Paths of files that hold secrets. Our own long-lived processes read them; the model process, third-party CLIs and
// helpers never do, so those roles do not learn where the files are.
const SECRET_FILE_PATHS = ['SERVER_LOGIN_PASSWORD_FILE', 'MCMATE_SECRETS_FILE']

const role = (o: Partial<RoleSpec> & Pick<RoleSpec, 'mode'>): RoleSpec => Object.freeze({ names: [], prefixes: [], secrets: [], dropNames: [], dropPrefixes: [], stripHost: false, keepHost: [], stripLogin: false, set: {}, ...o })

/**
 * mode 'allow': SYSTEM_ENV + `names` + `prefixes`, nothing else.
 * mode 'broad': everything except `dropNames` / `dropPrefixes` (the process starts third-party programs that need
 *   their own settings, e.g. a harness CLI's home folder).
 * In both modes a secret-shaped name passes only when it is in `secrets` (or in opts.allow).
 * stripHost: host markers are removed (except `keepHost`); `set` is written afterwards.
 * stripLogin: LOGIN_SWITCHES names are removed.
 */
export const ROLE_TABLE: Readonly<Record<ChildRole, RoleSpec>> = Object.freeze({
  // Starts the SDK child and harness CLIs, so it keeps a broad base. Provider keys: opts.allow (from the settings).
  supervisor: role({ mode: 'broad', secrets: ['MCAI_OLAY_ANAHTARI'], stripHost: true }),
  // Chat/voice bridge. Parent of tts-python, so its table includes the speech server's names.
  // Cloud voice keys of the SELECTED provider and custom channel token names: opts.allow.
  'voice-bridge': role({ mode: 'allow', names: [...TTS_NAMES, 'FFMPEG_PATH'], prefixes: [...PROJECT, ...TTS_PREFIXES], secrets: ['DISCORD_TOKEN', 'MCMATE_TELEGRAM_TOKEN', 'MCAI_OLAY_ANAHTARI'], stripHost: true }),
  // Plugin event hub. Hosts the advisor (SDK child or CLI), so broad like the supervisor. Advisor key: opts.allow.
  // The event key is the companion's fallback for the bridge's /say key when the key file cannot be read.
  'event-hub': role({ mode: 'broad', secrets: ['MCAI_OLAY_ANAHTARI'], stripHost: true }),
  // MCP server started by our own launchers (the harness gateway and `mcmate mcp`). On the Agent SDK path the Claude
  // child starts the server and hands it its own environment ('sdk-child' plus blanked model keys): this allow list
  // is not applied there. CLAUDECODE is kept: the server reads it to name its host, and that marker alone does not
  // change a Claude child's login.
  mcp: role({ mode: 'allow', names: [...GAME_NAMES, 'CLAUDECODE', 'OPENCODE', 'GEMINI_CLI', 'CURSOR_AGENT', 'CURSOR_TRACE_ID'], prefixes: [...PROJECT, ...GAME_PREFIXES], secrets: ['MCAI_OLAY_ANAHTARI', 'MCAI_IPTAL_ANAHTARI'], stripHost: true, keepHost: ['CLAUDECODE'] }),
  'tts-python': role({ mode: 'allow', names: TTS_NAMES, prefixes: TTS_PREFIXES }),
  worker: role({ mode: 'allow', prefixes: PROJECT }),
  // Claude child started through the Agent SDK. Its login arrives through opts.extra only.
  'sdk-child': role({ mode: 'broad', dropNames: ['ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', ...SECRET_FILE_PATHS], stripHost: true, stripLogin: true, set: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' } }),
  // Third-party harness / CLI binary: uses its own login; our settings and provider endpoints stay out.
  'harness-cli': role({ mode: 'broad', dropNames: SECRET_FILE_PATHS, dropPrefixes: ['ANTHROPIC_', 'OPENAI_', 'MCAI_', 'MCMATE_', 'DISCORD_'], stripHost: true }),
  // Install and OS helpers (npm, pnpm, git, taskkill, node --check, session summary tool, hooks).
  helper: role({ mode: 'broad', dropNames: SECRET_FILE_PATHS }),
})

const isWin = (platform: string): boolean => platform === 'win32'
const up = (s: string): string => String(s).toUpperCase()

/** true when `name` must be treated as a secret. Shape matching ignores case on every platform (fail closed). */
export function isSecretName(name: string, platform: string = process.platform): boolean {
  const n = String(name)
  if (NOT_SECRET.has(isWin(platform) ? up(n) : n)) return false
  return KNOWN_SECRETS.has(up(n)) || SECRET_NAME.test(n)
}

/** true when `name` is a host marker (see HOST_MARKERS). */
export function isHostMarker(name: string, platform: string = process.platform): boolean {
  const n = isWin(platform) ? up(name) : String(name)
  return HOST_MARKERS.names.includes(n) || HOST_MARKERS.prefixes.some((p) => n.startsWith(p))
}

/** true when `name` switches a Claude child's provider or login (see LOGIN_SWITCHES). */
export function isLoginSwitch(name: string, platform: string = process.platform): boolean {
  const n = isWin(platform) ? up(name) : String(name)
  return LOGIN_SWITCHES.names.includes(n) || LOGIN_SWITCHES.prefixes.some((p) => n.startsWith(p))
}

/** Copy of `env` without host markers. Does not write CLAUDE_CODE_ENTRYPOINT (childEnv('sdk-child') does). */
export function stripHostMarkers(env: EnvLike, platform: string = process.platform): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined || v === null || isHostMarker(k, platform)) continue
    out[k] = String(v)
  }
  return out
}

/**
 * Only `names` from `env`, written under the spelling given in `names`. On win32 the lookup ignores case and the
 * last matching entry wins.
 */
export function pickNames(env: EnvLike, names: readonly string[], platform: string = process.platform): Record<string, string> {
  const win = isWin(platform)
  const out: Record<string, string> = {}
  const entries = Object.entries(env ?? {})
  for (const name of names ?? []) {
    for (const [k, v] of entries) {
      if (v === undefined || v === null) continue
      if (win ? up(k) === up(name) : k === name) out[name] = String(v)
    }
  }
  return out
}

interface RoleMatcher {
  secrets: Set<string>
  keepHost: Set<string>
  passes: (n: string) => boolean
}
const matcherCache = new Map<string, RoleMatcher>()
/** Per-role, per-platform-class name test for non-secret names. */
function roleMatcher(roleName: ChildRole, win: boolean): RoleMatcher {
  const key = `${roleName}|${win ? 'w' : 'p'}`
  let m = matcherCache.get(key)
  if (m) return m
  const spec = ROLE_TABLE[roleName]
  const norm = win ? up : String
  const set = (list: readonly string[]): Set<string> => new Set(list.map(norm))
  const starts = (list: readonly string[]) => {
    const ps = list.map(norm)
    return (n: string): boolean => ps.some((p) => n.startsWith(p))
  }
  const names = set([...SYSTEM_ENV.names, ...spec.names])
  const prefixed = starts([...SYSTEM_ENV.prefixes, ...spec.prefixes])
  const dropNames = set(spec.dropNames)
  const dropPrefixed = starts(spec.dropPrefixes)
  m = {
    secrets: set(spec.secrets),
    keepHost: set(spec.keepHost),
    passes: spec.mode === 'broad' ? (n: string) => !dropNames.has(n) && !dropPrefixed(n) : (n: string) => names.has(n) || prefixed(n),
  }
  matcherCache.set(key, m)
  return m
}

/**
 * Environment for a child process of the given role. Returns a new plain object.
 *
 * An unknown role throws (fail closed). `base` defaults to process.env. Options: see ChildEnvOptions.
 *
 * Rollback: MCMATE_CHILD_ENV_LEGACY=1 in `base` returns base + extra unchanged (full inheritance).
 * MCMATE_CHILD_HOST_ENV=inherit in `base` keeps host markers and login switches and does not write
 * CLAUDE_CODE_ENTRYPOINT.
 */
export function childEnv(roleName: ChildRole, base: EnvLike = process.env, opts: ChildEnvOptions = {}): Record<string, string> {
  const spec: RoleSpec | null = Object.prototype.hasOwnProperty.call(ROLE_TABLE, roleName) ? ROLE_TABLE[roleName] : null
  if (!spec) throw new TypeError(`childEnv: unknown role "${roleName}"`)
  const platform = opts.platform ?? process.platform
  const win = isWin(platform)
  const norm = win ? up : String

  // Normalised name -> [spelling, value]. On win32 two spellings of one name fold into one entry; the last wins.
  const entries = new Map<string, [string, string]>()
  for (const [k, v] of Object.entries(base ?? {})) {
    if (!k || v === undefined || v === null) continue
    entries.set(norm(k), [k, String(v)])
  }
  const put = (map: Map<string, [string, string]>, k: string, v: string | undefined | null): void => {
    if (!k || v === undefined || v === null) return
    map.set(norm(k), [k, String(v)])
  }
  const finish = (map: Map<string, [string, string]>): Record<string, string> => {
    for (const [k, v] of Object.entries(opts.extra ?? {})) put(map, k, v)
    const out: Record<string, string> = {}
    for (const [k, v] of map.values()) out[k] = v
    return out
  }
  const flag = (name: string): string | undefined => entries.get(norm(name))?.[1]

  const legacy = typeof opts.legacy === 'boolean' ? opts.legacy : flag('MCMATE_CHILD_ENV_LEGACY') === '1'
  if (legacy) {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(base ?? {})) if (k && v !== undefined && v !== null) out[k] = String(v)
    for (const [k, v] of Object.entries(opts.extra ?? {})) if (k && v !== undefined && v !== null) out[k] = String(v)
    return out
  }

  const hostInherit = flag('MCMATE_CHILD_HOST_ENV') === 'inherit'
  const m = roleMatcher(roleName, win)
  const allow = new Set((opts.allow ?? []).map(norm))
  const configured = new Set((opts.secretNames ?? []).map(norm))

  const kept = new Map<string, [string, string]>()
  for (const [n, [k, v]] of entries) {
    const explicit = allow.has(n)
    const secretShaped = isSecretName(k, platform)
    if (!explicit && !m.secrets.has(n) && (secretShaped || configured.has(n))) continue
    if (spec.stripHost && isHostMarker(k, platform) && !m.keepHost.has(n)) {
      if (hostInherit) kept.set(n, [k, v])
      continue
    }
    if (spec.stripLogin && !hostInherit && isLoginSwitch(k, platform)) continue
    if (!explicit && !secretShaped && !m.passes(n)) continue
    kept.set(n, [k, v])
  }
  if (!hostInherit) for (const [k, v] of Object.entries(spec.set)) put(kept, k, v)
  return finish(kept)
}

/** Plain-data view of every table, for the twin contract test. */
export function tableSnapshot(): unknown {
  return JSON.parse(JSON.stringify({
    roles: ROLES,
    secretName: { source: SECRET_NAME.source, flags: SECRET_NAME.flags },
    notSecret: [...NOT_SECRET],
    knownSecrets: [...KNOWN_SECRETS],
    hostMarkers: HOST_MARKERS,
    loginSwitches: LOGIN_SWITCHES,
    system: SYSTEM_ENV,
    roleTable: ROLE_TABLE,
  }))
}
