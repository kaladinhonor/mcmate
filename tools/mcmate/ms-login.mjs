// Microsoft (Minecraft Java) account login for the bot (TASARIM §4 step 6).
// Main method: one-time device code + persistent token cache. The user opens the Microsoft page, types the code and
// signs in themselves; the password never passes through mcmate. Afterwards prismarine-auth refreshes the tokens from
// the cache, so no new code is needed.
// The Java (PC launcher) client does not support Xbox title authentication (the title token request answers 403) and
// Java does not need a title token, so title authentication is switched off for it.
// Tokens stay in the cache folder and are never printed; only the in-game name (not a secret) is written to nameFile.
// `auth` ({ Authflow, Titles }) is injectable: tests pass a fake flow and nothing touches the network.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { codeRootFor } from './config-store.mjs'

export const DEFAULT_USER_KEY = 'mcmate-bot'
/** Overrides the cache folder (absolute or relative to the install root). */
export const MS_CACHE_ENV = 'MCMATE_MS_CACHE_DIR'
/** `switch` selects the older Nintendo Switch client id; default is the official Java client. */
export const MS_TITLE_ENV = 'MCMATE_MS_TITLE'

export class MsLoginError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'MsLoginError'
    this.code = code
  }
}

/** Strips anything token-like before a message is shown or stored. */
export function redact(msg) {
  return String(msg ?? '').replace(/ey[A-Za-z0-9._-]{20,}/g, '<hidden>').replace(/[A-Za-z0-9_-]{40,}/g, '<hidden>')
}

/**
 * Where the cache and the name file live. Order: MCMATE_MS_CACHE_DIR, config `server.microsoftLogin.cacheDir`,
 * `defaults.cacheDir` (private checkout bridge), else <root>/data/ms-cache. Relative paths resolve against root
 * (the install root, the checkout).
 * userKey names the cache files (prismarine-auth: <sha1(userKey)[0..6]>_live-cache.json). The bot's MCP opens the
 * cache with its MINECRAFT_USERNAME as the key (minecraft-protocol microsoftAuth.js), so Görev 27 makes both sides
 * agree: the connection plan (supervisor settings/connection.ts msLoginCache) gives the MCP the same folder and sets
 * MINECRAFT_USERNAME to config `server.username` when set, else DEFAULT_USER_KEY; this function returns that key.
 * The private bridge (`defaults`) keeps its own folder and key. Old key (always DEFAULT_USER_KEY):
 * MCMATE_MS_CACHE_LEGACY=1 (the plan then also keeps its old folder and user name).
 */
export function resolveMsPaths({ root, config, env = process.env, defaults = {} }) {
  const abs = (p) => (path.isAbsolute(p) ? p : path.resolve(root, p))
  const fromCfg = config?.server?.microsoftLogin?.cacheDir
  const cacheDir = abs(env[MS_CACHE_ENV]?.trim() || fromCfg || defaults.cacheDir || path.join('data', 'ms-cache'))
  const cfgUser = config?.server?.username
  const planKey = env.MCMATE_MS_CACHE_LEGACY !== '1' && typeof cfgUser === 'string' && cfgUser ? cfgUser : DEFAULT_USER_KEY
  return {
    cacheDir,
    nameFile: abs(defaults.nameFile || path.join('data', 'minecraft-name.txt')),
    userKey: defaults.userKey || planKey,
  }
}

/** prismarine-auth cache file prefix for a key (src/common/Util.js createHash: sha1 hex, first 6 characters). */
export function msCacheHash(userKey) {
  return crypto.createHash('sha1').update(String(userKey ?? ''), 'binary').digest('hex').slice(0, 6)
}

/**
 * Cache presence only (file names, never contents). With userKey only that key's files count: a cache written under
 * another key (an older server.username) is not found by the bot's Authflow either (Görev 27).
 */
export function msCacheStatus(cacheDir, userKey) {
  try {
    const prefix = userKey ? msCacheHash(userKey) + '_' : ''
    const files = fs.readdirSync(cacheDir).filter((f) => /cache\.json$/i.test(f) && (!prefix || f.startsWith(prefix)))
    return { present: files.length > 0, files: files.length }
  } catch {
    return { present: false, files: 0 }
  }
}

/** Loads prismarine-auth from the MCP package (open-source or private layout). Returns null when missing. */
export function loadPrismarineAuth(root) {
  for (const pkg of [...new Set([root, codeRootFor(root)])].flatMap((r) => [path.join(r, 'packages', 'mcp', 'package.json'), path.join(r, 'minecraft-agent-mcp', 'package.json')])) {
    if (!fs.existsSync(pkg)) continue
    try {
      const m = createRequire(pkg)('prismarine-auth')
      if (m?.Authflow && m?.Titles) return { Authflow: m.Authflow, Titles: m.Titles }
    } catch {}
  }
  return null
}

const RETRY_NEW_CODE = /timed out|expired|authorization_pending|expired_token/i
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Runs the device-code login until it succeeds or `maxAttempts` is used up.
 *   onCode({ verificationUri, userCode, linkUri, expiresAt, attempt })  show the code to the user
 *   onRetry({ attempt, message })                                      a failed attempt (message redacted)
 * Returns { name } (the in-game name). Throws MsLoginError: noProfile (account has no Minecraft Java licence),
 * attempts (gave up), unavailable (no prismarine-auth).
 */
export async function microsoftLogin({
  auth, cacheDir, userKey = DEFAULT_USER_KEY, title = 'java', onCode = () => {}, onRetry = () => {},
  maxAttempts = 40, retryDelayMs = 15_000, sleep = defaultSleep, now = () => Date.now(), nameFile,
}) {
  if (!auth?.Authflow || !auth?.Titles) throw new MsLoginError('unavailable')
  const { Authflow, Titles } = auth
  const java = title !== 'switch'
  const options = java
    ? { authTitle: Titles.MinecraftJava, deviceType: 'Win32', flow: 'live' }
    : { authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo', flow: 'live' }
  fs.mkdirSync(cacheDir, { recursive: true })
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const flow = new Authflow(userKey, cacheDir, options, (resp) => {
      onCode({
        verificationUri: resp.verification_uri,
        userCode: resp.user_code,
        linkUri: `https://www.microsoft.com/link?otc=${encodeURIComponent(resp.user_code)}`,
        expiresAt: new Date(now() + Number(resp.expires_in ?? 900) * 1000).toISOString(),
        attempt,
      })
    })
    // Java client: no Xbox title authentication (403 otherwise; Java does not need a title token).
    if (java) flow.doTitleAuth = false
    try {
      const r = await flow.getMinecraftJavaToken({ fetchProfile: true })
      const name = r?.profile?.name
      if (!name) throw new MsLoginError('noProfile')
      if (nameFile) {
        fs.mkdirSync(path.dirname(nameFile), { recursive: true })
        fs.writeFileSync(nameFile, name)
      }
      return { name }
    } catch (e) {
      if (e instanceof MsLoginError) throw e
      const message = redact(e?.message ?? e)
      onRetry({ attempt, message })
      if (RETRY_NEW_CODE.test(message)) continue
      if (attempt < maxAttempts) await sleep(retryDelayMs)
    }
  }
  throw new MsLoginError('attempts')
}

/** Codex 11 E06: env names of the structured sign-in event file (set by the Colab remote agent for the bot it starts). */
export const LOGIN_EVENTS_ENV = 'MCMATE_LOGIN_EVENTS'
export const LOGIN_RUN_ENV = 'MCMATE_LOGIN_RUN'

/**
 * Writes one sign-in event ({ state: 'pending', link, code, url, expires } | { state: 'done' } | { state: 'failed' })
 * to the file named by MCMATE_LOGIN_EVENTS, tagged with MCMATE_LOGIN_RUN, replacing the previous one (temp file +
 * rename, mode 0600). No file named: nothing. Never throws (a sign-in does not fail over its status file).
 */
export function writeLoginEvent(env, ev) {
  const f = env?.[LOGIN_EVENTS_ENV]
  if (typeof f !== 'string' || !f) return
  const tmp = `${f}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ run: String(env[LOGIN_RUN_ENV] ?? ''), at: new Date().toISOString(), ...ev }), { mode: 0o600 })
    fs.renameSync(tmp, f)
  } catch { try { fs.rmSync(tmp, { force: true }) } catch { /* gone */ } }
}

/**
 * CLI step shared by `mcmate login --microsoft` and the setup wizard. Prints localized lines through `out`.
 * Returns an exit code (0 ok, 1 failed).
 */
export async function runMicrosoftLogin({ t, out, err, root, config, env, defaults, auth, loginOptions = {}, link = (u) => u, open = null }) {
  const paths = resolveMsPaths({ root, config, env, defaults })
  const a = auth ?? loadPrismarineAuth(root)
  if (!a) { err(t('msLogin.unavailable')); writeLoginEvent(env, { state: 'failed' }); return 1 }
  const cache = msCacheStatus(paths.cacheDir, paths.userKey)
  out(t(cache.present ? 'msLogin.usingCache' : 'msLogin.start', { dir: paths.cacheDir }))
  try {
    const r = await microsoftLogin({
      auth: a, cacheDir: paths.cacheDir, userKey: paths.userKey, nameFile: paths.nameFile,
      title: (env?.[MS_TITLE_ENV] || 'java') === 'switch' ? 'switch' : 'java',
      // Görev 39: the direct link carries the code (microsoft.com/link?otc=CODE); clickable where the terminal can, and
      // opened in the browser when the user said yes. The code is shown on its own as well.
      onCode: (c) => {
        out(t('msLogin.code', { url: c.verificationUri, code: c.userCode, link: link(c.linkUri), expires: c.expiresAt }))
        writeLoginEvent(env, { state: 'pending', link: c.linkUri, code: c.userCode, url: c.verificationUri, expires: c.expiresAt })
        if (open && c.attempt === 1) open(c.linkUri)
      },
      onRetry: (r) => out(t('msLogin.retry', { attempt: r.attempt, message: r.message })),
      ...loginOptions,
    })
    out(t('msLogin.done', { name: r.name, dir: paths.cacheDir }))
    writeLoginEvent(env, { state: 'done' })
    return 0
  } catch (e) {
    writeLoginEvent(env, { state: 'failed' })
    err(t(e instanceof MsLoginError ? `msLogin.error.${e.code}` : 'msLogin.error.attempts'))
    return 1
  }
}
