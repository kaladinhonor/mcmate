// `mcmate plugin service start|stop|status` (Gorev 15, EK 1): the background service of plugin mode.
// A harness SessionStart hook runs `mcmate plugin service start --quiet`; it is idempotent and returns at once.
// It starts the event hub (event-hub.mjs) detached on eventApi.port and (Görev 18) the voice/chat bridge pointed at the
// hub whenever a configured channel can run: Discord (channels.discord on, its bot token in .env under tokenEnv / DISCORD_TOKEN),
// Telegram (channels.telegram.enabled + its tokenEnv) or the web panel (channels.web.enabled). Without a ready channel the
// bridge is skipped and the reason is kept in .runtime/plugin-bridge.json (shown by `status`). --voice forces the bridge,
// --no-bridge / MCMATE_PLUGIN_BRIDGE=0 turn it off. The hub also serves the plugin-mode companion (plugin-companion.mjs). Both are recorded in .runtime/mcmate-processes.json so `mcmate stop`
// and `mcmate plugin service stop` find them (with the same identity check as the supervisor).
// If the supervisor already runs on that port, nothing is started: the full companion is active.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { forgetProcess, getHealth, makeRecord, readProcesses, recordProcess, runtimeDir, runtimeLogDir, verifyOwned, DEFAULT_EVENT_PORT } from './runtime.mjs'
import { HUB_KEY_FILE, mcpLayout } from './mcp-launch.mjs'
import { KEY_HEADER, SERVICE_NAME } from './event-hub.mjs'
import { ENV_FILE_NAME, PACKAGED, codeRootFor, readEnvFile } from './config-store.mjs'
import { BRIDGE_STATE_FILE } from './plugin-companion.mjs'
import { findPreset } from './providers.mjs'
import { childEnv } from '../child-env.mjs'

export const HUB_SCRIPT = fileURLToPath(new URL('./event-hub.mjs', import.meta.url))
export const HUB_RECORD = 'eventHub'
export const VOICE_RECORD = 'voiceBridge'
export const VOICE_BRIDGE_PORT = 47812
/**
 * Release fix 26 (class 8b): the pid of the process the bridge serves (the supervisor of `mcmate start`, or the plugin
 * event hub), next to the bridge state file. The bridge polls it (MCMATE_SUPERVISOR_PID_FILE) and closes itself when
 * that process is gone; a later start rewrites the file, so a bridge that is reused follows its new owner.
 */
export const BRIDGE_OWNER_FILE_NAME = 'bridge-owner.pid'
export const bridgeOwnerFileFor = (bridgeStateFile) => path.join(path.dirname(bridgeStateFile), BRIDGE_OWNER_FILE_NAME)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Where the bridge script can be: the open-source layout first, then the private checkout's folder. Görev 30: a
 * packaged install root holds no program files: the code folder's places follow (codeRootFor; a checkout is unchanged).
 */
export function voiceBridgeCandidates(root, exists = fs.existsSync, opts = {}) {
  const code = codeRootFor(root, { exists, ...opts })
  return [...new Set([root, code])].flatMap((r) => [path.join(r, 'packages', 'voice', 'src', 'bridge.js'), path.join(r, 'ses', 'src', 'bridge.js')])
}

export function voiceBridgeScript(root, exists = fs.existsSync, opts = {}) {
  for (const p of voiceBridgeCandidates(root, exists, opts)) if (exists(p)) return p
  return null
}

/**
 * Görev 20 C07: the bridge's dependencies are installed either in its own package (private checkout: ses/node_modules)
 * or hoisted by npm workspaces to the install root (open-source layout: <root>/node_modules/discord.js).
 */
export function bridgeDepsInstalled(root, script, exists = fs.existsSync, opts = {}) {
  const pkg = path.dirname(path.dirname(script))
  // Görev 30: a packaged install keeps its dependencies in the code folder (<package>/node_modules), not in the data root.
  if (exists(path.join(pkg, 'node_modules')) || [...new Set([root, codeRootFor(root, { exists, ...opts })])].some((r) => exists(path.join(r, 'node_modules', 'discord.js')))) return true
  // Görev 30 review: npx and a project install (`npm i mcmate`) hoist the dependencies beside the package
  // (<...>/node_modules/discord.js next to <...>/node_modules/mcmate). The bridge finds them the way Node does, walking
  // up from its folder; a checkout keeps the rule above.
  if (!(opts.packaged ?? PACKAGED)) return false
  for (let dir = pkg; ;) {
    if (exists(path.join(dir, 'node_modules', 'discord.js'))) return true
    const up = path.dirname(dir)
    if (up === dir) return false
    dir = up
  }
}

/** Env var names that hold a non-empty value (process env or the install's .env; values are not kept). */
function presentNames(env, envFile, exists) {
  const names = new Set()
  try { if (exists(envFile)) for (const [k, v] of Object.entries(readEnvFile(envFile))) if (String(v).trim()) names.add(k) } catch {}
  for (const [k, v] of Object.entries(env ?? {})) if (typeof v === 'string' && v.trim()) names.add(k)
  return names
}

const DEFAULT_DISCORD_TOKEN_ENV = 'DISCORD_TOKEN'
/** Token file of the older private layout (still read by the bridge when present). */
const LEGACY_DISCORD_TOKEN_FILE = ['gizli', 'discord.env']

/**
 * Görev 18: which channels the bridge can run and why not. Nothing is read beyond file existence and env var NAMES.
 * Returns { start, channels: [...], discord: bool, reasons: [...], reason }.
 */
export function bridgePlan({ root, config, env = process.env, voice = false, bridge = true, exists = fs.existsSync, code = {} }) {
  const reasons = []
  const ch = config?.channels ?? {}
  if (bridge === false || env.MCMATE_PLUGIN_BRIDGE === '0') return { start: false, channels: [], discord: false, reasons: ['turned off (--no-bridge or MCMATE_PLUGIN_BRIDGE=0)'], reason: 'turned off (--no-bridge or MCMATE_PLUGIN_BRIDGE=0)' }
  const script = voiceBridgeScript(root, exists, code)
  if (!script) {
    // Release fix 26: name the path this install looks at first, not a folder of another layout.
    const reason = `bridge not installed (${voiceBridgeCandidates(root, exists, code)[0]})`
    return { start: false, channels: [], discord: false, reasons: [reason], reason }
  }
  if (!bridgeDepsInstalled(root, script, exists, code)) {
    const reason = `bridge dependencies not installed (${path.join(path.dirname(path.dirname(script)), 'node_modules')}; run npm install)`
    return { start: false, channels: [], discord: false, reasons: [reason], reason }
  }
  const names = presentNames(env, path.join(root, ENV_FILE_NAME), exists)
  const channels = []
  let discord = false
  if (ch.discord && ch.discord.enabled !== false) {
    const ids = ['guildId', 'voiceChannelId', 'textChannelId'].every((k) => /^\d{15,22}$/.test(String(ch.discord[k] ?? '')))
    // Release fix 26: the same rule as the bridge itself (the name in channels.discord.tokenEnv, else DISCORD_TOKEN,
    // from the shell or the install's .env). The token file of the older private layout still counts when it
    // exists; it is no longer named to a user who never had it.
    const tokenEnv = typeof ch.discord.tokenEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ch.discord.tokenEnv.trim()) ? ch.discord.tokenEnv.trim() : DEFAULT_DISCORD_TOKEN_ENV
    const haveCredential = names.has(tokenEnv) || exists(path.join(root, ...LEGACY_DISCORD_TOKEN_FILE))
    if (!ids) reasons.push('discord: guildId/voiceChannelId/textChannelId missing')
    else if (!haveCredential) reasons.push(`discord: no bot token (${tokenEnv} is not set; add it to ${ENV_FILE_NAME})`)
    else { discord = true; channels.push('discord') }
  } else reasons.push('discord: not configured')
  if (ch.telegram?.enabled === true) {
    const tokenEnv = ch.telegram.tokenEnv || 'MCMATE_TELEGRAM_TOKEN'
    if (names.has(tokenEnv)) channels.push('telegram')
    else reasons.push(`telegram: ${tokenEnv} not set`)
  } else reasons.push('telegram: not enabled')
  if (ch.web?.enabled === true) channels.push('web')
  // --voice keeps the old behaviour: start the bridge even when no channel looks ready (it reports what is missing).
  const start = channels.length > 0 || voice
  return { start, channels, discord, reasons, reason: start ? (channels.length ? `channels: ${channels.join(', ')}` : 'forced with --voice') : `no channel ready: ${reasons.join('; ')}` }
}

/**
 * What `start` would do; nothing is started. `code` (Görev 30, tests): { packaged, codeRoot } for the code folder rule
 * (config-store.mjs codeRootFor); default: this install.
 */
export function servicePlan({ root, configFile, config, execPath = process.execPath, voice = false, bridge = true, env = process.env, exists = fs.existsSync, code = {} }) {
  const port = config?.eventApi?.port ?? DEFAULT_EVENT_PORT
  const layout = mcpLayout(root, exists, code)
  const keyFile = path.join(layout.installRoot, HUB_KEY_FILE)
  const bridgeStateFile = path.join(layout.installRoot, BRIDGE_STATE_FILE)
  const bridgeOwnerFile = bridgeOwnerFileFor(bridgeStateFile)
  const envFile = path.join(root, ENV_FILE_NAME)
  const hub = {
    command: execPath,
    args: [HUB_SCRIPT, '--port', String(port), '--key-file', keyFile, ...(configFile && exists(configFile) ? ['--config', configFile] : []), '--root', root, '--bridge-state', bridgeStateFile, ...(exists(envFile) ? ['--env-file', envFile] : [])],
  }
  const bp = bridgePlan({ root, config, env, voice, bridge, exists, code })
  const script = voiceBridgeScript(root, exists, code)
  return {
    port,
    keyFile,
    bridgeStateFile,
    bridgeOwnerFile,
    bridgeEnvNames: env.MCMATE_BRIDGE_FULL_ENV === '1' ? null : bridgeEnvNames(config, { voice }),
    // Release fix 26 (class 3): every configured secret NAME (never a value), so a key stored under a name that does
    // not look like a secret is still kept out of the processes that do not use it.
    secretNames: configuredSecretNames(config),
    hubEnvNames: advisorKeyNames(config),
    hub,
    bridge: bp,
    voice: bp.start && script
      // Görev 20 C07: the bridge reads the same install root and settings file as the CLI (MCMATE_ROOT/MCMATE_CONFIG).
      ? { command: execPath, args: [script, '--supervisor-url', `http://127.0.0.1:${port}`, ...(bp.discord || voice ? [] : ['--discordsuz'])], cwd: path.dirname(path.dirname(script)), env: { MCMATE_ROOT: root, ...(configFile ? { MCMATE_CONFIG: configFile } : {}) } }
      : voice ? { missing: true } : null,
  }
}

/** Records the bridge's owner pid (see BRIDGE_OWNER_FILE_NAME). Returns true when the file was written. */
export function writeBridgeOwner(file, pid) {
  if (!file || !Number.isInteger(pid) || pid <= 0) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${pid}\n`, 'utf8')
    return true
  } catch { return false }
}

function writeBridgeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8')
  } catch {}
}

/** Identity check of one record; the hub's /health is read now (never reused from an earlier answer). */
async function checkOwned(root, name, rec, procs, fetchImpl) {
  const health = name === HUB_RECORD ? await getHealth(fetchImpl, rec.port ?? DEFAULT_EVENT_PORT) : null
  return verifyOwned(rec, procs, { healthPid: health?.service === SERVICE_NAME ? health.pid : undefined })
}

async function ownedRecord(root, name, procs, fetchImpl) {
  const rec = readProcesses(root)[name]
  if (!rec) return null
  const v = await checkOwned(root, name, rec, procs, fetchImpl)
  if (!v.owned) { forgetProcess(root, name, rec.pid); return null }
  return rec
}

function spawnDetached({ spawn, command, args, cwd, root, name, now, env }) {
  const dir = runtimeLogDir(root)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, `${name}-${now().toISOString().slice(0, 10)}.log`)
  const fd = fs.openSync(log, 'a')
  let child
  try {
    child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', fd, fd], windowsHide: true, ...(env ? { env } : {}) })
  } finally {
    fs.closeSync(fd)
  }
  child.unref?.()
  return { child, log }
}

/**
 * Görev 20 A21: one start at a time per install (two harness sessions opening together both ran SessionStart; the
 * second hub died on EADDRINUSE and its cleanup removed the first hub's record). O_EXCL lock file; a stale lock (older
 * than 30 s, e.g. a killed start) is taken over.
 */
async function withStartLock(root, io, fn) {
  const file = path.join(runtimeDir(root), 'plugin-service.lock')
  let held = false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const t0 = Date.now()
    const maxWait = (io.waitMs ?? 5_000) + (io.bridgeWaitMs ?? 1_500) + 5_000
    for (let i = 0; i < 100_000 && !held; i++) {
      try { fs.closeSync(fs.openSync(file, 'wx')); held = true } catch (e) {
        if (e?.code !== 'EEXIST') break
        let age = 0
        try { age = Date.now() - fs.statSync(file).mtimeMs } catch { continue }
        if (age > 30_000 || Date.now() - t0 > maxWait) { try { fs.rmSync(file, { force: true }) } catch {} ; continue }
        await sleep(io.pollMs ?? 100)
      }
    }
  } catch {}
  try { return await fn() } finally { if (held) { try { fs.rmSync(file, { force: true }) } catch {} } }
}

/**
 * Görev 20 A35(1): which secret names the bridge may receive: the channel token variables (channels.*.tokenEnv plus the
 * defaults the bridge falls back to) and the keys of the SELECTED cloud voice provider. Provider API keys and every
 * other secret stay out of the bridge process. MCMATE_BRIDGE_FULL_ENV=1 restores the old behaviour.
 * Release fix 26: the cloud-free keys pass only with voice.cloud.acceptFreeTierDataUse === true (the bridge refuses the
 * free tier without that consent, so the keys are not needed before it).
 */
export function bridgeEnvNames(config, { voice = false } = {}) {
  // Release fix 29 (Y03): only ENABLED channels pass their token name (same on/off rules as bridgePlan).
  const names = new Set()
  const chs = config?.channels ?? {}
  // Same name rule as bridgePlan / the bridge's tokenOku: a name that is not an identifier falls back to the default.
  const own = (c, def) => (typeof c?.tokenEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.tokenEnv.trim()) ? c.tokenEnv.trim() : def)
  // --voice starts the bridge without --discordsuz, so the bridge tries Discord whenever enabled !== false (even without a channels.discord block).
  if (voice ? chs.discord?.enabled !== false : chs.discord && chs.discord.enabled !== false) names.add(own(chs.discord, DEFAULT_DISCORD_TOKEN_ENV))
  // Telegram: bridgePlan and the bridge's adapter take the raw name (`tokenEnv || default`), so the same name passes (V4).
  if (chs.telegram?.enabled === true) names.add(chs.telegram.tokenEnv || 'MCMATE_TELEGRAM_TOKEN')
  // Görev 22 C: cloud voice keys reach the bridge only while voice.provider selects a cloud provider (only that provider's keys).
  const provider = config?.voice?.provider
  if (provider === 'cloud-free' && config?.voice?.cloud?.acceptFreeTierDataUse === true) for (const n of ['GEMINI_API_KEY', 'GOOGLE_TTS_API_KEY']) names.add(n)
  if (provider === 'cloud-paid') names.add('ELEVENLABS_API_KEY')
  return [...names]
}

/** Preset key name for `providers.<id>.preset` entries (same source as the supervisor: presets/providers/<id>.json). */
function presetKeyName(preset) {
  const known = findPreset(preset)?.apiKeyEnv
  if (known) return known
  if (!/^[A-Za-z0-9._-]+$/.test(String(preset))) return null
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const dir of [path.join(checkout, 'packages', 'supervisor', 'presets', 'providers'), path.join(checkout, 'supervisor', 'presets', 'providers')]) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, `${preset}.json`), 'utf8'))
      if (typeof j?.apiKeyEnv === 'string' && j.apiKeyEnv) return j.apiKeyEnv
    } catch {}
  }
  return null
}

/**
 * NAME of the variable one provider entry reads its key from, or null (subscription login, harness, keyless).
 * Follows the supervisor: provider/claude-agent.ts authEnv() (a key only with `auth: api-key` or a gateway with an
 * explicit key name) and provider/presets.ts applyProviderPreset() (openai-compatible `preset` fills the key name).
 */
export function providerKeyName(p) {
  if (!p || typeof p !== 'object') return null
  const own = typeof p.apiKeyEnv === 'string' && p.apiKeyEnv ? p.apiKeyEnv : null
  if (p.adapter === 'claude-agent') return p.auth === 'api-key' || (p.baseUrl && own) ? (own ?? 'ANTHROPIC_API_KEY') : null
  if (own) return own
  return p.adapter === 'openai-compatible' && p.preset ? presetKeyName(p.preset) : null
}

/**
 * Release fix 26 (Y03): key names the standalone supervisor needs: the providers its configured ROLES use. A name is
 * allowed because of where the settings use it, not because of how it is spelled: GEMINI_API_KEY reaches the supervisor
 * only when a role's provider reads it, and reaches the bridge only as the selected voice provider's key.
 */
export function supervisorKeyNames(config) {
  const names = new Set()
  for (const r of Object.values(config?.roles ?? {})) {
    const n = r && typeof r.provider === 'string' ? providerKeyName(config?.providers?.[r.provider]) : null
    if (n) names.add(n)
  }
  return [...names]
}

/** Key name of the plugin-mode advisor's provider (supervisor plugin-companion.ts: roles.advisor, else roles.player). */
export function advisorKeyNames(config) {
  if (config?.advisor?.enabled === false) return []
  const role = config?.roles?.advisor ?? config?.roles?.player
  const n = role && typeof role.provider === 'string' ? providerKeyName(config?.providers?.[role.provider]) : null
  return n ? [n] : []
}

/** Every secret NAME the settings mention (provider keys, channel tokens, login password). Values are never read. */
export function configuredSecretNames(config) {
  const names = new Set()
  const add = (n) => { if (typeof n === 'string' && n) names.add(n) }
  for (const p of Object.values(config?.providers ?? {})) { add(p?.apiKeyEnv); add(providerKeyName(p)) }
  for (const ch of Object.values(config?.channels ?? {})) add(ch?.tokenEnv)
  add(config?.server?.loginPlugin?.passwordEnv)
  return [...names]
}

/** The install's .env merged under the caller's environment (a value set in the shell wins), before any selection. */
function mergedEnv(root, baseEnv) {
  let fileEnv = {}
  try {
    const envFile = path.join(root, ENV_FILE_NAME)
    if (fs.existsSync(envFile)) fileEnv = readEnvFile(envFile)
  } catch {}
  const out = { ...fileEnv }
  for (const [k, v] of Object.entries(baseEnv ?? {})) if (typeof v === 'string') out[k] = v
  return out
}

/**
 * Child env of the bridge. Release fix 26 (B4a/Y03/A35): the install's .env and the caller's environment are merged
 * FIRST and the role selection runs on the result, so a secret exported in the shell (or inherited from a harness) is
 * filtered exactly like one in .env. `names` = bridgeEnvNames(config); null (MCMATE_BRIDGE_FULL_ENV=1) keeps the old
 * full inheritance. MCMATE_ROOT/MCMATE_CONFIG (`planEnv`) are written last.
 */
export function bridgeChildEnv({ root, baseEnv = process.env, planEnv, names, secretNames = [], platform }) {
  const merged = mergedEnv(root, baseEnv)
  if (!names || merged.MCMATE_BRIDGE_FULL_ENV === '1') return { ...merged, ...(planEnv ?? {}) }
  const out = childEnv('voice-bridge', merged, { allow: names, secretNames, extra: planEnv ?? {}, ...(platform ? { platform } : {}) })
  // Release fix 29 (Y03): the role table always lets the two default chat token names through; they stay only when an
  // enabled channel names them (bridgeEnvNames), so web-only / Discord-only runs do not carry the other channel's token.
  const win = (platform ?? process.platform) === 'win32'
  const norm = (n) => (win ? n.toUpperCase() : n)
  const keep = new Set(names.map(norm))
  for (const k of Object.keys(out)) {
    const key = norm(k)
    if ((key === 'DISCORD_TOKEN' || key === 'MCMATE_TELEGRAM_TOKEN') && !keep.has(key) && !(k in (planEnv ?? {}))) delete out[k]
  }
  return out
}

/**
 * Child env of the event hub (Y03 + B1): it hosts the plugin-mode advisor, so it gets the advisor provider's key and
 * no other secret, and no host markers (a hub started from an editor or desktop session would otherwise make the
 * advisor's Claude child use the host's login). MCMATE_HUB_FULL_ENV=1 restores the old full inheritance.
 */
export function hubChildEnv({ root, baseEnv = process.env, names = [], secretNames = [], platform }) {
  const merged = mergedEnv(root, baseEnv)
  if (merged.MCMATE_HUB_FULL_ENV === '1') return merged
  return childEnv('event-hub', merged, { allow: names, secretNames, ...(platform ? { platform } : {}) })
}

/**
 * Child env of the standalone supervisor (`mcmate start`, Y03 + B1): provider keys of the configured roles only; chat
 * and voice secrets stay with the bridge. MCMATE_START_FULL_ENV=1 restores the old full inheritance (.env + shell).
 */
export function supervisorChildEnv({ root, baseEnv = process.env, config, extra = {}, platform }) {
  const merged = mergedEnv(root, baseEnv)
  if (merged.MCMATE_START_FULL_ENV === '1') return { ...merged, ...extra }
  return childEnv('supervisor', merged, { allow: supervisorKeyNames(config), secretNames: configuredSecretNames(config), extra, ...(platform ? { platform } : {}) })
}

/**
 * Health answer of the bridge started as `pid`. The bridge names its pid in /health; an answer with another pid, or
 * (release fix 26, C34) with no pid at all, comes from a foreign listener on the port (another install's bridge, an
 * older bridge that is still running) and does not make this start `started`. MCMATE_BRIDGE_HEALTH_REQUIRED=0 takes
 * an answer without a pid as before.
 */
export const bridgeHealthy = (h, pid, env = process.env) => Boolean(h) && (h.pid === pid || ((h.pid === undefined || h.pid === null) && env?.MCMATE_BRIDGE_HEALTH_REQUIRED === '0'))

/**
 * Starts the voice/chat bridge of a plan (plugin service and, Görev 20 C06, the standalone `mcmate start`) and keeps
 * its state in .runtime/plugin-bridge.json. The bridge is watched for `bridgeWaitMs` (default 1.5 s): exiting at once is
 * `failed` (record removed). Release fix 26 (C34): `started` needs a /health answer from the bridge; a live process
 * that has not answered yet is `starting` (still recorded, so `stop` finds it; `status` asks again). It is not killed:
 * loading the bridge can take longer than the wait on a slow machine. MCMATE_BRIDGE_HEALTH_REQUIRED=0 restores the
 * old rule (alive = started).
 * Returns { voice?: 'started'|'starting'|'failed'|'missing', spawned?: true, pid?, bridge: {state,...} }.
 * io.shouldStop(): optional; true ends the wait (and skips the spawn) because the caller is going away.
 * Release fix 26 (class 8b): `ownerPid` = the process the bridge serves (supervisor or event hub). It is written to
 * plan.bridgeOwnerFile BEFORE the "already running" check, so a running bridge follows the new owner, and a bridge
 * started here is told to watch that file: it closes itself once the owner is gone (ses bridge "owner watch").
 * MCMATE_BRIDGE_OWNER_WATCH=0 restores the old behaviour (the bridge outlives its owner until `stop`).
 */
export async function startBridge({ root, plan, io, ownerPid }) {
  const out = {}
  const base = io.env ?? process.env
  const ownerFile = plan.bridgeOwnerFile ?? (plan.bridgeStateFile ? bridgeOwnerFileFor(plan.bridgeStateFile) : null)
  const watch = base.MCMATE_BRIDGE_OWNER_WATCH !== '0' && writeBridgeOwner(ownerFile, ownerPid)
  if (plan.voice?.missing) out.voice = 'missing'
  else if (plan.voice && await ownedRecord(root, VOICE_RECORD, io.procs, io.fetch)) out.voice = 'started' // already running
  else if (plan.voice && io.shouldStop?.()) out.voice = undefined
  else if (plan.voice) {
    const planEnv = { ...(plan.voice.env ?? {}), ...(watch ? { MCMATE_SUPERVISOR_PID_FILE: ownerFile } : {}) }
    const env = bridgeChildEnv({ root, baseEnv: base, planEnv, names: plan.bridgeEnvNames, secretNames: plan.secretNames ?? [] })
    const v = spawnDetached({ spawn: io.spawn, command: plan.voice.command, args: plan.voice.args, cwd: plan.voice.cwd, root, name: 'voice-bridge', now: io.now, env })
    recordProcess(root, VOICE_RECORD, makeRecord({ pid: v.child.pid, execPath: plan.voice.command, script: plan.voice.args[0], log: v.log, port: VOICE_BRIDGE_PORT, now: io.now() }))
    out.spawned = true
    out.pid = v.child.pid
    const t0 = Date.now()
    let alive = io.procs.isAlive(v.child.pid)
    let healthy = false
    while (alive && Date.now() - t0 < (io.bridgeWaitMs ?? 1_500) && !io.shouldStop?.()) {
      if (bridgeHealthy(await getHealth(io.fetch, VOICE_BRIDGE_PORT, 300), v.child.pid, base)) { healthy = true; break }
      await sleep(io.pollMs ?? 100)
      alive = io.procs.isAlive(v.child.pid)
    }
    if (!alive) forgetProcess(root, VOICE_RECORD, v.child.pid)
    out.voice = !alive ? 'failed' : healthy || base.MCMATE_BRIDGE_HEALTH_REQUIRED === '0' ? 'started' : 'starting'
    out.log = v.log
  }
  const state = out.voice === 'started' || out.voice === 'failed' || out.voice === 'starting' ? out.voice : 'skipped'
  const reason = out.voice === 'failed' ? `bridge exited at once (log: ${out.log})`
    : out.voice === 'starting' ? `no /health answer on 127.0.0.1:${VOICE_BRIDGE_PORT} yet (log: ${out.log})`
    : plan.bridge.reason
  out.bridge = { state, channels: plan.bridge.channels, reason }
  writeBridgeState(plan.bridgeStateFile, { ...out.bridge, at: io.now().toISOString() })
  return out
}

/**
 * Stops the recorded bridge with the usual identity check. With `pid` only the bridge this caller started is stopped:
 * a record that names another pid belongs to a newer start and is left alone. Returns { name, pid, result } or null.
 */
export async function stopBridge({ root, io, pid, stateFile }) {
  const rec = readProcesses(root)[VOICE_RECORD]
  if (!rec || (pid !== undefined && rec.pid !== pid)) return null
  const v = await checkOwned(root, VOICE_RECORD, rec, io.procs, io.fetch)
  let result
  if (v.owned) result = (await io.procs.killTree(rec.pid)) ? 'killed' : 'failed'
  else result = v.reason === 'dead' ? 'gone' : 'notOurs'
  if (result !== 'failed') {
    forgetProcess(root, VOICE_RECORD, rec.pid)
    const file = stateFile ?? path.join(mcpLayout(root).installRoot, BRIDGE_STATE_FILE)
    let prev = null
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
    if (prev) writeBridgeState(file, { ...prev, state: 'stopped', at: (io.now?.() ?? new Date()).toISOString() })
  }
  return { name: VOICE_RECORD, pid: rec.pid, result }
}

/**
 * Starts the service. Returns { status: 'started'|'running'|'supervisor'|'failed', port, pid?, log?, voice? }.
 * io: { spawn, procs, fetch, now, waitMs, bridgeWaitMs }.
 */
export async function serviceStart({ root, configFile, config, voice = false, bridge = true, io }) {
  const plan = servicePlan({ root, configFile, config, execPath: io.execPath, voice, bridge, env: io.env ?? process.env, ...(io.exists ? { exists: io.exists } : {}) })
  return withStartLock(root, io, async () => {
    const running = await ownedRecord(root, HUB_RECORD, io.procs, io.fetch)
    if (running) {
      const out = { status: 'running', port: plan.port, pid: running.pid }
      // Release fix 26: our hub runs but the bridge it should have is gone (it crashed or was closed by hand). The
      // start used to answer "running" and leave voice/chat dead until a full stop + start. The bridge is started
      // again for this hub; one that is recorded and alive (also while still starting) is left alone.
      // MCMATE_PLUGIN_BRIDGE_REVIVE=0 = the old answer.
      if (plan.voice && !plan.voice.missing && (io.env ?? process.env).MCMATE_PLUGIN_BRIDGE_REVIVE !== '0' && !(await ownedRecord(root, VOICE_RECORD, io.procs, io.fetch))) {
        const b = await startBridge({ root, plan, io, ownerPid: running.pid })
        if (b.spawned) out.bridgeRestarted = true
        if (b.voice) out.voice = b.voice
        out.bridge = b.bridge
      }
      return out
    }
    const health = await getHealth(io.fetch, plan.port, 800)
    if (health && health.service !== SERVICE_NAME) return { status: 'supervisor', port: plan.port }
    // A healthy hub we have no record of (started by an earlier version or another checkout): use it, do not spawn a
    // second one that can only fail on the busy port.
    if (health && health.service === SERVICE_NAME) return { status: 'running', port: plan.port, pid: health.pid, recorded: false }
    // Release fix 26 (Y03/B1): the hub no longer inherits the caller's whole environment. The hub itself selects
    // what it loads from --env-file (event-hub.mjs), with the same role.
    const hubEnv = hubChildEnv({ root, baseEnv: io.env ?? process.env, names: plan.hubEnvNames ?? [], secretNames: plan.secretNames ?? [] })
    // Görev 30: the hub's companion (compiled supervisor) finds the install root from MCMATE_ROOT; a packaged install
    // hands over the resolved root (it may come from --root, or from the user's data folder).
    if (PACKAGED) hubEnv.MCMATE_ROOT = root
    const { child, log } = spawnDetached({ spawn: io.spawn, command: plan.hub.command, args: plan.hub.args, cwd: root, root, name: 'event-hub', now: io.now, env: hubEnv })
    recordProcess(root, HUB_RECORD, makeRecord({ pid: child.pid, execPath: plan.hub.command, script: HUB_SCRIPT, log, port: plan.port, now: io.now() }))
    const t0 = Date.now()
    let ok = false
    while (Date.now() - t0 < (io.waitMs ?? 5_000)) {
      const h = await getHealth(io.fetch, plan.port, 500)
      if (h && h.service === SERVICE_NAME && h.pid === child.pid) { ok = true; break }
      if (!io.procs.isAlive(child.pid)) break
      await sleep(io.pollMs ?? 100)
    }
    if (!ok) {
      // Görev 20 A21/C34: a hub that is still starting is stopped; leaving it unrecorded made it unstoppable.
      if (io.procs.isAlive(child.pid)) { try { await io.procs.killTree(child.pid) } catch {} }
      forgetProcess(root, HUB_RECORD, child.pid)
      return { status: 'failed', port: plan.port, log }
    }
    const out = { status: 'started', port: plan.port, pid: child.pid, log }
    // Class 8b / S3: the bridge of plugin mode serves this hub and ends with it (idle exit, stop, crash).
    const b = await startBridge({ root, plan, io, ownerPid: child.pid })
    if (b.voice) out.voice = b.voice
    out.bridge = b.bridge
    return out
  })
}

/** Stops the hub (POST /shutdown with its key, then kill) and the voice bridge we started. */
export async function serviceStop({ root, config, io }) {
  const out = []
  for (const name of [VOICE_RECORD, HUB_RECORD]) {
    const rec = await ownedRecord(root, name, io.procs, io.fetch)
    if (!rec) continue
    if (name === HUB_RECORD) {
      const keyFile = path.join(mcpLayout(root).installRoot, HUB_KEY_FILE)
      let key = ''
      try { key = fs.readFileSync(keyFile, 'utf8').trim() } catch {}
      try { await io.fetch(`http://127.0.0.1:${rec.port ?? config?.eventApi?.port ?? DEFAULT_EVENT_PORT}/shutdown`, { method: 'POST', headers: { [KEY_HEADER]: key }, signal: AbortSignal.timeout(2000) }) } catch {}
      const t0 = Date.now()
      while (io.procs.isAlive(rec.pid) && Date.now() - t0 < (io.graceMs ?? 3_000)) await sleep(io.pollMs ?? 100)
    }
    let result = 'stopped'
    if (io.procs.isAlive(rec.pid)) {
      // Görev 20 C16: identity again right before the kill (the PID may have been reused during the wait).
      const again = await checkOwned(root, name, rec, io.procs, io.fetch)
      if (again.owned) result = (await io.procs.killTree(rec.pid)) ? 'killed' : 'failed'
      else result = again.reason === 'dead' ? 'stopped' : 'notOurs'
    }
    if (result !== 'failed') forgetProcess(root, name, rec.pid)
    out.push({ name, pid: rec.pid, result })
  }
  return out
}

export async function serviceStatus({ root, config, io }) {
  const port = config?.eventApi?.port ?? DEFAULT_EVENT_PORT
  const hub = await ownedRecord(root, HUB_RECORD, io.procs, io.fetch)
  const voice = await ownedRecord(root, VOICE_RECORD, io.procs, io.fetch)
  const health = await getHealth(io.fetch, port, 800)
  let bridgeState = null
  try { bridgeState = JSON.parse(fs.readFileSync(path.join(mcpLayout(root).installRoot, BRIDGE_STATE_FILE), 'utf8')) } catch {}
  // Release fix 26 (C34): the recorded bridge is asked now; the state file only says what the start saw.
  const healthy = voice ? bridgeHealthy(await getHealth(io.fetch, voice.port ?? VOICE_BRIDGE_PORT, 800), voice.pid, io.env ?? process.env) : false
  const live = (s) => {
    if (s !== 'started' && s !== 'starting') return s
    return !voice ? 'stopped' : healthy ? 'started' : 'starting'
  }
  return {
    port,
    hub: hub ? { pid: hub.pid, events: health?.service === SERVICE_NAME ? health.events : null } : null,
    voiceBridge: voice ? { pid: voice.pid, healthy } : null,
    bridge: bridgeState ? { ...bridgeState, state: live(bridgeState.state) } : null,
    supervisor: Boolean(health && health.service !== SERVICE_NAME),
  }
}
