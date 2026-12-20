// Görev 39: the interactive `mcmate setup` (six short steps, lists instead of typed values).
//   1 Language   2 AI model provider + key   3 Models (+ monthly limit)   4 Minecraft server   5 You and the bot
//   6 Extras (Discord, voice, advanced settings)   then a summary with masked keys and "Save?".
// Every step has a title, one sentence and a visible default; Enter keeps the marked choice; Ctrl+C quits without
// writing anything (UiCancelled). The answers object it returns is the same one `--answers file.json` supplies, so
// buildConfig() / writeSetup() stay the single path that validates and writes.
// Keys are asked directly (masked field) and go to the standard variable name (ANTHROPIC_API_KEY, ...). Variable names
// appear only in the advanced settings. A key is never printed: only maskSecret() forms are shown.
import { ENV_NAME, HARNESS_CHOICES, RISK_PHRASE, findPreset, riskAccepted } from './providers.mjs'
import { BASE_URL, LOGIN_PASSWORD, DEFAULT_LOGIN_PASSWORD_ENV, DEFAULT_MAX_CALLS_PER_HOUR, DISCORD_ID, GATEWAY_PLAYER_ADAPTERS, MC_NAME, cachedModels, isLoopback } from './setup.mjs'
import { checkKey, expectedKeyPrefix, looksLikeKey, looksLikeKeyName, maskSecret, modelChoices } from './key-check.mjs'
import { UiCancelled } from './ui.mjs'
import { SPEECH_MODEL, voicePlan } from './voice-install.mjs'
import { VOICE_MIN_NODE, versionAtLeast } from './doctor.mjs'

export const STEPS = 6
const OTHER = '\u0000other'

/** Provider menu of step 2: [value, preset id or submenu]. */
const MENU = [
  { value: 'anthropic', preset: 'anthropic' },
  { value: 'openai', preset: 'openai' },
  { value: 'gemini', preset: 'gemini' },
  { value: 'openrouter', preset: 'openrouter' },
  { value: 'ollama', preset: 'ollama' },
  { value: 'plan', sub: ['opencode-zen', 'opencode-go', 'zai', 'kimi', 'minimax', 'commandcode'] },
  { value: 'tool', sub: ['opencode', 'codex', 'claude-code'] },
  { value: 'subscription', sub: ['chatgpt-subscription', 'copilot-subscription', 'claude-subscription'] },
  { value: 'custom', preset: 'custom' },
]

/** Host and optional port from "host", "host:port" or "[v6]:port". */
export function parseAddress(text) {
  const s = String(text ?? '').trim()
  if (!s || /\s|\/|@/.test(s)) return null
  let host = s, port
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s)
  if (v6) { host = v6[1]; port = v6[2] }
  else if ((s.match(/:/g) ?? []).length === 1) { [host, port] = s.split(':') }
  if (!host || !/^[A-Za-z0-9.:_-]+$/.test(host)) return null
  if (port !== undefined) {
    const n = Number(port)
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null
    return { host, port: n }
  }
  return { host }
}

/** Monthly limit choices (USD). */
const MONTHLY = [0, 10, 25, 50, 100]

/**
 * Interactive wizard. `ui`: tools/mcmate/ui.mjs interface (tests pass a scripted one). Returns the answers object, or
 * null when the user declined to save on the summary screen. Throws UiCancelled on Ctrl+C.
 */
export async function askAnswers({ ui, prompter, makeT, initialLanguage = 'en', root, voiceEnv = {}, fetchImpl = globalThis.fetch, platform = process.platform, readiness, nodeVersion = process.versions.node } = {}) {
  ui = ui ?? prompter
  let t = makeT(initialLanguage)
  const step = (i, key) => ui.step(t('wiz.stepOf', { i, n: STEPS }), t(`wiz.step.${key}`), t(`wiz.step.${key}.desc`))
  const yes = (message, initialValue) => ui.confirm({ message, initialValue, yesLabel: t('wiz.yes'), noLabel: t('wiz.no') })
  const answers = {}
  const live = {} // provider id -> model ids from the key check
  const keyNote = {} // provider id -> 'ok' | 'refused' | 'unchecked' | 'later'

  ui.intro(t('wiz.title'))
  ui.say(t('wiz.intro', { n: STEPS }))

  // ---- 1. Language
  step(1, 'language')
  answers.language = await ui.select({ message: t('wiz.language'), options: [{ value: 'en', label: 'English' }, { value: 'tr', label: 'Türkçe' }], initialValue: initialLanguage === 'tr' ? 'tr' : 'en' })
  t = makeT(answers.language)
  ui.setKeys?.(answers.language === 'tr' ? { yes: ['e'], no: ['h'] } : {})

  // ---- 2. Provider + key
  step(2, 'provider')
  answers.providers = []
  let entry = null
  while (!entry) {
    const choice = await ui.select({
      message: t('wiz.provider'),
      options: MENU.map((m) => ({ value: m.value, label: t(`wiz.provider.${m.value}`), hint: t(`wiz.provider.${m.value}.hint`) })),
      initialValue: 'anthropic',
    })
    const m = MENU.find((x) => x.value === choice)
    let presetId = m.preset
    if (m.sub) {
      presetId = await ui.select({ message: t(`wiz.provider.${choice}.pick`), options: m.sub.map((id) => ({ value: id, label: t(`wiz.sub.${id}`) })), initialValue: m.sub[0] })
      if (choice === 'tool') presetId = HARNESS_CHOICES[presetId]
    }
    answers.playerMode = choice === 'ollama' ? 'local' : choice === 'tool' ? 'harness' : 'api-key'
    entry = await addProvider(findPreset(presetId), { tool: choice === 'tool' })
    if (!entry) ui.info(t('wiz.provider.again'))
  }
  answers.providers.push(entry)

  // ---- 3. Models (+ monthly limit)
  const first = findPreset(entry.preset)
  ui.step(t('wiz.stepOf', { i: 3, n: STEPS }), t('wiz.step.models'), t(costNote(first)))
  answers.roles = {}
  for (const role of ['player', 'advisor']) answers.roles[role] = await pickModel(role, entry)
  if (paid(first)) {
    const v = await ui.select({
      message: t('wiz.monthly'),
      options: [...MONTHLY.map((n) => ({ value: n, label: n === 0 ? t('wiz.monthly.none') : `$${n}` })), { value: OTHER, label: t('wiz.other') }],
      initialValue: 0,
    })
    let n = v
    if (v === OTHER) n = Number(await ui.text({ message: t('wiz.monthly.type'), validate: (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? undefined : t('wiz.monthly.bad')) }))
    if (n > 0) answers.budget = { monthlyUsd: n }
  }

  // ---- 4. Minecraft server
  step(4, 'server')
  answers.server = {}
  const where = await ui.select({ message: t('wiz.server.where'), options: [{ value: 'local', label: t('wiz.server.local'), hint: '127.0.0.1' }, { value: 'remote', label: t('wiz.server.remote') }], initialValue: 'local' })
  if (where === 'local') {
    answers.server.host = '127.0.0.1'
    answers.server.port = Number(await ui.text({ message: t('wiz.server.port'), defaultValue: '25565', validate: (s) => (/^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 65535 ? undefined : t('setup.error.port', { value: s })) }))
  } else {
    const a = parseAddress(await ui.text({ message: t('wiz.server.address'), placeholder: 'play.example.net', validate: (s) => (parseAddress(s) ? undefined : t('wiz.server.addressBad')) }))
    answers.server.host = a.host
    answers.server.port = a.port ?? 25565
  }
  const ver = await ui.select({ message: t('wiz.server.version'), options: [{ value: '', label: t('wiz.server.detect'), hint: t('wiz.recommended') }, { value: OTHER, label: t('wiz.server.versionType') }], initialValue: '' })
  if (ver === OTHER) answers.server.version = await ui.text({ message: t('wiz.server.versionAsk'), placeholder: '26.3', validate: (s) => (/^\d+(\.\d+){1,2}[\w.-]*$/.test(s) ? undefined : t('wiz.server.versionBad')) })
  const remote = !isLoopback(answers.server.host)
  answers.server.auth = await ui.select({
    message: t('wiz.server.account'),
    options: [{ value: 'microsoft', label: t('wiz.server.microsoft') }, { value: 'offline', label: t('wiz.server.offline') }],
    initialValue: remote ? 'microsoft' : 'offline',
  })
  if (answers.server.auth === 'offline') {
    answers.server.username = await ui.text({ message: t('wiz.server.botName'), defaultValue: 'Mate', validate: (s) => (MC_NAME.test(s) ? undefined : t('setup.error.mcName', { value: s })) })
    if (await yes(t('wiz.server.loginPlugin'), false)) {
      const lp = { enabled: true }
      const pw = await ui.password({ message: t('wiz.server.loginPassword') })
      if (pw) lp[LOGIN_PASSWORD] = pw
      answers.server.loginPlugin = lp
    }
  } else {
    ui.info(t('wiz.server.microsoftInfo'))
    answers.microsoftLoginNow = await yes(t('wiz.server.microsoftNow'), true)
  }
  if (remote) {
    ui.info(t('wiz.permission.why'))
    const ok = await ui.select({ message: t('wiz.permission.ask', { host: answers.server.host }), options: [{ value: true, label: t('wiz.permission.yes') }, { value: false, label: t('wiz.permission.no') }], initialValue: false })
    if (ok) answers.server.ownerPermission = true
    else ui.warn(t('wiz.permission.notRecorded', { host: answers.server.host }))
  }

  // ---- 5. You and the bot
  step(5, 'people')
  answers.owner = {}
  const owner = await ui.text({
    message: t('wiz.people.owner'), defaultValue: '',
    validate: (s) => (!s ? undefined : !MC_NAME.test(s) ? t('setup.error.mcName', { value: s }) : answers.server.username && s.toLowerCase() === answers.server.username.toLowerCase() ? t('setup.error.botIsOwner', { value: s }) : undefined),
  })
  if (owner) answers.owner.minecraftName = owner
  answers.botName = answers.server.auth === 'offline' ? answers.server.username : await ui.text({ message: t('wiz.people.botName'), defaultValue: 'Mate' })
  answers.friends = []
  if (await yes(t('wiz.people.friends'), false)) {
    for (;;) {
      const seen = new Set([owner, ...answers.friends.map((f) => f.minecraftName)].filter(Boolean).map((s) => s.toLowerCase()))
      const f = await ui.text({ message: t('wiz.people.friend'), defaultValue: '', validate: (s) => (!s ? undefined : !MC_NAME.test(s) ? t('setup.error.mcName', { value: s }) : seen.has(s.toLowerCase()) ? t('setup.error.duplicatePerson', { value: s }) : undefined) })
      if (!f) break
      const role = await ui.select({ message: t('wiz.people.role', { name: f }), options: ['friend', 'trusted', 'guest'].map((r) => ({ value: r, label: t(`wiz.role.${r}`), hint: t(`wiz.role.${r}.hint`) })), initialValue: 'friend' })
      answers.friends.push({ minecraftName: f, role })
    }
  }
  answers.autonomy = { enabled: await ui.select({ message: t('wiz.idle'), options: [{ value: true, label: t('wiz.idle.on'), hint: t('wiz.idle.on.hint') }, { value: false, label: t('wiz.idle.off'), hint: t('wiz.idle.off.hint') }], initialValue: true }) }

  // ---- 6. Extras
  step(6, 'extras')
  if (await yes(t('wiz.discord.ask'), false)) {
    const d = { enabled: true }
    ui.info(t('wiz.discord.tokenHelp', { url: ui.link?.('https://discord.com/developers/applications') ?? 'https://discord.com/developers/applications' }))
    const token = await ui.password({ message: t('wiz.discord.askToken'), validate: (s) => (s && looksLikeKeyName(s) ? t('wiz.discord.tokenIsName') : undefined) })
    if (token) d.token = token
    ui.info(t('wiz.discord.idHelp'))
    const id = async (key) => ui.text({ message: t(`wiz.discord.${key}`), defaultValue: '', validate: (s) => (!s || DISCORD_ID.test(s) ? undefined : t('wiz.discord.idBad')) })
    const g = await id('guildId'); if (g) d.guildId = g
    const tc = await id('textChannelId'); if (tc) d.textChannelId = tc
    if (answers.owner.minecraftName) { const o = await id('ownerId'); if (o) answers.owner.discordId = o }
    for (const f of answers.friends) { const v = await ui.text({ message: t('wiz.discord.friendId', { name: f.minecraftName }), defaultValue: '', validate: (s) => (!s || DISCORD_ID.test(s) ? undefined : t('wiz.discord.idBad')) }); if (v) f.discordId = v }
    if (await yes(t('wiz.voice.ask'), false)) {
      const vc = await id('voiceChannelId')
      if (vc) {
        d.voiceChannelId = vc
        const language = await ui.select({ message: t('wiz.voice.language'), options: [{ value: 'tr', label: 'Türkçe' }, { value: 'en', label: 'English', hint: t('wiz.voice.enHint') }], initialValue: answers.language === 'tr' ? 'tr' : 'en' })
        answers.voice = { enabled: true, language }
        answers.voiceInstall = await voiceStep({ ...d }, language)
      } else ui.info(t('wiz.voice.noChannel'))
    }
    answers.discord = d
  }

  if (await yes(t('wiz.advanced.ask'), false)) await advanced()

  // ---- Summary
  ui.note(summaryLines().join('\n'), t('wiz.summary.title'))
  if (!(await yes(t('wiz.summary.save'), true))) return null
  return answers

  // ================================================================ helpers (hoisted)

  async function addProvider(pr, { tool = false } = {}) {
    const e = { preset: pr.id }
    if (pr.subscriptionLogin) {
      ui.warn(t('setup.subscription.warning'))
      const typed = await ui.text({ message: t('setup.subscription.confirm', { phrase: RISK_PHRASE }), defaultValue: '' })
      if (!riskAccepted(typed)) { ui.info(t('setup.subscription.skipped', { id: pr.id })); return null }
      e.acceptRisk = RISK_PHRASE
      ui.info(t(`setup.login.${pr.loginHint}`))
      return e
    }
    if (pr.harness) {
      ui.info(t(`setup.harness.${pr.id}.login`))
      void tool
      return e
    }
    if (pr.needsBaseUrl || pr.id === 'ollama') {
      e.baseUrl = await ui.text({ message: t(pr.id === 'ollama' ? 'wiz.ollama.url' : 'wiz.customUrl'), defaultValue: pr.baseUrl ?? undefined, placeholder: pr.baseUrl ?? 'https://example.com/v1', validate: (s) => (BASE_URL.test(s) ? undefined : t('setup.error.baseUrl', { value: s })) })
    }
    if (pr.noKey) {
      const s = ui.spinner()
      s.start(t('wiz.ollama.checking'))
      const r = await checkKey({ preset: pr, baseUrl: e.baseUrl, fetchImpl })
      if (r.ok) { live[pr.id] = r.models; s.stop(t('wiz.ollama.ok', { count: r.models.length })) } else s.stop(t('wiz.ollama.notRunning'))
      return e
    }
    const name = t(`wiz.name.${pr.id}`)
    if (pr.keyPage) ui.info(t('wiz.keyPage', { name, url: ui.link?.(pr.keyPage) ?? pr.keyPage }))
    for (;;) {
      const key = await ui.password({ message: t('wiz.key', { name }), validate: (s) => keyProblem(s, pr) })
      if (!key) { keyNote[pr.id] = 'later'; ui.info(t('wiz.key.later', { env: pr.apiKeyEnv })); return e }
      const s = ui.spinner()
      s.start(t('wiz.key.checking', { name }))
      const r = await checkKey({ preset: pr, key, baseUrl: e.baseUrl, fetchImpl })
      if (r.ok === true) {
        live[pr.id] = r.models
        keyNote[pr.id] = 'ok'
        s.stop(t(r.models.length ? 'wiz.key.ok' : 'wiz.key.okNoList', { name, count: r.models.length, masked: maskSecret(key) }))
        e.apiKey = key
        return e
      }
      if (r.ok === null) {
        keyNote[pr.id] = 'unchecked'
        s.stop(t(`wiz.key.unchecked.${r.reason}`, { name, masked: maskSecret(key), status: r.status ?? '' }))
        e.apiKey = key
        return e
      }
      s.error(t('wiz.key.refused', { name, status: r.status ?? '' }))
      const next = await ui.select({ message: t('wiz.key.next'), options: [{ value: 'retry', label: t('wiz.key.retry') }, { value: 'keep', label: t('wiz.key.keep') }, { value: 'later', label: t('wiz.key.laterOption') }], initialValue: 'retry' })
      if (next === 'keep') { keyNote[pr.id] = 'refused'; e.apiKey = key; return e }
      if (next === 'later') { keyNote[pr.id] = 'later'; ui.info(t('wiz.key.later', { env: pr.apiKeyEnv })); return e }
    }
  }

  /** Error text for the key field, or undefined. Empty = later. A console key NAME is explained, never echoed. */
  function keyProblem(s, pr) {
    if (!s) return undefined
    const prefix = expectedKeyPrefix(pr.id)
    if (looksLikeKeyName(s)) return t(prefix ? 'wiz.key.isName' : 'wiz.key.isNameGeneric', { prefix })
    if (/\s/.test(s)) return t('wiz.key.spaces')
    return undefined
  }

  async function pickModel(role, e) {
    const pr = findPreset(e.preset)
    const provider = e.id ?? e.preset
    const gateway = role === 'player' && !pr.harness && GATEWAY_PLAYER_ADAPTERS.includes(pr.adapter)
    const concrete = Boolean(pr.harness) || gateway
    const list = live[provider]?.length ? live[provider] : cachedModels(root, provider)
    const { options, initial } = modelChoices({ presetId: pr.id, role, live: list, fallback: pr.defaultModel ? [pr.defaultModel] : [] })
    const menu = options.map((o) => ({ value: o.value, label: o.value, hint: o.recommended ? t(`wiz.model.recommended.${role}`) : undefined }))
    if (!concrete && !menu.length) menu.push({ value: 'auto', label: t('wiz.model.auto') })
    menu.push({ value: OTHER, label: t('wiz.model.other') })
    const label = t('wiz.model', { role: t(`wiz.role.${role}.name`) })
    // "{role} modeli" starts with the role word: capitalise the first letter (Turkish i/İ rules).
    const message = label.charAt(0).toLocaleUpperCase(t.lang === 'tr' ? 'tr' : 'en') + label.slice(1)
    let model = menu.length === 1 ? OTHER : await (menu.length > 16 ? ui.autocomplete : ui.select)({ message, options: menu, initialValue: initial ?? menu[0].value, placeholder: t('wiz.model.filter') })
    if (model === OTHER) {
      if (menu.length === 1) ui.info(t(pr.harness ? 'setup.harnessModelHint' : gateway ? 'wiz.model.typeGateway' : 'wiz.model.typeHint', { id: provider }))
      model = await ui.text({ message: t('wiz.model.type', { role: t(`wiz.role.${role}.name`) }), defaultValue: concrete ? undefined : 'auto', validate: (s) => (!s ? t('wiz.model.empty') : concrete && s === 'auto' ? t(pr.harness ? 'setup.error.harnessModel' : 'setup.error.gatewayModel', { role, id: provider }) : undefined) })
    }
    const r = { provider, model }
    if (pr.harness) r.effort = role === 'advisor' ? 'high' : 'medium'
    return r
  }

  async function voiceStep(discord, language) {
    // Shown here, not first at `mcmate start` (Görev 38): Discord voice needs a newer Node.
    if (!versionAtLeast(nodeVersion, VOICE_MIN_NODE)) ui.warn(t('doctor.node.voiceOld', { version: nodeVersion, min: VOICE_MIN_NODE }))
    let plan
    try {
      plan = await voicePlan({ config: { voice: { language }, channels: { discord: { enabled: true, ...discord } } }, root, env: voiceEnv, platform, readiness })
    } catch { return false }
    if (!plan.checked || (!plan.model.needed && !plan.tts.needed)) return false
    const parts = []
    if (plan.model.needed) parts.push(t('wiz.voice.partModel', { size: Math.round(plan.model.bytes / 1048576), license: SPEECH_MODEL.license }))
    if (plan.tts.needed) parts.push(t('wiz.voice.partTts'))
    ui.info(`${t('wiz.voice.needs')}\n${parts.map((p) => `  • ${p}`).join('\n')}`)
    const go = await yes(t('wiz.voice.install'), true)
    if (!go) ui.info(t('wiz.voice.later'))
    return go
  }

  async function envNameField(message, def, onKey) {
    for (;;) {
      const v = await ui.text({ message, defaultValue: def, maskIf: looksLikeKey })
      // Görev 40 (Codex 9 E01): the key check comes first. A key such as AIza… is also a valid variable name; it must
      // never become the name (summary, config.json, .env). The value itself is never repeated in a message.
      if (looksLikeKey(v)) {
        if (await yes(t('wiz.adv.isKey'), true)) { onKey(v); ui.success(t('wiz.adv.savedAsKey', { masked: maskSecret(v), env: def })); return def }
        continue
      }
      if (ENV_NAME.test(v)) return v
      ui.warn(t(looksLikeKeyName(v) ? 'wiz.adv.isKeyName' : 'wiz.adv.badName', { def }))
    }
  }

  async function advanced() {
    ui.info(t('wiz.adv.intro'))
    // A premium server with a password plugin is rare: asked here only (offline servers get it in step 4).
    if (answers.server.auth === 'microsoft' && !answers.server.loginPlugin && await yes(t('wiz.server.loginPlugin'), false)) {
      const lp = { enabled: true }
      const pw = await ui.password({ message: t('wiz.server.loginPassword') })
      if (pw) lp[LOGIN_PASSWORD] = pw
      answers.server.loginPlugin = lp
    }
    for (const e of answers.providers) {
      const pr = findPreset(e.preset)
      if (pr.noKey || pr.subscriptionLogin || pr.harness) continue
      const name = await envNameField(t('wiz.adv.keyEnv', { name: t(`wiz.name.${pr.id}`) }), e.apiKeyEnv ?? pr.apiKeyEnv, (k) => { e.apiKey = k })
      if (name !== pr.apiKeyEnv) e.apiKeyEnv = name
    }
    if (answers.discord) {
      const name = await envNameField(t('wiz.adv.discordEnv'), answers.discord.tokenEnv ?? 'DISCORD_TOKEN', (k) => { answers.discord.token = k })
      if (name !== 'DISCORD_TOKEN') answers.discord.tokenEnv = name
    }
    if (answers.server.loginPlugin) {
      const name = await envNameField(t('wiz.adv.loginEnv'), DEFAULT_LOGIN_PASSWORD_ENV, (k) => { answers.server.loginPlugin[LOGIN_PASSWORD] = k })
      if (name !== DEFAULT_LOGIN_PASSWORD_ENV) answers.server.loginPlugin.passwordEnv = name
    }
    const pr0 = findPreset(answers.providers[0].preset)
    if (pr0.harness) {
      const cmd = await ui.text({ message: t('setup.ask.harnessCommand', { id: pr0.id }), defaultValue: pr0.command, validate: (s) => (/[\r\n"]/.test(s) ? t('setup.error.harnessCommand', { id: pr0.id, value: s }) : undefined) })
      if (cmd && cmd !== pr0.command) answers.providers[0].command = cmd
    }
    const calls = await ui.text({ message: t('wiz.adv.calls'), defaultValue: String(DEFAULT_MAX_CALLS_PER_HOUR), validate: (s) => (/^\d+$/.test(s) && Number(s) >= 1 ? undefined : t('setup.error.budgetCalls', { value: s })) })
    const usd = await ui.text({ message: t('wiz.adv.usdHour'), defaultValue: '', validate: (s) => (!s || (Number.isFinite(Number(s)) && Number(s) > 0) ? undefined : t('setup.error.budgetUsd', { value: s })) })
    const day = await ui.text({ message: t('wiz.adv.usdDay'), defaultValue: '', validate: (s) => (!s || (Number.isFinite(Number(s)) && Number(s) > 0) ? undefined : t('setup.error.budgetPeriodUsd', { key: 'dailyUsd', value: s })) })
    if (Number(calls) !== DEFAULT_MAX_CALLS_PER_HOUR || usd || day) {
      answers.budget = { ...(answers.budget ?? {}), maxCallsPerHour: Number(calls) }
      if (usd) answers.budget.maxUsdPerHour = Number(usd)
      if (day) answers.budget.dailyUsd = Number(day)
    }
    if (await yes(t('wiz.adv.advisorProvider'), false)) {
      let e2 = null
      while (!e2) {
        const id = await ui.select({ message: t('wiz.provider'), options: ['anthropic', 'openai', 'gemini', 'openrouter', 'opencode-zen', 'opencode-go', 'zai', 'kimi', 'minimax', 'commandcode', 'custom'].filter((x) => !answers.providers.some((p) => p.preset === x)).map((x) => ({ value: x, label: t(`wiz.name.${x}`) })) })
        e2 = await addProvider(findPreset(id))
      }
      answers.providers.push(e2)
      answers.roles.advisor = await pickModel('advisor', e2)
    }
  }

  function summaryLines() {
    const L = (k, v) => `${t(`wiz.sum.${k}`).padEnd(18)} ${v}`
    const out = [L('language', answers.language === 'tr' ? 'Türkçe' : 'English')]
    for (const e of answers.providers) {
      const pr = findPreset(e.preset)
      const key = pr.noKey || pr.harness ? t('wiz.sum.noKey') : pr.subscriptionLogin ? t('wiz.sum.login') : e.apiKey ? `${maskSecret(e.apiKey)}${keyNote[pr.id] === 'ok' ? ` (${t('wiz.sum.works')})` : ''}` : t('wiz.sum.keyLater', { env: e.apiKeyEnv ?? pr.apiKeyEnv })
      out.push(L('provider', `${t(`wiz.name.${pr.id}`)} · ${key}`))
    }
    out.push(L('player', answers.roles.player.model), L('advisor', answers.roles.advisor.model))
    if (paid(first)) out.push(L('monthly', answers.budget?.monthlyUsd ? `$${answers.budget.monthlyUsd}` : t('wiz.monthly.none')))
    const s = answers.server
    out.push(L('server', `${s.host}:${s.port ?? 25565} · ${s.version || t('wiz.sum.detect')} · ${s.auth === 'microsoft' ? t('wiz.sum.microsoft') : t('wiz.sum.offline')}`))
    if (!isLoopback(s.host)) out.push(L('permission', s.ownerPermission ? t('wiz.sum.permissionYes') : t('wiz.sum.permissionNo')))
    if (s.loginPlugin) out.push(L('loginPlugin', s.loginPlugin[LOGIN_PASSWORD] ? maskSecret(s.loginPlugin[LOGIN_PASSWORD]) : t('wiz.sum.keyLater', { env: s.loginPlugin.passwordEnv ?? DEFAULT_LOGIN_PASSWORD_ENV })))
    out.push(L('bot', answers.botName || 'Mate'))
    out.push(L('owner', answers.owner.minecraftName || '-'))
    if (answers.friends.length) out.push(L('friends', answers.friends.map((f) => `${f.minecraftName} (${t(`wiz.role.${f.role}`)})`).join(', ')))
    out.push(L('idle', answers.autonomy.enabled ? t('wiz.idle.on') : t('wiz.idle.off')))
    if (answers.discord) {
      const d = answers.discord
      out.push(L('discord', [d.token ? maskSecret(d.token) : t('wiz.sum.keyLater', { env: d.tokenEnv ?? 'DISCORD_TOKEN' }), d.guildId ? `${t('wiz.sum.serverId')} ${d.guildId}` : null].filter(Boolean).join(' · ')))
    } else out.push(L('discord', t('wiz.sum.off')))
    out.push(L('voice', answers.voice ? `${answers.voice.language === 'tr' ? 'Türkçe' : 'English'}${answers.voiceInstall ? ` · ${t('wiz.sum.voiceInstall')}` : ''}` : t('wiz.sum.off')))
    return out
  }
}

/** Providers billed per call (a monthly limit makes sense). */
function paid(pr) {
  return Boolean(pr && !pr.noKey && !pr.harness && !pr.subscriptionLogin && !pr.subscription)
}

function costNote(pr) {
  if (pr.harness || pr.subscriptionLogin || pr.subscription) return 'wiz.cost.subscription'
  if (pr.noKey) return 'wiz.cost.local'
  if (pr.adapter === 'claude-agent') return 'wiz.cost.anthropic'
  return 'wiz.cost.other'
}

export { UiCancelled }
