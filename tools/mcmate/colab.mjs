// `mcmate colab run|save|restore|status` (Görev 27, B2): run the bot on a machine whose local disk is thrown away
// (Google Colab) and keep its state as snapshots in a state folder (Colab: a Google Drive folder).
//
// The snapshot format and the save/restore rules live in tools/mcmate/colab-state.mjs. This module only orders the
// steps: probe the state folder, build when needed, restore, setup from an answers file, Microsoft login, then the
// existing foreground start (cli-commands.mjs ossStart) with a periodic save beside it and a last save after the
// supervisor has ended (all processes stopped, SQLite closed).
//
// Layout: open-source layout only. In the private checkout itself (the private bridge is active for this root) the
// command refuses: `start` there is the private launcher, which acts on its own checkout and real data (Görev 26
// incident). With --root pointing at another folder the bridge is not used and every step acts on that root only.
//
// Injectable for tests (through main()'s io): ctx.colabState (the state module), ctx.colabStart (the start step),
// ctx.timers ({ setTimeout, clearTimeout }), ctx.signals, ctx.stdin, ctx.spawn, ctx.now.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { COMMANDS, UsageError, suggest, subGroupLines } from '../cli-args.mjs'
import { cmdSetup, microsoftLogin, ossStart, privateDelegates } from '../cli-commands.mjs'
import { childEnv } from '../child-env.mjs'
import { loadInstallEnv, readConfig } from './config-store.mjs'
import { msCacheStatus, resolveMsPaths } from './ms-login.mjs'
import { voiceWanted } from './doctor.mjs'
import { SPEECH_MODEL, installSpeechModel, voicePlan } from './voice-install.mjs'
import { DEFAULT_EVENT_PORT, getHealth, readProcesses, verifyOwned } from './runtime.mjs'

/** Environment names (flag > environment > default). No KEY/TOKEN/SECRET/PASSWORD/PAT in them (child-env rules). */
export const COLAB_ENV = Object.freeze({
  stateDir: 'MCMATE_COLAB_STATE_DIR',
  saveMin: 'MCMATE_COLAB_SAVE_MIN',
  maxHours: 'MCMATE_COLAB_MAX_HOURS',
  keep: 'MCMATE_COLAB_KEEP',
})
export const COLAB_DEFAULTS = Object.freeze({ saveMin: 5, maxHours: 11.5, keep: 3 })
/** The supervisor's --sure-dk accepts 1..1440 minutes. */
export const MAX_DURATION_MIN = 1440
/** Consecutive failed periodic saves before the loud warning. */
export const SAVE_FAILURE_ALERT = 3

/** Flags each subcommand accepts (the command table lists their union). */
const SUB_FLAGS = Object.freeze({
  run: ['--state-dir', '--save-min', '--max-hours', '--answers', '--keep', '--no-restore', '--force-restore', '--no-build', '--real', '--stdin-guard', '--reset-connection'],
  save: ['--state-dir', '--keep', '--json'],
  restore: ['--state-dir', '--force-restore', '--json'],
  status: ['--state-dir', '--json'],
})

/** Build steps of a fresh clone (docs/setup.md order; `npm run bootstrap` runs the same three). */
export const BUILD_STEPS = Object.freeze([['run', 'vendor:stack'], ['ci', '--include=dev'], ['run', 'build']])

/**
 * Number from a flag or an environment value. Empty = default. Out of range or not a number = UsageError (exit 2);
 * a wrong value never silently becomes the default.
 */
function numberSetting(flagValue, envValue, { flag, envName, def, min, max, integer }) {
  const fromFlag = flagValue !== undefined
  const raw = fromFlag ? flagValue : envValue
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (fromFlag) throw new UsageError('colab.invalidNumber', { name: flag, value: '', min, max })
    return def
  }
  const s = String(raw).trim()
  const n = Number(s)
  const shapeOk = integer ? /^\d+$/.test(s) : /^\d+(\.\d+)?$/.test(s)
  if (!shapeOk || !Number.isFinite(n) || n < min || n > max) {
    throw new UsageError(integer ? 'colab.invalidInteger' : 'colab.invalidNumber', { name: fromFlag ? flag : envName, value: s, min, max })
  }
  return n
}

/**
 * Options of one subcommand from flags and environment. Throws UsageError for a missing state folder, a value out of
 * range, a flag the subcommand does not take, or --no-restore together with --force-restore.
 */
export function colabOptions(sub, flags, env, cwd, { defaultKeep = COLAB_DEFAULTS.keep } = {}) {
  for (const f of Object.keys(flags)) if (!SUB_FLAGS[sub].includes(f)) throw new UsageError('colab.flagNotForSub', { flag: f, sub })
  const dirRaw = flags['--state-dir'] ?? env[COLAB_ENV.stateDir]
  if (dirRaw === undefined || String(dirRaw).trim() === '') throw new UsageError('colab.stateDirRequired', { name: COLAB_ENV.stateDir })
  const o = { stateDir: path.resolve(cwd, String(dirRaw).trim()), json: Boolean(flags['--json']) }
  if (sub === 'run' || sub === 'save') {
    o.keep = numberSetting(flags['--keep'], env[COLAB_ENV.keep], { flag: '--keep', envName: COLAB_ENV.keep, def: defaultKeep, min: 2, max: 10, integer: true })
  }
  if (sub === 'run') {
    o.saveMin = numberSetting(flags['--save-min'], env[COLAB_ENV.saveMin], { flag: '--save-min', envName: COLAB_ENV.saveMin, def: COLAB_DEFAULTS.saveMin, min: 1, max: 60, integer: true })
    const hours = numberSetting(flags['--max-hours'], env[COLAB_ENV.maxHours], { flag: '--max-hours', envName: COLAB_ENV.maxHours, def: COLAB_DEFAULTS.maxHours, min: 0, max: MAX_DURATION_MIN / 60, integer: false })
    // 0 = no limit (no --duration-min); otherwise whole minutes, at least 1, at most the supervisor's 1440.
    o.maxHours = hours
    o.durationMin = hours === 0 ? null : Math.min(MAX_DURATION_MIN, Math.max(1, Math.round(hours * 60)))
    o.answers = flags['--answers']
    o.noBuild = Boolean(flags['--no-build'])
    o.real = Boolean(flags['--real'])
    o.resetConnection = Boolean(flags['--reset-connection'])
    o.stdinGuard = Boolean(flags['--stdin-guard'])
  }
  if (sub === 'run' || sub === 'restore') {
    if (flags['--no-restore'] && flags['--force-restore']) throw new UsageError('colab.restoreConflict', {})
    o.noRestore = Boolean(flags['--no-restore'])
    o.forceRestore = Boolean(flags['--force-restore'])
  }
  return o
}

/** The state module (B1). Injected in tests; null when this build does not have it (reported, never silent). */
async function loadStateModule(ctx) {
  if (ctx.colabState) return ctx.colabState
  try {
    return await import('./colab-state.mjs')
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /colab-state/.test(String(e.message))) return null
    throw e
  }
}

const messageOf = (e) => (e?.message ?? String(e))
const countOf = (v) => (Array.isArray(v) ? v.length : Number.isFinite(Number(v)) ? Number(v) : 0)
const nowMsOf = (ctx) => () => ctx.now().getTime()
/**
 * Environment for the state module. It finds the config file through MCMATE_CONFIG only (as resolveConfigPath without a
 * flag); a --config flag (Görev 29 Z03) is passed the same way, so the file the bot uses is the one saved and restored.
 */
const stateEnv = (ctx) => (ctx.configExplicit ? { ...ctx.env, MCMATE_CONFIG: ctx.configExplicit } : ctx.env)
const textOf = (a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : JSON.stringify(a))

/** `log` callback for the state module: its notes go to stdout (stderr with --json so stdout stays JSON). */
function stateLog(ctx, json) {
  return (...a) => (json ? ctx.err : ctx.out)(ctx.t('colab.note', { message: a.map(textOf).join(' ') }))
}

/** Our supervisor is running for this root (same identity check as `mcmate start`). */
async function runningSupervisor(ctx) {
  const rec = readProcesses(ctx.root).supervisor
  if (!rec) return null
  const v = await verifyOwned(rec, ctx.procs, { healthPid: (await getHealth(ctx.fetch, rec.port ?? DEFAULT_EVENT_PORT))?.pid })
  return v.owned ? rec : null
}

/**
 * Görev 41 B3: is this the Colab VM itself? COLAB_RELEASE_TAG (set in every Colab runtime) or, on Linux, /content.
 * Used only to choose the hint of `colab run` without a state folder.
 */
export function isColabVm(env, { platform = process.platform, exists = fs.existsSync } = {}) {
  if (String(env?.COLAB_RELEASE_TAG ?? '').trim()) return true
  return platform === 'linux' && Boolean(exists('/content'))
}

/** Subcommands of `colab remote` that `colab` itself does not have (`colab start` → `colab remote start`). */
const remoteOnlySubs = () => COMMANDS.colab.groups.flatMap((g) => g.subs).filter((s) => s.startsWith('remote ')).map((s) => s.slice(7)).filter((s) => !COMMANDS.colab.subs.includes(s))

export async function cmdColab(ctx, { positionals, flags }) {
  const { t } = ctx
  const subs = COMMANDS.colab.subs
  const [sub, extra] = positionals
  if (!sub) {
    // Görev 41 B3: a short list, "run on Colab from this computer" first.
    ctx.out(t('colab.chooseSub'))
    for (const l of subGroupLines(t, 'colab')) ctx.out(l)
    ctx.out(t('cli.seeCommandHelp', { command: 'colab' }))
    return 2
  }
  if (sub === 'remote') {
    // Görev 32: drive a Colab machine from this device (tools/mcmate/colab-remote.mjs).
    if (privateDelegates(ctx)) { ctx.err(t('colab.privateLayout', { root: ctx.root })); return 1 }
    const { cmdColabRemote } = await import('./colab-remote.mjs')
    return cmdColabRemote(ctx, { positionals: positionals.slice(1), flags })
  }
  if (!subs.includes(sub)) {
    if (remoteOnlySubs().includes(sub)) throw new UsageError('colab.useRemote', { sub })
    const s = suggest(sub, subs)
    throw new UsageError(s ? 'cli.unknownSubSuggest' : 'cli.unknownSub', { command: 'colab', sub, suggestion: s, list: subs.join(', ') })
  }
  if (extra !== undefined) throw new UsageError('cli.unexpectedArgument', { command: `colab ${sub}`, value: extra })
  const state = await loadStateModule(ctx)
  let opts
  try {
    opts = colabOptions(sub, flags, ctx.env, ctx.cwd, { defaultKeep: state?.DEFAULT_KEEP ?? COLAB_DEFAULTS.keep })
  } catch (e) {
    // Görev 41 B3: `colab run` on the user's own computer: point to `colab remote start`, not to a Drive folder.
    if (e instanceof UsageError && e.key === 'colab.stateDirRequired' && sub === 'run' && !isColabVm(ctx.env, { platform: ctx.platform })) throw new UsageError('colab.runNotOnColab', {})
    throw e
  }
  // Private checkout: refuse instead of acting on the real install (see the header).
  if (privateDelegates(ctx)) { ctx.err(t('colab.privateLayout', { root: ctx.root })); return 1 }
  if (!state) { ctx.err(t('colab.stateUnavailable')); return 1 }
  switch (sub) {
    case 'run': return colabRun(ctx, opts, state)
    case 'save': return colabSave(ctx, opts, state)
    case 'restore': return colabRestore(ctx, opts, state)
    case 'status': return colabStatus(ctx, opts, state)
  }
  return 2
}

// ---------------------------------------------------------------- save

/**
 * One save with counting and output. A thrown error is a failed save like any other (printed, counted); it never
 * escapes into the run loop. Returns the state module's result.
 */
function makeSaver(ctx, state, { stateDir, keep, sessionId, timezone, periodMs, json = false }) {
  const { t } = ctx
  const counts = { saves: 0, failures: 0, consecutive: 0, lastSeq: null }
  const log = stateLog(ctx, json)
  const save = async (reason) => {
    let r
    try {
      r = await state.saveSnapshot({ root: ctx.root, stateDir, env: stateEnv(ctx), now: nowMsOf(ctx), sessionId, reason, keep, timezone, log, ...(periodMs ? { periodMs } : {}) })
    } catch (e) {
      r = { ok: false, error: messageOf(e), code: 'exception', warnings: [] }
    }
    if (!r || typeof r !== 'object') r = { ok: false, error: 'no result', code: 'exception', warnings: [] }
    if (!json) for (const w of r.warnings ?? []) ctx.err(t('colab.warning', { message: textOf(w) }))
    if (r.ok) {
      counts.saves++
      counts.consecutive = 0
      counts.lastSeq = r.seq
      if (!json) ctx.out(t('colab.saved', { reason, seq: r.seq, files: countOf(r.files), bytes: r.bytes ?? 0 }))
      return r
    }
    counts.failures++
    counts.consecutive++
    if (!json) ctx.err(t('colab.saveFailed', { reason, code: r.code ?? '-', error: r.error ?? '-' }))
    if (!json && counts.consecutive >= SAVE_FAILURE_ALERT) ctx.err(t('colab.saveFailingRepeatedly', { count: counts.consecutive, dir: stateDir }))
    return r
  }
  return { save, counts }
}

async function probe(ctx, state, stateDir) {
  let p
  try { p = await state.probeStateDir(stateDir) } catch (e) { p = { ok: false, error: messageOf(e) } }
  if (p?.ok) return true
  ctx.err(ctx.t('colab.probeFailed', { dir: stateDir, error: p?.error ?? '-' }))
  return false
}

/**
 * A manual save from a terminal usually lacks MCMATE_TIMEZONE (the notebook passes it to `colab run` only).
 * It does not change the spend ledger, so it keeps the zone of the newest snapshot instead of recording none.
 */
function savedTimezone(ctx, state, stateDir) {
  try {
    const tz = state.stateStatus({ root: ctx.root, stateDir, now: nowMsOf(ctx) })?.manifest?.timezone
    return typeof tz === 'string' ? tz : ''
  } catch (e) {
    ctx.err(ctx.t('colab.warning', { message: messageOf(e) }))
    return ''
  }
}

async function colabSave(ctx, opts, state) {
  if (!(await probe(ctx, state, opts.stateDir))) return 1
  const timezone = loadInstallEnv(ctx.root, ctx.env).MCMATE_TIMEZONE || savedTimezone(ctx, state, opts.stateDir)
  const { save } = makeSaver(ctx, state, { stateDir: opts.stateDir, keep: opts.keep, sessionId: randomUUID(), timezone, json: opts.json })
  const r = await save('manual')
  if (opts.json) ctx.out(JSON.stringify(r, null, 2))
  return r.ok ? 0 : 1
}

// ---------------------------------------------------------------- restore

/** Prints a restore result. Returns false when nothing valid was found although the folder had snapshots. */
function reportRestore(ctx, r, { stateDir, timezone }) {
  const { t } = ctx
  for (const s of r.skippedCorrupt ?? []) ctx.err(t('colab.restoreSkipped', { file: s?.file ?? textOf(s), reason: s?.reason ?? s?.error ?? '-' }))
  for (const w of r.warnings ?? []) {
    ctx.err(t('colab.warning', { message: textOf(w) }))
    if (/stateDirAhead/.test(textOf(w))) ctx.err(t('colab.stateDirAhead', { dir: stateDir }))
  }
  if (r.preRestoreDir) ctx.out(t('colab.preRestoreDir', { dir: r.preRestoreDir }))
  if (r.restored) ctx.out(t('colab.restored', { seq: r.seq ?? '-', files: countOf(r.files), dir: stateDir }))
  else if (r.reason === 'empty') ctx.out(t('colab.restoreEmpty', { dir: stateDir }))
  else if (r.reason === 'local-newer') ctx.out(t('colab.restoreLocalNewer', { dir: stateDir }))
  else if (r.reason === 'no-valid-snapshot') ctx.err(t('colab.restoreNoValid', { dir: stateDir }))
  else if (r.reason === 'incomplete') {
    // Görev 29 (Z02 contract): required files were not written and the local marker did not move; a restore without
    // --force-restore completes them from the same snapshot.
    const missing = Array.isArray(r.missing) ? r.missing.map(textOf) : []
    ctx.err(t('colab.restoreIncomplete', { seq: r.seq ?? '-', dir: stateDir, count: missing.length, files: missing.join(', ') || '-' }))
  } else if (r.reason !== 'failed') ctx.out(t('colab.restoreReason', { reason: String(r.reason ?? '-') }))
  // The spend ledger's day and month follow MCMATE_TIMEZONE: a different zone than at save time shifts them.
  if (typeof r.timezone === 'string' && r.timezone !== timezone) ctx.err(t('colab.timezoneChanged', { saved: r.timezone || '-', current: timezone || '-' }))
  return r.reason !== 'no-valid-snapshot'
}

async function restoreStep(ctx, opts, state, { timezone }) {
  let r
  try {
    r = await state.restoreSnapshot({ root: ctx.root, stateDir: opts.stateDir, env: stateEnv(ctx), now: nowMsOf(ctx), force: opts.forceRestore, log: stateLog(ctx, opts.json) })
  } catch (e) {
    ctx.err(ctx.t('colab.restoreFailed', { dir: opts.stateDir, error: messageOf(e) }))
    return { failed: true }
  }
  r = r ?? { restored: false, reason: 'failed', error: 'no result' }
  if (opts.json) return { r, valid: r.reason !== 'no-valid-snapshot', failed: r.reason === 'failed' || r.reason === 'incomplete' }
  const valid = reportRestore(ctx, r, { stateDir: opts.stateDir, timezone })
  // 'failed': the restore stopped part way (files already written are listed by the state module's warnings).
  if (r.reason === 'failed') { ctx.err(ctx.t('colab.restoreFailed', { dir: opts.stateDir, error: r.error ?? '-' })); return { r, failed: true } }
  // 'incomplete': reported above with the recovery step; an error like 'failed' (the bot does not start on it).
  if (r.reason === 'incomplete') return { r, failed: true }
  return { r, valid }
}

async function colabRestore(ctx, opts, state) {
  const running = await runningSupervisor(ctx)
  if (running) { ctx.err(ctx.t('colab.restoreWhileRunning', { pid: running.pid })); return 1 }
  const timezone = loadInstallEnv(ctx.root, ctx.env).MCMATE_TIMEZONE ?? ''
  const res = await restoreStep(ctx, opts, state, { timezone })
  if (opts.json && res.r) ctx.out(JSON.stringify(res.r, null, 2))
  if (res.failed) return 1
  return res.valid ? 0 : 1
}

// ---------------------------------------------------------------- status

function colabStatus(ctx, opts, state) {
  const { t } = ctx
  const s = state.stateStatus({ root: ctx.root, stateDir: opts.stateDir, now: nowMsOf(ctx) })
  if (opts.json) { ctx.out(JSON.stringify(s, null, 2)); return 0 }
  ctx.out(t(s?.writable ? 'colab.status.dirWritable' : 'colab.status.dirNotWritable', { dir: s?.stateDir ?? opts.stateDir }))
  if (s?.writeError) ctx.out(t('colab.status.writeError', { error: s.writeError }))
  for (const w of s?.warnings ?? []) ctx.err(t('colab.warning', { message: textOf(w) }))
  const m = s?.manifest
  if (m) ctx.out(t('colab.status.manifest', { seq: m.latest ?? '-', savedAt: m.savedAt ?? '-', timezone: m.timezone || '-', count: countOf(m.snapshots) }))
  else ctx.out(t('colab.status.noManifest'))
  for (const x of s?.snapshots ?? []) ctx.out(t('colab.status.snapshot', { seq: x?.seq ?? '-', file: x?.file ?? '-', bytes: x?.bytes ?? '-', savedAt: x?.savedAt ?? '-', reason: x?.reason ?? '-' }))
  const mk = s?.local?.marker
  if (mk) ctx.out(t('colab.status.local', { seq: mk.lastSeq ?? '-', savedAt: mk.lastSavedAt ?? '-' }))
  else if (s?.localError) ctx.err(t('colab.status.localError', { error: s.localError }))
  else ctx.out(t('colab.status.noLocal'))
  return 0
}

// ---------------------------------------------------------------- run

/** Waits for a child: exit code, 1 on a spawn error. */
function waitChild(child) {
  return new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: 1, error: messageOf(e) }))
    child.on('exit', (c) => resolve({ code: c ?? 1 }))
  })
}

/**
 * vendor:stack + npm ci --include=dev + build in the install root. Class 3: role `helper` (no secret-shaped names:
 * npm and git need no key). Returns true when every step ended with 0.
 */
async function buildStep(ctx) {
  const { t } = ctx
  const env = childEnv('helper', ctx.env, { platform: ctx.platform })
  const win = ctx.platform === 'win32'
  for (const step of BUILD_STEPS) {
    const line = `npm ${step.join(' ')}`
    ctx.out(t('colab.buildStep', { command: line }))
    let res
    try {
      // npm is a .cmd file on Windows: the shell form is one fixed line (no user text in it).
      const child = win
        ? ctx.spawn(line, [], { cwd: ctx.root, env, stdio: 'inherit', shell: true, windowsHide: true })
        : ctx.spawn('npm', [...step], { cwd: ctx.root, env, stdio: 'inherit' })
      res = await waitChild(child)
    } catch (e) {
      res = { code: 1, error: messageOf(e) }
    }
    if (res.code !== 0) { ctx.err(t('colab.buildFailed', { command: line, code: res.code, error: res.error ?? '-' })); return false }
  }
  return true
}

async function colabRun(ctx, opts, state) {
  const { t } = ctx
  const root = ctx.root
  const supFile = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  if (!fs.existsSync(path.join(root, 'packages', 'supervisor'))) { ctx.err(t('colab.notOssLayout', { root })); return 1 }

  // 1. The state folder must be writable: no silent run without persistence.
  if (!(await probe(ctx, state, opts.stateDir))) return 1
  const running = await runningSupervisor(ctx)
  if (running) { ctx.err(t('start.alreadyRunning', { pid: running.pid })); return 1 }
  const timezone = loadInstallEnv(root, ctx.env).MCMATE_TIMEZONE ?? ''
  if (!timezone) ctx.err(t('colab.timezoneMissing'))

  // 2. Build when the supervisor is not built.
  if (!fs.existsSync(supFile)) {
    if (opts.noBuild) { ctx.err(t('start.notBuilt', { file: supFile })); return 1 }
    if (!(await buildStep(ctx))) return 1
    if (!fs.existsSync(supFile)) { ctx.err(t('start.notBuilt', { file: supFile })); return 1 }
  }

  // 3. Restore (before the config check: the config may come from the snapshot).
  if (opts.noRestore) {
    ctx.out(t('colab.restoreSkippedByFlag'))
    // F1: --no-restore is a clean start on purpose: an unfinished restore would otherwise refuse every save of the run.
    discardIncomplete(ctx, state)
  } else {
    const res = await restoreStep(ctx, opts, state, { timezone })
    if (res.failed) return 1
    // Görev 29 Z03: the config path (and its language) were resolved before the restore; a restored
    // config.local.json must be seen now. --config / MCMATE_CONFIG keep their priority (cli.mjs resolveSettings).
    if (typeof ctx.refreshSettings === 'function') ctx.refreshSettings()
    if (!res.valid) {
      // Görev 29 Z05: every snapshot is damaged. With a spend limit a clean start would count the day and the month
      // from 0: stop and ask for an explicit choice (--no-restore = clean start on purpose).
      if (spendLimitBefore(ctx, opts, res.r)) { ctx.err(ctx.t('colab.noValidWithBudget', { dir: opts.stateDir })); return 1 }
      ctx.err(ctx.t('colab.cleanStart'))
      // F1: the same clean start as --no-restore; no snapshot is left to complete an unfinished restore from.
      discardIncomplete(ctx, state)
    }
  }
  return colabRunConfigured(ctx, opts, state, { timezone })
}

/**
 * Codex 11 E11: a Colab machine has no speech model: snapshots never carry model folders (colab-state-plan
 * EXCLUDED_DIR 'modeller'), and the VM's checkout layout looks in packages/voice/modeller, not in data/voice/modeller
 * where an npm install keeps it. With Discord voice on and the model missing, the same download as `mcmate voice
 * install` (fixed revision, size and sha256 checked) goes to the folder the bridge uses (voicePlan = the bridge's own
 * readiness check). A failure is a warning: the bot starts without local voice input, as before.
 */
async function speechModelForVm(ctx, config) {
  if (!voiceWanted(config)) return
  let plan
  try {
    plan = await voicePlan({ config, root: ctx.root, env: loadInstallEnv(ctx.root, ctx.env), platform: ctx.platform, readiness: ctx.voiceReadiness })
  } catch (e) { ctx.err(ctx.t('colab.speechModelFailed', { model: SPEECH_MODEL.id, error: messageOf(e) })); return }
  if (!plan?.checked || !plan.model?.needed || !plan.model.dir) return
  const mb = Math.max(1, Math.round(plan.model.bytes / 1e6))
  ctx.out(ctx.t('colab.speechModelInstall', { model: SPEECH_MODEL.id, dir: plan.model.dir, mb }))
  try {
    await installSpeechModel({ dir: plan.model.dir, missing: plan.model.missing, fetchImpl: ctx.fetch ?? globalThis.fetch })
    ctx.out(ctx.t('colab.speechModelDone', { model: SPEECH_MODEL.id }))
  } catch (e) { ctx.err(ctx.t('colab.speechModelFailed', { model: SPEECH_MODEL.id, error: messageOf(e) })) }
}

/** F1: drops an unfinished restore record (state module's discardIncomplete, when it has one) and says so. */
function discardIncomplete(ctx, state) {
  if (typeof state.discardIncomplete !== 'function') return
  let d
  try { d = state.discardIncomplete({ root: ctx.root }) } catch (e) { d = { cleared: false, error: messageOf(e) } }
  if (d?.cleared) ctx.out(ctx.t('colab.incompleteDiscarded', { seq: d.seq ?? '-', count: countOf(d.missing) }))
  else if (d?.error) ctx.err(ctx.t('colab.warning', { message: d.error }))
}

/** budgets.dailyUsd / budgets.monthlyUsd set (the spend ledger counts against them). */
const hasPeriodLimit = (b) => Boolean(b) && typeof b === 'object' && ['dailyUsd', 'monthlyUsd'].some((k) => b[k] !== undefined && b[k] !== null && b[k] !== '')

/**
 * Z05: did a day/month spend limit exist before the snapshots went bad? The newest readable manifest's `budgeted`
 * when the state module knows it; unknown counts as yes (a 'no-valid-snapshot' result means the folder had
 * snapshots: the careful side). Also yes when the local config or the answers file sets such a limit. A config or
 * answers file that cannot be read is left to the next step, which reports it.
 */
function spendLimitBefore(ctx, opts, r) {
  if (r?.budgeted !== false) return true
  const read = (file) => { try { return readConfig(file) } catch { return null } }
  if (fs.existsSync(ctx.configFile) && hasPeriodLimit(read(ctx.configFile)?.budgets)) return true
  if (opts.answers) {
    const a = read(path.resolve(ctx.cwd, opts.answers))
    if (hasPeriodLimit(a?.budget) || hasPeriodLimit(a?.budgets)) return true
  }
  return false
}

/** Steps 4.-9. of `colab run` (after the restore; ctx.t / ctx.configFile may have been resolved again). */
async function colabRunConfigured(ctx, opts, state, { timezone }) {
  const { t, root } = ctx

  // 4. Settings: written once from the answers file; an existing config is never touched.
  let setupRan = false
  if (!fs.existsSync(ctx.configFile)) {
    if (!opts.answers) { ctx.err(t('colab.configMissing', { file: ctx.configFile })); return 2 }
    const code = await cmdSetup(ctx, { flags: { '--answers': opts.answers }, positionals: [], raw: [] })
    if (code !== 0) return code
    setupRan = true
  }
  let config
  try { config = readConfig(ctx.configFile) } catch (e) { ctx.err(t('colab.configUnreadable', { file: ctx.configFile, error: messageOf(e) })); return 1 }

  const sessionId = randomUUID()
  // periodMs sizes the state module's "another session saved recently" window (2 periods).
  const saver = makeSaver(ctx, state, { stateDir: opts.stateDir, keep: opts.keep, sessionId, timezone, periodMs: opts.saveMin * 60_000 })

  // 5. Microsoft account without a token cache: device code now, then save at once (a new VM would ask again).
  // The answers file may already have signed in (microsoftLoginNow): that new cache is saved the same way.
  if (config?.server?.auth === 'microsoft') {
    const ms = resolveMsPaths({ root, config, env: ctx.env })
    if (!msCacheStatus(ms.cacheDir, ms.userKey).present) {
      ctx.out(t('colab.msLoginNeeded', { dir: ms.cacheDir }))
      if ((await microsoftLogin(ctx)) !== 0) { ctx.err(t('colab.msLoginFailed')); return 1 }
      await saver.save('login')
    } else if (setupRan) await saver.save('login')
  }

  // Codex 11 E11: the local speech model of Discord voice, where this install's voice bridge looks for it.
  await speechModelForVm(ctx, config)

  // 6.-9. Foreground start with periodic saves; the last save after the supervisor has ended.
  const { code, final } = await superviseWithSaves(ctx, opts, saver)
  const c = saver.counts
  ctx.out(t('colab.summary', { code, saves: c.saves, failures: c.failures, seq: c.lastSeq ?? '-', dir: opts.stateDir }))
  if (!final.ok) {
    ctx.err(t('colab.finalSaveFailed', { dir: opts.stateDir }))
    return code === 0 ? 1 : code
  }
  return code
}

/**
 * Runs the start step with ctx.signals replaced by a relay: SIGINT/SIGTERM pass through unchanged (the existing
 * forwarding in ossStart sends them to the supervisor); SIGHUP and, with --stdin-guard, the end of stdin become a
 * SIGTERM on the same path, so the supervisor runs its normal clean exit. A stop asked before the supervisor exists
 * is delivered as soon as the start step listens. Periodic saves run until the start step returns; a save still in
 * progress is awaited, then the last save (reason 'shutdown') runs while the signal handlers are still attached, so
 * a second interrupt does not cut it. Returns { code (the start step's exit code), final (the last save's result) }.
 */
async function superviseWithSaves(ctx, opts, saver) {
  const { t } = ctx
  const timers = ctx.timers ?? { setTimeout, clearTimeout }
  const real = ctx.signals ?? process
  const relay = new EventEmitter()
  let stopAsked = false
  relay.on('newListener', (ev) => {
    if (ev === 'SIGTERM' && stopAsked) setImmediate(() => relay.emit('SIGTERM'))
  })
  const requestStop = (key) => {
    if (!stopAsked) ctx.out(t(key))
    stopAsked = true
    relay.emit('SIGTERM')
  }
  const onInt = () => { stopAsked = true; relay.emit('SIGINT') }
  const onTerm = () => { stopAsked = true; relay.emit('SIGTERM') }
  const onHup = () => requestStop('colab.hangup')
  const onEof = () => requestStop('colab.stdinClosed')
  const onData = () => {}
  real.on('SIGINT', onInt)
  real.on('SIGTERM', onTerm)
  real.on('SIGHUP', onHup)
  const stdin = opts.stdinGuard ? ctx.stdin : null
  if (stdin) {
    stdin.on('end', onEof)
    stdin.on('data', onData)
    stdin.resume?.()
    if (stdin.readableEnded) onEof()
  }

  let finished = false
  let timer = null
  let inFlight = null
  const schedule = () => { if (!finished) timer = timers.setTimeout(tick, opts.saveMin * 60_000) }
  const tick = () => {
    timer = null
    inFlight = saver.save('periodic').finally(() => { inFlight = null; schedule() })
  }
  ctx.out(t('colab.starting', { minutes: opts.saveMin, limit: opts.durationMin ?? '-', dir: opts.stateDir }))
  schedule()

  const flags = {}, raw = []
  if (opts.real) { flags['--real'] = true; raw.push('--real') }
  // Görev 49: the state restore has run by now; the start step clears the persisted connection stop (same as `mcmate start --reset-connection`).
  if (opts.resetConnection) { flags['--reset-connection'] = true; raw.push('--reset-connection') }
  if (opts.durationMin) { flags['--duration-min'] = String(opts.durationMin); raw.push('--duration-min', String(opts.durationMin)) }
  const start = ctx.colabStart ?? ossStart
  let code
  try {
    code = await start({ ...ctx, signals: relay }, { flags, raw, positionals: [] })
  } catch (e) {
    ctx.err(t('cli.failed', { message: messageOf(e) }))
    code = 1
  } finally {
    finished = true
    if (timer) timers.clearTimeout(timer)
  }
  try {
    const pending = inFlight
    if (pending) await pending
    const final = await saver.save('shutdown')
    return { code: typeof code === 'number' ? code : 1, final }
  } finally {
    real.removeListener('SIGINT', onInt)
    real.removeListener('SIGTERM', onTerm)
    real.removeListener('SIGHUP', onHup)
    if (stdin) {
      stdin.removeListener('end', onEof)
      stdin.removeListener('data', onData)
      stdin.pause?.()
    }
  }
}
