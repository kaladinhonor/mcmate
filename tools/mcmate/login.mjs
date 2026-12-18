// Subscription login entry points for `mcmate login --provider <id>` (TASARIM §19, §20.B).
// Opt-in first: unless `providers.<id>.subscriptionLogin.acceptedRisk` is already true, the risk warning is shown and
// the user must type the phrase (or pass --accept-risk); the consent is saved before any sign-in request is made.
// The sign-in itself needs a person at an interactive terminal (browser / device code); without one only the
// consent is saved.
//  - chatgpt-login: official "Sign in with ChatGPT" PKCE flow (local callback on 127.0.0.1:1455), prints the address.
//  - copilot-login: GitHub device flow, prints the verification address and the user code only.
//  - claude-login:  nothing to sign in here (the official Claude Code CLI owns the login); reports found / not found.
// Tokens go only to the local secrets store (supervisor/src/provider/auth/store.ts); nothing secret is printed.
// The flows live in the compiled supervisor (supervisor/dist or packages/supervisor/dist); this file only drives them.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ENV_FILE_NAME, readConfig, setPath, writeConfig } from './config-store.mjs'
import { PROVIDER_PRESETS, RISK_PHRASE, findPreset, providerEntry, riskAccepted } from './providers.mjs'
import { createPrompter } from './setup.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Which sign-in flow a provider entry uses: 'chatgpt' | 'copilot' | 'claude' | null (API key / local). */
export function loginKind(entry, preset) {
  if (!entry) return null
  if (entry.adapter === 'chatgpt-login') return 'chatgpt'
  if (entry.adapter === 'copilot-login') return 'copilot'
  if (entry.adapter === 'claude-agent') return (entry.auth ?? 'claude-login') === 'claude-login' ? 'claude' : null
  // Older presets stored the subscription login under the generic adapter; the preset's hint names the flow.
  if (entry.subscriptionLogin && (preset?.loginHint === 'chatgpt' || preset?.loginHint === 'copilot')) return preset.loginHint
  return null
}

/** Imports the compiled supervisor modules the login needs (null when not built). */
export async function loadSupervisor(root, explicitDist) {
  const code = path.resolve(HERE, '..', '..')
  const dists = explicitDist
    ? [explicitDist]
    : [...new Set([root, code])].flatMap((r) => [path.join(r, 'supervisor', 'dist'), path.join(r, 'packages', 'supervisor', 'dist')])
  for (const d of dists) {
    const f = path.join(d, 'provider', 'subscription-plugins.js')
    if (!fs.existsSync(f)) continue
    const [plugins, status, store] = await Promise.all([
      import(pathToFileURL(f).href),
      import(pathToFileURL(path.join(d, 'provider', 'subscription-status.js')).href),
      import(pathToFileURL(path.join(d, 'provider', 'auth', 'store.js')).href),
    ])
    return { plugins, status, store }
  }
  return null
}

/**
 * `mcmate login --provider <id>`: opt-in gate, consent saved to the settings file, then the sign-in flow.
 * Returns an exit code (0 ok, 1 failed, 2 refused / unknown provider).
 * ctx (tools/cli.mjs): { t, out, err, root, configFile, env, now, interactive, prompter?, stdin?, stdoutStream?,
 *   fetch?, signal?, openUrl?(url), supervisorDist?, secretsFile?, loginPort?, sleep? }
 */
export async function runLogin(ctx, { provider, flags = {} } = {}) {
  const { t } = ctx
  const id = provider ?? flags['--provider']
  let cfg
  try {
    cfg = readConfig(ctx.configFile)
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e
    cfg = { version: 1 }
  }
  let entry = cfg?.providers?.[id]
  const preset = findPreset(id)
  if (!id || (!entry && !preset?.subscriptionLogin)) {
    ctx.err(t('login.unknownProvider', { id: id ?? '-', list: PROVIDER_PRESETS.filter((p) => p.subscriptionLogin).map((p) => p.id).join(', ') }))
    return 2
  }
  const kind = loginKind(entry ?? { ...providerEntry(preset, { acceptedAt: 'pending' }) }, preset)
  if (!kind) {
    ctx.out(t('login.apiKeyProvider', { id, env: entry.apiKeyEnv ?? '-', file: ENV_FILE_NAME }))
    return 0
  }
  // Opt-in gate (TASARIM §20.B): nothing is requested from the provider before the risk is accepted.
  let save = false
  if (entry?.subscriptionLogin?.acceptedRisk !== true) {
    ctx.out(t('setup.subscription.warning'))
    let typed = flags['--accept-risk']
    if (typed === undefined && ctx.interactive) {
      const p = ctx.prompter ?? createPrompter({ input: ctx.stdin, output: ctx.stdoutStream })
      try {
        typed = await p.ask(t('setup.subscription.confirm', { phrase: RISK_PHRASE }))
      } finally {
        if (!ctx.prompter) p.close()
      }
    }
    if (!riskAccepted(typed)) {
      ctx.err(t('login.riskRequired', { phrase: RISK_PHRASE, id }))
      return 2
    }
    const acceptedAt = (ctx.now ? ctx.now() : new Date()).toISOString()
    entry = entry ? { ...entry, subscriptionLogin: { acceptedRisk: true, acceptedAt } } : providerEntry(preset, { acceptedAt })
    save = true
  }
  // Older presets stored ChatGPT / Copilot logins under the generic adapter: switch to the login adapter.
  if ((kind === 'chatgpt' || kind === 'copilot') && entry.adapter !== `${kind}-login`) {
    entry = { ...entry, adapter: `${kind}-login` }
    save = true
  }
  if (save) {
    writeConfig(ctx.configFile, setPath(cfg, `providers.${id}`, entry))
    ctx.out(t('login.consentSaved', { id, file: ctx.configFile }))
  }
  if (kind !== 'claude' && !ctx.interactive) {
    ctx.out(t('login.needsTerminal', { id }))
    return 0
  }
  const sup = await loadSupervisor(ctx.root, ctx.supervisorDist)
  if (!sup) {
    ctx.err(t('login.noSupervisor'))
    return 1
  }
  const env = ctx.env ?? process.env
  const secretsFile = ctx.secretsFile ?? sup.store.defaultSecretsFile(env, ctx.root)
  const deps = { secretsFile, ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}), ...(ctx.sleep ? { sleep: ctx.sleep } : {}) }

  if (kind === 'claude') {
    const s = sup.status.subscriptionLoginStatus(entry, secretsFile)
    ctx.out(t('setup.login.claude'))
    ctx.out(t(s?.loggedIn === true ? 'login.claude.found' : s?.loggedIn === null ? 'login.claude.unknown' : 'login.claude.missing', { id }))
    return 0
  }
  try {
    if (kind === 'chatgpt') {
      const auth = sup.plugins.chatGptAuthFor(entry, deps)
      await auth.login({
        openUrl: async (url) => {
          ctx.out(t('login.chatgpt.openUrl', { url }))
          await ctx.openUrl?.(url)
        },
        ...(ctx.loginPort !== undefined ? { port: ctx.loginPort } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    } else {
      const auth = sup.plugins.copilotAuthFor(entry, deps)
      await auth.login({
        onCode: ({ verificationUri, userCode }) => ctx.out(t('login.copilot.code', { url: verificationUri, code: userCode })),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
    }
  } catch (e) {
    // Auth errors carry only HTTP status + allowlisted codes (never tokens or response bodies).
    ctx.err(t('login.failed', { id, message: e?.message ?? String(e) }))
    return 1
  }
  ctx.out(t('login.success', { id, file: path.relative(ctx.root, secretsFile) || secretsFile }))
  return 0
}
