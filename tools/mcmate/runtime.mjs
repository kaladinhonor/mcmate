// Runtime records of the processes `mcmate start` launched in the open-source layout (TASARIM §14).
//   <root>/.runtime/mcmate-processes.json   { supervisor: { pid, image, script, startedAt, log?, port } }
// `mcmate stop` only stops a recorded process after an identity check: the PID is alive, its image name matches the
// recorded executable (PIDs get reused), and its command line contains the recorded script. When the command line
// cannot be read, the supervisor's own /health answer must report the same PID. Anything else is left alone.
// No secrets are stored here (no keys, no environment).
import fs from 'node:fs'
import path from 'node:path'

export const RUNTIME_DIR_NAME = '.runtime'
export const PROCESS_FILE_NAME = 'mcmate-processes.json'
export const DEFAULT_EVENT_PORT = 47811
/** Local ports the companion's components listen on (supervisor, voice bridge, TTS, MCP status). */
export const COMPONENT_PORTS = Object.freeze([
  ['supervisor', 47811], ['voiceBridge', 47812], ['tts', 47813], ['mcpStatus', 47814],
])

export const runtimeDir = (root) => path.join(root, RUNTIME_DIR_NAME)
export const processFile = (root) => path.join(runtimeDir(root), PROCESS_FILE_NAME)
export const runtimeLogDir = (root) => path.join(runtimeDir(root), 'logs')

export function readProcesses(root) {
  try {
    const v = JSON.parse(fs.readFileSync(processFile(root), 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

export function writeProcesses(root, records) {
  const f = processFile(root)
  if (!Object.keys(records).length) { try { fs.rmSync(f, { force: true }) } catch {} ; return }
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, `${JSON.stringify(records, null, 2)}\n`, 'utf8')
}

/** Adds or replaces one record. */
export function recordProcess(root, name, rec) {
  writeProcesses(root, { ...readProcesses(root), [name]: rec })
}

/** Removes one record, but only if it still names the same PID (a newer start may have replaced it). */
export function forgetProcess(root, name, pid) {
  const all = readProcesses(root)
  if (!all[name] || (pid !== undefined && all[name].pid !== pid)) return
  delete all[name]
  writeProcesses(root, all)
}

/** Builds a record. `image` is the executable's file name, compared case-insensitively later. */
export function makeRecord({ pid, execPath, script, log, port, now = new Date() }) {
  return {
    pid,
    image: path.basename(String(execPath)).toLowerCase(),
    script: path.resolve(script),
    startedAt: now.toISOString(),
    ...(log ? { log } : {}),
    port: port ?? DEFAULT_EVENT_PORT,
  }
}

const norm = (s) => String(s ?? '').replace(/\\/g, '/').toLowerCase()

/**
 * Identity check for one record. `procs`: { isAlive(pid), processInfo(pid) -> {name}|null, sameImage(a, e),
 * listProcesses() -> [{ pid, cmd }] (may throw) }. `healthPid`: the PID /health reported, if any.
 * Returns { owned, reason } with reason one of ok | dead | image | cmdline | unverified.
 */
export async function verifyOwned(rec, procs, { healthPid } = {}) {
  if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 0) return { owned: false, reason: 'dead' }
  if (!procs.isAlive(rec.pid)) return { owned: false, reason: 'dead' }
  // Görev 17 EK 3: our supervisor answering /health on the recorded port with this exact PID is the strongest identity
  // proof; it no longer depends on the OS process name (Node 24 on Linux: `ps -o comm=` can say "MainThread").
  if (healthPid !== undefined && healthPid === rec.pid) return { owned: true, reason: 'ok' }
  let list = null
  try { list = await procs.listProcesses() } catch {}
  const entry = Array.isArray(list) ? list.find((p) => Number(p.pid) === rec.pid) : null
  const info = procs.processInfo(rec.pid)
  // Image: the process name, or (thread-renamed main thread) the basename of the command line's first word.
  const argv0 = entry?.cmd ? path.basename(String(entry.cmd).trim().replace(/^"([^"]+)".*$/, '$1').split(/\s+/)[0].replace(/\\/g, '/')) : null
  if (!info || !(procs.sameImage(info.name, rec.image) || (argv0 && procs.sameImage(argv0, rec.image)))) return { owned: false, reason: 'image' }
  if (entry && entry.cmd) {
    return norm(entry.cmd).includes(norm(rec.script)) ? { owned: true, reason: 'ok' } : { owned: false, reason: 'cmdline' }
  }
  // Command line unreadable and /health did not confirm this PID (checked above): not provably ours.
  return { owned: false, reason: 'unverified' }
}

/** GET http://127.0.0.1:<port>/health -> parsed JSON or null. */
export async function getHealth(fetchImpl, port, timeoutMs = 1500) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Görev 20 C17: how long `stop` waits for the supervisor's clean exit before killing its tree. The supervisor first
 * runs the safe exit (waits out a combat tag, default 60 s, at most 120 s + 5 s timeout), then the session summary
 * (≤ 40 s) and the session-end hook; the private launcher (`mcai durdur`) waits 150 s for the same reason. Killing
 * earlier drops the bot mid-fight. MCMATE_STOP_GRACE_SEC=<n> overrides (20 = the old behaviour).
 * Release fix 26 (C17): with the settings the wait is the SUM of the configured steps (safe exit + its 5 s timeout +
 * summary + hooks.onSessionEnd.timeoutSec when a hook is set + 20 s margin), never below 150 s: a 120 s hook used to
 * be killed half way.
 */
export const STOP_GRACE_DEFAULT_MS = 150_000
const SAFE_EXIT_DEFAULT_SEC = 60
const SAFE_EXIT_MAX_SEC = 120
const SAFE_EXIT_TIMEOUT_SEC = 5
const SUMMARY_MAX_SEC = 40
const HOOK_DEFAULT_SEC = 120
const HOOK_MAX_SEC = 3600
const STOP_MARGIN_SEC = 20
export function defaultStopGraceMs(env = process.env, config = null) {
  const n = Number(env?.MCMATE_STOP_GRACE_SEC)
  if (Number.isFinite(n) && n > 0) return Math.round(n * 1000)
  // Same reading as the supervisor (safe-exit.ts guvenliCikisMaxSn): unset or not a number = default, clamped 0..120.
  const raw = env?.MCMATE_SAFE_EXIT_MAX_SEC
  const s = Number(raw)
  const safeExit = raw && Number.isFinite(s) ? Math.max(0, Math.min(SAFE_EXIT_MAX_SEC, Math.round(s))) : SAFE_EXIT_DEFAULT_SEC
  const hook = config?.hooks?.onSessionEnd
  let hookSec = 0
  if (hook && typeof hook === 'object' && hook.command) {
    const t = Number(hook.timeoutSec)
    hookSec = Number.isFinite(t) && t >= 1 ? Math.min(HOOK_MAX_SEC, Math.round(t)) : HOOK_DEFAULT_SEC
  }
  const sum = (safeExit + SAFE_EXIT_TIMEOUT_SEC + SUMMARY_MAX_SEC + hookSec + STOP_MARGIN_SEC) * 1000
  return Math.max(STOP_GRACE_DEFAULT_MS, sum)
}

/**
 * Stops the recorded processes we own. Supervisor first gets POST /shutdown (clean exit: safe exit, notes sync), then
 * the process tree is killed if it is still alive after `graceMs` (default defaultStopGraceMs()). Records of processes
 * that are gone are removed; records of processes that failed the identity check are removed too (the PID now belongs
 * to someone else) and reported as `notOurs`. Returns [{ name, pid, result }] with result
 * stopped | killed | gone | notOurs | failed | dryRun.
 * Release fix 26 (C17): a supervisor that is ours but gives no /health answer is closing (it closes its HTTP server
 * first) or still starting. It gets the same wait instead of an immediate tree kill, which dropped the bot in the
 * middle of the safe exit when `stop` was run twice; /shutdown is sent as soon as /health answers with its PID.
 * MCMATE_STOP_WAIT_UNHEALTHY=0 restores the immediate kill. `onWait({ name, pid, graceMs })` is called once before a wait.
 */
export async function stopOwned({ root, procs, fetchImpl, graceMs, pollMs = 250, dryRun = false, env = process.env, config = null, now = Date.now, sleep: sleepImpl = sleep, onWait }) {
  const grace = graceMs ?? defaultStopGraceMs(env, config)
  const waitUnhealthy = env?.MCMATE_STOP_WAIT_UNHEALTHY !== '0'
  const records = readProcesses(root)
  const out = []
  for (const [name, rec] of Object.entries(records)) {
    const isSup = name === 'supervisor'
    const port = rec.port ?? DEFAULT_EVENT_PORT
    const health = isSup ? await getHealth(fetchImpl, port) : null
    const v = await verifyOwned(rec, procs, { healthPid: health?.pid })
    if (!v.owned) {
      out.push({ name, pid: rec.pid, result: v.reason === 'dead' ? 'gone' : 'notOurs', reason: v.reason })
      if (!dryRun) forgetProcess(root, name, rec.pid)
      continue
    }
    if (dryRun) { out.push({ name, pid: rec.pid, result: 'dryRun' }); continue }
    let result = 'stopped'
    const askShutdown = async () => {
      try {
        // Görev 20 A14(1a): /shutdown requires the per-start event key (<root>/.runtime/olay-anahtari).
        let key = ''
        try { key = fs.readFileSync(path.join(root, '.runtime', 'olay-anahtari'), 'utf8').trim() } catch {}
        // Görev 31: both key header names for one release (the running supervisor may be one release older).
        await fetchImpl(`http://127.0.0.1:${port}/shutdown`, { method: 'POST', headers: key ? { 'x-mcmate-event-key': key, 'x-mcai-olay': key } : {}, signal: AbortSignal.timeout(3000) })
      } catch {}
    }
    let asked = Boolean(health && health.pid === rec.pid)
    if (asked || (isSup && waitUnhealthy)) {
      if (asked) await askShutdown()
      if (procs.isAlive(rec.pid)) { try { onWait?.({ name, pid: rec.pid, graceMs: grace }) } catch {} }
      const t0 = now()
      let lastProbe = t0
      while (procs.isAlive(rec.pid) && now() - t0 < grace) {
        await sleepImpl(pollMs)
        // Not asked yet (no /health at first): a supervisor that was still starting answers later; ask it then.
        if (!asked && now() - lastProbe >= 2_000 && procs.isAlive(rec.pid)) {
          lastProbe = now()
          const h = await getHealth(fetchImpl, port, 1000)
          if (h && h.pid === rec.pid) { asked = true; await askShutdown() }
        }
      }
    }
    if (procs.isAlive(rec.pid)) {
      // Görev 20 A11/C16: re-check identity right before killing (the PID could have been reused while we waited).
      // The /health answer is read again; the recorded PID itself is no proof (that made this check always pass).
      const fresh = name === 'supervisor' ? await getHealth(fetchImpl, rec.port ?? DEFAULT_EVENT_PORT) : null
      const again = await verifyOwned(rec, procs, { healthPid: fresh?.pid })
      if (again.owned) {
        const ok = await procs.killTree(rec.pid)
        result = ok ? 'killed' : 'failed'
      } else result = again.reason === 'dead' ? 'gone' : 'notOurs'
    }
    out.push({ name, pid: rec.pid, result })
    if (result !== 'failed') forgetProcess(root, name, rec.pid)
  }
  return out
}
