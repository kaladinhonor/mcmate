// `mcmate mcp`: starts the mcmate MCP server on stdio for a harness plugin (Gorev 15, plugin mode).
// The harness (Claude Code, Codex, OpenCode, Gemini/Antigravity CLI, Cursor) launches this command from its plugin
// manifest. stdout belongs to the MCP protocol: this module never writes to it (errors go to stderr).
// Plugin mode env (read by the MCP server, minecraft-agent-mcp/src/plugin-mode.ts):
//   MCMATE_PLUGIN_MODE=1, MCMATE_NOTES_DIR (memory.notesDir), MCMATE_NOTE_MAX_BYTES (memory.maxNoteBytes),
//   MCMATE_BOT_NAME (botName), MCMATE_LANGUAGE (language), MCMATE_PERSONA (persona.* text fields), FRIENDS (people),
//   MCMATE_EVENT_HUB_URL + MCMATE_EVENT_HUB_KEY_FILE (local event hub), MCMATE_PLUGIN_* budgets (passed through),
//   MCMATE_GRANT_LIMITS (permissions.grant narrowing + Görev 31 "granters": who may call grant_permission; always set).
// The real-server profile ('gercek') is refused: plugin mode is for local/test servers until it is proven there.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_EVENT_PORT } from './runtime.mjs'
import { childEnv } from '../child-env.mjs'
import { RENAMED_ENV, renamedEnvWarnings, removedEnvWarnings, deprecatedEnvWarnings, childEnvLegacyWarnings } from '../env-compat.mjs'
// Import cycle with plugin-service.mjs (it reads HUB_KEY_FILE and mcpLayout from here): both sides use the other's
// exports only inside functions, never while the modules load.
import { configuredSecretNames } from './plugin-service.mjs'
import { CODE_ROOT, PACKAGED, codeRootFor } from './config-store.mjs'

// Görev 20: the same settings mapping and connection plan as the standalone supervisor (single source, compiled
// supervisor: settings/runtime.js + settings/connection.js). Missing build → null; mcpLaunchPlan then refuses (mcp.notBuilt)
// only when the config needs it (a server target or safe zones); other settings give a warning.
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SUP_DIST = fs.existsSync(path.join(CHECKOUT, 'packages', 'supervisor')) ? path.join(CHECKOUT, 'packages', 'supervisor', 'dist') : path.join(CHECKOUT, 'supervisor', 'dist')
async function importSup(rel) {
  try { return await import(pathToFileURL(path.join(SUP_DIST, rel)).href) } catch { return null }
}
const RUNTIME = await importSup('settings/runtime.js')
export const CONNECTION = await importSup('settings/connection.js')
const ACCESS = await importSup('access.js')

/** Profile env keys that hold paths (same list as supervisor/src/config.ts PROFIL_YOL_ANAHTARLARI). */
export const PROFILE_PATH_KEYS = Object.freeze(['AGENT_DB', 'MINECRAFT_PROFILES_FOLDER', 'MCMATE_LOG_DIR', 'MCMATE_STATE_FILE', 'MCAI_LOG_DIR', 'MCAI_STATE_FILE', 'SERVER_LOGIN_PASSWORD_FILE'])
/** Plugin-mode settings the launcher passes through from its own environment (harness manifest `env`). */
export const PASS_THROUGH = Object.freeze([
  'MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR', 'MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR', 'MCMATE_PLUGIN_SESSION_MAX_MIN',
  'MCMATE_PLUGIN_CHANNELS', 'MCMATE_PLUGIN_EVENT_QUEUE', 'MCMATE_PLUGIN_STATE_MS', 'MCMATE_MCP_NO_CONNECT',
])
/**
 * Görev 21 EK 2: model credentials never reach the MCP server (it calls no model). The harness may launch `mcmate mcp`
 * with its own API key in the environment; the server gets the environment without them.
 */
export const MODEL_KEY_ENV = /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$|(?:^|_)API_?KEY$/i
export function withoutModelKeys(env) {
  const out = {}
  for (const [k, v] of Object.entries(env ?? {})) if (v !== undefined && !MODEL_KEY_ENV.test(k)) out[k] = v
  return out
}
/**
 * Release fix 26 (B4d): child env of the plugin-mode MCP server. The harness environment is no longer inherited
 * minus a short deny list: the `mcp` role passes the system baseline, the project settings (MCMATE_*, MCAI_*,
 * MINECRAFT_*, MCP_*) and the names the server reads; every secret-shaped name (chat tokens, passwords, credentials,
 * the harness's own keys) stays out. `pluginEnv` (what the launcher set) is applied last.
 * Model keys never pass, also with MCMATE_CHILD_ENV_LEGACY=1.
 *
 * `secretNames`: the key names the settings point at (apiKeyEnv / tokenEnv / passwordEnv). The role passes
 * project-prefixed names, so a key kept under a name like MCMATE_MYROUTER, which does not look like a secret, reached
 * the server without this list. mcpLaunchPlan passes the names from the config it was given.
 */
export function mcpChildEnv(env, pluginEnv = {}, { platform, secretNames = [] } = {}) {
  const base = withoutModelKeys(env)
  return childEnv('mcp', base, { extra: pluginEnv, secretNames, ...(platform ? { platform } : {}) })
}
export const REAL_PROFILE = 'gercek'
export const HUB_KEY_FILE = path.join('.runtime', 'olay-anahtari')

export class McpLaunchError extends Error {
  constructor(code, vars = {}) {
    super(code)
    this.code = code
    this.vars = vars
  }
}

/**
 * Private layout: <root>/minecraft-agent-mcp + <root>/bot. Open-source layout: <root>/packages/{mcp,bot}.
 * Görev 30: a packaged install (npm/npx) has no program files in its install root: the server and the shipped profile
 * file come from the code folder (`codeRoot`), while `installRoot` (profile-relative data paths such as AGENT_DB, the
 * hub key, the bridge state) is the install root itself. A user copy of bot/mcp-profiles.json in the install root wins.
 * A checkout (also with --root / MCMATE_ROOT) is unchanged: everything below the root, as before.
 */
export function mcpLayout(root, exists = fs.existsSync, { packaged = PACKAGED, codeRoot = CODE_ROOT } = {}) {
  const code = codeRootFor(root, { exists, packaged, codeRoot })
  const oss = exists(path.join(code, 'packages', 'mcp'))
  const codePackageRoot = oss ? path.join(code, 'packages') : code
  const installRoot = code === root ? codePackageRoot : root
  const own = path.join(installRoot, 'bot', 'mcp-profiles.json')
  const shipped = path.join(codePackageRoot, 'bot', 'mcp-profiles.json')
  return {
    oss,
    installRoot,
    codePackageRoot,
    server: oss ? path.join(code, 'packages', 'mcp', 'dist', 'mcp-server.js') : path.join(code, 'minecraft-agent-mcp', 'dist', 'mcp-server.js'),
    profiles: own === shipped || exists(own) || !exists(shipped) ? own : shipped,
  }
}

const isPathArg = (a) => !a.startsWith('-') && !path.isAbsolute(a) && /[\\/]|\.[cm]?js$/i.test(a)

function personaText(persona) {
  if (!persona || typeof persona !== 'object') return undefined
  const parts = []
  for (const k of ['name', 'style', 'description', 'tone', 'disclosure']) {
    const v = persona[k]
    if (typeof v === 'string' && v.trim()) parts.push(k === 'description' || k === 'style' ? v.trim() : `${k}: ${v.trim()}`)
  }
  return parts.length ? parts.join('; ').replace(/[\x00-\x1f]+/g, ' ').slice(0, 400) : undefined
}

export function isLoopbackHostName(host) {
  const v = String(host ?? '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return v === 'localhost' || v === '::1' || /^127(?:\.\d{1,3}){3}$/.test(v)
}

/** permissions.grant → MCMATE_GRANT_LIMITS JSON (the MCP only narrows its fixed limits with it); undefined when nothing is set. */
export function grantLimitsEnv(cfg) {
  const g = cfg?.permissions?.grant
  const out = {}
  if (g && typeof g === 'object') for (const k of ['defaultMinutes', 'maxMinutes', 'maxLongMinutes', 'maxRadius']) if (Number.isInteger(g[k]) && g[k] >= 1) out[k] = g[k]
  if (!Object.keys(out).length) return undefined
  const owners = []
  if (cfg?.owner?.minecraftName) owners.push(cfg.owner.minecraftName)
  for (const p of Array.isArray(cfg?.people) ? cfg.people : []) if (p?.role === 'owner' && p.minecraftName) owners.push(p.minecraftName)
  const names = [...new Set(owners.filter((n) => /^[A-Za-z0-9_]{1,16}$/.test(n)))]
  if (names.length) out.owners = names
  return JSON.stringify(out)
}

/**
 * Görev 31 (C1): the names that may call grant_permission in plugin mode: the grantAccess holders of the real role
 * table (access.js namesWith: owner, permissions.roles rows, people[].permissions). Without the compiled supervisor:
 * the owner names only (owner.minecraftName and people with role "owner"), the table's default.
 */
export function granterNames(cfg, access = ACCESS) {
  if (typeof access?.namesWith === 'function') return access.namesWith('grantAccess', cfg ?? {})
  const owners = []
  if (cfg?.owner?.minecraftName) owners.push(cfg.owner.minecraftName)
  for (const p of Array.isArray(cfg?.people) ? cfg.people : []) if (p?.role === 'owner' && p.minecraftName) owners.push(p.minecraftName)
  return [...new Map(owners.filter((n) => typeof n === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(n)).map((n) => [n.toLowerCase(), n])).values()]
}

/**
 * Görev 31 (C1): MCMATE_GRANT_LIMITS with the "granters" field appended last. `base` is the narrowing JSON already
 * chosen (profile, settings or harness); its fields keep their order and form, an older granters list is replaced.
 */
export function withGranters(base, granters) {
  let o = {}
  try {
    const v = typeof base === 'string' && base.trim() ? JSON.parse(base) : {}
    if (v && typeof v === 'object' && !Array.isArray(v)) o = v
  } catch { /* a broken value narrows nothing (the MCP ignores it too): start from {} */ }
  delete o.granters
  o.granters = granters
  return JSON.stringify(o)
}

const MEMBER_ROLES = new Set(['owner', 'trusted', 'friend'])

/**
 * Friends for the MCP: the owner and every configured member (role owner / trusted / friend, or no role = friend).
 * Görev 31 (2c): "guest", a typo ("Guest") or an unknown role is a guest and not listed. Minecraft names only.
 */
export function friendNames(cfg) {
  const names = []
  if (cfg?.owner?.minecraftName) names.push(cfg.owner.minecraftName)
  for (const p of Array.isArray(cfg?.people) ? cfg.people : []) if (p?.minecraftName && (p.role === undefined || p.role === null || MEMBER_ROLES.has(p.role))) names.push(p.minecraftName)
  return [...new Map(names.filter((n) => /^[A-Za-z0-9_]{1,16}$/.test(n)).map((n) => [n.toLowerCase(), n])).values()]
}

/**
 * Builds the launch plan. Nothing is started and nothing is written.
 * Returns { command, args, cwd, env (full child env), pluginEnv (only what the launcher set), profile, layout, warnings }.
 * Görev 31: `warnings` starts with one line per removed or deprecated switch (and MCMATE_CHILD_ENV_LEGACY=1) set in the
 * harness's `env`, the same lines the CLI prints at start. `envWarnings: false` leaves them out (`mcmate mcp` runs
 * behind the CLI, which has printed them already).
 */
export function mcpLaunchPlan({ root, config = null, env = process.env, execPath = process.execPath, profile, noConnect = false, hubPort, exists = fs.existsSync, readFile = (f) => fs.readFileSync(f, 'utf8'), runtime = RUNTIME, connection = CONNECTION, access = ACCESS, code = {}, envWarnings = true }) {
  const layout = mcpLayout(root, exists, code)
  if (!exists(layout.server)) throw new McpLaunchError('mcp.notBuilt', { file: layout.server })
  let file
  try { file = JSON.parse(readFile(layout.profiles)) } catch { throw new McpLaunchError('mcp.noProfiles', { file: layout.profiles }) }
  let name = profile || file.varsayilan || 'yerel'
  if (name === REAL_PROFILE) throw new McpLaunchError('mcp.realProfile', { profile: name })
  const profEnv = file.profiller?.[name]
  if (!profEnv || typeof profEnv !== 'object') throw new McpLaunchError('mcp.unknownProfile', { profile: name, list: Object.keys(file.profiller ?? {}).join(', ') })
  const pluginEnv = {}
  for (const [k, v] of Object.entries(profEnv)) {
    if (typeof v !== 'string') continue
    pluginEnv[k] = PROFILE_PATH_KEYS.includes(k) && v.trim() && !path.isAbsolute(v) ? path.resolve(layout.installRoot, v) : v
  }
  // Görev 31: a renamed name in the profile is handed over under both names: the profile keeps its precedence over a
  // harness value under the new name, and an MCP server one release older still reads the old name.
  for (const [o, n] of Object.entries(RENAMED_ENV)) {
    if (pluginEnv[n] === undefined && pluginEnv[o] !== undefined) pluginEnv[n] = pluginEnv[o]
    else if (pluginEnv[o] === undefined && pluginEnv[n] !== undefined) pluginEnv[o] = pluginEnv[n]
  }
  // Görev 20 C01: the server/port/bot name saved by setup (open-source layout; private: MCMATE_SETTINGS_SERVER=1).
  // Plugin mode is local only: a remote target is refused like the real profile.
  const settingsServer = env.MCMATE_PROFILE_ONLY !== '1' && (layout.oss || env.MCMATE_SETTINGS_SERVER === '1')
  if (config?.server && typeof config.server === 'object' && settingsServer) {
    if (!connection) throw new McpLaunchError('mcp.notBuilt', { file: path.join(SUP_DIST, 'settings', 'connection.js') })
    if (connection.useSettingsServerDefault(layout.oss, env)) {
      if (!connection.isLoopbackHost(config.server.host)) throw new McpLaunchError('mcp.realProfile', { profile: String(config.server.host) })
      let plan
      try {
        plan = connection.connectionPlan({ profiles: file, server: config.server, real: false, useSettingsServer: true, root: layout.installRoot, profile: name, env })
      } catch (e) {
        throw new McpLaunchError('mcp.unknownProfile', { profile: `${name} (${e?.message ?? e})`, list: Object.keys(file.profiller ?? {}).join(', ') })
      }
      for (const k of ['MINECRAFT_HOST', 'MINECRAFT_PORT', 'MINECRAFT_AUTH', 'MINECRAFT_USERNAME', 'MINECRAFT_VERSION', 'SERVER_PROFILE', 'MINECRAFT_PROFILES_FOLDER', 'AGENT_DB'])
        if (plan.env[k] !== undefined) pluginEnv[k] = plan.env[k]
      name = plan.ad
    }
  }
  // Görev 20 A39(2): a non-loopback MINECRAFT_HOST (profile value or typo) is refused up front with a clear message
  // (the MCP real-server lock would refuse it later, at connect time).
  if (pluginEnv.MINECRAFT_HOST !== undefined && !isLoopbackHostName(pluginEnv.MINECRAFT_HOST))
    throw new McpLaunchError('mcp.realProfile', { profile: `${name} (${pluginEnv.MINECRAFT_HOST})` })
  // No supervisor in plugin mode: game events go to the MCP's own queue, not to the supervisor's /event.
  pluginEnv.EVENT_PUSH_URL = ''
  pluginEnv.MCMATE_PLUGIN_MODE = '1'
  // Görev 17: plugin istemcileri (OpenCode, Codex, …) MCP sonucunun yalnız metnini modele verir; fast profilin özet metni
  // ("status{...}") orada bilgi taşımaz. Profil ya da ortam açıkça vermediyse tam JSON metni.
  if (pluginEnv.MCP_TEXT_MIRROR === undefined && !env.MCP_TEXT_MIRROR) pluginEnv.MCP_TEXT_MIRROR = 'full'
  const mem = config?.memory ?? {}
  const notesRaw = mem.localNotesDir || mem.notesDir
  pluginEnv.MCMATE_NOTES_DIR = notesRaw ? path.resolve(root, notesRaw) : path.join(root, 'data', 'notes')
  if (Number.isInteger(mem.maxNoteBytes)) pluginEnv.MCMATE_NOTE_MAX_BYTES = String(mem.maxNoteBytes)
  if (typeof config?.botName === 'string' && config.botName.trim()) pluginEnv.MCMATE_BOT_NAME = config.botName.trim()
  if (typeof config?.language === 'string') pluginEnv.MCMATE_LANGUAGE = config.language
  const persona = personaText(config?.persona)
  if (persona) pluginEnv.MCMATE_PERSONA = persona
  if (!pluginEnv.FRIENDS) {
    const friends = friendNames(config)
    if (friends.length) pluginEnv.FRIENDS = friends.join(',')
  }
  // Görev 20: settings → MCP env, same function as the standalone supervisor (safeZones, coordinates, play hours,
  // budgets.player → plugin tool-call limit). Profile PROTECTED_CENTERS is extended; harness env values win below.
  const warnings = envWarnings ? [...renamedEnvWarnings(env), ...removedEnvWarnings(env), ...deprecatedEnvWarnings(env), ...childEnvLegacyWarnings(env)] : []
  if (config && typeof config === 'object' && !runtime) {
    // Safe zones are a safety setting: never start without them. Everything else: say it is not applied.
    if (Array.isArray(config.safeZones) && config.safeZones.length && env.MCMATE_SAFE_ZONES !== '0')
      throw new McpLaunchError('mcp.notBuilt', { file: path.join(SUP_DIST, 'settings', 'runtime.js') })
    warnings.push(`settings are not applied in plugin mode: the compiled supervisor is missing (${path.join(SUP_DIST, 'settings', 'runtime.js')}; run npm run build)`)
  } else if (config && typeof config === 'object') {
    for (const [k, v] of Object.entries(runtime.settingsMcpEnv(config, 'plugin', env))) {
      if (k === 'PROTECTED_CENTERS') pluginEnv.PROTECTED_CENTERS = runtime.mergeProtectedCenters(pluginEnv.PROTECTED_CENTERS, v)
      else if (pluginEnv[k] === undefined) pluginEnv[k] = v
    }
    for (const u of runtime.unappliedSettings(config, 'plugin')) warnings.push(`setting not applied in plugin mode: ${u.field} (${u.note})`)
  }
  // Görev 31 (C1): always written. Narrowing fields: profile value, else settings (permissions.grant), else the
  // harness's own value; then "granters" (who may grant) from the role table. Plugin mode refuses every grant when
  // the list is missing or empty, so an empty list is said at start (with settings; no settings at all: no warning,
  // as for every other setting, and a refused grant says how to fix it).
  const grantBase = pluginEnv.MCMATE_GRANT_LIMITS ?? grantLimitsEnv(config) ?? env.MCMATE_GRANT_LIMITS
  const granters = granterNames(config, access)
  pluginEnv.MCMATE_GRANT_LIMITS = withGranters(grantBase, granters)
  if (!granters.length && config && typeof config === 'object')
    warnings.push('nobody may grant build permissions (grant_permission) in plugin mode: set owner.minecraftName in the settings (mcmate setup), or give a person the grantAccess permission')
  const port = hubPort ?? config?.eventApi?.port ?? DEFAULT_EVENT_PORT
  pluginEnv.MCMATE_EVENT_HUB_URL = `http://127.0.0.1:${port}`
  pluginEnv.MCMATE_EVENT_HUB_KEY_FILE = path.join(layout.installRoot, HUB_KEY_FILE)
  // Görev 30: a packaged MCP server finds its data root (knowledge library, file log) from MCMATE_ROOT; the harness may
  // start this launcher with --root or without the variable, so the resolved root is handed over explicitly.
  if (layout.codePackageRoot !== layout.installRoot && pluginEnv.MCMATE_ROOT === undefined) pluginEnv.MCMATE_ROOT = root
  for (const k of PASS_THROUGH) if (env[k] !== undefined && env[k] !== '') pluginEnv[k] = String(env[k])
  if (noConnect) pluginEnv.MCMATE_MCP_NO_CONNECT = '1'
  // Görev 30: script arguments are program files; when packaged and the install root has no such file, the code's.
  const argPath = (a) => {
    const p = path.resolve(layout.installRoot, a)
    return layout.codePackageRoot !== layout.installRoot && !exists(p) ? path.resolve(layout.codePackageRoot, a) : p
  }
  const args = (Array.isArray(file.argumanlar) ? file.argumanlar : [layout.server, '--fast']).map((a) => (isPathArg(a) ? argPath(a) : a))
  // The profile names the server script; in the open-source layout it is relative to packages/.
  if (!args.some((a) => /mcp-server\.js$/i.test(a))) args.unshift(layout.server)
  return {
    command: execPath,
    args,
    cwd: path.dirname(path.dirname(layout.server)),
    env: mcpChildEnv(env, pluginEnv, { secretNames: configuredSecretNames(config) }),
    pluginEnv,
    profile: name,
    layout,
    warnings,
  }
}

/** Dry-run view: plan without the inherited environment; personal values (friend names) only counted. */
export function planView(plan) {
  const env = { ...plan.pluginEnv }
  if (env.FRIENDS) env.FRIENDS = `<${env.FRIENDS.split(',').length} names>`
  if (env.MCMATE_GRANT_LIMITS) {
    // Görev 31: owner and granter names are personal values too: counted only.
    try {
      const g = JSON.parse(env.MCMATE_GRANT_LIMITS)
      for (const k of ['owners', 'granters']) if (Array.isArray(g?.[k])) g[k] = `<${g[k].length} names>`
      env.MCMATE_GRANT_LIMITS = JSON.stringify(g)
    } catch { env.MCMATE_GRANT_LIMITS = '<set>' }
  }
  if (env.MCMATE_PERSONA) env.MCMATE_PERSONA = '<set>'
  for (const k of Object.keys(env)) if (/KEY$|TOKEN|PASSWORD|SECRET/i.test(k) && !/_FILE$/.test(k)) env[k] = '<hidden>'
  return { command: plan.command, args: plan.args, cwd: plan.cwd, profile: plan.profile, env, ...(plan.warnings?.length ? { warnings: plan.warnings } : {}) }
}

/** How long a server that was asked to stop may take before it is killed (MCMATE_MCP_STOP_GRACE_SEC, default 10 s). */
export const MCP_STOP_GRACE_DEFAULT_MS = 10_000
export function mcpStopGraceMs(env = process.env) {
  const raw = String(env?.MCMATE_MCP_STOP_GRACE_SEC ?? '').trim()
  const n = raw === '' ? NaN : Number(raw) // an empty value is "not set", not 0 seconds
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : MCP_STOP_GRACE_DEFAULT_MS
}

/**
 * Runs the server until it exits and resolves its exit code. stdout and stderr are inherited (stdout is the MCP stream).
 * Release fix 26 (class 8a): stdin goes through a pipe this launcher owns, so the server can be asked to stop the
 * clean way on every platform: closing its stdin closes the MCP transport and the server runs its shutdown (leaves
 * the game, closes its files). On SIGINT/SIGTERM the pipe is closed; POSIX also gets the signal (the server handles
 * both). Windows gets no child.kill() at first: there it is a hard kill, which skipped the shutdown. A server that is
 * still alive after the grace period (mcpStopGraceMs) is killed. A launcher that is killed outright takes the pipe
 * with it, which ends the server too (it used to be left behind on the harness's pipe).
 * MCMATE_MCP_STDIN_PIPE=0 restores the old wiring: inherited stdin, the signal passed on with child.kill() at once.
 */
export function runMcp(plan, { spawn, signals = process, stdin = process.stdin, stderr = process.stderr, platform = process.platform, env = process.env, graceMs } = {}) {
  // stdout belongs to the MCP protocol: settings warnings go to stderr.
  for (const w of plan.warnings ?? []) stderr.write(`mcmate: ${w}\n`)
  const piped = env?.MCMATE_MCP_STDIN_PIPE !== '0'
  const grace = graceMs ?? mcpStopGraceMs(env)
  return new Promise((resolve) => {
    const child = spawn(plan.command, plan.args, { cwd: plan.cwd, env: plan.env, stdio: piped ? ['pipe', 'inherit', 'inherit'] : 'inherit', windowsHide: true })
    const pipe = piped && child.stdin ? child.stdin : null
    let killTimer = null
    let stopping = false
    if (pipe) {
      // The server may exit while bytes are still on their way: a write error on the pipe is not an error of ours.
      pipe.on('error', () => {})
      stdin.pipe(pipe)
    }
    const stop = (sig) => {
      if (!pipe) { try { child.kill(sig) } catch {} ; return }
      if (stopping) return
      stopping = true
      try { stdin.unpipe(pipe) } catch {}
      try { pipe.end() } catch {}
      if (platform !== 'win32') { try { child.kill(sig) } catch {} }
      killTimer = setTimeout(() => { try { child.kill(platform === 'win32' ? undefined : 'SIGKILL') } catch {} }, grace)
      killTimer.unref?.()
    }
    const onInt = () => stop('SIGINT')
    const onTerm = () => stop('SIGTERM')
    signals.on('SIGINT', onInt)
    signals.on('SIGTERM', onTerm)
    let finished = false
    const done = (code) => {
      if (finished) return
      finished = true
      if (killTimer) clearTimeout(killTimer)
      signals.removeListener('SIGINT', onInt)
      signals.removeListener('SIGTERM', onTerm)
      if (pipe) {
        // Let this process end: stop reading our own stdin (a flowing stdin keeps the event loop alive).
        try { stdin.unpipe(pipe) } catch {}
        try { stdin.pause?.() } catch {}
        try { stdin.unref?.() } catch {}
      }
      resolve(code)
    }
    child.on('error', () => done(1))
    child.on('exit', (code) => done(code ?? 1))
  })
}
