// mcmate CLI alt komutları: start/stop/status, doctor, logs, setup, config, models, login, service, create, mcp, plugin (cli.mjs'ten bölündü).
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createI18n } from './i18n.mjs'
import { ENV_FILE_NAME, SECRET_KEY, codeFile, codeRootFor, envAclResult, flatten, getPath, loadInstallEnv, loadSchema, parseValue, readConfig, secretPathIn, setPath, writeConfig } from './mcmate/config-store.mjs'
import { PROVIDER_PRESETS, RISK_PHRASE, findPreset, providerEntry, riskAccepted } from './mcmate/providers.mjs'
import { askAnswers, createPrompter, readAnswers, voiceSetupNotes, writeSetup } from './mcmate/setup.mjs'
import { UiCancelled, createUi, printUi } from './mcmate/ui.mjs'
import { SPEECH_MODEL, runVoiceInstall, voicePlan } from './mcmate/voice-install.mjs'
import { invocationOf } from './mcmate/first-run.mjs'
import { applyPlan, commandLine, servicePlan } from './mcmate/service.mjs'
import { PLUGIN_KINDS, pluginFiles, writePlugin } from './mcmate/plugin.mjs'
import PL from './platform.mjs'
import { DEFAULT_EVENT_PORT, defaultStopGraceMs, forgetProcess, getHealth, makeRecord, readProcesses, recordProcess, runtimeLogDir, stopOwned, verifyOwned } from './mcmate/runtime.mjs'
import { formatConfigSummary, formatStatus, gatherStatus, configSummary } from './mcmate/status.mjs'
import { doctorJson, formatDoctor, runDoctor, voiceWanted } from './mcmate/doctor.mjs'
import { deleteOldLogs, followFile, logDirs, mcpLogDirs, pickLogFile, tailLines } from './mcmate/logs.mjs'
import { runMicrosoftLogin } from './mcmate/ms-login.mjs'
import { CONNECTION, McpLaunchError, isLoopbackHostName, mcpLaunchPlan, mcpLayout, planView, runMcp } from './mcmate/mcp-launch.mjs'
import { serviceStart, serviceStatus, serviceStop, servicePlan as pluginServicePlan, startBridge, stopBridge, supervisorChildEnv } from './mcmate/plugin-service.mjs'
import { HARNESSES, HARNESS_MODULES, LAUNCHERS, PluginBuildError, buildPlugins } from './plugin-build.mjs'
import { fetchSchemas, validatePlugins } from './plugin-validate.mjs'
import { HERE, COMMANDS, suggest, UsageError, supervisorArgs } from './cli-args.mjs'
import { childEnv } from './child-env.mjs'
import { ENV_WARNED_MARKER } from './env-compat.mjs'
import { knowledgeStatus, knowledgeVersion, runKnowledgeCli } from './mcmate/knowledge.mjs'
import { checkForUpdate, recordAttempt, spawnRefresh, startNotice } from './mcmate/update-check.mjs'
import { updateContext } from './mcmate/update.mjs'

/**
 * Release fix 26 (class 3): environment of a helper process the CLI runs and waits for (a private tool script, npm,
 * a harness's own `plugin add`). Role `helper`: everything except secret-shaped names and secret file paths, so a key
 * exported in the shell is not handed to tools that do not use it. MCMATE_CHILD_ENV_LEGACY=1 = the whole environment.
 */
const helperEnv = (ctx) => childEnv('helper', ctx.env, { platform: ctx.platform })

/**
 * Private delegates that keep the caller's whole environment: `start` is the launcher, which itself hands each
 * component the secrets of its role (it must see the keys to do that), and `test` can run the live suite with real keys.
 */
const FULL_ENV_DELEGATES = new Set(['start', 'test'])
/**
 * Görev 31 fix: the names this CLI already warned about (tools/env-compat.mjs ENV_WARNED_MARKER) go along to a child
 * that writes to the same terminal and runs the same migration (the private launcher, the foreground supervisor), so
 * each name is warned once. Not for `test`: a test run gets the environment as it is.
 */
const warnedMarker = (ctx) => (ctx.warnedEnv?.size ? { [ENV_WARNED_MARKER]: [...ctx.warnedEnv].join(',') } : {})
const delegateEnv = (ctx, command) => {
  const env = FULL_ENV_DELEGATES.has(command) ? ctx.env : helperEnv(ctx)
  return command === 'test' ? env : { ...env, ...warnedMarker(ctx) }
}

export async function loadDelegates() {
  try {
    return await import(pathToFileURL(path.join(HERE, 'mcmate', 'private-delegates.mjs')).href)
  } catch {
    return null
  }
}

/** Same folder on disk (links resolved; drive-letter and name case ignored on Windows). A path that does not resolve is compared as written. */
function sameFolder(a, b) {
  const real = (p) => { try { return fs.realpathSync.native(p) } catch { return path.resolve(p) } }
  const [x, y] = [real(a), real(b)].map((p) => p.replace(/[\\/]+$/, ''))
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/**
 * The private bridge, only when the install root of this run IS the checkout the bridge belongs to; otherwise null.
 * Release fix 26 (incident found by the adversarial check): the bridge's scripts (the private launcher, the deep
 * doctor, the log cleaner) act on their own checkout and do not take --root. `mcmate --root <other folder> start|stop`
 * therefore started and stopped the REAL install. With any other root the CLI now uses its own (open-source)
 * implementation on that root, and the bridge's token cache and key file paths are not used either.
 * The bridge's checkout: its ROOT export when it has one, else the folder this CLI is in. No switch restores the old
 * behaviour: running one install's launcher for another root is never what was asked.
 */
export function privateDelegates(ctx) {
  const d = ctx.delegates
  if (!d) return null
  const home = typeof d.ROOT === 'string' && d.ROOT ? d.ROOT : path.resolve(HERE, '..')
  return typeof ctx.root === 'string' && ctx.root && sameFolder(ctx.root, home) ? d : null
}

/** Private bridge target for a command, or null in the open-source layout (no bridge, another root, or its script is missing). */
export function privateBridge(ctx, command, raw) {
  const tr = privateDelegates(ctx)?.translate(command, raw)
  return tr && fs.existsSync(tr.script) ? tr : null
}

export async function runDelegate(ctx, command, args) {
  const raw = args.raw
  const tr = privateBridge(ctx, command, raw)
  if (tr) {
    const r = ctx.spawnSync(ctx.execPath, [tr.script, ...tr.argv], { stdio: 'inherit', cwd: ctx.root, env: delegateEnv(ctx, command) })
    // Private status: the launcher shows processes and game state; add the provider/channel summary from the config.
    if (command === 'status' && !args.flags['--json']) {
      const cfg = readConfigOrNull(ctx.configFile)
      if (cfg) for (const l of formatConfigSummary(ctx.t, configSummary(cfg))) ctx.out(l)
    }
    return r.status ?? 1
  }
  switch (command) {
    case 'start': startUpdateNotice(ctx, args.flags); return ossStart(ctx, args)
    case 'stop': return ossStop(ctx, args)
    case 'status': return ossStatus(ctx, args)
  }
  if (command === 'test' && fs.existsSync(path.join(ctx.root, 'packages'))) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    // The shell form is one fixed line (node warns about an args array together with a shell).
    const opts = { stdio: 'inherit', cwd: ctx.root, env: helperEnv(ctx) }
    const r = process.platform === 'win32'
      ? ctx.spawnSync(`${npm} test --workspaces --if-present`, [], { ...opts, shell: true })
      : ctx.spawnSync(npm, ['test', '--workspaces', '--if-present'], opts)
    return r.status ?? 1
  }
  ctx.err(ctx.t('cli.notAvailable', { command }))
  return 1
}

// ---------------------------------------------------------------- Görev 30: update notice (open-source release only)

/** Options of the automatic update notice; the install's .env may switch it off too (MCMATE_NO_UPDATE_CHECK). */
function noticeOptions(ctx) {
  const u = updateContext(ctx)
  let env = ctx.env
  try { env = loadInstallEnv(ctx.root, ctx.env) } catch {}
  return { ...u, root: ctx.root, kind: u.baseKind, env, now: ctx.now }
}

/**
 * `status` and `doctor`: the update result, asking the network when the cache is stale (bounded by the 2 s timeout).
 * Resolves to null in the private layout (nothing is shown); never rejects.
 */
function waitedUpdate(ctx) {
  try {
    const o = noticeOptions(ctx)
    if (!o.version) return Promise.resolve(null)
    return checkForUpdate({ ...o, wait: true }).catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

/**
 * `start`: never waits for the network. A newer release already in the cache gives one line; a stale cache is
 * refreshed by a detached, unreferenced helper process (not with --dry-run).
 */
function startUpdateNotice(ctx, flags = {}) {
  try {
    const o = noticeOptions(ctx)
    const n = startNotice(o)
    if (!n) return
    if (n.available) ctx.out(ctx.t('update.notice', { current: n.current, latest: n.latest }))
    // The attempt is recorded first (one request per 24 hours also when two starts come in quick succession).
    if (n.refresh && !flags['--dry-run'] && recordAttempt({ root: ctx.root, source: n.source, version: n.current, now: o.now })) spawnRefresh({ spawnImpl: ctx.spawn, execPath: ctx.execPath, root: ctx.root, source: n.source, version: n.current, env: helperEnv(ctx) })
  } catch {}
}

// ---------------------------------------------------------------- open-source layout: start / stop / status

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function eventPort(ctx) {
  return readConfigOrNull(ctx.configFile)?.eventApi?.port ?? DEFAULT_EVENT_PORT
}

/** Open-source start. Also used by `mcmate colab run` (tools/mcmate/colab.mjs), which passes its own ctx.signals. */
/**
 * Görev 39: a remote server whose owner permission is recorded in the settings (the wizard asks "Is the bot allowed to
 * play on <host>?") needs no --real any more: the open-source start passes it itself. The supervisor's own checks stay
 * (permission recorded for exactly this host, public_strict rules, Microsoft account rules). The private launcher keeps
 * its own --gercek + permission file rule (this is not used there).
 */
export function permissionImpliesReal(config, connection = CONNECTION) {
  const s = config?.server
  if (!s || typeof s !== 'object' || !s.host || isLoopbackHostName(s.host)) return false
  // Görev 40 (Codex 9 E02): only a permission recorded for exactly this host AND port implies --real. The rule is the
  // supervisor's (settings/connection.js ownerPermissionStatus); without the build nothing is implied.
  return typeof connection?.ownerPermissionStatus === 'function' && connection.ownerPermissionStatus(s) === 'ok'
}

function impliedReal(ctx, flags) {
  if (flags['--real']) return true
  if (privateBridge(ctx, 'start', [])) return false
  try { return permissionImpliesReal(readConfigOrNull(ctx.configFile)) } catch { return false }
}

export async function ossStart(ctx, { flags, raw }) {
  const { t } = ctx
  // Görev 39: recorded owner permission = --real (see permissionImpliesReal).
  if (!flags['--real'] && impliedReal(ctx, flags)) { flags = { ...flags, '--real': true }; raw = [...raw, '--real'] }
  const sup = codeFile(ctx.root, 'packages/supervisor/dist/index.js')
  if (!fs.existsSync(sup)) { ctx.err(t('start.notBuilt', { file: sup })); return 1 }
  const rec = readProcesses(ctx.root).supervisor
  if (rec) {
    const port = rec.port ?? DEFAULT_EVENT_PORT
    const v = await verifyOwned(rec, ctx.procs, { healthPid: (await getHealth(ctx.fetch, port))?.pid })
    if (v.owned) { ctx.err(t('start.alreadyRunning', { pid: rec.pid })); return 1 }
    forgetProcess(ctx.root, 'supervisor', rec.pid)
  }
  const { args, ignored } = supervisorArgs(raw)
  for (const f of ignored) ctx.out(t('start.flagIgnored', { flag: f }))
  if (flags['--reset-connection']) resetConnection(ctx, { real: Boolean(flags['--real']), dryRun: Boolean(flags['--dry-run']) })
  const argv = [sup, ...args]
  if (flags['--dry-run']) { ctx.out(t('start.dryRun', { command: [ctx.execPath, ...argv].map((a) => PL.shellQuote(a)).join(' ') })); return 0 }
  // Same gate as the private launcher: doctor errors stop the start unless --force.
  if (!flags['--force']) {
    const report = await runDoctor(doctorOptions(ctx, { quick: true, real: Boolean(flags['--real']) }))
    if (!report.ok) {
      for (const l of formatDoctor(t, report).filter((l) => l.startsWith('[FAIL]'))) ctx.err(l)
      ctx.err(t('start.doctorFailed'))
      return 1
    }
  }
  const port = eventPort(ctx)
  // C04: the supervisor reads no .env itself; it gets the environment doctor checked (shell wins over .env).
  // Release fix 26 (Y03/B1): .env and shell are merged first, then the `supervisor` role selects: the provider keys
  // of the configured roles pass; chat tokens, voice keys, unused provider keys and host markers do not.
  // An unreadable config gives no key (fail closed).
  let startConfig = null
  try { startConfig = readConfigOrNull(ctx.configFile) } catch {}
  const env = supervisorChildEnv({ root: ctx.root, baseEnv: ctx.env, config: startConfig, extra: { MCMATE_ROOT: ctx.root, MCMATE_CONFIG: ctx.configFile } })
  const cwd = path.dirname(path.dirname(sup))
  if (flags['--detach']) {
    const dir = runtimeLogDir(ctx.root)
    fs.mkdirSync(dir, { recursive: true })
    const log = path.join(dir, `supervisor-${ctx.now().toISOString().slice(0, 10)}.log`)
    const fd = fs.openSync(log, 'a')
    let child
    try {
      child = ctx.spawn(ctx.execPath, argv, { cwd, env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true })
    } finally {
      fs.closeSync(fd)
    }
    child.unref?.()
    recordProcess(ctx.root, 'supervisor', makeRecord({ pid: child.pid, execPath: ctx.execPath, script: sup, log, port, now: ctx.now() }))
    const waitMs = Math.max(1, Number(flags['--wait-sec'] ?? 30)) * 1000
    const t0 = Date.now()
    while (Date.now() - t0 < waitMs) {
      const h = await getHealth(ctx.fetch, port, 1000)
      // Class 8b: the bridge is told which supervisor it serves; it closes itself when that process is gone.
      if (h && h.pid === child.pid) { ctx.out(t('start.detached', { pid: child.pid, port, log })); await ossStartBridge(ctx, { ownerPid: child.pid }); return 0 }
      if (!ctx.procs.isAlive(child.pid)) break
      await sleep(ctx.pollMs ?? 500)
    }
    const alive = ctx.procs.isAlive(child.pid)
    if (!alive) forgetProcess(ctx.root, 'supervisor', child.pid)
    ctx.err(t(alive ? 'start.notReady' : 'start.exited', { pid: child.pid, log }))
    return 1
  }
  // Foreground: output stays in this terminal; the record lets `mcmate stop` / `status` find the process.
  // The supervisor writes to this terminal: it does not repeat the warnings this CLI printed (a name only in .env,
  // which the CLI has not read, is still warned there).
  const child = ctx.spawn(ctx.execPath, argv, { cwd, env: { ...env, ...warnedMarker(ctx) }, stdio: 'inherit' })
  // Release fix 26 (Y04/C06): the exit listeners are attached in the same tick as the spawn, before the first await.
  // A supervisor that exited while the bridge was starting used to be missed: the CLI ended with code 0, the
  // supervisor record stayed and the bridge kept running without an owner.
  let exited = false
  const exit = new Promise((resolve) => {
    const done = (c) => { exited = true; resolve(c) }
    child.on('error', () => done(1))
    child.on('exit', (c) => done(c ?? 1))
  })
  // Class 8a: SIGINT/SIGTERM go to the supervisor (as PID 1 in a container nothing else would deliver them) and this
  // process stays until the supervisor has finished its clean exit. On Windows Ctrl+C already reaches every process
  // of the console and child.kill() is a hard kill there, so the signal is only waited out.
  const signals = ctx.signals ?? process
  const forward = (sig) => () => { if (ctx.platform !== 'win32') { try { child.kill?.(sig) } catch {} } }
  const onInt = forward('SIGINT')
  const onTerm = forward('SIGTERM')
  signals.on('SIGINT', onInt)
  signals.on('SIGTERM', onTerm)
  let bridge = null
  let code
  try {
    if (child.pid) {
      recordProcess(ctx.root, 'supervisor', makeRecord({ pid: child.pid, execPath: ctx.execPath, script: sup, port, now: ctx.now() }))
      // One turn of the event loop: a spawn error is reported asynchronously and must not start a bridge.
      await new Promise((r) => setImmediate(r))
      if (!exited) bridge = await ossStartBridge(ctx, { shouldStop: () => exited, ownerPid: child.pid })
    }
    code = await exit
  } finally {
    signals.removeListener('SIGINT', onInt)
    signals.removeListener('SIGTERM', onTerm)
  }
  if (child.pid) forgetProcess(ctx.root, 'supervisor', child.pid)
  if (code !== 0) ctx.err(t('start.exitCode', { code }))
  // Class 8b: the bridge THIS run started ends with its supervisor (budget stop, quit, crash, early exit); a bridge
  // that was already running is not touched. MCMATE_START_KEEP_BRIDGE=1 keeps the old behaviour (bridge left running).
  if (bridge?.spawned && ctx.env.MCMATE_START_KEEP_BRIDGE !== '1') {
    try {
      const r = await stopBridge({ root: ctx.root, io: serviceIo(ctx), pid: bridge.pid, stateFile: bridge.stateFile })
      if (r) (r.result === 'failed' ? ctx.err : ctx.out)(t(r.result === 'failed' ? 'start.bridgeStopFailed' : 'start.bridgeStopped', { pid: r.pid }))
    } catch (e) {
      ctx.err(t('cli.failed', { message: e?.message ?? String(e) }))
    }
  }
  return code
}

const bridgeStateKey = (state) => (state === 'started' ? 'plugin.service.bridgeStarted' : state === 'starting' ? 'plugin.service.bridgeStarting' : 'plugin.service.bridgeSkipped')

/**
 * Görev 20 C06 (W2): the standalone start also starts the voice/chat bridge (same plan and helper as the plugin
 * service: plugin-service.mjs startBridge). Recorded as voiceBridge, so `mcmate stop` stops it too.
 * MCMATE_PLUGIN_BRIDGE=0 keeps the old behaviour (no bridge). Never fails the start.
 * Returns the startBridge result (with `spawned`/`pid` when this call started the bridge) or null.
 * Release fix 26 (class 8b): `ownerPid` = the supervisor's pid. With `--detach` or a service nobody is left to stop the
 * bridge when the supervisor ends on its own (budget stop, quit, crash); the bridge now watches that pid and closes
 * itself (plugin-service.mjs startBridge; MCMATE_BRIDGE_OWNER_WATCH=0 keeps the old behaviour).
 */
async function ossStartBridge(ctx, { shouldStop, ownerPid } = {}) {
  try {
    const plan = pluginServicePlan({ root: ctx.root, configFile: ctx.configFile, config: readConfigOrNull(ctx.configFile), execPath: ctx.execPath, env: ctx.env })
    if (!plan.voice || plan.voice.missing) return null
    const b = await startBridge({ root: ctx.root, plan, io: { ...serviceIo(ctx), ...(shouldStop ? { shouldStop } : {}) }, ...(ownerPid ? { ownerPid } : {}) })
    // Release fix 26 (C34): a live bridge without a /health answer is reported as starting, not as started.
    if (b.voice !== undefined) ctx.out(ctx.t(bridgeStateKey(b.bridge.state), { reason: b.bridge.reason }))
    return { ...b, stateFile: plan.bridgeStateFile }
  } catch (e) {
    ctx.err(ctx.t('cli.failed', { message: e?.message ?? String(e) }))
    return null
  }
}

/**
 * C40-c: clears a persisted connection stop (MCP connection-state contract: MCMATE_STATE_FILE (older name MCAI_STATE_FILE), else
 * <AGENT_DB>.baglanti.json of the selected profile; relative paths against the install root) so the next start may
 * log in again. Same rule as tools/profile.cjs baglantiDosyasi.
 */
function resetConnection(ctx, { real, dryRun }) {
  const { t } = ctx
  const layout = mcpLayout(ctx.root)
  let file = null
  try {
    const profiles = JSON.parse(fs.readFileSync(layout.profiles, 'utf8'))
    let env = profiles.profiller?.[real ? 'gercek' : profiles.varsayilan || 'yerel'] ?? {}
    // Görev 20 W4: open-source layout, the server saved by setup picks the database (agent-<host>-<port>.sqlite for another server).
    const config = layout.oss ? readConfigOrNull(ctx.configFile) : null
    if (config?.server && CONNECTION?.useSettingsServerDefault(layout.oss, ctx.env)) {
      try { env = CONNECTION.connectionPlan({ profiles, server: config.server, real, useSettingsServer: true, root: layout.installRoot, approvalFile: ctx.configFile, env: ctx.env }).env } catch {}
    }
    const p = env.MCMATE_STATE_FILE || env.MCAI_STATE_FILE || ctx.env.MCMATE_STATE_FILE || ctx.env.MCAI_STATE_FILE || (env.AGENT_DB ? `${env.AGENT_DB}.baglanti.json` : null)
    if (p) file = path.resolve(layout.installRoot, p)
  } catch {}
  if (!file) { ctx.out(t('start.resetNoPath', { file: layout.profiles })); return }
  if (!fs.existsSync(file)) { ctx.out(t('start.resetNone', { file })); return }
  if (dryRun) { ctx.out(t('start.resetDry', { file })); return }
  fs.rmSync(file, { force: true })
  ctx.out(t('start.resetDone', { file }))
}

async function ossStop(ctx, { flags }) {
  const { t } = ctx
  for (const f of ['--server', '--clean']) if (flags[f]) ctx.out(t('stop.flagPrivateOnly', { flag: f }))
  // Release fix 26 (C17): the wait is computed from the configured exit steps (safe exit, summary, session-end hook);
  // MCMATE_STOP_GRACE_SEC may also come from the install's .env.
  let config = null
  try { config = readConfigOrNull(ctx.configFile) } catch {}
  const env = loadInstallEnv(ctx.root, ctx.env)
  const graceMs = ctx.stopGraceMs ?? defaultStopGraceMs(env, config)
  const onWait = ({ name, pid, graceMs: ms }) => ctx.out(t('stop.waiting', { name, pid, sec: Math.round(ms / 1000) }))
  const res = await stopOwned({ root: ctx.root, procs: ctx.procs, fetchImpl: ctx.fetch, dryRun: Boolean(flags['--dry-run']), env, config, graceMs, onWait, ...(ctx.stopGraceMs !== undefined ? { pollMs: 20 } : {}) })
  if (!res.length) { ctx.out(t('stop.nothing')); return 0 }
  for (const r of res) ctx.out(t(`stop.result.${r.result}`, { name: r.name, pid: r.pid }))
  return res.some((r) => r.result === 'failed') ? 1 : 0
}

async function ossStatus(ctx, { flags }) {
  const update = waitedUpdate(ctx)
  const s = await gatherStatus({ root: ctx.root, configFile: ctx.configFile, procs: ctx.procs, fetchImpl: ctx.fetch })
  // Görev 30: the update result is a field in JSON and one line (only when a newer release exists) for people.
  const u = await update
  if (u) s.update = u
  if (flags['--json']) ctx.out(JSON.stringify(s, null, 2))
  else {
    for (const l of formatStatus(ctx.t, s)) ctx.out(l)
    if (u?.available) ctx.out(ctx.t('update.notice', { current: u.current, latest: u.latest }))
  }
  return 0
}

// ---------------------------------------------------------------- doctor, logs (both layouts)

function doctorOptions(ctx, { quick, real }) {
  return {
    root: ctx.root, configFile: ctx.configFile, env: ctx.env, home: ctx.home, quick, real, procs: ctx.procs,
    ...(ctx.portCheck ? { portCheck: ctx.portCheck } : {}), msDefaults: privateDelegates(ctx)?.MS_LOGIN,
    // Görev 21 EK 2: private checkout only: the bot's key file the launcher loads (presence only; never read).
    ...(privateDelegates(ctx)?.BOT_KEY_FILE ? { keyFile: privateDelegates(ctx).BOT_KEY_FILE } : {}),
  }
}

export async function cmdDoctor(ctx, { flags, raw }) {
  const { t } = ctx
  // Görev 30: install kind and roots, update line (private layout: none), voice native modules.
  const u = updateContext(ctx)
  const report = await runDoctor({
    ...doctorOptions(ctx, { quick: Boolean(flags['--quick']), real: impliedReal(ctx, flags) }),
    install: { kind: u.baseKind, root: ctx.root, codeRoot: u.codeRoot, version: u.version },
    update: waitedUpdate(ctx),
    voiceNative: ctx.update?.voiceNative ?? true,
  })
  let code = report.ok ? 0 : 1
  // Private checkout: the existing doctor adds its deep checks (profiles, real-server lock, growth, ...).
  const tr = privateBridge(ctx, 'doctor', raw)
  if (flags['--json']) {
    const json = doctorJson(t, report)
    if (tr) {
      const r = ctx.spawnSync(ctx.execPath, [tr.script, ...tr.argv], { cwd: ctx.root, env: delegateEnv(ctx, 'doctor'), encoding: 'utf8' })
      try { json.private = JSON.parse(r.stdout) } catch { json.private = null }
      if ((r.status ?? 1) !== 0) code = 1
    }
    ctx.out(JSON.stringify(json, null, 2))
    return code
  }
  for (const l of formatDoctor(t, report)) ctx.out(l)
  if (tr) {
    ctx.out(`\n${t('doctor.privateSection')}`)
    const r = ctx.spawnSync(ctx.execPath, [tr.script, ...tr.argv], { stdio: 'inherit', cwd: ctx.root, env: delegateEnv(ctx, 'doctor') })
    if ((r.status ?? 1) !== 0) code = 1
  }
  return code
}

export async function cmdLogs(ctx, { flags }) {
  const { t } = ctx
  const logEnv = loadInstallEnv(ctx.root, ctx.env)
  if (flags['--delete']) {
    let configured
    try { configured = readConfigOrNull(ctx.configFile)?.logging?.retentionDays } catch {}
    const days = flags['--days'] !== undefined ? Number(flags['--days']) : Number.isInteger(configured) && configured >= 1 ? configured : 14
    if (!Number.isFinite(days) || days < 0) throw new UsageError('logs.daysInvalid', { value: flags['--days'] })
    const tr = privateBridge(ctx, 'logs', ['--delete', ...(flags['--days'] !== undefined ? ['--days', String(flags['--days'])] : [])])
    if (tr) return ctx.spawnSync(ctx.execPath, [tr.script, ...tr.argv], { stdio: 'inherit', cwd: ctx.root, env: delegateEnv(ctx, 'logs') }).status ?? 1
    // Release fix 26: log folders moved with MCMATE_LOG_DIR / MCMATE_SUPERVISOR_LOG (shell or the install's .env) are cleaned too.
    const deleted = deleteOldLogs(ctx.root, { days, now: ctx.now().getTime(), env: logEnv })
    ctx.out(t('logs.deleted', { count: deleted.length, days }))
    return 0
  }
  if (flags['--days'] !== undefined) throw new UsageError('logs.daysNeedsDelete', {})
  const lines = flags['--lines'] !== undefined ? Number(flags['--lines']) : 40
  if (!Number.isInteger(lines) || lines < 0) throw new UsageError('logs.linesInvalid', { value: flags['--lines'] })
  const f = pickLogFile(ctx.root, flags['--file'], { env: logEnv })
  if (!f) {
    // A name filter also searches the MCP server's log folders: list them as looked at.
    const dirs = [...logDirs(ctx.root, logEnv), ...(flags['--file'] ? mcpLogDirs(ctx.root, logEnv) : [])]
    ctx.err(t(flags['--file'] ? 'logs.noMatch' : 'logs.none', { name: flags['--file'] ?? '', dirs: dirs.join(', ') || '-' }))
    return 1
  }
  ctx.out(t('logs.header', { file: f.file }))
  for (const l of tailLines(f.file, lines)) ctx.out(l)
  if (!flags['--follow']) return 0
  ctx.out(t('logs.following'))
  let ac = null, onSig = null
  const signal = ctx.signal ?? (ac = new AbortController()).signal
  if (ac) { onSig = () => ac.abort(); process.once('SIGINT', onSig) }
  try {
    await followFile(f.file, { onLine: (l) => ctx.out(l), signal, ...(ctx.pollMs ? { intervalMs: ctx.pollMs } : {}) })
  } finally {
    if (onSig) process.removeListener('SIGINT', onSig)
  }
  return 0
}

function readConfigOrNull(file) {
  try { return readConfig(file) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}

export async function cmdSetup(ctx, { flags }) {
  const { t } = ctx
  let answers
  let ui = null
  const scripted = Boolean(flags['--answers'])
  if (scripted) {
    answers = readAnswers(path.resolve(ctx.cwd, flags['--answers']))
  } else {
    if (!ctx.interactive) { ctx.err(t('setup.needsTerminal')); return 2 }
    // Görev 39: one UI object reads the terminal for the whole run (first-run offer, wizard, after-save questions).
    const own = !ctx.ui
    ui = ctx.ui ?? await createUi({ input: ctx.stdin ?? process.stdin, output: ctx.stdoutStream ?? process.stdout, env: ctx.env })
    try {
      if (fs.existsSync(ctx.configFile) && !flags['--force']) {
        const over = await ui.confirm({ message: t('setup.overwrite', { file: ctx.configFile }), initialValue: false, yesLabel: t('wiz.yes'), noLabel: t('wiz.no') })
        if (!over) { ctx.out(t('setup.cancelled')); return 1 }
        flags['--force'] = true
      }
      // Release fix 26 (Y15): the wizard sees which cloud voice keys exist (shell or the install's .env; names only).
      answers = await askAnswers({ ui, makeT: (l) => createI18n(l, ctx.localesDir), initialLanguage: t.lang, root: ctx.root, voiceEnv: loadInstallEnv(ctx.root, ctx.env), fetchImpl: ctx.fetch ?? globalThis.fetch, platform: ctx.platform, readiness: ctx.voiceReadiness })
    } catch (e) {
      if (e instanceof UiCancelled) { if (own) ui.close(); ctx.out(t('wiz.cancelled')); return 130 }
      if (own) ui.close()
      throw e
    }
    if (answers === null) { if (own) ui.close(); ctx.out(createI18n(t.lang, ctx.localesDir)('wiz.notSaved')); return 1 }
    if (own) ctx.ui = ui
  }
  try {
    return await afterAnswers(ctx, { answers, flags, ui })
  } finally {
    if (ui && ctx.ui === ui && !ctx.uiKeep) { ui.close(); ctx.ui = undefined }
  }
}

/** Writes the answers, then the steps after saving (sign-in, downloads, voice) and the one-line next step. */
async function afterAnswers(ctx, { answers, flags, ui }) {
  const { t } = ctx
  const lt = createI18n(typeof answers?.language === 'string' ? answers.language : t.lang, ctx.localesDir)
  // Interactive: the UI's own line kinds; --answers: plain lines as before.
  const say = ui ? { ok: (l) => ui.success(l), info: (l) => ui.info(l), warn: (l) => ui.warn(l) } : { ok: ctx.out, info: ctx.out, warn: ctx.out }
  const r = await writeSetup(answers, { root: ctx.root, configFile: ctx.configFile, force: Boolean(flags['--force']), now: ctx.now })
  say.ok(lt('setup.savedConfig', { file: r.configFile }))
  if (!r.validated) say.warn(lt('setup.notValidated'))
  if (r.secretNames.length) say.info(lt('setup.savedSecrets', { file: r.envFile, names: r.secretNames.join(', ') }))
  // Release fix 26: Windows has no mode 600; say so when the ACL step (icacls) did not work.
  if (r.secretNames.length && r.envFile && envAclResult(r.envFile) === false) say.warn(lt('setup.envAcl.failed', { file: r.envFile }))
  // Release fix 26 (Y15): the non-interactive setup (--answers) also says which selected voice parts are not installed
  // (the wizard offers to set them up instead). The .env just written counts.
  if (!ui) {
    try { for (const l of await voiceSetupNotes({ t: lt, config: r.config, root: ctx.root, env: loadInstallEnv(ctx.root, ctx.env) })) ctx.out(l) } catch {}
  }
  if (r.permissionMissing) say.warn(lt('setup.permission.missing', { host: r.config.server.host }))
  for (const id of r.logins) say.info(lt('setup.loginNext', { id }))
  // Görev 40 (Codex 9 E05): Ctrl+C in a question after saving (Microsoft sign-in, open the browser, voice set-up) is a
  // cancel, not an error: exit 130 and one line that says the settings are saved and which command does the rest.
  let stage = null
  try {
    return await afterSave(ctx, { answers, flags, ui, r, lt, say, setStage: (s) => { stage = s } })
  } catch (e) {
    if (!(e instanceof UiCancelled) || !stage) throw e
    const inv = invocationOf(ctx)
    const cmd = { login: `${inv} login --microsoft`, voice: `${inv} voice install`, knowledge: `${inv} knowledge update` }[stage]
    ctx.out(lt('setup.cancelledAfterSave', { what: lt(`setup.cancelledAfterSave.${stage}`), command: cmd }))
    return 130
  }
}

async function afterSave(ctx, { answers, flags, ui, r, lt, say, setStage }) {
  if (r.config.server?.auth === 'microsoft') {
    setStage('login')
    if (answers.microsoftLoginNow === true) {
      const open = ui ? await ui.confirm({ message: lt('wiz.ms.openBrowser'), initialValue: true, yesLabel: lt('wiz.yes'), noLabel: lt('wiz.no') }) : false
      if (await microsoftLogin(ctx, lt, { link: ui?.link, open: open ? (u) => ctx.openUrl(u) : null }) !== 0) say.info(lt('setup.microsoftLater', { command: `${invocationOf(ctx)} login --microsoft` }))
    } else say.info(lt('setup.microsoftNext', { command: `${invocationOf(ctx)} login --microsoft` }))
  }
  // Görev 28: the download list. One line per item; included by default, each with its skip flag.
  // In the framed wizard screen the list indentation of the plain text is dropped (the frame already indents).
  const plain = (l) => (ui ? l.trim() : l)
  say.info(`${lt('setup.downloads.title')}\n${plain(lt('setup.downloads.knowledge'))}`)
  setStage('knowledge')
  if (flags['--skip-knowledge']) say.info(plain(lt('setup.downloads.skipped', { command: `${invocationOf(ctx)} knowledge update` })))
  else await knowledgeDownload(ctx, lt, r.config, [], ui)
  // Görev 39: local voice parts the user agreed to (model download with progress, speech output environment).
  if (ui && answers.voiceInstall === true) {
    setStage('voice')
    try {
      const plan = await voicePlan({ config: r.config, root: ctx.root, env: loadInstallEnv(ctx.root, ctx.env), platform: ctx.platform, readiness: ctx.voiceReadiness })
      if (plan.checked) await runVoiceInstall({ plan, ui, t: lt, fetchImpl: ctx.fetch ?? globalThis.fetch, spawnImpl: ctx.voiceSpawn, python: ctx.voicePython, platform: ctx.platform, env: loadInstallEnv(ctx.root, ctx.env) })
    } catch (e) {
      if (e instanceof UiCancelled) throw e
      say.warn(lt('voice.install.failed', { reason: String(e?.message ?? e).slice(0, 160) }))
    }
  }
  const inv = invocationOf(ctx)
  const next = lt('setup.next', { start: `${inv} start`, doctor: `${inv} doctor` })
  if (ui) ui.outro(next)
  else ctx.out(next)
  return 0
}

/** `mcmate voice install` (Görev 39): what local voice still needs, downloaded and set up after one question. */
export async function cmdVoice(ctx, { positionals, flags }) {
  const { t } = ctx
  const sub = positionals[0] ?? 'install'
  if (!COMMANDS.voice.subs.includes(sub)) return unknownSub(ctx, 'voice', sub)
  const cfg = readConfigOrNull(ctx.configFile)
  if (!cfg) { ctx.err(t('config.missing', { file: ctx.configFile })); return 1 }
  if (!voiceWanted(cfg) && !(cfg.voice && typeof cfg.voice === 'object')) { ctx.out(t('voice.install.notConfigured')); return 1 }
  const env = loadInstallEnv(ctx.root, ctx.env)
  const plan = await voicePlan({ config: cfg, root: ctx.root, env, platform: ctx.platform, readiness: ctx.voiceReadiness })
  if (!plan.checked) { ctx.err(t('voice.install.noPackage', { reason: plan.reason ?? '-' })); return 1 }
  if (!plan.model.needed && !plan.tts.needed) { ctx.out(t('voice.install.nothing')); return 0 }
  const own = !ctx.ui
  const ui = ctx.ui ?? (ctx.interactive ? await createUi({ input: ctx.stdin ?? process.stdin, output: ctx.stdoutStream ?? process.stdout, env: ctx.env }) : printUi({ out: ctx.out, err: ctx.err }))
  try {
    const parts = []
    if (plan.model.needed) parts.push(t('wiz.voice.partModel', { size: Math.round(plan.model.bytes / 1048576), license: SPEECH_MODEL.license }))
    if (plan.tts.needed) parts.push(t('wiz.voice.partTts'))
    ui.info(`${t('wiz.voice.needs')}\n${parts.map((p) => `  • ${p}`).join('\n')}`)
    if (!flags['--yes']) {
      if (!ctx.interactive) { ctx.err(t('cli.needsYes', { command: 'mcmate voice install --yes' })); return 2 }
      if (t.lang === 'tr') ui.setKeys?.({ yes: ['e'], no: ['h'] })
      let go
      try { go = await ui.confirm({ message: t('voice.install.confirm'), initialValue: true, yesLabel: t('wiz.yes'), noLabel: t('wiz.no') }) } catch (e) { if (e instanceof UiCancelled) { ctx.out(t('wiz.cancelled')); return 130 } throw e }
      if (!go) return 1
    }
    const r = await runVoiceInstall({ plan, ui, t, fetchImpl: ctx.fetch ?? globalThis.fetch, spawnImpl: ctx.voiceSpawn, python: ctx.voicePython, platform: ctx.platform, env })
    return r.model === 'failed' || r.tts === 'failed' || r.tts === 'noPython' ? 1 : 0
  } finally {
    if (own) ui.close()
  }
}

/** Görev 28: runs `knowledge update` for the configured server version; a failure is reported, setup still succeeds. */
async function knowledgeDownload(ctx, t, config, extra, ui = null) {
  const kv = knowledgeVersion(config, undefined)
  if (kv.from === 'default') (ui ? ui.info : ctx.out)(t('knowledge.versionDefault', { version: kv.version }))
  const run = ctx.knowledgeRun ?? ((args, o) => runKnowledgeCli(ctx.root, args, o))
  // Görev 39: the knowledge CLI reports downloads as "@progress {json}" lines; the wizard shows them as a progress bar.
  const bars = progressLines(ui, t)
  const r = await run(['update', '--version', kv.version, ...extra], {
    env: { ...ctx.env, ...(ui ? { MCMATE_PROGRESS: '1' } : {}) }, platform: ctx.platform,
    onLine: (stream, line) => {
      if (bars.take(line)) return
      if (ui) ui.say(line)
      else if (stream === 'err') ctx.err(`  ${line}`)
      else ctx.out(`  ${line}`)
    },
  })
  bars.end()
  if (r.skipped === 'notBuilt') (ui ? ui.warn : ctx.out)(t('knowledge.notBuilt', { file: r.cli }))
  else if (r.code !== 0) (ui ? ui.warn : ctx.out)(t('knowledge.failed', { command: 'mcmate knowledge update' }))
  return r
}

/** "@progress {label, done, total, unit}" lines of a child process -> one progress bar per label (Görev 39). */
export function progressLines(ui, t) {
  let bar = null, label = null
  return {
    take(line) {
      const m = /^@progress (\{.*\})\s*$/.exec(String(line))
      // With a progress bar on screen the knowledge CLI's own page counter ("[wiki] 25/212 pages") only repeats it.
      if (!m) return Boolean(ui) && /^\[wiki\] \d+\/\d+ pages$/.test(String(line).trim())
      let p
      try { p = JSON.parse(m[1]) } catch { return true }
      if (!ui) return true
      if (label !== p.label) { if (bar) bar.stop(String(label)); bar = ui.progress({ t }); label = p.label }
      bar.update({ done: Number(p.done) || 0, total: Number(p.total) || 0, rate: Number(p.rate) || 0, label: p.label, unit: p.unit })
      if (p.final) { bar.stop(String(p.label)); bar = null; label = null }
      return true
    },
    end() { if (bar) bar.stop(String(label)); bar = null },
  }
}

/** `mcmate knowledge update|status` (Görev 28). */
export async function cmdKnowledge(ctx, { positionals, flags }) {
  const { t } = ctx
  const sub = positionals[0] ?? 'status'
  if (sub === 'status') {
    const st = knowledgeStatus(ctx.root, ctx.env, ctx.now ? Number(ctx.now()) : Date.now())
    if (flags['--json']) { ctx.out(JSON.stringify(st)); return st.broken?.length ? 1 : 0 }
    ctx.out(t('knowledge.status.dir', { dir: st.dir }))
    if (!st.game.length) ctx.out(t('knowledge.status.noGame'))
    for (const g of st.game) ctx.out(t('knowledge.status.game', { version: g.version, source: g.source, days: g.ageDays ?? '?', files: g.files }))
    for (const b of st.broken ?? []) ctx.out(t('knowledge.status.broken', { version: b.version, problem: b.problem }))
    for (const f of st.interrupted ?? []) ctx.out(t('knowledge.status.interrupted', { folder: f }))
    ctx.out(st.wiki ? t('knowledge.status.wiki', { pages: st.wiki.pages, notes: st.notes, days: st.wiki.ageDays ?? '?' }) : t('knowledge.status.noWiki'))
    return st.broken?.length ? 1 : 0
  }
  if (sub !== 'update') throw new UsageError('cli.unexpectedArgument', { command: 'knowledge', value: sub })
  let config = null
  config = readConfigOrNull(ctx.configFile)
  const kv = knowledgeVersion(config, flags['--version'])
  if (kv.from === 'default') ctx.out(t('knowledge.versionDefault', { version: kv.version }))
  const args = ['update', '--version', kv.version]
  if (flags['--game']) args.push('--game', String(flags['--game']))
  if (flags['--java']) args.push('--java', path.resolve(ctx.cwd, String(flags['--java'])))
  for (const f of ['--skip-wiki', '--force', '--json']) if (flags[f]) args.push(f)
  const run = ctx.knowledgeRun ?? ((a, o) => runKnowledgeCli(ctx.root, a, o))
  const r = await run(args, { env: ctx.env, platform: ctx.platform, onLine: (stream, line) => (stream === 'err' ? ctx.err(line) : ctx.out(line)) })
  if (r.skipped === 'notBuilt') { ctx.err(t('knowledge.notBuilt', { file: r.cli })); return 1 }
  return r.code === 0 ? 0 : 1
}

export async function cmdConfig(ctx, { positionals, flags }) {
  const { t } = ctx
  const [sub = 'list', key, ...vals] = positionals
  if (!COMMANDS.config.subs.includes(sub)) return unknownSub(ctx, 'config', sub)
  const cfg = readConfigOrNull(ctx.configFile)
  if (sub === 'list') {
    if (!cfg) { ctx.err(t('config.missing', { file: ctx.configFile })); return 1 }
    if (flags['--json']) ctx.out(JSON.stringify(cfg, null, 2))
    else for (const [k, v] of flatten(cfg)) ctx.out(`${k} = ${JSON.stringify(v)}`)
    return 0
  }
  if (!key) throw new UsageError('config.keyRequired', { sub })
  if (sub === 'get') {
    if (!cfg) { ctx.err(t('config.missing', { file: ctx.configFile })); return 1 }
    const v = getPath(cfg, key)
    if (v === undefined) { ctx.err(t('config.notSet', { key })); return 1 }
    ctx.out(typeof v === 'string' && !flags['--json'] ? v : JSON.stringify(v, null, 2))
    return 0
  }
  // set
  if (!vals.length) throw new UsageError('config.valueRequired', { key })
  if (SECRET_KEY.test(key)) { ctx.err(t('config.secretRefused', { key, file: ENV_FILE_NAME })); return 2 }
  const value = parseValue(vals.join(' '))
  const nestedSecret = secretPathIn(value, key)
  if (nestedSecret) { ctx.err(t('config.secretRefused', { key: nestedSecret, file: ENV_FILE_NAME })); return 2 }
  const next = setPath(cfg ?? { version: 1 }, key, value)
  const schema = await (ctx.loadSchema ?? loadSchema)(ctx.root)
  if (schema) {
    const issues = schema.validate(next)
    if (issues.length) { ctx.err(t('config.invalid', { issues: issues.join('\n  - ') })); return 1 }
  } else if (ctx.env.MCMATE_CONFIG_UNVALIDATED !== '1') {
    // Release fix 26 (class 5): no schema (supervisor not built) used to mean a silent, unchecked write.
    ctx.err(t('config.schemaMissing'))
    return 1
  }
  writeConfig(ctx.configFile, next)
  if (!schema) ctx.out(t('setup.notValidated'))
  ctx.out(t('config.saved', { key, file: ctx.configFile }))
  return 0
}

function readModelsCache(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.runtime', 'models-cache.json'), 'utf8')) } catch { return null }
}

export async function cmdModels(ctx, { positionals, flags }) {
  const { t } = ctx
  const [sub = 'list'] = positionals
  if (!COMMANDS.models.subs.includes(sub)) return unknownSub(ctx, 'models', sub)
  const only = flags['--provider']
  if (sub === 'list') {
    const cache = readModelsCache(ctx.root)
    const providers = Object.entries(cache?.providers ?? {}).filter(([id]) => !only || id === only)
    if (!providers.length) { ctx.err(t('models.noCache')); return 1 }
    if (flags['--json']) {
      ctx.out(JSON.stringify(Object.fromEntries(providers.map(([id, p]) => [id, (p.models ?? []).map((m) => m.id)])), null, 2))
      return 0
    }
    for (const [id, p] of providers) {
      const models = Array.isArray(p.models) ? p.models : []
      ctx.out(t('models.providerLine', { id, count: models.length, at: p.fetchedAt ?? '-' }))
      for (const m of models) ctx.out(`  ${m.id}`)
    }
    return 0
  }
  // refresh: network (provider list endpoints + models.dev); keys come from the environment and the local .env file.
  const cfg = readConfigOrNull(ctx.configFile)
  const entries = Object.entries(cfg?.providers ?? {}).filter(([id]) => !only || id === only)
  if (!entries.length) { ctx.err(t('models.noProviders')); return 1 }
  let catalog
  for (const f of [...new Set([ctx.root, codeRootFor(ctx.root)])].flatMap((r) => [path.join(r, 'supervisor', 'dist', 'provider', 'catalog.js'), path.join(r, 'packages', 'supervisor', 'dist', 'provider', 'catalog.js')])) {
    if (!fs.existsSync(f)) continue
    try { catalog = await import(pathToFileURL(f).href); break } catch {}
  }
  if (!catalog?.ModelCatalog) { ctx.err(t('models.noCatalog')); return 1 }
  const env = loadInstallEnv(ctx.root, ctx.env)
  const sources = entries.map(([name, p]) => {
    const k = p.apiKeyEnv ? env[p.apiKeyEnv] : undefined
    return {
      name,
      kind: p.kind,
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      ...(k ? { apiKey: k } : {}),
      ...(p.subscriptionLogin || p.auth === 'claude-login' ? { discovery: 'enrichment' } : {}),
    }
  })
  const cat = new catalog.ModelCatalog({ sources, cachePath: path.join(ctx.root, '.runtime', 'models-cache.json') })
  const report = await cat.refresh()
  for (const r of report.providers) {
    ctx.out(r.error ? t('models.refreshFailed', { id: r.provider, message: r.error.message, count: r.count }) : t('models.refreshed', { id: r.provider, count: r.count, outcome: r.outcome }))
  }
  return report.providers.some((r) => r.outcome === 'failed') ? 1 : 0
}

export async function microsoftLogin(ctx, t = ctx.t, { link, open } = {}) {
  return runMicrosoftLogin({
    t, out: ctx.out, err: ctx.err, root: ctx.root, config: readConfigOrNull(ctx.configFile), env: ctx.env,
    defaults: privateDelegates(ctx)?.MS_LOGIN, auth: ctx.msAuth, loginOptions: ctx.msLoginOptions,
    ...(link ? { link } : {}), ...(open ? { open } : {}),
  })
}

/** Provider sign-in module (tools/mcmate/login.mjs). Injectable as io.loginModule; null when not in this build. */
async function loadLoginModule(ctx) {
  if (ctx.loginModule !== undefined) return ctx.loginModule
  try { return await import(pathToFileURL(path.join(HERE, 'mcmate', 'login.mjs')).href) } catch { return null }
}

export async function cmdLogin(ctx, { flags }) {
  const { t } = ctx
  const id = flags['--provider']
  if (flags['--microsoft'] && id) throw new UsageError('login.oneTarget', {})
  // Minecraft (Microsoft) account: device code once + persistent token cache.
  if (flags['--microsoft']) return microsoftLogin(ctx)
  if (!id) {
    const tr = privateBridge(ctx, 'login', [])
    if (tr) return ctx.spawnSync(ctx.execPath, [tr.script, ...tr.argv], { stdio: 'inherit', cwd: ctx.root, env: delegateEnv(ctx, 'login') }).status ?? 1
    return microsoftLogin(ctx)
  }
  const mod = await loadLoginModule(ctx)
  if (typeof mod?.runLogin === 'function') return mod.runLogin(ctx, { provider: id, flags })
  const cfg = readConfigOrNull(ctx.configFile) ?? { version: 1 }
  let entry = cfg.providers?.[id]
  const preset = findPreset(id)
  const isSubscription = (e) => Boolean(e?.subscriptionLogin) || e?.auth === 'claude-login'
  if (!entry && !preset?.subscriptionLogin) {
    ctx.err(t('login.unknownProvider', { id, list: PROVIDER_PRESETS.filter((p) => p.subscriptionLogin).map((p) => p.id).join(', ') }))
    return 2
  }
  if (entry && !isSubscription(entry)) {
    ctx.out(t('login.apiKeyProvider', { id, env: entry.apiKeyEnv ?? '-', file: ENV_FILE_NAME }))
    return 0
  }
  if (!entry?.subscriptionLogin?.acceptedRisk) {
    ctx.out(t('setup.subscription.warning'))
    let typed = flags['--accept-risk']
    if (typed === undefined && ctx.interactive) {
      const p = ctx.prompter ?? createPrompter({ input: ctx.stdin, output: ctx.stdoutStream })
      try { typed = await p.ask(t('setup.subscription.confirm', { phrase: RISK_PHRASE })) } finally { if (!ctx.prompter) p.close() }
    }
    if (!riskAccepted(typed)) { ctx.err(t('login.riskRequired', { phrase: RISK_PHRASE, id })); return 2 }
    const acceptedAt = ctx.now().toISOString()
    entry = entry ? { ...entry, subscriptionLogin: { acceptedRisk: true, acceptedAt } } : providerEntry(preset, { acceptedAt })
    const next = setPath(cfg, `providers.${id}`, entry)
    writeConfig(ctx.configFile, next)
    ctx.out(t('login.consentSaved', { id, file: ctx.configFile }))
  }
  const hint = preset?.loginHint ?? (entry.auth === 'claude-login' ? 'claude' : 'generic')
  ctx.out(t(`setup.login.${hint}`))
  // The sign-in flow itself lives in tools/mcmate/login.mjs; the Claude login is done with the official `claude` CLI.
  if (hint !== 'claude') ctx.out(t('login.flowUnavailable', { id }))
  return 0
}

export async function cmdService(ctx, { positionals, flags }) {
  const { t } = ctx
  const [action] = positionals
  if (!action) throw new UsageError('service.actionRequired', {})
  if (!COMMANDS.service.subs.includes(action)) return unknownSub(ctx, 'service', action)
  let plan
  try {
    plan = servicePlan({ action, platform: ctx.platform, root: ctx.root, node: ctx.execPath, home: ctx.home, uid: ctx.uid, user: ctx.user })
  } catch {
    ctx.err(t('service.unsupported', { platform: ctx.platform }))
    return 1
  }
  if (flags['--dry-run']) {
    ctx.out(t('service.dryRun', { platform: ctx.platform }))
    for (const f of plan.files) ctx.out(`\n${t('service.file', { file: f.path })}\n${f.content}`)
    for (const c of plan.commands) ctx.out(`${t('service.command')} ${commandLine(c)}`)
    for (const r of plan.remove) ctx.out(t('service.remove', { file: r }))
    return 0
  }
  const error = applyPlan(plan, ctx.runCommand ? { run: ctx.runCommand } : {})
  if (action === 'status') return error ? 1 : 0
  if (error) { ctx.err(t('service.failed', { action, message: error.message })); return 1 }
  ctx.out(t(`service.done.${action}`, { platform: ctx.platform }))
  return 0
}

export async function cmdCreate(ctx, { positionals, flags }) {
  const { t } = ctx
  const [what] = positionals
  if (what !== 'plugin') return unknownSub(ctx, 'create', what ?? '')
  const kind = flags['--kind'], name = flags['--name']
  if (!PLUGIN_KINDS.includes(kind)) {
    const s = suggest(kind ?? '', PLUGIN_KINDS)
    throw new UsageError('create.kindRequired', { kinds: PLUGIN_KINDS.join('|'), value: kind ?? '', suggestion: s ?? '-' })
  }
  if (!name) throw new UsageError('create.nameRequired', {})
  let files
  try { files = pluginFiles({ kind, name }) } catch { throw new UsageError('create.nameInvalid', { name }) }
  const dir = path.resolve(ctx.cwd, flags['--dir'] ?? path.join('plugins', name))
  if (flags['--dry-run']) {
    for (const [rel, content] of Object.entries(files)) ctx.out(`\n${t('service.file', { file: path.join(dir, rel) })}\n${content}`)
    return 0
  }
  try {
    writePlugin(dir, files, { force: Boolean(flags['--force']) })
  } catch (e) {
    if (e.code === 'EEXIST') { ctx.err(t('create.exists', { dir })); return 1 }
    throw e
  }
  ctx.out(t('create.done', { kind, dir }))
  return 0
}

// ---------------------------------------------------------------- mcp, plugin (harness plugin mode)

export async function cmdMcp(ctx, { flags }) {
  const { t } = ctx
  let plan
  try {
    plan = mcpLaunchPlan({ root: ctx.root, config: readConfigOrNull(ctx.configFile), env: ctx.env, execPath: ctx.execPath, profile: flags['--profile'], noConnect: Boolean(flags['--no-connect']), envWarnings: false })
  } catch (e) {
    if (e instanceof McpLaunchError) { ctx.err(t(e.code, e.vars)); return 1 }
    throw e
  }
  // stdout is the MCP stream: only --dry-run prints there.
  if (flags['--dry-run']) { ctx.out(JSON.stringify(planView(plan), null, 2)); return 0 }
  return runMcp(plan, { spawn: ctx.spawn, env: ctx.env, signals: ctx.signals ?? process, platform: ctx.platform })
}

function serviceIo(ctx) {
  return {
    // Release fix 26: the service reads the CLI's environment (ctx.env), not process.env behind its back.
    spawn: ctx.spawn, procs: ctx.procs, fetch: ctx.fetch, now: ctx.now, execPath: ctx.execPath, env: ctx.env,
    ...(ctx.pollMs ? { pollMs: ctx.pollMs } : {}), ...(ctx.serviceWaitMs ? { waitMs: ctx.serviceWaitMs } : {}),
  }
}

export async function cmdPlugin(ctx, { positionals, flags }) {
  const { t } = ctx
  const [action, sub] = positionals
  if (!action) throw new UsageError('plugin.actionRequired', { list: COMMANDS.plugin.subs.join(', ') })
  if (!COMMANDS.plugin.subs.includes(action)) return unknownSub(ctx, 'plugin', action)
  const harnesses = flags['--harness'] ? flags['--harness'].split(',').map((h) => h.trim()).filter(Boolean) : HARNESSES
  for (const h of harnesses) if (!HARNESSES.includes(h)) throw new UsageError('plugin.unknownHarness', { harness: h, list: HARNESSES.join(', ') })
  const out = flags['--out'] ? path.resolve(ctx.cwd, flags['--out']) : path.join(ctx.root, 'dist', 'plugin')
  if (action === 'build') {
    // A47-2 / C38: 0.1.0 installs from a clone; npx would fetch an unpublished npm package.
    const launcher = flags['--launcher'] ?? 'local'
    if (!LAUNCHERS.includes(launcher)) throw new UsageError('plugin.unknownLauncher', { launcher, list: LAUNCHERS.join(', ') })
    let res
    try { res = buildPlugins({ root: ctx.root, outDir: out, harnesses, launcher, execPath: ctx.execPath }) } catch (e) {
      if (e instanceof PluginBuildError) { ctx.err(t('cli.failed', { message: e.message })); return 1 }
      throw e
    }
    for (const r of res) ctx.out(t('plugin.built', { harness: r.harness, dir: r.dir, count: r.files.length }))
    return 0
  }
  if (action === 'install') {
    // Görev 24: build one harness package (local launcher by default) and run that harness's own install commands
    // (tools/plugin-harness/<id>.mjs installSteps). --dry-run only prints them.
    const id = flags['--harness']
    if (!id || !HARNESS_MODULES[id]) throw new UsageError('plugin.installHarness', { list: Object.keys(HARNESS_MODULES).join(', ') })
    const launcher = flags['--launcher'] ?? 'local'
    if (!LAUNCHERS.includes(launcher)) throw new UsageError('plugin.unknownLauncher', { launcher, list: LAUNCHERS.join(', ') })
    let built
    try { [built] = buildPlugins({ root: ctx.root, outDir: out, harnesses: [id], launcher, execPath: ctx.execPath }) } catch (e) {
      if (e instanceof PluginBuildError) { ctx.err(t('cli.failed', { message: e.message })); return 1 }
      throw e
    }
    ctx.out(t('plugin.built', { harness: id, dir: built.dir, count: built.files.length }))
    if (id === 'dsh') ctx.out(t('plugin.recommended.dsh'))
    if (id === 'commandcode') ctx.out(t('plugin.alternative.commandcode'))
    let steps
    try {
      // `t`: the harness module's own notes (DSH version warning) come out in the CLI language.
      steps = HARNESS_MODULES[id].installSteps({ dir: built.dir, launcher, execPath: ctx.execPath, env: ctx.env, t })
    } catch (e) {
      // A value the step cannot carry safely (unsafe shell argument, bad profile name): its own localized message.
      if (typeof e?.key === 'string') { ctx.err(t(e.key, e.vars ?? {})); return 1 }
      throw e
    }
    for (const step of steps) {
      // Shell steps are already quoted for cmd.exe; `display` is the readable form of the same command.
      const line = step.display ?? [step.command, ...step.args].map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ')
      ctx.out(t(flags['--dry-run'] ? 'plugin.installStepDry' : 'plugin.installStep', { command: line }))
      if (step.note) ctx.out(`  ${step.note}`)
      if (flags['--dry-run']) continue
      // Class 3: the harness CLI's `plugin add` gets the helper environment (no secrets from the shell).
      // A shell step is passed as one line (node warns about an args array together with a shell: DEP0190).
      const opts = { stdio: 'inherit', cwd: built.dir, env: helperEnv(ctx) }
      const r = step.shell
        ? ctx.spawnSync([step.command, ...step.args].join(' '), [], { ...opts, shell: true })
        : ctx.spawnSync(step.command, step.args, { ...opts, shell: false })
      if (r.error || r.status !== 0) { ctx.err(t('plugin.installFailed', { command: line, error: r.error?.message ?? `exit ${r.status}` })); return 1 }
    }
    if (!flags['--dry-run']) ctx.out(t('plugin.installed', { harness: id }))
    return 0
  }
  if (action === 'validate') {
    if (flags['--fetch-schemas']) {
      // A45(3): with --json stdout stays pure JSON; the fetch results go to stderr.
      for (const r of await fetchSchemas(path.join(out, '.schemas'), ctx.fetch)) (flags['--json'] ? ctx.err : ctx.out)(t(r.ok ? 'plugin.schemaFetched' : 'plugin.schemaFailed', { url: r.url, error: r.error ?? '' }))
    }
    const res = validatePlugins({ dir: out, harnesses })
    if (flags['--json']) ctx.out(JSON.stringify(res, null, 2))
    else for (const r of res) {
      ctx.out(t(r.errors.length ? 'plugin.validateFail' : 'plugin.validateOk', { harness: r.harness, schemas: r.schemaChecked.length }))
      for (const e of r.errors) ctx.out(`  error ${e.file}: ${e.message}`)
      for (const w of r.warnings) ctx.out(`  warn  ${w.file}: ${w.message}`)
    }
    return res.some((r) => r.errors.length) ? 1 : 0
  }
  // service start|stop|status
  if (!['start', 'stop', 'status'].includes(sub ?? '')) throw new UsageError('plugin.serviceAction', {})
  const config = readConfigOrNull(ctx.configFile)
  const quiet = Boolean(flags['--quiet'])
  if (sub === 'start') {
    let r
    try { r = await serviceStart({ root: ctx.root, configFile: ctx.configFile, config, voice: Boolean(flags['--voice']), bridge: !flags['--no-bridge'], io: serviceIo(ctx) }) } catch (e) {
      ctx.err(t('cli.failed', { message: e?.message ?? String(e) }))
      // A SessionStart hook must never block the harness session.
      return quiet ? 0 : 1
    }
    if (flags['--json']) ctx.out(JSON.stringify(r))
    else ctx.out(t(`plugin.service.${r.status}`, { port: r.port, pid: r.pid ?? '-', log: r.log ?? '-' }))
    if (r.voice === 'missing') { if (!flags['--json']) ctx.out(t('plugin.service.voiceMissing')) }
    else if (r.bridge && !flags['--json']) ctx.out(t(bridgeStateKey(r.bridge.state), { reason: r.bridge.reason }))
    return r.status === 'failed' && !quiet ? 1 : 0
  }
  if (sub === 'stop') {
    const res = await serviceStop({ root: ctx.root, config, io: serviceIo(ctx) })
    if (flags['--json']) { ctx.out(JSON.stringify(res)); return res.some((r) => r.result === 'failed') ? 1 : 0 }
    if (!res.length) ctx.out(t('plugin.service.nothing'))
    for (const r of res) ctx.out(t(`stop.result.${r.result}`, { name: r.name, pid: r.pid }))
    return res.some((r) => r.result === 'failed') ? 1 : 0
  }
  const st = await serviceStatus({ root: ctx.root, config, io: serviceIo(ctx) })
  if (flags['--json']) ctx.out(JSON.stringify(st, null, 2))
  else {
    ctx.out(t(st.hub ? 'plugin.service.statusRunning' : st.supervisor ? 'plugin.service.supervisor' : 'plugin.service.statusStopped', { port: st.port, pid: st.hub?.pid ?? '-', events: st.hub?.events ?? 0 }))
    if (st.bridge) ctx.out(t(bridgeStateKey(st.bridge.state), { reason: st.bridge.reason ?? st.bridge.state }))
  }
  return 0
}

function unknownSub(ctx, command, sub) {
  const s = suggest(sub, COMMANDS[command].subs)
  throw new UsageError(s ? 'cli.unknownSubSuggest' : 'cli.unknownSub', { command, sub, suggestion: s, list: COMMANDS[command].subs.join(', ') })
}

// ---------------------------------------------------------------- main
