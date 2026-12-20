// `mcmate doctor`: read-only installation check (TASARIM §4 step 12, §14). Changes nothing, starts nothing.
// Secrets: only the PRESENCE of an environment variable / token file is checked; values are never read into the
// report, printed or returned. The JSON report holds env var names and yes/no answers only.
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { ENV_FILE_NAME, loadInstallEnv, loadSchema, readJsonFile } from './config-store.mjs'
import { COMPONENT_PORTS, readProcesses } from './runtime.mjs'
import { CONNECTION, isLoopbackHostName, mcpLayout } from './mcp-launch.mjs'
import { GATEWAY_PLAYER_ADAPTERS as GATEWAY_LIST, HARNESS_PLAYER_ADAPTERS as HARNESS_LIST, roleAuth } from './providers.mjs'
import { SERVICE_NAME as HUB_SERVICE_NAME } from './event-hub.mjs'
import { msCacheStatus, resolveMsPaths } from './ms-login.mjs'
import { detectHarness, hostWebTools, webToolsLine } from './host-web.mjs'
import { childEnv } from '../child-env.mjs'
import { KNOWLEDGE_STALE_DAYS, knowledgeStatus, knowledgeVersion } from './knowledge.mjs'
import { cmdShellArg } from '../platform.mjs'
import { isPackagedKind } from '../install-kind.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Player adapter classes: one list in providers.mjs (contract test against supervisor provider/roles.ts).
const GATEWAY_PLAYER_ADAPTERS = new Set(GATEWAY_LIST)
const HARNESS_PLAYER_ADAPTERS = new Set(HARNESS_LIST)
const HARNESS_DEFAULT_COMMAND = { 'opencode-serve': 'opencode', 'codex-app-server': 'codex' }

/** true when a loopback event hub answers /health on the port (Görev 20 A21(1)(e)); false otherwise. */
export async function hubOnPort(port, fetchImpl = globalThis.fetch) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) })
    if (!r.ok) return false
    return (await r.json())?.service === HUB_SERVICE_NAME
  } catch { return false }
}

/** Connection plan problems that make `mcmate start` refuse the server target (settings/connection.ts ProfilHatasi codes). */
const CONNECTION_REFUSALS = new Set(['REMOTE_NEEDS_REAL', 'NOT_STRICT', 'OWNER_PERMISSION'])
/** Plan problems doctor reports as a warning (the supervisor decides at start with the real flags and account). */
const CONNECTION_PROBLEMS = new Set(['FORBIDDEN_ACCOUNT', 'OYUN_ADI_YOK', 'NO_PROFILE'])

/**
 * Harness binary present + version (`<command> --version`, 15 s). Never reads login files. Returns
 * { found, version } ; `run` is injectable for tests.
 */
export function harnessVersion(command, { run = spawnSync, env = process.env, platform = process.platform } = {}) {
  const win = platform === 'win32'
  const viaShell = win && !/\.exe$/i.test(command)
  try {
    // Görev 26 (V2): the probe gets the reduced harness-cli environment (no model keys, no mcmate secrets), the same
    // one the supervisor gives a harness CLI; MCMATE_CHILD_ENV_LEGACY=1 restores full inheritance. The shell form
    // (Windows .cmd shim) quotes the command with the shared cmd.exe rule, which refuses " % ! ^ < > | (not found).
    const line = viaShell ? `${cmdShellArg(command, 'command')} --version` : command
    const r = run(line, viaShell ? [] : ['--version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true, shell: viaShell, env: childEnv('harness-cli', env ?? {}, { platform }) })
    const out = `${r.stdout ?? ''}`.trim()
    if (r.error || r.status !== 0 || !out) return { found: false, version: null }
    const m = /\d+\.\d+\.\d+[\w.-]*/.exec(out)
    return { found: true, version: m ? m[0] : out.split(/\r?\n/)[0].slice(0, 40) }
  } catch {
    return { found: false, version: null }
  }
}

export const MIN_NODE_MAJOR = 24
/** The voice bridge's @discordjs/voice needs this Node (packages/voice engines); C40-a / A34-4. */
export const VOICE_MIN_NODE = '24.17.0'
export const versionAtLeast = (v, min) => {
  const a = String(v).split('.').map(Number), b = min.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]
  return true
}

/** true when nothing listens on 127.0.0.1:<port>. */
export function portFree(port, host = '127.0.0.1') {
  return new Promise((r) => {
    const s = net.connect({ port, host, timeout: 400 }, () => { s.destroy(); r(false) })
    s.on('error', () => r(true))
    s.on('timeout', () => { s.destroy(); r(true) })
  })
}

/**
 * Names whose value is set (non-empty) in the environment `mcmate start` gives the supervisor (loadInstallEnv: shell
 * first, then the install's .env). Values are dropped.
 */
export function presentEnvNames(env, root) {
  const names = new Set()
  for (const [k, v] of Object.entries(loadInstallEnv(root, env ?? {}))) if (typeof v === 'string' && v.trim()) names.add(k)
  return names
}

/** Patch list + MCP package folder, open-source layout first. */
function patchList(root) {
  for (const [dir, file] of [...new Set([root, CHECKOUT])].flatMap((r) => [[path.join(r, 'packages', 'mcp'), 'vendor-patches.json'], [path.join(r, 'minecraft-agent-mcp'), 'mcai-yamalar.json']])) {
    const f = path.join(dir, file)
    if (!fs.existsSync(f)) continue
    try {
      const j = readJsonFile(f)
      const list = j.patches ?? j.yamalar ?? []
      return { dir, file: f, list: list.map((p) => ({ pkg: p.package ?? p.paket, file: p.file ?? p.dosya, patched: p.patched ?? p.yamali, from: p.from ?? p.kimden })) }
    } catch { return { dir, file: f, list: null } }
  }
  return null
}

/** Installed file a patch entry points to ({ pkg, file, from? }); tools/doctor.mjs uses the same rule. */
export function resolvePatchTarget(mcpDir, p) {
  try {
    const req = createRequire(path.join(mcpDir, 'package.json'))
    const base = p.from ? path.dirname(req.resolve(`${p.from}/package.json`)) : mcpDir
    const pkgRoot = path.dirname(createRequire(path.join(base, 'package.json')).resolve(`${p.pkg}/package.json`))
    return path.join(pkgRoot, p.file)
  } catch {
    return path.join(mcpDir, 'node_modules', p.pkg, p.file)
  }
}

/** Harnesses whose plugin was built here (dist/plugin/<h>/MCMATE-PLUGIN.json) plus the one detected from env. */
export function pluginWebHarnesses(root, env = process.env) {
  const out = new Set()
  const d = detectHarness(env)
  if (d.harness !== 'unknown') out.add(d.harness)
  const dir = path.join(root, 'dist', 'plugin')
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'MCMATE-PLUGIN.json'))) out.add(e.name)
  } catch {}
  return [...out]
}

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')

/** Isolated Claude config folder of API-key / gateway players (supervisor provider/claude-agent.ts CLAUDE_CONFIG_SUBDIR). */
export const CLAUDE_CONFIG_SUBDIR = path.join('.runtime', 'claude-config')
export const SDK_TRANSCRIPT_WARN_BYTES = 500 * 1048576
/** { bytes, files } of a folder tree (stat only); null when the folder does not exist. */
export function dirSize(dir) {
  if (!fs.existsSync(dir)) return null
  const out = { bytes: 0, files: 0 }
  const walk = (d) => {
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) { walk(f); continue }
      try { out.bytes += fs.statSync(f).size; out.files++ } catch {}
    }
  }
  walk(dir)
  return out
}

/** Token files a subscription login may leave behind (presence only). */
function subscriptionLoginFiles({ root, home, id, entry }) {
  if (entry.auth === 'claude-login') return [path.join(home, '.claude', '.credentials.json')]
  return [path.join(root, 'data', 'auth', `${id}.json`), path.join(root, 'data', 'auth.json'), path.join(root, '.runtime', 'auth', `${id}.json`)]
}

/**
 * Görev 21 EK 2: key file a launcher loads with `node --env-file` (private checkout: the bot's own key file).
 * Only existence and size are looked at; the content is never read. Returns { file, env, present } or null.
 */
export function keyFileState(keyFile, stat = (f) => fs.statSync(f)) {
  if (!keyFile?.file || !keyFile?.env) return null
  let size = 0
  try { size = stat(keyFile.file).size } catch {}
  return { file: keyFile.file, env: keyFile.env, present: size > 0 }
}

// Compiled supervisor (single source for the spend ledger and the policy time zone); missing build → null.
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
function supDist(root) {
  for (const d of [path.join(root, 'packages', 'supervisor', 'dist'), path.join(root, 'supervisor', 'dist'), path.join(CHECKOUT, 'packages', 'supervisor', 'dist'), path.join(CHECKOUT, 'supervisor', 'dist')]) {
    if (fs.existsSync(path.join(d, 'spend-ledger.js'))) return d
  }
  return null
}

/**
 * Görev 21 EK 2: this month's spend from the supervisor's ledger (<root>/data/spend-ledger.json, same file and time zone
 * as the running supervisor: MCMATE_TIMEZONE, else the system zone). null when the supervisor is not built.
 */
export async function readSpend(root, env, budgets = {}, at = new Date()) {
  const dist = supDist(root)
  if (!dist) return null
  try {
    const sl = await import(pathToFileURL(path.join(dist, 'spend-ledger.js')).href)
    const ph = await import(pathToFileURL(path.join(dist, 'play-hours.js')).href)
    const tz = ph.policyTimeZone?.(env ?? {})
    const file = path.join(root, 'data', 'spend-ledger.json')
    if (typeof sl.spendSummary === 'function') return { file, ...sl.spendSummary(file, { ...(tz ? { tz } : {}), at, monthlyUsd: budgets.monthlyUsd, dailyUsd: budgets.dailyUsd }) }
    // Older build without spendSummary: month total only.
    const l = new sl.SpendLedger(file, { ...(tz ? { tz } : {}) })
    const spent = l.thisMonth(at)
    const monthly = typeof budgets.monthlyUsd === 'number' ? budgets.monthlyUsd : null
    return { file, month: '-', player: null, advisor: null, spent, today: l.today(at), monthlyUsd: monthly, left: monthly === null ? null : Math.max(0, monthly - spent), dailyUsd: budgets.dailyUsd ?? null, exists: fs.existsSync(file) }
  } catch (e) {
    // Görev 26 Y07: a failed read is reported (it used to return null, which printed "supervisor not built").
    return { file: path.join(root, 'data', 'spend-ledger.json'), error: String(e?.message ?? e).slice(0, 200) }
  }
}

const usd = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '-')

/**
 * Release fix 26 (Y07): the ledger's own fault code (supervisor spend-ledger.ts spendSummary().fault) as a short
 * English reason for the doctor line. An unknown code is shown as it is (bounded).
 */
const LEDGER_FAULT_REASONS = Object.freeze({
  unreadable: 'the file cannot be read',
  corrupt: 'the file is not valid JSON',
  'invalid-shape': 'the file does not hold a spend ledger',
  'write-failed': 'the last write failed, so spending is not being recorded',
  held: 'the ledger is on hold (a .hold marker lies next to it): check the totals against the provider dashboards, fix the ledger if needed, then delete the .hold file',
})
export function ledgerFaultReason(code) {
  const c = String(code ?? '').trim()
  return Object.prototype.hasOwnProperty.call(LEDGER_FAULT_REASONS, c) ? LEDGER_FAULT_REASONS[c] : (c.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 80) || 'unknown fault')
}

/**
 * Release fix 26 (second round): can spending be recorded? The doctor reads the ledger through a read-only view,
 * which never tries a write, so a ledger the supervisor cannot write (it then stops paid turns: fault 'write-failed')
 * looked fine here. Nothing is written by this check either: it asks the system whether the file (when it exists)
 * and its folder (the nearest one that exists) may be written. null = fine, else a short English reason.
 * On Windows this sees the read-only attribute of the file, not access lists.
 */
export function ledgerWriteProblem(file, { access = fs.accessSync, exists = fs.existsSync } = {}) {
  const denied = (p) => { try { access(p, fs.constants.W_OK); return null } catch (e) { return String(e?.code ?? 'error') } }
  if (exists(file)) {
    const code = denied(file)
    if (code) return `the file is not writable (${code})`
  }
  let dir = path.dirname(file)
  while (!exists(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir)
  if (!exists(dir)) return null // nothing of the path exists (not even the drive): this check cannot tell
  const code = denied(dir)
  return code ? `the folder ${dir} is not writable (${code})` : null
}

/**
 * Görev 26 Y07: is the spend ledger file usable? null = fine (a missing file is an empty ledger). Otherwise a short
 * English reason: the file cannot be read, is not JSON, or holds something that is not a spend bucket (the ledger
 * loader would silently count that as "nothing spent"). Reads the file itself, so it also works against a build whose
 * spendSummary does not report faults.
 */
export function ledgerFault(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    return e?.code === 'ENOENT' ? null : `cannot be read (${e?.code ?? 'error'})`
  }
  let j
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return 'not valid JSON' }
  const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!obj(j)) return 'not a ledger object'
  for (const part of ['days', 'months']) {
    if (!obj(j[part])) return `"${part}" is missing or not an object`
    for (const [k, b] of Object.entries(j[part])) {
      if (!obj(b)) return `${part}.${k} is not a spend bucket`
      for (const [kind, n] of Object.entries(b)) if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return `${part}.${k}.${kind} is not a non-negative number`
    }
  }
  return null
}

/**
 * Görev 29 Z01: the ledger's hold marker `<file>.hold` (written by the Colab snapshot save/restore or by the ledger when
 * it restored itself from `.bak`). null when there is none; otherwise its reason and time (printable, bounded;
 * 'unknown' when the marker cannot be read: its presence alone holds the ledger). Never writes anything.
 */
export function ledgerHold(file) {
  const hold = `${file}.hold`
  let text
  try { text = fs.readFileSync(hold, 'utf8') } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null
    text = ''
  }
  let j = null
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')) } catch {}
  const field = (v, n) => (typeof v === 'string' ? v.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, n) : '') || 'unknown'
  return { reason: field(j?.reason, 60), since: field(j?.since, 40) }
}

/** Discord voice is really going to be used: channels.discord present, not switched off, with a voice channel id. */
export function voiceWanted(cfg) {
  const d = cfg?.channels?.discord
  return Boolean(d && typeof d === 'object' && d.enabled !== false && /^\d{15,22}$/.test(String(d.voiceChannelId ?? '')))
}

/** Voice package folder of either layout (open-source first); the first candidate when neither exists. */
export function voicePackageDir(root, exists = fs.existsSync) {
  // The install root first; then the checkout this file belongs to (MCMATE_ROOT may point at a separate data root).
  const dirs = [root, CHECKOUT].flatMap((r) => [path.join(r, 'packages', 'voice'), path.join(r, 'ses')])
  return dirs.find((d) => exists(path.join(d, 'src', 'model-files.js'))) ?? dirs.find((d) => exists(d)) ?? dirs[0]
}

/**
 * Loads the voice package's own readiness check (src/model-files.js voiceReadiness: file existence and env var NAMES
 * only; the bridge uses the same function at start, so doctor and bridge agree). Returns { dir, fn } ; fn is null
 * with `reason` when the package or the helper is not there.
 */
export async function loadVoiceReadiness(root) {
  const dir = voicePackageDir(root)
  const file = path.join(dir, 'src', 'model-files.js')
  if (!fs.existsSync(file)) return { dir, fn: null, reason: 'not installed' }
  try {
    const m = await import(pathToFileURL(file).href)
    return typeof m.voiceReadiness === 'function' ? { dir, fn: m.voiceReadiness } : { dir, fn: null, reason: 'voiceReadiness missing' }
  } catch (e) {
    return { dir, fn: null, reason: String(e?.code ?? e?.message ?? e).slice(0, 120) }
  }
}

/**
 * Görev 26 Y15: one line per SELECTED voice part (local speech-to-text model, wake-word model, local text-to-speech
 * Python environment + script, cloud keys / consent): what is missing, where it goes and which command creates it.
 * Paths come from the resolved install root. Returns [{ id, level, key, vars }] ([] when voice is not configured).
 * A missing local part is WARN (text channels keep working); FAIL only when Discord voice is on and the selected
 * cloud speech-to-text has no wake-word gate (the bridge then refuses to listen with the cloud provider).
 * `check`: injectable (cfg, root, { env, platform }) -> readiness, for tests.
 */
export async function voiceChecks({ cfg, root, env = {}, platform = process.platform, check } = {}) {
  const out = []
  if (!cfg || typeof cfg !== 'object') return out
  const wanted = voiceWanted(cfg)
  if (!wanted && !(cfg.voice && typeof cfg.voice === 'object')) return out
  const add = (id, level, key, vars = {}) => out.push({ id, level, key, vars })
  let r
  try {
    if (check) r = await check(cfg, root, { env, platform })
    else {
      const loaded = await loadVoiceReadiness(root)
      if (!loaded.fn) { add('voice', 'warn', 'doctor.voice.unchecked', { dir: loaded.dir, reason: loaded.reason }); return out }
      r = loaded.fn(cfg, root, { env, platform, voiceDir: loaded.dir })
    }
  } catch (e) {
    add('voice', 'warn', 'doctor.voice.unchecked', { dir: voicePackageDir(root), reason: String(e?.message ?? e).slice(0, 120) })
    return out
  }
  if (!r || typeof r !== 'object') return out
  const names = (list) => (list ?? []).map((f) => path.basename(f)).join(', ') || '-'
  const provider = r.provider ?? 'local'
  if (r.stt?.needed) {
    const vars = { model: r.stt.model, path: r.stt.path || '-', missing: names(r.stt.missing) }
    add('voice.stt', r.stt.ok ? 'ok' : 'warn', r.stt.ok ? 'doctor.voice.stt.ok' : r.stt.path ? 'doctor.voice.stt.missing' : 'doctor.voice.modelUnknown', vars)
  }
  if (r.kws?.needed) {
    const vars = { model: r.kws.model, path: r.kws.path || '-', missing: names(r.kws.missing), provider }
    // The voice package says when ALL channel speech goes to the cloud recogniser although nobody chose that in the
    // settings (the wake-word model is missing and a fallback sends everything): a privacy fact, not a missing file.
    if (r.kws.allSpeechToCloudUnexpected === true) add('voice.kws', 'warn', 'doctor.voice.kws.allSpeechCloud', { ...vars, cause: (r.kws.allSpeechToCloud ?? r.allSpeechToCloud) === 'kws-fallback-text' ? 'MCMATE_VOICE_KWS_FALLBACK=text' : 'voice.wake.mode "both"' })
    else if (r.kws.ok) add('voice.kws', 'ok', 'doctor.voice.kws.ok', vars)
    else if (r.kws.cloudSttWithoutKws) add('voice.kws', wanted ? 'fail' : 'warn', r.voiceInput === 'local-fallback' ? 'doctor.voice.kws.cloudSttLocal' : 'doctor.voice.kws.cloudSttOff', vars)
    else add('voice.kws', 'warn', r.kws.path ? 'doctor.voice.kws.missing' : 'doctor.voice.modelUnknown', vars)
  }
  if (r.tts?.needed) {
    const venv = path.dirname(path.dirname(r.tts.python))
    const q = (p) => (/\s/.test(p) ? `"${p}"` : p)
    const vars = {
      python: r.tts.python, script: r.tts.script, venv,
      create: `${platform === 'win32' ? 'py -3' : 'python3'} -m venv ${q(venv)}`,
      install: `${q(r.tts.python)} -m pip install --extra-index-url https://download.pytorch.org/whl/cpu -r ${q(path.join(path.dirname(r.tts.script), 'requirements.lock.txt'))}`,
    }
    add('voice.tts', r.tts.ok ? 'ok' : 'warn', r.tts.ok ? 'doctor.voice.tts.ok' : !r.tts.scriptOk ? 'doctor.voice.tts.noScript' : 'doctor.voice.tts.noPython', vars)
  }
  if (r.cloud?.needed) {
    const vars = { provider, keys: (r.cloud.missingKeys ?? []).join(', ') || '-', file: ENV_FILE_NAME, error: String(r.cloud.error ?? '-').slice(0, 200) }
    if (r.cloud.ok) add('voice.cloud', 'ok', 'doctor.voice.cloud.ok', vars)
    else if (r.cloud.missingKeys?.length) add('voice.cloud', 'warn', 'doctor.voice.cloud.missingKeys', vars)
    else if (provider === 'cloud-free' && cfg.voice?.cloud?.acceptFreeTierDataUse !== true) add('voice.cloud', 'warn', 'doctor.voice.cloud.consent', vars)
    else add('voice.cloud', 'warn', 'doctor.voice.cloud.error', vars)
  }
  return out
}

/**
 * Görev 30: install kind and roots. A packaged install (npm, npx) keeps its settings and data in the user data
 * folder (root), not in the package folder (codeRoot). Always OK (information).
 */
export function installCheck({ kind, root, codeRoot = CHECKOUT, version } = {}) {
  const vars = { kind: kind ?? '-', root, codeRoot, version: version ?? '-' }
  return { id: 'install', level: 'ok', key: isPackagedKind(kind) ? 'doctor.install.packaged' : 'doctor.install.source', vars }
}

/**
 * Görev 30: the update line from update-check.mjs checkForUpdate(). null in the private layout (nothing is shown).
 * Newer release: WARN; up to date: OK; check off or no answer: SKIP.
 */
export function updateCheckLine(u) {
  if (!u || u.reason === 'private') return null
  const vars = { current: u.current ?? '-', latest: u.latest ?? '-', source: u.source ?? '-', checkedAt: u.checkedAt ?? '-', available: Boolean(u.available), reason: u.reason ?? '-' }
  if (!u.enabled) return { id: 'update', level: 'skip', key: 'doctor.update.disabled', vars }
  if (!u.latest) return { id: 'update', level: 'skip', key: 'doctor.update.unknown', vars }
  return u.available ? { id: 'update', level: 'warn', key: 'doctor.update.available', vars } : { id: 'update', level: 'ok', key: 'doctor.update.current', vars }
}

/**
 * Modules of Discord voice and the local speech models (without them voice stays off). Görev 38: Opus comes from
 * opusscript (libopus compiled to WebAssembly, no install script) instead of @discordjs/opus, whose install script
 * newer npm versions block and whose build tool pulled deprecated and vulnerable packages into every install.
 * prism-media still prefers @discordjs/opus when a source checkout has it.
 */
export const VOICE_NATIVE_MODULES = Object.freeze(['opusscript', 'sherpa-onnx-node'])

/** Folders the voice native modules are resolved from: the voice package of either layout, then the code folder. */
export function voiceNativeBases(root, codeRoot = CHECKOUT, exists = fs.existsSync) {
  const dirs = [voicePackageDir(root, exists), path.join(codeRoot, 'packages', 'voice'), path.join(codeRoot, 'ses'), codeRoot]
  return [...new Set(dirs)].filter((d) => exists(d))
}

// Runs in a separate Node process: loading a native addon there cannot affect (or crash) the doctor itself.
const NATIVE_PROBE = [
  "const { createRequire } = require('node:module'); const path = require('node:path');",
  'const { bases, modules } = JSON.parse(process.argv[1]); const out = [];',
  'for (const name of modules) {',
  '  let file = null, error = null;',
  "  for (const b of bases) { try { file = createRequire(path.join(b, 'package.json')).resolve(name); break } catch (e) { error = (e && e.code) || 'MODULE_NOT_FOUND' } }",
  '  let loaded = false;',
  "  if (file) { try { require(file); loaded = true; error = null } catch (e) { error = String((e && (e.code === 'MODULE_NOT_FOUND' ? e.message : e.code || e.message)) || e).split(/\\r?\\n/)[0].slice(0, 200) } }",
  '  out.push({ name, found: Boolean(file), loaded, error });',
  '}',
  'process.stdout.write(JSON.stringify(out), () => process.exit(0));',
].join('\n')
const nativeProbeCache = new Map()

/**
 * Can the voice native modules be loaded? Resolved with createRequire from `bases`, loaded in a child Node process
 * (no side effect on this process). Returns { modules: [{ name, found, loaded, error }] } or { error } when the probe
 * itself failed. Cached per process (one probe per set of folders).
 */
export function probeNativeModules({ bases, modules = VOICE_NATIVE_MODULES, run = spawnSync, execPath = process.execPath, env = process.env } = {}) {
  const key = JSON.stringify([bases, modules, execPath])
  if (run === spawnSync && nativeProbeCache.has(key)) return nativeProbeCache.get(key)
  let res
  try {
    const r = run(execPath, ['-e', NATIVE_PROBE, JSON.stringify({ bases, modules })], { encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv('helper', env ?? {}) })
    const list = JSON.parse(String(r?.stdout ?? '').trim() || 'null')
    res = Array.isArray(list) ? { modules: list } : { error: String(r?.error?.code ?? r?.error?.message ?? `exit code ${r?.status}`).slice(0, 120) }
  } catch (e) {
    res = { error: String(e?.message ?? e).slice(0, 120) }
  }
  if (run === spawnSync) nativeProbeCache.set(key, res)
  return res
}

/**
 * Görev 30 (contract §5): the voice modules line. Görev 38: no voice module needs an install script any more
 * (opusscript is plain JS + WebAssembly; sherpa-onnx-node comes as an optional platform package), so a reinstall
 * restores a missing one.
 * Missing: WARN when voice is configured (Discord voice on, or a `voice` section), else SKIP (information). Never FAIL:
 * mcmate runs without voice. `probe`: injectable () -> probeNativeModules() result.
 */
export function voiceNativeCheck({ cfg, root, kind, codeRoot = CHECKOUT, probe } = {}) {
  const used = voiceWanted(cfg) || Boolean(cfg?.voice && typeof cfg.voice === 'object')
  const packaged = isPackagedKind(kind)
  const res = probe ? probe() : probeNativeModules({ bases: voiceNativeBases(root, codeRoot) })
  if (!res || !Array.isArray(res.modules)) return { id: 'voice.native', level: used ? 'warn' : 'skip', key: 'doctor.voiceNative.unchecked', vars: { reason: res?.error ?? 'unknown' } }
  const missing = res.modules.filter((m) => !m.loaded)
  if (!missing.length) return { id: 'voice.native', level: 'ok', key: 'doctor.voiceNative.ok', vars: { modules: res.modules.map((m) => m.name).join(', ') } }
  const vars = {
    missing: missing.map((m) => m.name).join(', '),
    errors: missing.map((m) => `${m.name}: ${m.found ? m.error ?? 'error' : 'not installed'}`).join('; '),
    hint: packaged ? 'npm i -g mcmate' : 'npm install',
    dir: codeRoot,
  }
  if (used) return { id: 'voice.native', level: 'warn', key: packaged ? 'doctor.voiceNative.missing.packaged' : 'doctor.voiceNative.missing.source', vars }
  return { id: 'voice.native', level: 'skip', key: packaged ? 'doctor.voiceNative.unused.packaged' : 'doctor.voiceNative.unused.source', vars }
}

/**
 * Runs every check. Returns { ok, checks: [{ id, level: ok|warn|fail|skip, key, vars }] } where key/vars are the
 * i18n message. Injectable: portCheck(port) -> Promise<bool free>, procs (isAlive), home, nodeVersion, loginStatus.
 */
export async function runDoctor({
  root, configFile, env = process.env, home = os.homedir(), quick = false, real = false,
  portCheck = portFree, hubCheck = hubOnPort, connection = CONNECTION, procs, nodeVersion = process.versions.node, msDefaults, loginStatus, harnessCheck,
  keyFile, spendAt, voiceCheck, platform = process.platform,
  install, update, voiceNative,
}) {
  const checks = []
  const add = (id, level, key, vars = {}) => checks.push({ id, level, key, vars })

  // Node
  const major = Number(String(nodeVersion).split('.')[0])
  add('node', major >= MIN_NODE_MAJOR ? 'ok' : 'fail', major >= MIN_NODE_MAJOR ? 'doctor.node.ok' : 'doctor.node.old', { version: nodeVersion, min: MIN_NODE_MAJOR })

  // Görev 30: install kind + roots, and the update notice. Only when the caller (`mcmate doctor`) passes them.
  // `update` may be a promise (update-check.mjs bounds the request to 2 s): the other checks run meanwhile and the
  // line is put here at the end.
  if (install) checks.push(installCheck(install))
  const updateAt = checks.length
  const updateResult = update === undefined ? undefined : Promise.resolve(update).catch(() => null)

  // Config
  let cfg = null
  if (!fs.existsSync(configFile)) add('config', 'fail', 'doctor.config.missing', { file: configFile })
  else {
    try { cfg = readJsonFile(configFile) } catch { add('config', 'fail', 'doctor.config.parse', { file: configFile }) }
    if (cfg) {
      const schema = await loadSchema(root)
      if (!schema) add('config', 'warn', 'doctor.config.notValidated', { file: configFile })
      else {
        const issues = schema.validate(cfg)
        if (issues.length) add('config', 'fail', 'doctor.config.invalid', { file: configFile, issues: issues.join('; ') })
        else add('config', 'ok', 'doctor.config.ok', { file: configFile })
      }
    }
  }

  // Görev 26 B7: the newer Node is needed only by @discordjs/voice, which the bridge loads when it joins a Discord
  // voice channel. So the check follows the bridge's own condition (channels.discord on, with a voice channel), not
  // the mere presence of a `voice` section (there is no voice.enabled setting; the schema refuses it).
  // MCMATE_DOCTOR_VOICE_NODE_LEGACY=1 restores the older rule (any `voice` section).
  const voiceNodeNeeded = env?.MCMATE_DOCTOR_VOICE_NODE_LEGACY === '1' ? Boolean(cfg?.voice && typeof cfg.voice === 'object' && cfg.voice.enabled !== false) : voiceWanted(cfg)
  if (voiceNodeNeeded && !versionAtLeast(nodeVersion, VOICE_MIN_NODE)) {
    add('node.voice', 'fail', 'doctor.node.voiceOld', { version: nodeVersion, min: VOICE_MIN_NODE })
  }
  // Görev 26 Y15: the selected voice parts, one line each (MCMATE_DOCTOR_VOICE_ASSETS=0 skips them).
  if (env?.MCMATE_DOCTOR_VOICE_ASSETS !== '0') {
    for (const c of await voiceChecks({ cfg, root, env: loadInstallEnv(root, env ?? {}), platform, check: voiceCheck })) checks.push(c)
  }
  // Görev 30: can the voice native modules be loaded (`voiceNative`: true = real probe, or a probe function)?
  // The line goes here, but the probe (a synchronous child process) runs at the end, after the update answer: while
  // it blocks the event loop an update answer that already arrived could not be read and would time out (and be
  // cached as a failed attempt for 24 hours).
  const voiceNativeAt = voiceNative ? checks.length : -1

  // Providers: key env var present yes/no, subscription login present yes/no
  const present = presentEnvNames(env, root)
  const kf = keyFileState(keyFile)
  const usedBy = {}
  for (const [role, r] of Object.entries(cfg?.roles ?? {})) if (r?.provider) (usedBy[r.provider] ??= []).push(role)
  for (const [id, entry] of Object.entries(cfg?.providers ?? {})) {
    const roles = (usedBy[id] ?? []).join(', ') || '-'
    if ((entry.subscriptionLogin && entry.auth !== 'api-key') || entry.auth === 'claude-login') {
      let has = null
      if (typeof loginStatus === 'function') { try { has = await loginStatus(id, entry) } catch { has = null } }
      if (has === null || has === undefined) has = subscriptionLoginFiles({ root, home, id, entry }).some((f) => fs.existsSync(f))
      add(`provider.${id}`, has ? 'ok' : 'warn', has ? 'doctor.login.present' : 'doctor.login.missing', { id, roles })
    } else if (entry.apiKeyEnv) {
      const has = present.has(entry.apiKeyEnv)
      // Görev 21 EK 2: the launcher loads the key from its key file (never read here; existence + size only).
      if (!has && kf?.present && kf.env === entry.apiKeyEnv) add(`provider.${id}`, 'ok', 'doctor.key.file', { id, env: entry.apiKeyEnv, roles, file: kf.file })
      else add(`provider.${id}`, has ? 'ok' : 'fail', has ? 'doctor.key.present' : 'doctor.key.missing', { id, env: entry.apiKeyEnv, roles, file: ENV_FILE_NAME })
    } else add(`provider.${id}`, 'ok', 'doctor.key.none', { id, roles })
  }
  // Harness binaries (opencode-serve / codex-app-server): present + version. The harness uses its own login.
  for (const [id, entry] of Object.entries(cfg?.providers ?? {})) {
    if (!HARNESS_PLAYER_ADAPTERS.has(entry?.adapter)) continue
    if (!(usedBy[id] ?? []).length) continue
    const command = entry.harness?.command ?? HARNESS_DEFAULT_COMMAND[entry.adapter]
    const v = (harnessCheck ?? harnessVersion)(command)
    add(`harness.${id}`, v.found ? 'ok' : 'fail', v.found ? 'doctor.harness.ok' : 'doctor.harness.missing', { id, command, version: v.version ?? '-', adapter: entry.adapter })
    // Görev 17: OpenCode Zen ücretsiz (-free) modelleri, yalnız mcmate araçlarına izinli yalıtılmış ajandan gelen istekleri
    // girişli hesapta da "Free usage exceeded" ile reddetti (opencode 1.19.6). Bu rollerde ücretli/Go modeli ya da plugin modu.
    if (entry.adapter === 'opencode-serve') {
      for (const role of usedBy[id]) {
        const model = String(cfg?.roles?.[role]?.model ?? '')
        if (/-free$/.test(model)) add(`harness.${id}.free.${role}`, 'warn', 'doctor.harness.freeModel', { id, role, model })
      }
    }
  }
  // Görev 19: plugin-mode research uses the host harness's own web tools. One line per built harness plugin
  // (dist/plugin/<harness>/) and for the harness this command runs in (env marker), if any.
  for (const h of pluginWebHarnesses(root, env)) {
    const w = hostWebTools({ MCMATE_HARNESS: h })
    const level = [w.webSearch, w.webFetch].some((v) => v === 'yes' || v === 'depends') ? 'ok' : 'warn'
    add(`plugin.web.${h}`, level, 'doctor.pluginWeb', { harness: h, tools: webToolsLine(w), note: w.note })
  }

  // Görev 28: the local Minecraft knowledge pack (game data of the server's version + core wiki pages): present,
  // version, age. Missing or old is a warning (the bot still plays; answers then rely on minecraft-data and the web).
  // MCMATE_DOCTOR_KNOWLEDGE=0 skips the lines.
  if (env?.MCMATE_DOCTOR_KNOWLEDGE !== '0') {
    for (const c of knowledgeChecks({ root, env: env ?? {}, cfg })) checks.push(c)
  }

  // Player role: the in-game player loop runs through the Claude Agent SDK. claude-agent talks to Anthropic directly;
  // Chat Completions adapters go through the loopback translation gateway (Görev 15, experimental → WARN). Other
  // adapters cannot drive the player: the supervisor refuses to start (no silent fallback).
  const playerId = cfg?.roles?.player?.provider
  if (playerId) {
    const pe = cfg?.providers?.[playerId]
    const adapter = pe?.adapter ?? (/^fake(:|$)/.test(playerId) ? 'fake' : undefined)
    if (adapter && HARNESS_PLAYER_ADAPTERS.has(adapter)) add('role.player', 'warn', 'doctor.player.harness', { id: playerId, adapter })
    else if (adapter && GATEWAY_PLAYER_ADAPTERS.has(adapter)) {
      // C05: same rule as the supervisor (provider/roles.ts playerRoleProblem): the gateway needs a concrete model.
      const model = String(cfg?.roles?.player?.model ?? '').trim()
      if (!model || model === 'auto') add('role.player', 'fail', 'doctor.player.gatewayModel', { id: playerId, adapter })
      else add('role.player', 'warn', 'doctor.player.experimental', { id: playerId, adapter })
    }
    else if (adapter && adapter !== 'claude-agent') add('role.player', 'fail', 'doctor.player.adapter', { id: playerId, adapter })
  }

  // Görev 21 EK 2: which identity each model role plays with (subscription login / API key; the key's value is never
  // shown, only whether it is set) and the monthly budget left from the spend ledger.
  const auths = roleAuth(cfg)
  for (const a of auths) {
    const vars = { role: a.role, id: a.provider, env: a.keyEnv ?? '-', file: kf?.file ?? ENV_FILE_NAME, adapter: a.adapter ?? '-' }
    if (a.mode === 'api-key') {
      if (present.has(a.keyEnv)) add(`auth.${a.role}`, 'ok', 'doctor.auth.key', vars)
      else if (kf?.present && kf.env === a.keyEnv) add(`auth.${a.role}`, 'ok', 'doctor.auth.keyFile', vars)
      else add(`auth.${a.role}`, 'warn', 'doctor.auth.keyMissing', vars)
    } else if (a.mode === 'subscription') add(`auth.${a.role}`, 'ok', 'doctor.auth.subscription', vars)
    else if (a.mode === 'harness') add(`auth.${a.role}`, 'ok', 'doctor.auth.harness', vars)
    else add(`auth.${a.role}`, 'ok', 'doctor.auth.none', vars)
  }
  if (cfg) {
    const b = cfg.budgets ?? {}
    const paid = auths.some((a) => a.mode === 'api-key')
    // Görev 26 Y07: a damaged or unreadable ledger must never print as "budget left". With a spend limit set it is
    // an error (mcmate start stops unless --force); MCMATE_LEDGER_FAIL_OPEN=1 turns it into a warning.
    const limited = (n) => typeof n === 'number' && n > 0
    const ledgerFile = path.join(root, 'data', 'spend-ledger.json')
    const faultLine = (reason, key = 'doctor.budget.ledgerFault') => add('budget.ledger', env?.MCMATE_LEDGER_FAIL_OPEN === '1' ? 'warn' : 'fail', key, { file: ledgerFile, reason })
    const anyLimit = limited(b.monthlyUsd) || limited(b.dailyUsd)
    const fault = anyLimit ? ledgerFault(ledgerFile) : null
    // Görev 29 Z01: a hold marker keeps the ledger untrusted until the owner confirms the totals (also with
    // MCMATE_LEDGER_FAIL_OPEN=1 it is shown, as a warning). Its own text (F1): moving the ledger away does not lift a
    // hold and fail-open is not the way out; a damaged file next to it is named in the same line.
    const hold = anyLimit ? ledgerHold(ledgerFile) : null
    if (hold) add('budget.ledger', env?.MCMATE_LEDGER_FAIL_OPEN === '1' ? 'warn' : 'fail', 'doctor.budget.ledgerHeld', { file: ledgerFile, hold: `${ledgerFile}.hold`, since: hold.since, reason: fault ? `${hold.reason}; the ledger file itself: ${fault}` : hold.reason })
    else if (fault) faultLine(fault)
    // The ledger itself is asked whenever a limit is set (also with only a daily limit): it reports faults the file
    // alone does not show (spendSummary().fault, e.g. 'write-failed': the supervisor could not record spending).
    // With a file fault the summary is not read: its totals would show the whole budget as left.
    const s = anyLimit && !fault ? await readSpend(root, env, b, spendAt) : undefined
    const ownFault = s && !s.error && typeof s.fault === 'string' && s.fault && !(hold && s.fault === 'held') ? s.fault : null
    // A ledger that cannot be WRITTEN has its own line: repairing or moving the file (the advice for a damaged
    // one) does not help; the folder or file has to become writable, then the supervisor's next write clears it.
    const writeProblem = !anyLimit || fault || hold || (ownFault && ownFault !== 'write-failed') || env?.MCMATE_DOCTOR_LEDGER_WRITE_CHECK === '0' ? null : ledgerWriteProblem(ledgerFile)
    if (hold) { /* reported above */ }
    else if (ownFault === 'write-failed' || writeProblem) faultLine(writeProblem ?? ledgerFaultReason(ownFault), 'doctor.budget.ledgerNotWritable')
    else if (ownFault) faultLine(ledgerFaultReason(ownFault))
    if (limited(b.monthlyUsd)) {
      if (fault || hold || ownFault || writeProblem) { /* reported above; no "left" line */ }
      else if (!s) add('budget.month', 'warn', 'doctor.budget.unreadable', { limit: usd(b.monthlyUsd) })
      else if (s.error) add('budget.month', 'warn', 'doctor.budget.readFailed', { limit: usd(b.monthlyUsd), file: s.file, error: s.error })
      // Totals that are not numbers mean a fault too (never "left").
      else if (![s.spent, s.left, s.today].every((n) => typeof n === 'number' && Number.isFinite(n))) faultLine('totals are not numbers')
      else {
        const vars = { spent: usd(s.spent), limit: usd(b.monthlyUsd), left: usd(s.left), player: usd(s.player), advisor: usd(s.advisor), today: usd(s.today), daily: s.dailyUsd === null ? '-' : usd(s.dailyUsd), onLimit: b.onLimit ?? 'pause', month: s.month, file: s.file }
        add('budget.month', s.left > 0 ? 'ok' : 'warn', s.left > 0 ? 'doctor.budget.month' : 'doctor.budget.exhausted', vars)
      }
    // Görev 39: no monthly limit is a choice the wizard offers ("No limit"), so it is an information line, not a warning.
    } else add('budget.month', 'skip', paid ? 'doctor.budget.noneApiKey' : 'doctor.budget.none', {})
  }

  // A33-1: 0.1.0 has no external plugin loader; a plugins list in the settings is ignored.
  if (Array.isArray(cfg?.plugins) && cfg.plugins.length) add('plugins', 'warn', 'doctor.plugins.notLoaded', { count: cfg.plugins.length })

  // A41(4): the web panel's identity key is the fixed word "panel"; anything else never matches a panel message.
  for (const [i, person] of (Array.isArray(cfg?.people) ? cfg.people : []).entries()) {
    const w = person?.identities?.web
    if (w !== undefined && w !== 'panel') add(`identities.web.${i}`, 'warn', 'doctor.identities.web', { person: person.minecraftName ?? person.name ?? String(i) })
  }

  // Channels: token env var present yes/no
  const discord = cfg?.channels?.discord
  if (discord?.tokenEnv) {
    const has = present.has(discord.tokenEnv)
    add('channel.discord', has ? 'ok' : 'warn', has ? 'doctor.channel.present' : 'doctor.channel.missing', { channel: 'discord', env: discord.tokenEnv, file: ENV_FILE_NAME })
  }

  // Minecraft account: Microsoft cache present yes/no; login plugin password env var present yes/no
  const server = cfg?.server
  if (server?.auth === 'microsoft') {
    const { cacheDir, userKey } = resolveMsPaths({ root, config: cfg, env, defaults: msDefaults })
    const st = msCacheStatus(cacheDir, userKey)
    add('microsoft', st.present ? 'ok' : 'warn', st.present ? 'doctor.ms.present' : 'doctor.ms.missing', { dir: cacheDir })
  } else if (cfg) add('microsoft', 'skip', 'doctor.ms.offline', {})
  if (server?.loginPlugin?.passwordEnv) {
    const has = present.has(server.loginPlugin.passwordEnv)
    add('loginPlugin', has ? 'ok' : 'fail', has ? 'doctor.loginPlugin.present' : 'doctor.loginPlugin.missing', { env: server.loginPlugin.passwordEnv, file: ENV_FILE_NAME })
  }
  // Görev 20 W4: the same connection plan as `mcmate start` (compiled supervisor settings/connection.js); without the
  // build the older permission line below stays.
  let planned = false
  if (cfg && server && typeof server === 'object' && connection) {
    try {
      const layout = mcpLayout(root)
      const profiles = readJsonFile(layout.profiles)
      const plan = connection.connectionPlan({ profiles, server, real, useSettingsServer: connection.useSettingsServerDefault(layout.oss, env), root: layout.installRoot, approvalFile: configFile, env })
      planned = true
      add('connection', 'ok', 'doctor.connection.ok', { host: plan.host, port: plan.port, profile: plan.ad })
    } catch (e) {
      const code = String(e?.code ?? '')
      // Görev 39: a missing owner permission gets its own plain line (the reason text of the plan asked for --real,
      // which a recorded permission now implies).
      // Görev 40 (E02): a permission recorded for another target, or without host + port, is named as such.
      const perm = typeof connection.ownerPermissionStatus === 'function' ? connection.ownerPermissionStatus(server) : 'none'
      if (CONNECTION_REFUSALS.has(code) && code !== 'NOT_STRICT' && (perm === 'unbound' || perm === 'mismatch')) { planned = true; add('connection', 'fail', perm === 'mismatch' ? 'doctor.permission.otherServer' : 'doctor.permission.reconfirm', { host: server.host ?? '-', port: server.port ?? 25565, code }) }
      else if (CONNECTION_REFUSALS.has(code)) { planned = true; add('connection', 'fail', code === 'NOT_STRICT' ? 'doctor.connection.refused' : 'doctor.connection.needsPermission', { host: server.host ?? '-', code, reason: String(e?.message ?? e).slice(0, 200) }) }
      // Görev 26 (class 5): the other connection-plan refusals (forbidden account, in-game name not known yet, no
      // profile) used to vanish here; `mcmate start` would then stop with no doctor line to explain it. Warning only:
      // the supervisor's own check stays the gate. Errors without a plan code (profile file not there) keep the older
      // permission line below.
      else if (CONNECTION_PROBLEMS.has(code)) add('connection', 'warn', 'doctor.connection.problem', { host: server.host ?? '-', code, reason: String(e?.message ?? e).slice(0, 200) })
    }
  }
  if (!planned && server && !isLoopbackHostName(server.host)) {
    // Without the compiled supervisor (no rule to load): only a record naming this host and port counts.
    const p = server.ownerPermission
    const okPerm = p?.confirmed === true && String(p.host ?? '').toLowerCase() === String(server.host).toLowerCase() && Number(p.port) === Number(server.port ?? 25565)
    add('permission', okPerm ? 'ok' : real ? 'fail' : 'warn', okPerm ? 'doctor.permission.ok' : p?.confirmed === true ? 'doctor.permission.reconfirm' : 'doctor.permission.missing', { host: server.host, port: server.port ?? 25565, at: p?.confirmedAt ?? '-' })
  }

  // Ports
  const records = readProcesses(root)
  const supPort = cfg?.eventApi?.port
  for (const [name, def] of COMPONENT_PORTS) {
    const port = name === 'supervisor' && supPort ? supPort : def
    const free = await portCheck(port)
    if (free) { add(`port.${port}`, 'ok', 'doctor.port.free', { port, name }); continue }
    const ours = name === 'supervisor' && records.supervisor && procs?.isAlive?.(records.supervisor.pid)
    // A21(1)(e): the supervisor port is also the event hub's port (plugin mode); that is not a foreign program.
    if (!ours && name === 'supervisor' && await hubCheck(port)) { add(`port.${port}`, 'ok', 'doctor.port.hub', { port, name }); continue }
    add(`port.${port}`, ours ? 'ok' : 'warn', ours ? 'doctor.port.ours' : 'doctor.port.busy', { port, name })
  }

  // Görev 26 (V1): API-key and gateway players keep their Claude Agent SDK transcripts in the isolated config folder
  // <root>/.runtime/claude-config (not in <home>/.claude). Size only; nothing inside is read.
  if (!quick) {
    const dir = path.join(root, CLAUDE_CONFIG_SUBDIR)
    const st = dirSize(dir)
    if (st) {
      const mb = (b) => (b / 1048576).toFixed(1)
      add('sdk.transcripts', st.bytes >= SDK_TRANSCRIPT_WARN_BYTES ? 'warn' : 'ok', st.bytes >= SDK_TRANSCRIPT_WARN_BYTES ? 'doctor.sdkTranscripts.large' : 'doctor.sdkTranscripts.ok', { dir, mb: mb(st.bytes), files: st.files, limit: mb(SDK_TRANSCRIPT_WARN_BYTES) })
    }
  }

  // Vendor patches
  if (quick) add('patches', 'skip', 'doctor.patches.skipped', {})
  else {
    const pl = patchList(root)
    if (!pl) add('patches', 'warn', 'doctor.patches.noList', {})
    else if (!pl.list) add('patches', 'fail', 'doctor.patches.badList', { file: pl.file })
    // npm workspaces hoist dependencies to the root node_modules: installed = the first patch target resolves.
    else if (!pl.list.length || !fs.existsSync(resolvePatchTarget(pl.dir, pl.list[0]))) add('patches', 'warn', 'doctor.patches.notInstalled', { dir: pl.dir })
    else {
      const bad = []
      for (const p of pl.list) {
        const f = resolvePatchTarget(pl.dir, p)
        let h = null
        try { h = sha256(f) } catch {}
        if (h !== p.patched) bad.push(`${p.pkg}/${p.file}`)
      }
      add('patches', bad.length ? 'fail' : 'ok', bad.length ? 'doctor.patches.missing' : 'doctor.patches.ok', { count: pl.list.length, list: bad.join(', ') || '-' })
    }
  }

  let updateLine = null
  if (updateResult !== undefined) {
    try { updateLine = updateCheckLine(await updateResult) } catch {}
  }
  // The voice native line first (it sits later in the list), then the update line before it.
  if (voiceNativeAt >= 0) checks.splice(voiceNativeAt, 0, voiceNativeCheck({ cfg, root, kind: install?.kind, codeRoot: install?.codeRoot ?? CHECKOUT, probe: typeof voiceNative === 'function' ? voiceNative : undefined }))
  if (updateLine) checks.splice(updateAt, 0, updateLine)

  return { ok: !checks.some((c) => c.level === 'fail'), checks }
}

const MARK = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' }

/** Text lines for the terminal. */
export function formatDoctor(t, report) {
  const lines = report.checks.map((c) => `[${MARK[c.level]}] ${t(c.key, c.vars)}`)
  const n = (l) => report.checks.filter((c) => c.level === l).length
  lines.push('', t(report.ok ? 'doctor.summary.ok' : 'doctor.summary.fail', { fail: n('fail'), warn: n('warn') }))
  return lines
}

/** JSON report: localized message + the non-secret variables. */
export function doctorJson(t, report) {
  return { ok: report.ok, checks: report.checks.map((c) => ({ ...c.vars, id: c.id, level: c.level, message: t(c.key, c.vars) })) }
}

/**
 * Görev 28: doctor lines of the knowledge pack. { id, level, key, vars } like the other checks.
 * Game data: the version setup saved (or the default); wiki: page count and age.
 */
export function knowledgeChecks({ root, env = {}, cfg = null, now = Date.now() }) {
  const out = []
  const st = knowledgeStatus(root, env, now)
  const { version } = knowledgeVersion(cfg)
  const g = st.game.find((x) => x.version === version)
  const bad = (st.broken ?? []).find((x) => x.version === version)
  if (!g && bad) {
    out.push({ id: 'knowledge.game', level: 'warn', key: 'doctor.knowledge.gameBroken', vars: { version, problem: bad.problem, dir: st.dir } })
  } else if (!g) {
    out.push({ id: 'knowledge.game', level: 'warn', key: 'doctor.knowledge.gameMissing', vars: { version, installed: st.game.map((x) => x.version).join(', ') || '-', dir: st.dir } })
  } else {
    const old = g.ageDays !== null && g.ageDays > KNOWLEDGE_STALE_DAYS
    out.push({ id: 'knowledge.game', level: old ? 'warn' : 'ok', key: old ? 'doctor.knowledge.gameOld' : 'doctor.knowledge.game', vars: { version, source: g.source, days: g.ageDays ?? '?', files: g.files } })
  }
  if (!st.wiki || !st.wiki.pages) out.push({ id: 'knowledge.wiki', level: 'warn', key: 'doctor.knowledge.wikiMissing', vars: { dir: st.dir } })
  else {
    const old = st.wiki.ageDays !== null && st.wiki.ageDays > KNOWLEDGE_STALE_DAYS
    out.push({ id: 'knowledge.wiki', level: old ? 'warn' : 'ok', key: old ? 'doctor.knowledge.wikiOld' : 'doctor.knowledge.wiki', vars: { pages: st.wiki.pages, notes: st.notes, days: st.wiki.ageDays ?? '?' } })
  }
  return out
}
