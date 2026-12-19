// config.json + .env helpers for `mcmate setup` and `mcmate config` (TASARIM §4).
// - config.json holds English keys only and never a secret value (only env var names).
// - .env holds secrets; it is written with mode 600 (Windows: its ACL is reduced to the current user) and its values
//   are never printed.
// - When the compiled settings schema exists (supervisor/dist/settings/schema.js) it validates every write.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { childEnv } from '../child-env.mjs'
import { defaultRoot, installKind, isPackagedKind } from '../install-kind.mjs'

export const TOOLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** The checkout (or installed package folder) this CLI runs from: program files only when packaged (Görev 30). */
export const DEFAULT_ROOT = path.resolve(TOOLS_DIR, '..')
export const CODE_ROOT = DEFAULT_ROOT
/** Görev 30: true for an npm/npx install of this code; its install root is then the user's data folder. */
export const PACKAGED = isPackagedKind(installKind({ codeRoot: CODE_ROOT }))
export const CONFIG_FILE_NAME = 'config.json'
export const LOCAL_CONFIG_FILE_NAME = 'config.local.json'
export const ENV_FILE_NAME = '.env'

/**
 * Install root: --root, then MCMATE_ROOT, then defaultRoot() (tools/install-kind.mjs): the checkout this file lives in,
 * or the user's data folder when this code is a packaged install (npm / npx). `fallback` is injectable for tests.
 */
export function resolveRoot(explicit, env = process.env, fallback = defaultRoot) {
  const r = explicit || env.MCMATE_ROOT
  return r ? path.resolve(r) : fallback()
}

/**
 * Görev 30: where the program files for `root` are. A checkout holds its own (the root, as before). A packaged
 * install keeps none in its data root: there the code folder answers when the root does not have the file.
 * `rel` is a path below the checkout (`packages/supervisor/dist/index.js`); returns the absolute file.
 */
export function codeFile(root, rel, { exists = fs.existsSync, packaged = PACKAGED, codeRoot = CODE_ROOT } = {}) {
  const own = path.join(root, ...String(rel).split(/[\\/]+/))
  return packaged && !exists(own) ? path.join(codeRoot, ...String(rel).split(/[\\/]+/)) : own
}

/** Görev 30: the folder that holds the program files for `root` (the root itself in a checkout; see codeFile). */
export function codeRootFor(root, { exists = fs.existsSync, packaged = PACKAGED, codeRoot = CODE_ROOT } = {}) {
  if (!packaged) return root
  const hasCode = ['packages', 'supervisor', 'minecraft-agent-mcp'].some((d) => exists(path.join(root, d)))
  return hasCode ? root : codeRoot
}

/** Görev 30: creates the install root (recursive) the first time something is written there. Returns the root. */
export function ensureRoot(root) {
  fs.mkdirSync(root, { recursive: true })
  return root
}

/** Config file: --config, then MCMATE_CONFIG, then an existing config.local.json, else config.json. */
export function resolveConfigPath(root, explicit, env = process.env) {
  const c = explicit || env.MCMATE_CONFIG
  if (c) return path.resolve(root, c)
  const local = path.join(root, LOCAL_CONFIG_FILE_NAME)
  return fs.existsSync(local) ? local : path.join(root, CONFIG_FILE_NAME)
}

/** Removes a leading UTF-8 byte order mark (Notepad and some editors save one; JSON.parse rejects it). */
export const stripBom = (text) => String(text).replace(/^﻿/, '')

/** Görev 20 A40(3): JSON files read by the CLI, doctor, hub and plugin companion go through here (BOM tolerated). */
export function readJsonFile(file) {
  return JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
}

export function readConfig(file) {
  return readJsonFile(file)
}

/** Keys that look like a place for a secret value. Their `...Env` / `...File` variants (names, paths) are fine. */
export const SECRET_KEY = /(?:^|\.)(?:api[-_]?key|token|password|passwd|secret|refresh[-_]?token|access[-_]?token)$/i

/**
 * First dotted path inside `value` (prefixed with `base`) whose key looks like a secret, or null (A35-3: a JSON object
 * given to `config set` is checked as deeply as a direct key).
 */
export function secretPathIn(value, base) {
  if (value === null || typeof value !== 'object') return null
  for (const [k, v] of Object.entries(value)) {
    const p = base ? `${base}.${k}` : k
    if (!Array.isArray(value) && SECRET_KEY.test(k)) return p
    const inner = secretPathIn(v, p)
    if (inner) return inner
  }
  return null
}

/** Dotted path → segments; numeric segments index arrays (`people.0.minecraftName`). */
export function splitKey(key) {
  const parts = String(key).split('.').filter((p) => p !== '')
  if (!parts.length || parts.some((p) => !/^[A-Za-z0-9_$-]+$/.test(p) || p === '__proto__' || p === 'constructor' || p === 'prototype')) {
    throw new Error(`invalid key: ${key}`)
  }
  return parts
}

export function getPath(obj, key) {
  let cur = obj
  for (const p of splitKey(key)) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined
    cur = cur[p]
  }
  return cur
}

/** Returns a deep copy with `key` set (intermediate objects are created). */
export function setPath(obj, key, value) {
  const parts = splitKey(key)
  const out = structuredClone(obj ?? {})
  let cur = out
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]
    if (cur[p] === null || typeof cur[p] !== 'object') cur[p] = /^\d+$/.test(parts[i + 1]) ? [] : {}
    cur = cur[p]
  }
  cur[parts.at(-1)] = value
  return out
}

/** `config set` value: JSON when it parses (numbers, booleans, arrays, objects, quoted strings), else the raw string. */
export function parseValue(raw) {
  try { return JSON.parse(raw) } catch { return raw }
}

/** Flattens to `[dottedKey, value]` pairs for `config list`. */
export function flatten(obj, prefix = '') {
  const out = []
  for (const [k, v] of Object.entries(obj ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) out.push(...flatten(v, key))
    else out.push([key, v])
  }
  return out
}

/** Loads the compiled settings schema when available. Returns { validate(cfg) -> string[] } or null. */
export async function loadSchema(root = DEFAULT_ROOT) {
  const candidates = [
    path.join(root, 'supervisor', 'dist', 'settings', 'schema.js'),
    path.join(root, 'packages', 'supervisor', 'dist', 'settings', 'schema.js'),
    path.join(DEFAULT_ROOT, 'supervisor', 'dist', 'settings', 'schema.js'),
    path.join(DEFAULT_ROOT, 'packages', 'supervisor', 'dist', 'settings', 'schema.js'),
  ]
  for (const f of candidates) {
    if (!fs.existsSync(f)) continue
    try {
      const m = await import(pathToFileURL(f).href)
      if (!m.SettingsSchema) continue
      return {
        file: f,
        validate(cfg) {
          const r = m.SettingsSchema.safeParse(cfg)
          return r.success ? [] : m.formatIssues(r.error)
        },
      }
    } catch {}
  }
  return null
}

/** Writes JSON with a trailing newline; creates the folder. */
export function writeConfig(file, cfg) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
}

/** Parses .env text into an ordered list of lines (kept as written) and a name → index map. */
export function parseEnv(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const index = new Map()
  lines.forEach((l, i) => {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)
    if (m) index.set(m[1], i)
  })
  return { lines, index }
}

function envQuote(v) {
  const s = String(v)
  if (/[\r\n]/.test(s)) throw new Error('secret values cannot contain line breaks')
  return /^[\w@%+=:,./-]*$/.test(s) ? s : `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

const ENV_ACL = new Map()

/** Well-known SID "OWNER RIGHTS": the entry applies to whoever owns the file, without naming an account. */
const OWNER_RIGHTS_SID = '*S-1-3-4'
const ACCOUNT_OK = /^[^"%\r\n]{1,256}$/

/**
 * The accounts to try for the ACL of a secrets file, most certain first. Release fix 26 (second round): the account
 * comes from this PROCESS, not from the USERNAME / USERDOMAIN variables, which a shell, a service wrapper or a remote
 * session can leave out or set to another account (icacls then fails with "no mapping between account names and
 * security IDs" and the file keeps the folder's inherited entries).
 *   1. `whoami /user`: the SID of the process token (no name lookup at all), then the name it prints;
 *   2. os.userInfo().username, with the USERDOMAIN variable as a hint, then alone;
 *   3. the file's owner ("OWNER RIGHTS"), the same last step as the supervisor's credential store.
 * MCMATE_ENV_ACL_ACCOUNT=env = the first form of this step (the name in USERNAME / USERDOMAIN only).
 */
export function ownerAccounts({ env = process.env, run = spawnSync, userInfo = os.userInfo, platform = process.platform } = {}) {
  const out = []
  const add = (a) => { if (a && ACCOUNT_OK.test(a) && !out.includes(a)) out.push(a) }
  const domain = String(env?.USERDOMAIN ?? '').trim()
  const withDomain = (user) => (domain && /^[^"%\\\r\n]{1,256}$/.test(domain) ? `${domain}\\${user}` : user)
  if (env?.MCMATE_ENV_ACL_ACCOUNT === 'env') {
    const user = String(env?.USERNAME ?? '').trim()
    if (user) add(withDomain(user))
    return out
  }
  try {
    // The system's own whoami by its full path: in a POSIX shell on Windows (Git Bash, MSYS) PATH finds another one.
    const sys = env?.SystemRoot ?? env?.SYSTEMROOT ?? env?.windir
    const r = run(sys ? path.win32.join(String(sys), 'System32', 'whoami.exe') : 'whoami', ['/user', '/fo', 'csv', '/nh'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', windowsHide: true, timeout: 10_000, env: childEnv('helper', env ?? {}, { platform }) })
    const m = !r?.error && r?.status === 0 ? /^"([^"\r\n]+)","(S-1-[0-9]+(?:-[0-9]+)+)"\s*$/m.exec(String(r.stdout ?? '')) : null
    if (m) { add(`*${m[2]}`); add(m[1]) }
  } catch {}
  let user = ''
  try { user = String(userInfo().username ?? '').trim() } catch {}
  if (user) { add(withDomain(user)); add(user) }
  add(OWNER_RIGHTS_SID)
  return out
}

/** True when this process can still open the file for reading. */
function readable(file) {
  try { fs.closeSync(fs.openSync(file, 'r')); return true } catch { return false }
}

/**
 * Release fix 26: Windows ignores the POSIX mode, so a new .env inherits the folder's ACL (often readable by every
 * local user). Same step as the supervisor's credential store (provider/auth/chatgpt.ts restrictToOwner): inherited
 * entries are dropped and only the current user keeps full control (icacls, no shell). Best effort.
 * The accounts of ownerAccounts() are tried in order until icacls takes one. After a grant the file is opened once:
 * if this process can no longer read it (the entry went to another account), the ACL is reset to the inherited one
 * and the next account is tried, so the step cannot lock the install out of its own .env.
 * Returns true (applied), false (failed: the file keeps the inherited ACL; the caller says so) or null (not Windows,
 * or switched off with MCMATE_ENV_ACL=0).
 */
export function restrictToOwner(file, { platform = process.platform, env = process.env, run = spawnSync, userInfo = os.userInfo, canRead = readable } = {}) {
  if (platform !== 'win32' || env?.MCMATE_ENV_ACL === '0') return null
  // Class 3: an OS tool gets the helper environment (system names; no secret from the shell).
  const opts = { stdio: 'ignore', windowsHide: true, timeout: 10_000, env: childEnv('helper', env ?? {}, { platform }) }
  const icacls = (args) => {
    try { const r = run('icacls', [file, ...args], opts); return !r?.error && r?.status === 0 } catch { return false }
  }
  for (const who of ownerAccounts({ env, run, userInfo, platform })) {
    if (!icacls(['/inheritance:r', '/grant:r', `${who}:F`])) continue
    if (canRead(file)) return true
    icacls(['/reset'])
  }
  return false
}

/** Result of the last Windows ACL step for `file` (see restrictToOwner); undefined when writeEnvSecrets did not write it. */
export const envAclResult = (file) => ENV_ACL.get(path.resolve(file))

/** G31 M11: result of the last POSIX chmod 600 step for `file` (true applied, false failed); undefined on Windows or when not written. */
const ENV_CHMOD = new Map()
export const envChmodResult = (file) => ENV_CHMOD.get(path.resolve(file))

/**
 * Merges secrets into the .env file and sets mode 600 (owner read/write only; on Windows chmod only clears the
 * read-only bit, so the file's ACL is reduced to the current user instead: restrictToOwner).
 * `values[name] === undefined` adds an empty `NAME=` line for the user to fill in; existing values are kept unless a
 * new value is given. Returns the names written (never the values).
 * Release fix 26 (class 5): only a missing file counts as empty. Any other read error (no permission, file locked,
 * I/O error) stops the write; answering it with an overwrite erased every stored key.
 */
export function writeEnvSecrets(file, values, { platform = process.platform, env = process.env, run, chmod = fs.chmodSync, warn = (msg) => process.stderr.write(`${msg}\n`) } = {}) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e?.code !== 'ENOENT') throw new Error(`cannot read ${file} (${e?.code ?? e?.message ?? 'error'}); the file was not changed`)
  }
  const { lines, index } = parseEnv(text)
  const written = []
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid environment variable name: ${name}`)
    if (index.has(name)) {
      if (value === undefined || value === '') continue
      lines[index.get(name)] = `${name}=${envQuote(value)}`
    } else {
      index.set(name, lines.length)
      lines.push(`${name}=${value === undefined ? '' : envQuote(value)}`)
    }
    written.push(name)
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
  // G31 M11: on POSIX a failed chmod left the secrets file readable by others without a word. The write stands (the file
  // was created with mode 600 when new); the warning names the file and the error code only, never a value.
  try {
    chmod(file, 0o600)
    if (platform !== 'win32') ENV_CHMOD.set(path.resolve(file), true)
  } catch (e) {
    if (platform !== 'win32') {
      ENV_CHMOD.set(path.resolve(file), false)
      try { warn(`warning: could not set mode 600 on ${file} (${e?.code ?? e?.message ?? 'error'}); check that only you can read it.`) } catch {}
    }
  }
  ENV_ACL.set(path.resolve(file), restrictToOwner(file, { platform, env, ...(run ? { run } : {}) }))
  return written
}

/**
 * Environment for everything mcmate starts (C04): the install's .env fills only names the shell does not set, so a
 * value exported in the shell always wins. doctor, start and models refresh use the same rule.
 */
export function loadInstallEnv(root, env = process.env) {
  return { ...readEnvFile(path.join(root, ENV_FILE_NAME)), ...env }
}

/** Reads `NAME=value` pairs from a .env file (used by `models refresh`; values never leave this process). */
export function readEnvFile(file) {
  const out = {}
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return out }
  for (const l of text.split(/\r?\n/)) {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\\(["\\])/g, '$1')
    else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}
