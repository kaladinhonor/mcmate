// `mcmate setup` (TASARIM §4, §19, §20). Görev 39: the interactive wizard lives in wizard.mjs (six steps, lists, masked
// keys; UI in ui.mjs). Interactive mode asks the questions and builds an answers object; `--answers file.json` supplies the same object
// directly (tests and scripted installs). Both paths go through buildConfig(), which validates and produces:
//   config.json  version 1, English keys, env var NAMES only (never a key)
//   .env         secret values, mode 600, never printed
// Subscription-login providers are added only after the user types RISK_PHRASE to the risk warning.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { Writable } from 'node:stream'
import { ENV_NAME, GATEWAY_PLAYER_ADAPTERS, RISK_PHRASE, findPreset, providerEntry, riskAccepted } from './providers.mjs'
import { isLoopbackHostName } from './mcp-launch.mjs'
import { ENV_FILE_NAME, ensureRoot, loadSchema, readConfig, writeConfig, writeEnvSecrets } from './config-store.mjs'
import { VOICE_MIN_NODE, versionAtLeast, voiceChecks, voiceWanted } from './doctor.mjs'
import { looksLikeKey } from './key-check.mjs'

export const SETUP_ROLES = Object.freeze(['player', 'advisor'])
export const MC_NAME = /^[A-Za-z0-9_]{3,16}$/
export const DISCORD_ID = /^\d{15,22}$/
const LANG = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/
export const BASE_URL = /^https?:\/\/\S+$/
/** Chat identities (= supervisor settings schema PersonSchema.identities): channel id -> user id, exact match. */
const IDENTITY_CHANNEL = /^[a-z][a-z0-9_-]{1,23}$/
const IDENTITY_VALUE = /^\S{1,128}$/
/** Player adapters served through the Anthropic translation gateway (one list: providers.mjs). */
export { GATEWAY_PLAYER_ADAPTERS }
/** Default env var NAME for the login-plugin (AuthMe) password. */
export const DEFAULT_LOGIN_PASSWORD_ENV = 'MCMATE_LOGIN_PASSWORD'
export const DEFAULT_MAX_CALLS_PER_HOUR = 400
/**
 * Görev 39: the login-plugin password typed in the wizard (masked) travels under this symbol key, so it goes to .env but
 * never into an answers file (JSON drops symbol keys) and an answers file cannot carry one (as before).
 */
export const LOGIN_PASSWORD = Symbol('loginPassword')
/** Loopback hosts need no owner-permission confirmation (the user's own machine). Same rule as mcp-launch / supervisor
 * settings/connection.ts isLoopbackHost; an unset host is not assumed to be loopback here. */
export const isLoopback = (h) => h != null && isLoopbackHostName(h)

/** Validation failure with an i18n key (`setup.error.<code>`) and its variables. */
export class SetupError extends Error {
  constructor(code, vars = {}) {
    super(`${code} ${JSON.stringify(vars)}`)
    this.name = 'SetupError'
    this.code = code
    this.vars = vars
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Görev 40 (Codex 9 E01): a variable NAME from the answers. A value shaped like a key is refused first (an AIza… key
 * is also a valid name); no error repeats the value, only the field it came from.
 */
function envNameOf(value, field) {
  if (looksLikeKey(value)) throw new SetupError('envNameIsKey', { field, length: String(value).length })
  if (!ENV_NAME.test(value)) throw new SetupError('envName', { field })
  return value
}
const str = (v) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim())

/**
 * Pure: answers object -> { config, secrets, logins }.
 * secrets: { ENV_NAME: value | undefined } (undefined = add an empty line for the user to fill in).
 * logins: provider ids that still need `mcmate login --provider <id>`.
 */
/**
 * Görev 34 / Codex 6 B02: the idle-play answer. Missing (undefined) = on; otherwise only true, false or
 * { "enabled": true|false } (no other key). Anything else (null, {}, { "enable": false }, "false", 0) is refused.
 */
export function autonomyFromAnswers(au) {
  if (au === undefined) return true
  if (typeof au === 'boolean') return au
  if (isObj(au) && Object.keys(au).length === 1 && typeof au.enabled === 'boolean') return au.enabled
  throw new SetupError('autonomy', { value: JSON.stringify(au) })
}

export function buildConfig(answers, { now = () => new Date() } = {}) {
  if (!isObj(answers)) throw new SetupError('answersObject')
  const language = str(answers.language) || 'en'
  if (!LANG.test(language)) throw new SetupError('language', { value: language })

  const config = { version: 1, language }
  const secrets = {}
  const logins = []

  // Providers
  const list = Array.isArray(answers.providers) ? answers.providers : []
  if (!list.length) throw new SetupError('noProviders')
  config.providers = {}
  for (const p of list) {
    const presetId = str(isObj(p) ? (p.preset ?? p.id) : p)
    const preset = findPreset(presetId)
    if (!preset) throw new SetupError('unknownProvider', { id: presetId })
    const id = str(isObj(p) && p.id ? p.id : preset.id)
    if (!/^[A-Za-z0-9][\w-]*$/.test(id)) throw new SetupError('providerId', { id })
    if (config.providers[id]) throw new SetupError('duplicateProvider', { id })
    if (preset.subscriptionLogin && !riskAccepted(isObj(p) ? p.acceptRisk : undefined)) throw new SetupError('riskNotAccepted', { id, phrase: RISK_PHRASE })
    const apiKeyEnv = isObj(p) && p.apiKeyEnv !== undefined ? str(p.apiKeyEnv) : undefined
    if (apiKeyEnv !== undefined) envNameOf(apiKeyEnv, `providers.${id}.apiKeyEnv`)
    const command = isObj(p) && p.command ? str(p.command) : undefined
    if (command && (!preset.harness || /[\r\n"]/.test(command))) throw new SetupError('harnessCommand', { id, value: command })
    const baseUrl = isObj(p) && p.baseUrl ? str(p.baseUrl) : undefined
    if (baseUrl && !BASE_URL.test(baseUrl)) throw new SetupError('baseUrl', { value: baseUrl })
    if (!baseUrl && preset.needsBaseUrl) throw new SetupError('baseUrlMissing', { id })
    const entry = providerEntry(preset, { apiKeyEnv, baseUrl, acceptedAt: now().toISOString(), ...(command ? { command } : {}) })
    config.providers[id] = entry
    if (entry.apiKeyEnv) {
      const key = isObj(p) && typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey.trim() : undefined
      if (!(entry.apiKeyEnv in secrets) || key !== undefined) secrets[entry.apiKeyEnv] = key
    }
    if (preset.subscriptionLogin) logins.push(id)
  }

  // Roles
  const roles = isObj(answers.roles) ? answers.roles : {}
  const firstProvider = Object.keys(config.providers)[0]
  config.roles = {}
  for (const role of SETUP_ROLES) {
    const r = isObj(roles[role]) ? roles[role] : {}
    const provider = str(r.provider) || firstProvider
    if (!config.providers[provider]) throw new SetupError('roleProvider', { role, id: provider })
    const model = str(r.model) || 'auto'
    if (model === 'auto' && config.providers[provider].adapter && ['opencode-serve', 'codex-app-server'].includes(config.providers[provider].adapter))
      throw new SetupError('harnessModel', { role, id: provider })
    // C05: a non-Anthropic player runs through the translation gateway, which needs a concrete model name.
    if (role === 'player' && model === 'auto' && GATEWAY_PLAYER_ADAPTERS.includes(config.providers[provider].adapter))
      throw new SetupError('gatewayModel', { role, id: provider })
    config.roles[role] = { provider, model }
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(str(r.effort))) config.roles[role].effort = str(r.effort)
    if (r.autoUpgrade !== undefined) config.roles[role].autoUpgrade = Boolean(r.autoUpgrade)
  }
  for (const role of ['researcher', 'summarizer']) {
    const r = roles[role]
    if (!isObj(r)) continue
    const provider = str(r.provider) || firstProvider
    if (!config.providers[provider]) throw new SetupError('roleProvider', { role, id: provider })
    config.roles[role] = { provider, model: str(r.model) || 'auto' }
  }

  // Server
  const s = isObj(answers.server) ? answers.server : {}
  const server = { host: str(s.host) || '127.0.0.1' }
  if (s.port !== undefined && s.port !== '') {
    const port = Number(s.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SetupError('port', { value: s.port })
    server.port = port
  }
  if (str(s.version)) server.version = str(s.version)
  const auth = str(s.auth) || 'offline'
  if (!['offline', 'microsoft'].includes(auth)) throw new SetupError('auth', { value: auth })
  server.auth = auth
  if (str(s.username)) {
    if (!MC_NAME.test(str(s.username))) throw new SetupError('mcName', { value: str(s.username) })
    server.username = str(s.username)
  }
  // Login plugin (AuthMe and similar): the config holds only the NAME of the env var with the bot's password. The
  // password goes to .env (wizard, masked) or an empty `NAME=` line is added there to fill in.
  const lp = s.loginPlugin
  if (isObj(lp) ? lp.enabled !== false : lp === true) {
    const passwordEnv = str(isObj(lp) ? lp.passwordEnv : '') || DEFAULT_LOGIN_PASSWORD_ENV
    envNameOf(passwordEnv, 'server.loginPlugin.passwordEnv')
    const kind = str(isObj(lp) ? lp.kind : '') || 'authme'
    if (!['authme', 'other'].includes(kind)) throw new SetupError('loginPluginKind', { value: kind })
    server.loginPlugin = { kind, passwordEnv }
    // Görev 39: the wizard may ask the password (masked); like a key it goes only to .env, never to the settings.
    const pw = isObj(lp) && typeof lp[LOGIN_PASSWORD] === 'string' && lp[LOGIN_PASSWORD].trim() ? lp[LOGIN_PASSWORD].trim() : undefined
    if (!(passwordEnv in secrets) || pw !== undefined) secrets[passwordEnv] = pw
  }
  // Server owner's permission to run a bot: recorded with a timestamp. `true`, or the host name typed again.
  // Görev 40 (Codex 9 E02): always recorded for this host AND port. `true` (older answers) binds to them; an object
  // naming another host or port is an error, never silently moved to this server.
  const perm = s.ownerPermission
  const port = server.port ?? 25565
  if (isObj(perm) && perm.confirmed === true && ((str(perm.host) && str(perm.host).toLowerCase() !== server.host.toLowerCase()) || (perm.port !== undefined && Number(perm.port) !== port))) {
    throw new SetupError('permissionTarget', { host: server.host, port })
  }
  if (perm === true || (typeof perm === 'string' && perm.trim() && perm.trim().toLowerCase() === server.host.toLowerCase()) || (isObj(perm) && perm.confirmed === true)) {
    server.ownerPermission = { confirmed: true, confirmedAt: str(isObj(perm) ? perm.confirmedAt : '') || now().toISOString(), host: server.host, port }
  } else if (perm !== undefined && perm !== false && perm !== '') throw new SetupError('permissionHost', { host: server.host })
  // Microsoft login: one-time device code + persistent token cache (only the cache folder is configured).
  if (auth === 'microsoft' && isObj(s.microsoftLogin) && str(s.microsoftLogin.cacheDir)) {
    server.microsoftLogin = { method: 'device-code', cacheDir: str(s.microsoftLogin.cacheDir) }
  }
  config.server = server
  const permissionMissing = !isLoopback(server.host) && !server.ownerPermission

  // Hourly budget (budgets.player)
  const b = isObj(answers.budget) ? answers.budget : null
  if (b) {
    const player = {}
    if (b.maxCallsPerHour !== undefined && b.maxCallsPerHour !== '') {
      const n = Number(b.maxCallsPerHour)
      if (!Number.isInteger(n) || n < 1) throw new SetupError('budgetCalls', { value: b.maxCallsPerHour })
      player.maxCallsPerHour = n
    }
    if (b.maxUsdPerHour !== undefined && b.maxUsdPerHour !== '' && b.maxUsdPerHour !== null) {
      const n = Number(b.maxUsdPerHour)
      if (!Number.isFinite(n) || n <= 0) throw new SetupError('budgetUsd', { value: b.maxUsdPerHour })
      player.maxUsdPerHour = n
    }
    if (Object.keys(player).length) config.budgets = { player }
    // Görev 27: day / month spend limits (persistent spend ledger, data/spend-ledger.json); the Colab notebook sets these.
    for (const key of ['dailyUsd', 'monthlyUsd']) {
      if (b[key] === undefined || b[key] === '' || b[key] === null) continue
      const n = Number(b[key])
      if (!Number.isFinite(n) || n <= 0) throw new SetupError('budgetPeriodUsd', { key, value: b[key] })
      config.budgets = { ...(config.budgets ?? {}), [key]: n }
    }
  }

  // Görev 34: idle play (autonomy.enabled). Without it the bot acts only on events (a message, a finished job), so
  // alone on a server it waits. The wizard asks with yes as the default (Enter keeps it on);
  // an answers file without the key means on. Turn it off later with `mcmate config set autonomy.enabled false`.
  config.autonomy = { enabled: autonomyFromAnswers(answers.autonomy) }

  // Bot name
  if (str(answers.botName)) config.botName = str(answers.botName)

  // Owner + friends
  const o = isObj(answers.owner) ? answers.owner : {}
  config.owner = {}
  if (str(o.minecraftName)) {
    if (!MC_NAME.test(str(o.minecraftName))) throw new SetupError('mcName', { value: str(o.minecraftName) })
    config.owner.minecraftName = str(o.minecraftName)
  }
  if (str(o.displayName)) config.owner.displayName = str(o.displayName)
  if (server.username && config.owner.minecraftName && server.username.toLowerCase() === config.owner.minecraftName.toLowerCase()) {
    throw new SetupError('botIsOwner', { value: server.username })
  }
  config.people = []
  // Görev 15 EK 2 + Görev 20 C11: an owner with a Minecraft name is always a person with role owner, so in-game
  // verified messages and Discord/chat identities resolve to the owner role (the supervisor checks people[]).
  if (config.owner.minecraftName) {
    const me = { minecraftName: config.owner.minecraftName, role: 'owner' }
    if (config.owner.displayName) me.displayName = config.owner.displayName
    if (str(o.discordId)) {
      if (!DISCORD_ID.test(str(o.discordId))) throw new SetupError('discordId', { value: str(o.discordId) })
      me.discordId = str(o.discordId)
    }
    const ids = identitiesOf(o)
    if (ids) me.identities = ids
    config.people.push(me)
  }
  const seen = new Set(config.owner.minecraftName ? [config.owner.minecraftName.toLowerCase()] : [])
  for (const f of Array.isArray(answers.friends) ? answers.friends : []) {
    const name = str(isObj(f) ? f.minecraftName : f)
    if (!MC_NAME.test(name)) throw new SetupError('mcName', { value: name })
    if (seen.has(name.toLowerCase())) throw new SetupError('duplicatePerson', { value: name })
    seen.add(name.toLowerCase())
    // Roles (Görev 15 EK 2): friend (default), trusted (friend + research), guest (chat only). One owner only.
    const role = isObj(f) && ['friend', 'trusted', 'guest'].includes(str(f.role)) ? str(f.role) : 'friend'
    const person = { minecraftName: name, role }
    if (isObj(f) && str(f.displayName)) person.displayName = str(f.displayName)
    if (isObj(f) && str(f.discordId)) {
      if (!DISCORD_ID.test(str(f.discordId))) throw new SetupError('discordId', { value: str(f.discordId) })
      person.discordId = str(f.discordId)
    }
    if (isObj(f) && Array.isArray(f.sttAliases)) person.sttAliases = f.sttAliases.map(str).filter(Boolean)
    const fids = isObj(f) ? identitiesOf(f) : null
    if (fids) person.identities = fids
    config.people.push(person)
  }

  // Discord (optional)
  const d = answers.discord
  if (isObj(d) && d.enabled !== false) {
    const tokenEnv = str(d.tokenEnv) || 'DISCORD_TOKEN'
    envNameOf(tokenEnv, 'discord.tokenEnv')
    const discord = { tokenEnv }
    for (const k of ['guildId', 'voiceChannelId', 'textChannelId']) {
      if (!str(d[k])) continue
      if (!DISCORD_ID.test(str(d[k]))) throw new SetupError('discordId', { value: str(d[k]) })
      discord[k] = str(d[k])
    }
    config.channels = { discord }
    const tokenValue = typeof d.token === 'string' && d.token.trim() ? d.token.trim() : undefined
    if (!(tokenEnv in secrets) || tokenValue !== undefined) secrets[tokenEnv] = tokenValue
  }

  // Voice (optional)
  const v = answers.voice
  if (isObj(v) && v.enabled !== false) {
    const voice = {}
    const vl = str(v.language)
    if (vl) {
      if (!LANG.test(vl)) throw new SetupError('language', { value: vl })
      voice.language = vl
    }
    const wake = Array.isArray(v.wakeWords) ? v.wakeWords.map(str).filter(Boolean) : config.botName ? [config.botName] : []
    if (wake.length) voice.wakeWords = wake
    if (str(v.sttModel)) voice.stt = { model: str(v.sttModel) }
    if (str(v.ttsEngine)) voice.tts = { engine: str(v.ttsEngine) }
    config.voice = voice
  }

  return { config, secrets, logins, permissionMissing }
}

/** Validated copy of `answers.<person>.identities` ({ channel: userId }), or null when absent/empty. */
function identitiesOf(p) {
  if (!isObj(p.identities)) return null
  const out = {}
  for (const [channel, raw] of Object.entries(p.identities)) {
    const value = str(raw)
    if (!IDENTITY_CHANNEL.test(channel) || !IDENTITY_VALUE.test(value)) throw new SetupError('identity', { channel, value })
    out[channel] = value
  }
  return Object.keys(out).length ? out : null
}

/**
 * Validates (schema when available), then writes config + .env. Returns { configFile, envFile, secretNames, logins }.
 * Throws SetupError('exists') when the config exists and `force` is false.
 */
export async function writeSetup(answers, { root, configFile, force = false, now } = {}) {
  const built = buildConfig(answers, { now })
  if (fs.existsSync(configFile) && !force) throw new SetupError('exists', { file: configFile })
  const schema = await loadSchema(root)
  if (schema) {
    const issues = schema.validate(built.config)
    if (issues.length) throw new SetupError('schema', { issues: issues.join('; ') })
  }
  // Görev 30: a packaged install's root (the user's data folder) may not exist yet: setup is its first writer.
  if (root && !fs.existsSync(root)) ensureRoot(root)
  const envFile = path.join(root, ENV_FILE_NAME)
  const secretNames = Object.keys(built.secrets).length ? writeEnvSecrets(envFile, built.secrets) : []
  writeConfig(configFile, built.config)
  return { configFile, envFile, secretNames, logins: built.logins, validated: Boolean(schema), config: built.config, permissionMissing: built.permissionMissing }
}

/** Reads cached model ids for one configured provider from <root>/.runtime/models-cache.json (no network). */
export function cachedModels(root, providerId) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(root, '.runtime', 'models-cache.json'), 'utf8'))
    const models = c?.providers?.[providerId]?.models
    return Array.isArray(models) ? models.map((m) => m?.id).filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- interactive prompter

/** Readline prompter with a hidden-input mode for secrets. */
export function createPrompter({ input = process.stdin, output = process.stdout } = {}) {
  let muted = false
  const sink = new Writable({
    write(chunk, enc, cb) {
      if (!muted) output.write(chunk, enc)
      cb()
    },
  })
  const rl = readline.createInterface({ input, output: sink, terminal: Boolean(input.isTTY) })
  return {
    async ask(question, def) {
      const suffix = def !== undefined && def !== '' ? ` [${def}]` : ''
      const a = (await rl.question(`${question}${suffix}: `)).trim()
      return a === '' && def !== undefined ? String(def) : a
    },
    /** Hidden input: nothing typed is echoed. */
    async secret(question) {
      output.write(`${question}: `)
      muted = true
      try {
        return (await rl.question('')).trim()
      } finally {
        muted = false
        output.write('\n')
      }
    },
    say(line = '') {
      output.write(`${line}\n`)
    },
    close() {
      rl.close()
    },
  }
}

/** Interactive wizard (Görev 39): wizard.mjs. */
export { askAnswers } from './wizard.mjs'

/**
 * Görev 26 Y15: lines for the wizard after the voice step: the selected voice parts that are missing (same checks as
 * `mcmate doctor`: local speech-to-text model, wake-word model, text-to-speech Python environment, cloud keys), each
 * with where it goes and the command. [] when everything needed is there or voice is not configured.
 */
export async function voiceSetupNotes({ t, config, root, env = {}, check, platform, nodeVersion = process.versions.node } = {}) {
  if (!root) return []
  let lines = []
  try { lines = (await voiceChecks({ cfg: config, root, env, check, ...(platform ? { platform } : {}) })).filter((c) => c.level !== 'ok') } catch { return [] }
  // Görev 38: the Node check of `mcmate doctor` (node.voice) said here too. npm only warns (EBADENGINE of
  // @discordjs/voice) and `mcmate start` refuses later; the wizard is where the user can still act on it.
  try {
    if (voiceWanted(config) && !versionAtLeast(nodeVersion, VOICE_MIN_NODE)) lines.unshift({ key: 'doctor.node.voiceOld', vars: { version: nodeVersion, min: VOICE_MIN_NODE } })
  } catch {}
  if (!lines.length) return []
  return [t('setup.voice.missing'), ...lines.map((c) => `  - ${t(c.key, c.vars)}`)]
}

/** Loads an answers file (JSON). */
export function readAnswers(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    throw new SetupError('answersFile', { file, message: e.message })
  }
}

export { readConfig }
