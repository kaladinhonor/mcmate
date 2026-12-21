#!/usr/bin/env node
// Görev 32: the VM half of `mcmate colab remote`. The device runs it through `colab exec` (a short Python wrapper
// starts `node tools/mcmate/colab-remote-agent.mjs <command> ...` in the install folder on the VM). Every command
// prints exactly one result line `@@MCMATE-REMOTE {json}` and exits; nothing here waits for the device.
//
//   init --state-dir D [--empty] [--expect-seq N --expect-id ID]
//                                     the acked list = snapshot N in D (the one the device uploaded; its file list must
//                                     have id ID), else the newest valid one; --empty or no snapshot at all = first use;
//                                     a snapshot that is there but unreadable fails (no delta until an init succeeds)
//   delta --scope all|important       collect, compare with the acked list, write outbox/delta-<id>.tar.gz (or skip)
//   ack --id ID                       the device stored delta ID: it becomes the acked list; the outbox file goes
//   reset                             the device has no base for us: the next delta is a full transfer
//   wait --max-sec N                  returns as soon as an important file (ledgers, notes) changed, or after N s
//   status                            bot process, supervisor health, acked list, last delta
//   start-bot --state-dir D [--max-hours H] [--answers F] [--real] [--reset-connection] [--secrets F]
//                                     starts `mcmate colab run` detached (its own saves stay on the VM); the secrets
//                                     file (NAME=value lines) is read into the bot's environment and deleted at once
//   stop-bot [--wait-sec N]           SIGTERM to `colab run` (safe exit + its own last save), waits for the exit
//   patches                           Codex 11 E09: the MCP patch check (checkPatches) of the installed code
//   login                             Görev 41 EK2: the bot's Microsoft sign-in: { state: 'none' | 'pending' (link, code,
//                                     url, expires) | 'done' | 'failed' } (also part of wait and status), read from the
//                                     structured event file of this start (login.json; Codex 11 E06), not bot.log
//
// Work folder (default /content/mcmate-remote, --work): agent.json (acked list, pending delta, bot pid), outbox/,
// bot.log, delta.lock (one delta at a time: a second one while the first runs answers { busy: true }).
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { buildDelta, ackFromSnapshot, notesPrefixes, isImportant, EMPTY_ACK } from './colab-delta.mjs'
import { loadState, candidates, readVerified } from './colab-state-storage.mjs'
import { readProcesses, DEFAULT_EVENT_PORT } from './runtime.mjs'
import { SPEND_LEDGER_REL, VOICE_LEDGER_REL, HOLD_SUFFIX, MARKER_REL } from './colab-state-plan.mjs'
import { checkBundle } from './bundle-stack.mjs'

export const RESULT_PREFIX = '@@MCMATE-REMOTE '
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(HERE, '..', '..')
export const DEFAULT_WORK = '/content/mcmate-remote'

// ---------------------------------------------------------------- Microsoft sign-in events (Görev 41 EK2, Codex 11 E06)

/** The structured sign-in event file in the work folder; ms-login.mjs writes it (MCMATE_LOGIN_EVENTS). */
export const LOGIN_EVENTS_FILE = 'login.json'
const LINK_RE = /^https:\/\/(?:www\.)?microsoft\.com\/link\?otc=[A-Za-z0-9-]+$/

/** The VM's state folder 0700 and its snapshot files 0600 (best effort; Görev 41 EK2). */
export function lockStateDir(stateDir) {
  try { fs.chmodSync(stateDir, 0o700) } catch {}
  const dir = path.join(stateDir, 'snapshots')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return }
  for (const n of names) { try { fs.chmodSync(path.join(dir, n), 0o600) } catch {} }
}

/**
 * Codex 11 E06: the sign-in state of THIS bot start, from the structured event file that ms-login writes
 * (<work>/login.json, { run, state, link?, code?, url?, expires?, at }), never from free log text (a player's chat line
 * or a diagnostic in bot.log could hold a Microsoft link). An event of another start (its run id is not `runId`) and a
 * pending event whose link is not a microsoft.com/link device-code link count as no prompt.
 * → { state: 'none' } | { state: 'pending', link, code, url?, expires? } | { state: 'done' } | { state: 'failed' }
 */
export function loginState(work, runId) {
  if (typeof runId !== 'string' || !runId) return { state: 'none' }
  const ev = readJson(path.join(work, LOGIN_EVENTS_FILE), null)
  if (!ev || typeof ev !== 'object' || ev.run !== runId) return { state: 'none' }
  if (ev.state === 'done' || ev.state === 'failed') return { state: ev.state }
  if (ev.state !== 'pending' || typeof ev.link !== 'string') return { state: 'none' }
  const m = LINK_RE.exec(ev.link)
  if (!m || m[0] !== ev.link) return { state: 'none' }
  const out = { state: 'pending', link: ev.link, code: typeof ev.code === 'string' ? ev.code : new URL(ev.link).searchParams.get('otc') }
  for (const k of ['url', 'expires']) if (typeof ev[k] === 'string') out[k] = ev[k]
  return out
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) flags[a] = true
    else { flags[a] = next; i++ }
  }
  return { cmd, flags }
}

const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return def } }
function writeJson(f, v) {
  const tmp = `${f}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(v))
  fs.renameSync(tmp, f)
}
const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

/** Görev 43 / 45: only the numbers of a server join queue go back to the device (no server text): place, total, the server's estimate and the age of the last queue line (silence keeps `queued`). */
export function queueFields(q) {
  if (!q || typeof q !== 'object' || !Number.isFinite(q.position)) return null
  return { position: q.position, ...(Number.isFinite(q.total) ? { total: q.total } : {}), ...(Number.isFinite(q.etaSec) ? { etaSec: q.etaSec } : {}), ...(Number.isFinite(q.ageSec) ? { ageSec: q.ageSec } : {}) }
}

/** Supervisor health round trip (ms) — the bot's responsiveness at this moment; null when it does not answer. */
export async function healthProbe(root, timeoutMs = 3000) {
  const rec = readProcesses(root).supervisor
  const port = Number.isInteger(rec?.port) ? rec.port : DEFAULT_EVENT_PORT
  const t0 = performance.now()
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    const text = await r.text()
    // Codex 11 E09: the supervisor answers 200 also when it has problems (ok:false, sorunlar, a stopped MCP): the body
    // decides. Only the fields the device reads go back (no model names, spend or identities).
    let body = null
    try { const j = JSON.parse(text); if (j && typeof j === 'object') body = { ok: j.ok === true, sorunlar: Array.isArray(j.sorunlar) ? j.sorunlar.map(String).slice(0, 20) : [], mcp: j.mcp && typeof j.mcp === 'object' ? { connected: j.mcp.connected ?? null, connectionState: j.mcp.connectionState ?? null, ...(queueFields(j.mcp.queue) ? { queue: queueFields(j.mcp.queue) } : {}) } : null } } catch { /* not JSON */ }
    return { ok: r.ok && body?.ok === true, httpOk: r.ok, ms: Math.round(performance.now() - t0), body }
  } catch (e) {
    return { ok: false, ms: null, error: e?.name === 'TimeoutError' ? 'timeout' : String(e?.message ?? e) }
  }
}

/** Size + mtime signature of the important files (ledgers and notes): cheap enough to poll twice a second. */
export function importantSignature(root, env = process.env) {
  const parts = []
  const add = (rel) => {
    try {
      const st = fs.statSync(path.join(root, ...rel.split('/')))
      if (st.isFile()) parts.push(`${rel}:${st.size}:${Math.round(st.mtimeMs)}`)
    } catch { /* missing */ }
  }
  for (const rel of [SPEND_LEDGER_REL, `${SPEND_LEDGER_REL}.bak`, `${SPEND_LEDGER_REL}${HOLD_SUFFIX}`, VOICE_LEDGER_REL, `${VOICE_LEDGER_REL}${HOLD_SUFFIX}`]) add(rel)
  const walk = (rel) => {
    let list
    try { list = fs.readdirSync(path.join(root, ...rel.split('/')), { withFileTypes: true }) } catch { return }
    for (const d of list) {
      const r = `${rel}/${d.name}`
      if (d.isDirectory()) walk(r)
      else if (d.isFile() && isImportant(r, prefixes)) add(r)
    }
  }
  const prefixes = notesPrefixes(root, env)
  for (const p of prefixes) walk(p.replace(/\/$/, ''))
  return parts.sort().join('|')
}

/** The previous valid snapshot in the VM's own state folder (JSON carry-over of a half-written file). */
function previousVersionFrom(stateDir) {
  let prev
  return (rel) => {
    if (prev === undefined) {
      prev = null
      if (stateDir) {
        const state = loadState(stateDir)
        for (const c of candidates(state)) {
          const r = readVerified(stateDir, c)
          if (r.ok) { prev = { seq: c.seq, map: new Map(r.entries.map((e) => [e.path, e])) }; break }
        }
      }
    }
    const e = prev?.map.get(rel)
    return e ? { data: e.data, mode: e.mode, mtimeMs: e.mtimeMs, seq: prev.seq } : null
  }
}

/** NAME=value lines (values never printed). */
function parseSecrets(text) {
  const out = {}
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (m) out[m[1]] = m[2]
  }
  return out
}

function shredFile(file) {
  try {
    const n = fs.statSync(file).size
    fs.writeFileSync(file, Buffer.alloc(n))
  } catch { /* gone */ }
  try { fs.rmSync(file, { force: true }) } catch { /* gone */ }
}

export async function runAgent(argv, { root = DEFAULT_ROOT, env = process.env, now = Date.now } = {}) {
  const { cmd, flags } = parseArgs(argv)
  const work = path.resolve(String(flags['--work'] ?? DEFAULT_WORK))
  fs.mkdirSync(path.join(work, 'outbox'), { recursive: true })
  const agentFile = path.join(work, 'agent.json')
  const agent = readJson(agentFile, { acked: EMPTY_ACK })
  const save = () => writeJson(agentFile, agent)

  switch (cmd) {
    case 'init': {
      const stateDir = flags['--state-dir'] ? path.resolve(String(flags['--state-dir'])) : null
      agent.stateDir = stateDir
      agent.acked = EMPTY_ACK
      agent.pending = null
      // Görev 35 E03: "first use" (nothing uploaded) and "a snapshot is there but unreadable" are different results.
      // Until an init succeeds no delta is built (a baseless full transfer of a half-restored install).
      agent.initialized = false
      // Görev 41 EK2: snapshots hold sign-in caches; a small one arrives as a single upload, so tighten it here
      if (stateDir) lockStateDir(stateDir)
      let firstUse = false
      const expectSeq = flags['--expect-seq'] !== undefined ? Number(flags['--expect-seq']) : null
      const expectId = flags['--expect-id'] !== undefined ? String(flags['--expect-id']) : null
      if (flags['--empty']) firstUse = true
      else {
        const list = stateDir ? candidates(loadState(stateDir)) : []
        if (expectSeq !== null) {
          const c = list.find((x) => x.seq === expectSeq)
          if (!c) { save(); return { ok: false, code: 'snapshot-missing', error: `snapshot ${expectSeq} is not in ${stateDir}` } }
          const r = ackFromSnapshot(stateDir, c)
          if (!r.ok) { save(); return { ok: false, code: 'snapshot-unreadable', error: `snapshot ${expectSeq}: ${r.error}` } }
          if (expectId !== null && r.ack.id !== expectId) { save(); return { ok: false, code: 'snapshot-mismatch', error: `snapshot ${expectSeq} has another file list than the one the device sent` } }
          agent.acked = r.ack
        } else if (!list.length) firstUse = true
        else {
          let last = null
          for (const c of list) {
            const r = ackFromSnapshot(stateDir, c)
            if (r.ok) { agent.acked = r.ack; break }
            last = r.error
          }
          if (!agent.acked.id) { save(); return { ok: false, code: 'snapshot-unreadable', error: `no readable snapshot in ${stateDir}: ${last}` } }
        }
      }
      agent.initialized = true
      // The bot's `colab run` restores this snapshot a few seconds after it starts; until its restore marker names it,
      // the install is half restored and no delta may be taken from it (it would become the newest device snapshot).
      agent.expectRestore = Number.isInteger(agent.acked.seq) ? { seq: agent.acked.seq } : null
      agent.watchSig = importantSignature(root, env)
      save()
      return { ok: true, ackedId: agent.acked.id, ackedFiles: agent.acked.files.length, ackedSeq: agent.acked.seq ?? null, ...(firstUse ? { firstUse: true } : {}) }
    }
    case 'delta': {
      if (!agent.initialized) return { ok: false, code: 'not-initialized', error: 'init has not succeeded on this machine' }
      const lock = path.join(work, 'delta.lock')
      let fd
      try {
        fd = fs.openSync(lock, 'wx')
        fs.writeSync(fd, String(process.pid))
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        const pid = Number(fs.readFileSync(lock, 'utf8'))
        if (alive(pid)) return { ok: true, busy: true }
        fs.rmSync(lock, { force: true })
        return runAgent(argv, { root, env, now })
      }
      try {
        const scope = String(flags['--scope'] ?? 'all')
        const sig = importantSignature(root, env)
        if (agent.expectRestore) {
          const mk = readJson(path.join(root, ...MARKER_REL.split('/')), null)
          if (mk?.restoredFrom?.seq === agent.expectRestore.seq && !mk.incomplete) agent.expectRestore = null
          else {
            agent.watchSig = sig
            save()
            return { ok: true, busy: true, waiting: 'restore', expected: agent.expectRestore.seq, marker: mk?.restoredFrom?.seq ?? null, incomplete: Boolean(mk?.incomplete) }
          }
        }
        const t0 = performance.now()
        // The bot's responsiveness is measured while the save runs (same event loop as the game connection's supervisor).
        const healthP = new Promise((r) => setTimeout(r, 50)).then(() => healthProbe(root))
        const d = await buildDelta({ root, env, acked: agent.acked, scope, sessionId: String(agent.sessionId ?? ''), timezone: String(env.MCMATE_TIMEZONE ?? agent.timezone ?? ''), now, previousVersion: previousVersionFrom(agent.stateDir) })
        const health = await healthP
        const ms = Math.round(performance.now() - t0)
        agent.lastDeltaAt = new Date(now()).toISOString()
        if (!d.ok) { save(); return { ok: false, code: d.code, error: d.error, warnings: d.warnings, ms } }
        const base = { ms, sqliteMs: Math.round(d.stats?.sqliteMs ?? 0), sqliteFiles: d.stats?.sqliteFiles ?? 0, healthMs: health.ms, healthOk: health.ok, warnings: d.warnings }
        // Nothing to send: the acked list is the current one (its id lets the device check it holds that list).
        if (d.skipped) { agent.watchSig = sig; save(); return { ok: true, skipped: true, scope, id: d.id, ...base } }
        for (const f of fs.readdirSync(path.join(work, 'outbox'))) fs.rmSync(path.join(work, 'outbox', f), { force: true })
        const file = path.join(work, 'outbox', `delta-${d.meta.id.slice(0, 16)}.tar.gz`)
        fs.writeFileSync(`${file}.part`, d.buf)
        fs.renameSync(`${file}.part`, file)
        // Görev 35 E04: the change counts as handled only when the device acks this transfer (wait keeps answering
        // changed:true until then, so a lost transfer is tried again).
        agent.pending = { id: d.meta.id, file, files: d.files, scope, sig }
        save()
        return { ok: true, skipped: false, scope, id: d.meta.id, file, bytes: d.buf.length, changed: d.meta.changed.length, removed: d.meta.removed.length, changedBytes: d.changedBytes, files: d.files.length, full: !d.meta.baseId, ...base }
      } finally {
        fs.closeSync(fd)
        fs.rmSync(lock, { force: true })
      }
    }
    case 'ack': {
      const id = String(flags['--id'] ?? '')
      if (!agent.pending && agent.acked?.id === id) return { ok: true, ackedId: id, again: true }
      if (!agent.pending || agent.pending.id !== id) return { ok: false, code: 'unknown-delta', error: `no pending delta ${id.slice(0, 16)}` }
      agent.acked = { id, files: agent.pending.files, at: new Date(now()).toISOString() }
      if (typeof agent.pending.sig === 'string') agent.watchSig = agent.pending.sig
      try { fs.rmSync(agent.pending.file, { force: true }) } catch { /* gone */ }
      agent.pending = null
      save()
      return { ok: true, ackedId: id }
    }
    case 'reset': {
      agent.acked = EMPTY_ACK
      agent.pending = null
      save()
      return { ok: true }
    }
    case 'wait': {
      const maxMs = Math.max(0, Number(flags['--max-sec'] ?? 20)) * 1000
      const pollMs = Math.max(100, Number(flags['--poll-ms'] ?? 500))
      const t0 = performance.now()
      const start = agent.watchSig ?? importantSignature(root, env)
      while (performance.now() - t0 < maxMs) {
        if (importantSignature(root, env) !== start) return { ok: true, changed: true, waitedMs: Math.round(performance.now() - t0), bot: botInfo(agent), login: loginState(work, agent.bot?.runId) }
        await new Promise((r) => setTimeout(r, pollMs))
      }
      return { ok: true, changed: false, waitedMs: Math.round(performance.now() - t0), bot: botInfo(agent), login: loginState(work, agent.bot?.runId) }
    }
    case 'status': {
      const health = await healthProbe(root)
      return { ok: true, bot: botInfo(agent), login: loginState(work, agent.bot?.runId), health, ackedId: agent.acked?.id ?? '', ackedAt: agent.acked?.at ?? null, lastDeltaAt: agent.lastDeltaAt ?? null, pending: agent.pending ? agent.pending.id : null }
    }
    case 'start-bot': {
      if (agent.bot && alive(agent.bot.pid)) {
        if (flags['--secrets']) shredFile(String(flags['--secrets']))
        return { ok: false, code: 'already-running', pid: agent.bot.pid, error: `the bot already runs (pid ${agent.bot.pid})` }
      }
      const stateDir = path.resolve(String(flags['--state-dir'] ?? '/content/mcmate-state'))
      const secrets = {}
      if (flags['--secrets']) {
        const f = String(flags['--secrets'])
        try { Object.assign(secrets, parseSecrets(fs.readFileSync(f, 'utf8'))) } finally { shredFile(f) }
      }
      const args = [path.join(root, 'tools', 'cli.mjs'), 'colab', 'run', '--state-dir', stateDir, '--save-min', '60', '--no-build']
      if (flags['--max-hours']) args.push('--max-hours', String(flags['--max-hours']))
      if (flags['--answers']) args.push('--answers', String(flags['--answers']))
      if (flags['--real']) args.push('--real')
      if (flags['--reset-connection']) args.push('--reset-connection')
      const log = fs.openSync(path.join(work, 'bot.log'), 'a')
      // Codex 11 E06: the sign-in events of this start go to a file of their own, tagged with this start's run id.
      const runId = randomUUID()
      const events = path.join(work, LOGIN_EVENTS_FILE)
      try { fs.rmSync(events, { force: true }) } catch { /* none */ }
      const child = spawn(process.execPath, args, { cwd: root, env: { ...env, ...secrets, MCMATE_LOGIN_EVENTS: events, MCMATE_LOGIN_RUN: runId }, stdio: ['ignore', log, log], detached: true })
      for (const k of Object.keys(secrets)) secrets[k] = ''
      child.unref()
      fs.closeSync(log)
      agent.bot = { pid: child.pid, startedAt: new Date(now()).toISOString(), runId }
      agent.sessionId = agent.sessionId || `remote-${now()}`
      agent.timezone = env.MCMATE_TIMEZONE ?? ''
      save()
      return { ok: true, pid: child.pid, secretNames: Object.keys(secrets).sort() }
    }
    case 'patches': {
      // Codex 11 E09: the MCP server's own patch check (packages/mcp/dist/patch-integrity.js), run right after the VM
      // setup, before the bot starts. A missing checker is a failure too (the check is never skipped).
      const mcp = path.join(root, 'packages', 'mcp')
      let pi
      try { pi = await import(pathToFileURL(path.join(mcp, 'dist', 'patch-integrity.js')).href) } catch (e) { return { ok: false, code: 'patch-check-missing', error: String(e?.message ?? e).slice(0, 500) } }
      const list = pi.patchListFile(mcp)
      let st
      try { st = pi.checkPatches(pi.loadPatchList(list), mcp) } catch (e) { st = { ok: false, checked: 0, problems: [{ file: 'patch-list', status: 'unreadable' }], error: String(e?.message ?? e).slice(0, 300) } }
      return { ok: st.ok === true, code: st.ok ? undefined : 'patches-mismatch', checked: st.checked, problems: st.problems }
    }
    case 'stack': {
      // Codex 11 E10: the installed package's bundled modules (the private 26.3 stack among them) after the VM's npm
      // install: unchanged against code.tgz's manifest, no registry copy of a stack package, 26.3 loads.
      let st
      try { st = checkBundle(root) } catch (e) { st = { ok: false, checked: 0, problems: [`check: ${String(e?.message ?? e).slice(0, 300)}`] } }
      return { ok: st.ok, code: st.ok ? undefined : 'stack-mismatch', checked: st.checked, problems: st.problems }
    }
    case 'login':
      return { ok: true, ...loginState(work, agent.bot?.runId), bot: botInfo(agent) }
    case 'stop-bot': {
      const waitMs = Math.max(1, Number(flags['--wait-sec'] ?? 300)) * 1000
      const pid = agent.bot?.pid
      if (!alive(pid)) return { ok: true, wasRunning: false }
      const t0 = performance.now()
      try { process.kill(pid, 'SIGTERM') } catch { /* gone */ }
      while (alive(pid) && performance.now() - t0 < waitMs) await new Promise((r) => setTimeout(r, 250))
      const stopped = !alive(pid)
      if (!stopped) {
        try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
        const t1 = performance.now()
        while (alive(pid) && performance.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 100))
      }
      // gone: the process is really over (the device closes the machine only then, Görev 35 E01).
      return { ok: true, wasRunning: true, stopped, killed: !stopped, gone: !alive(pid), ms: Math.round(performance.now() - t0) }
    }
    default:
      return { ok: false, code: 'usage', error: `unknown command ${cmd ?? '(none)'}` }
  }
}

function botInfo(agent) {
  const pid = agent.bot?.pid ?? null
  return { pid, running: alive(pid), startedAt: agent.bot?.startedAt ?? null }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runAgent(process.argv.slice(2)).then(
    (r) => { process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(r)}\n`); process.exitCode = r.ok ? 0 : 1 },
    (e) => { process.stdout.write(`${RESULT_PREFIX}${JSON.stringify({ ok: false, code: 'exception', error: String(e?.message ?? e) })}\n`); process.exitCode = 1 },
  )
}
