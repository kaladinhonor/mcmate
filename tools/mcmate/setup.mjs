// `mcmate setup` wizard (TASARIM §4, §19, §20). node:readline only, no dependencies.
// Interactive mode asks the questions and builds an answers object; `--answers file.json` supplies the same object
// directly (tests and scripted installs). Both paths go through buildConfig(), which validates and produces:
//   config.json  version 1, English keys, env var NAMES only (never a key)
//   .env         secret values, mode 600, never printed
// Subscription-login providers are added only after the user types RISK_PHRASE to the risk warning.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { Writable } from 'node:stream'
import { ENV_NAME, GATEWAY_PLAYER_ADAPTERS, HARNESS_CHOICES, PROVIDER_PRESETS, RISK_PHRASE, findPreset, providerEntry, riskAccepted } from './providers.mjs'
import { isLoopbackHostName } from './mcp-launch.mjs'
import { ENV_FILE_NAME, ensureRoot, loadSchema, readConfig, writeConfig, writeEnvSecrets } from './config-store.mjs'
import { VOICE_MIN_NODE, versionAtLeast, voiceChecks, voiceWanted } from './doctor.mjs'

export const SETUP_ROLES = Object.freeze(['player', 'advisor'])
const MC_NAME = /^[A-Za-z0-9_]{3,16}$/
const DISCORD_ID = /^\d{15,22}$/
const LANG = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/
const BASE_URL = /^https?:\/\/\S+$/
/** Chat identities (= supervisor settings schema PersonSchema.identities): channel id -> user id, exact match. */
const IDENTITY_CHANNEL = /^[a-z][a-z0-9_-]{1,23}$/
const IDENTITY_VALUE = /^\S{1,128}$/
/** Player adapters served through the Anthropic translation gateway (one list: providers.mjs). */
export { GATEWAY_PLAYER_ADAPTERS }
/** Default env var NAME for the login-plugin (AuthMe) password. */
export const DEFAULT_LOGIN_PASSWORD_ENV = 'MCMATE_LOGIN_PASSWORD'
export const DEFAULT_MAX_CALLS_PER_HOUR = 400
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
    if (apiKeyEnv !== undefined && !ENV_NAME.test(apiKeyEnv)) throw new SetupError('envName', { value: apiKeyEnv })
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
  // Login plugin (AuthMe and similar): only the NAME of the env var that holds the bot's password; the password
  // itself never enters the config, the answers or the wizard (an empty `NAME=` line is added to .env to fill in).
  const lp = s.loginPlugin
  if (isObj(lp) ? lp.enabled !== false : lp === true) {
    const passwordEnv = str(isObj(lp) ? lp.passwordEnv : '') || DEFAULT_LOGIN_PASSWORD_ENV
    if (!ENV_NAME.test(passwordEnv)) throw new SetupError('envName', { value: passwordEnv })
    const kind = str(isObj(lp) ? lp.kind : '') || 'authme'
    if (!['authme', 'other'].includes(kind)) throw new SetupError('loginPluginKind', { value: kind })
    server.loginPlugin = { kind, passwordEnv }
    if (!(passwordEnv in secrets)) secrets[passwordEnv] = undefined
  }
  // Server owner's permission to run a bot: recorded with a timestamp. `true`, or the host name typed again.
  const perm = s.ownerPermission
  if (perm === true || (typeof perm === 'string' && perm.trim() && perm.trim().toLowerCase() === server.host.toLowerCase()) || (isObj(perm) && perm.confirmed === true)) {
    server.ownerPermission = { confirmed: true, confirmedAt: str(isObj(perm) ? perm.confirmedAt : '') || now().toISOString(), host: server.host }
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
    if (!ENV_NAME.test(tokenEnv)) throw new SetupError('envName', { value: tokenEnv })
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

const YES = /^(y|yes|e|evet)$/i

/** Interactive wizard; returns an answers object for writeSetup(). `makeT(lang)` returns a translator. */
export async function askAnswers({ prompter: p, makeT, initialLanguage = 'en', root, voiceEnv = {} }) {
  let t = makeT(initialLanguage)
  const yesNo = async (q, def = false) => {
    const a = await p.ask(`${q} (${t('setup.yesNo')})`, def ? t('setup.yes') : t('setup.no'))
    return YES.test(a) || a.toLowerCase() === t('setup.yes').toLowerCase()
  }
  const answers = {}

  p.say(t('setup.welcome'))
  // 1. Language
  for (;;) {
    const l = (await p.ask(t('setup.ask.language'), initialLanguage)).toLowerCase()
    if (['en', 'tr'].includes(l)) { answers.language = l; break }
    p.say(t('setup.invalidChoice'))
  }
  t = makeT(answers.language)

  // 2. How the player runs: API key / local model / installed harness (Görev 15 EK 1)
  p.say(`\n${t('setup.section.playerMode')}`)
  const modes = ['api-key', 'local', 'harness']
  modes.forEach((m, i) => p.say(`  ${i + 1}. ${t(`setup.playerMode.${m}`)}`))
  let mode
  for (;;) {
    const a = (await p.ask(t('setup.ask.playerMode'), '1')).toLowerCase()
    mode = /^\d+$/.test(a) ? modes[Number(a) - 1] : modes.find((m) => m === a)
    if (mode) break
    p.say(t('setup.invalidChoice'))
  }
  answers.playerMode = mode
  p.say(t('setup.deepseekHint'))
  answers.providers = []
  // A45-1: free-text answers are checked where they are asked (same rules as buildConfig), not only at the end.
  const askBaseUrl = async (id, def) => {
    for (;;) {
      const u = await p.ask(t('setup.ask.baseUrl', { id }), def)
      if (BASE_URL.test(u)) return u
      p.say(t('setup.error.baseUrl', { value: u }))
    }
  }
  if (mode === 'local') answers.providers.push({ preset: 'ollama', baseUrl: await askBaseUrl('ollama', findPreset('ollama').baseUrl) })
  if (mode === 'harness') {
    const names = Object.keys(HARNESS_CHOICES)
    names.forEach((n, i) => p.say(`  ${i + 1}. ${t(`setup.harness.${n}`)}`))
    let h
    for (;;) {
      const a = (await p.ask(t('setup.ask.harness'), '1')).toLowerCase()
      h = /^\d+$/.test(a) ? names[Number(a) - 1] : names.find((n) => n === a)
      if (h) break
      p.say(t('setup.invalidChoice'))
    }
    const pr = findPreset(HARNESS_CHOICES[h])
    if (pr.subscriptionLogin) {
      p.say(`\n${t('setup.subscription.warning')}`)
      const typed = await p.ask(t('setup.subscription.confirm', { phrase: RISK_PHRASE }))
      if (riskAccepted(typed)) {
        answers.providers.push({ preset: pr.id, acceptRisk: RISK_PHRASE })
        p.say(t(`setup.login.${pr.loginHint}`))
      } else p.say(t('setup.subscription.skipped', { id: pr.id }))
    } else {
      p.say(t(`setup.harness.${h}.login`))
      const command = await p.ask(t('setup.ask.harnessCommand', { id: pr.id }), pr.command)
      answers.providers.push({ preset: pr.id, ...(command && command !== pr.command ? { command } : {}) })
    }
  }

  // 3. Providers (API keys; also extra providers for the advisor in local/harness mode)
  p.say(`\n${t('setup.section.providers')}`)
  PROVIDER_PRESETS.forEach((pr, i) => p.say(`  ${String(i + 1).padStart(2)}. ${pr.id.padEnd(22)} ${t(`provider.${pr.id}`)}`))
  let askMore = !answers.providers.length || (await yesNo(t('setup.ask.moreProviders')))
  while (askMore) {
    askMore = false
    const pick = await p.ask(t('setup.ask.providers'), '1')
    const chosen = []
    for (const tok of pick.split(/[\s,]+/).filter(Boolean)) {
      const pr = /^\d+$/.test(tok) ? PROVIDER_PRESETS[Number(tok) - 1] : findPreset(tok)
      if (!pr) { p.say(t('setup.unknownProvider', { id: tok })); chosen.length = 0; break }
      if (!chosen.includes(pr)) chosen.push(pr)
    }
    for (const pr of chosen) {
      const entry = { preset: pr.id }
      if (pr.subscriptionLogin) {
        p.say(`\n${t('setup.subscription.warning')}`)
        const typed = await p.ask(t('setup.subscription.confirm', { phrase: RISK_PHRASE }))
        if (!riskAccepted(typed)) { p.say(t('setup.subscription.skipped', { id: pr.id })); continue }
        entry.acceptRisk = RISK_PHRASE
        p.say(t(`setup.login.${pr.loginHint}`))
        answers.providers.push(entry)
        continue
      }
      if (pr.keyPage) p.say(t('setup.keyPage', { id: pr.id, url: pr.keyPage }))
      if (pr.needsBaseUrl || pr.baseUrl) entry.baseUrl = await askBaseUrl(pr.id, pr.baseUrl ?? '')
      if (!pr.noKey) {
        for (;;) {
          entry.apiKeyEnv = await p.ask(t('setup.ask.apiKeyEnv', { id: pr.id }), pr.apiKeyEnv)
          if (ENV_NAME.test(entry.apiKeyEnv)) break
          p.say(t('setup.error.envName', { value: entry.apiKeyEnv }))
        }
        const key = await p.secret(t('setup.ask.apiKey', { env: entry.apiKeyEnv }))
        if (key) entry.apiKey = key
      }
      answers.providers.push(entry)
    }
    if (!answers.providers.length) {
      p.say(t('setup.error.noProviders'))
      askMore = true
    }
  }

  // 3. Model per role
  p.say(`\n${t('setup.section.roles')}`)
  const ids = answers.providers.map((e) => e.id ?? e.preset)
  answers.roles = {}
  for (const role of SETUP_ROLES) {
    let provider
    for (;;) {
      provider = await p.ask(t('setup.ask.roleProvider', { role: t(`role.${role}`), list: ids.join(', ') }), ids[0])
      if (ids.includes(provider)) break
      p.say(t('setup.invalidChoice'))
    }
    const models = cachedModels(root, provider)
    const pe = answers.providers.find((e) => (e.id ?? e.preset) === provider)
    const pr = findPreset(pe?.preset ?? provider)
    // Harness players need a concrete model id in the harness's own notation (e.g. opencode/big-pickle);
    // a gateway player (C05: openai-compatible, chatgpt-login, copilot-login) needs a concrete model name too.
    const gateway = role === 'player' && !pr?.harness && GATEWAY_PLAYER_ADAPTERS.includes(pr?.adapter)
    const concrete = Boolean(pr?.harness) || gateway
    const def = pr?.harness ? (pr.defaultModel ?? '') : gateway ? (models[0] ?? '') : 'auto'
    let model
    const shown = models.slice(0, 20)
    if (shown.length) shown.forEach((m, i) => p.say(`  ${String(i + 1).padStart(2)}. ${m}`))
    else p.say(t(pr?.harness ? 'setup.harnessModelHint' : gateway ? 'setup.gatewayModelHint' : 'setup.noCatalog', { id: provider }))
    for (;;) {
      const a = await p.ask(t(shown.length ? 'setup.ask.modelFromList' : 'setup.ask.model', { role: t(`role.${role}`) }), def)
      model = /^\d+$/.test(a) && shown[Number(a) - 1] ? shown[Number(a) - 1] : a
      if (!concrete || (model && model !== 'auto')) break
      p.say(t(pr?.harness ? 'setup.error.harnessModel' : 'setup.error.gatewayModel', { role, id: provider }))
    }
    answers.roles[role] = { provider, model }
    // EK 1 example: player effort medium, advisor the same model with high effort.
    if (pr?.harness) answers.roles[role].effort = role === 'advisor' ? 'high' : 'medium'
  }

  // 4. Hourly budget (budgets.player)
  p.say(`\n${t('setup.section.budget')}`)
  answers.budget = {}
  for (;;) {
    const a = await p.ask(t('setup.ask.budgetCalls'), String(DEFAULT_MAX_CALLS_PER_HOUR))
    if (/^\d+$/.test(a) && Number(a) >= 1) { answers.budget.maxCallsPerHour = Number(a); break }
    p.say(t('setup.error.budgetCalls', { value: a }))
  }
  for (;;) {
    const a = await p.ask(t('setup.ask.budgetUsd'), '')
    if (!a) break
    if (Number.isFinite(Number(a)) && Number(a) > 0) { answers.budget.maxUsdPerHour = Number(a); break }
    p.say(t('setup.error.budgetUsd', { value: a }))
  }

  // 5. Server
  p.say(`\n${t('setup.section.server')}`)
  answers.server = {}
  answers.server.host = await p.ask(t('setup.ask.host'), '127.0.0.1')
  for (;;) {
    const port = await p.ask(t('setup.ask.port'), '25565')
    if (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535) { answers.server.port = Number(port); break }
    p.say(t('setup.error.port', { value: port }))
  }
  answers.server.version = await p.ask(t('setup.ask.version'), '')
  for (;;) {
    const a = await p.ask(t('setup.ask.auth'), 'offline')
    if (['offline', 'microsoft'].includes(a)) { answers.server.auth = a; break }
    p.say(t('setup.invalidChoice'))
  }
  if (answers.server.auth === 'offline') {
    for (;;) {
      const u = await p.ask(t('setup.ask.username'), '')
      if (!u || MC_NAME.test(u)) { if (u) answers.server.username = u; break }
      p.say(t('setup.error.mcName', { value: u }))
    }
  } else {
    p.say(t('setup.microsoftInfo'))
    answers.microsoftLoginNow = await yesNo(t('setup.ask.microsoftNow'), true)
    if (!answers.microsoftLoginNow) p.say(t('setup.microsoftLater'))
  }
  // Login plugin (AuthMe and similar): env var NAME only, never the password.
  if (await yesNo(t('setup.ask.loginPlugin'))) {
    const lp = { enabled: true }
    for (;;) {
      lp.passwordEnv = await p.ask(t('setup.ask.loginPluginEnv'), DEFAULT_LOGIN_PASSWORD_ENV)
      if (ENV_NAME.test(lp.passwordEnv)) break
      p.say(t('setup.error.envName', { value: lp.passwordEnv }))
    }
    p.say(t('setup.loginPluginNote', { env: lp.passwordEnv }))
    answers.server.loginPlugin = lp
  }
  // Server owner's permission (non-loopback servers): the user types the host name again to confirm.
  if (!isLoopback(answers.server.host)) {
    p.say(t('setup.permission.reminder', { host: answers.server.host }))
    const typed = await p.ask(t('setup.permission.confirm', { host: answers.server.host }), '')
    if (typed.trim().toLowerCase() === answers.server.host.trim().toLowerCase()) answers.server.ownerPermission = true
    else p.say(t('setup.permission.notRecorded'))
  }

  // 6. Bot name
  answers.botName = await p.ask(t('setup.ask.botName'), answers.server.username ?? 'Mate')

  // 7. Owner + friends
  p.say(`\n${t('setup.section.people')}`)
  answers.owner = {}
  for (;;) {
    const o = await p.ask(t('setup.ask.owner'), '')
    if (!o || MC_NAME.test(o)) { if (o) answers.owner.minecraftName = o; break }
    p.say(t('setup.error.mcName', { value: o }))
  }
  if (answers.owner.minecraftName) {
    const odid = await p.ask(t('setup.ask.ownerDiscord'), '')
    if (odid) { if (DISCORD_ID.test(odid)) answers.owner.discordId = odid; else p.say(t('setup.error.discordId', { value: odid })) }
  }
  answers.friends = []
  for (;;) {
    const f = await p.ask(t('setup.ask.friend'), '')
    if (!f) break
    if (!MC_NAME.test(f)) { p.say(t('setup.error.mcName', { value: f })); continue }
    const friend = { minecraftName: f }
    const dn = await p.ask(t('setup.ask.friendDisplay', { name: f }), f)
    if (dn && dn !== f) friend.displayName = dn
    const did = await p.ask(t('setup.ask.friendDiscord', { name: f }), '')
    if (did) {
      if (DISCORD_ID.test(did)) friend.discordId = did
      else p.say(t('setup.error.discordId', { value: did }))
    }
    const role = await p.ask(t('setup.ask.friendRole', { name: f }), 'friend')
    if (['friend', 'trusted', 'guest'].includes(role)) friend.role = role
    answers.friends.push(friend)
  }

  // 8. Discord (optional)
  if (await yesNo(t('setup.ask.discord'))) {
    const d = { enabled: true }
    for (;;) {
      d.tokenEnv = await p.ask(t('setup.ask.discordTokenEnv'), 'DISCORD_TOKEN')
      if (ENV_NAME.test(d.tokenEnv)) break
      p.say(t('setup.error.envName', { value: d.tokenEnv }))
    }
    const token = await p.secret(t('setup.ask.apiKey', { env: d.tokenEnv }))
    if (token) d.token = token
    for (const k of ['guildId', 'voiceChannelId', 'textChannelId']) {
      for (;;) {
        const v = await p.ask(t(`setup.ask.discord.${k}`), '')
        if (!v) break
        if (DISCORD_ID.test(v)) { d[k] = v; break }
        p.say(t('setup.error.discordId', { value: v }))
      }
    }
    answers.discord = d
  }

  // 9. Voice (optional)
  if (await yesNo(t('setup.ask.voice'))) {
    const v = { enabled: true }
    v.language = await p.ask(t('setup.ask.voiceLanguage'), answers.language)
    const stt = await p.ask(t('setup.ask.sttModel'), '')
    if (stt) v.sttModel = stt
    const tts = await p.ask(t('setup.ask.ttsEngine'), '')
    if (tts) v.ttsEngine = tts
    answers.voice = v
    // Görev 26 Y15: the voice choice is only a preference; say now which local parts are not installed yet.
    for (const line of await voiceSetupNotes({ t, config: { voice: {}, ...(answers.discord?.voiceChannelId ? { channels: { discord: { voiceChannelId: answers.discord.voiceChannelId } } } : {}) }, root, env: voiceEnv })) p.say(line)
  }

  // 10. Idle play (Görev 34): shown as yes; Enter keeps it on.
  p.say(`
${t('setup.section.autonomy')}`)
  answers.autonomy = { enabled: await yesNo(t('setup.ask.autonomy'), true) }
  return answers
}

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
