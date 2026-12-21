// Görev 32: `mcmate colab remote start|status|stop|save` — drive a Colab machine from the user's own device.
//
// The bot runs on a Colab VM (opened with the Colab CLI, `google-colab-cli`); its state lives on THIS device, in a
// state folder of the usual colab-state format (default <install>/data/colab-remote). No Google Drive.
//
//   start  checks the Colab CLI and its sign-in, opens ONE named machine (`colab new -s <session>`, standard CPU,
//          --high-mem optional), uploads the installed code (a package of this install, or --source git), installs
//          Node and builds there, uploads the newest valid local snapshot (the VM's `colab run` restores it with the
//          Görev 27/29 rules), sends the needed API keys as a file that the VM deletes at once, starts the bot in the
//          background, then starts the sync loop (a detached local process; --foreground keeps it in this terminal).
//   status machine, bot, sync loop and the newest local snapshot.
//   save   a manual transfer now (through the running sync loop, or directly when none runs).
//   stop   SIGTERM to the bot (safe exit), last transfer to the device, wipe of secrets on the VM, `colab stop -s
//          <session>`, and a check that the machine is gone. Görev 35 E01: the machine is closed only when the bot is
//          gone AND the last transfer is verified (a new local snapshot that reads back with the VM's file list, or a
//          "no change" whose list id is the newest local snapshot's). Busy / restore pending is tried again. Otherwise
//          the machine stays open (exit 1, recovery hint); `stop --force` closes it anyway, states the loss, exit 1.
//
// Sync loop: every --interval (default 5m) a FULL check (only changed files cross the network, see colab-delta.mjs);
// in between the loop waits on the VM for an important file (spend/voice ledger, notes) to change and then sends just
// those at once. No change = no transfer. One transfer at a time: a period that falls due while a transfer still runs
// is skipped and counted. Every transfer is measured (remote/metrics.jsonl).
//
// Never touches a Colab session that this command did not open: every CLI call names our session; `colab stop --all`
// is never used. A failed transfer writes nothing locally: the last valid snapshot stays the newest.
//
// One owner per session on this device (Görev 35 E05): a transfer (delta, download, merge, ack) holds
// remote/transfer.lock; another process meanwhile gets { skipped: 'busy' }. Requests to the loop are one file per
// command id (remote/control/<id>.json) with a result file of the same id (remote/results/<id>.json).
//
// Code upload (Görev 35 E06/E07): an explicit allowlist of the code that must run on the VM, taken from the folder
// of the running CLI (not from the data root): a source tree sends its sources (the VM builds them), an npm install
// sends its installed, built package (bundled modules included; the VM installs the other dependencies). Settings,
// answers, notes, user data and .env never go into it; the start stops before a machine is opened when the code is
// incomplete. An --answers file is rebuilt with the setup fields only; key values in it travel in the secrets file.
//
// Injectable for tests (ctx): ctx.colabRunner (args, opts) → Promise<{ code, stdout, stderr, error? }> instead of the
// real CLI, ctx.timers ({ setTimeout, clearTimeout }), ctx.sleep(ms).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { createRequire } from 'node:module'
import { UsageError, subGroupLines } from '../cli-args.mjs'
import { childEnv } from '../child-env.mjs'
import { loadInstallEnv, readConfig } from './config-store.mjs'
import { roleAuth, findPreset } from './providers.mjs'
import { buildConfig, autonomyFromAnswers, SetupError } from './setup.mjs'
import { packTar } from './tar-lite.mjs'
import { mergeDelta, listId } from './colab-delta.mjs'
import { CODE_ROOT, installKind, isPackagedKind } from '../install-kind.mjs'
import { loadState, candidates, readVerified } from './colab-state-storage.mjs'
import { relInside, stripBom, DEFAULT_KEEP, SNAPSHOT_DIR, MANIFEST_FILE, MANIFEST_BAK_FILE, snapshotName } from './colab-state-plan.mjs'
import { collectEntries, writeSnapshot } from './colab-state-save.mjs'
import { RESULT_PREFIX } from './colab-remote-agent.mjs'
import { resolveWindowsCommand, cmdShimCommand } from './win-command.mjs'
import { BUNDLE_MANIFEST, bundleClosure, bundleManifest, missingStack, ownerDir, pinSpecs } from './bundle-stack.mjs'
import { createUi, printUi } from './ui.mjs'

export const REMOTE_SUBS = Object.freeze(['start', 'status', 'stop', 'save'])
/** Paths on the VM. */
export const VM = Object.freeze({
  app: '/content/mcmate',
  node: '/content/node',
  state: '/content/mcmate-state',
  work: '/content/mcmate-remote',
  secrets: '/dev/shm/mcmate-secrets.env',
})
export const NODE_VERSION = '24.24.0'
export const DEFAULTS = Object.freeze({ session: 'mcmate', intervalMs: 5 * 60_000, maxHours: 11.5, waitSliceSec: 25, stopWaitSec: 300 })
export const REMOTE_FLAGS = Object.freeze({
  start: ['--state-dir', '--session', '--high-mem', '--interval', '--source', '--repo', '--ref', '--answers', '--real', '--reset-connection', '--max-hours', '--foreground', '--keep', '--json', '--force'],
  status: ['--state-dir', '--json'],
  stop: ['--state-dir', '--force', '--json'],
  save: ['--state-dir', '--json'],
  sync: ['--state-dir'],
})
/**
 * Code upload allowlist of a source tree (Görev 35 E06): what `npm run vendor:stack`, `npm ci` and `npm run build`
 * need on the VM, and nothing else.
 */
const SOURCE_ALLOW = Object.freeze([
  /^package(-lock)?\.json$/, /^npm-shrinkwrap\.json$/,
  /^tools\/[^/]+\.(mjs|cjs)$/, /^tools\/mcmate\//, /^tools\/plugin-harness\//,
  /^scripts\//, /^locales\//, /^plugin\//, /^config\/mcp-clients\//, /^vendor-patches\//,
  /^packages\/[^/]+\/(package\.json|tsconfig[^/]*\.json|vendor-patches\.json)$/,
  /^packages\/[^/]+\/(src|scripts|presets|tts|fixtures)\//,
  /^packages\/bot\/[^/]+\.(json|md)$/,
])
/** Never in the code upload, whatever the allowlist says: state, secrets, answers, logs, dependencies, build output. */
const CODE_DENY_DIRS = new Set(['node_modules', '.git', 'dist', 'data', '.runtime', 'secrets', 'logs', 'loglar', 'models', '.cache', 'coverage', '.colab-remote', '__pycache__'])
const CODE_DENY_FILE = (name) => name === '.env' || name.startsWith('.env.') || /answers[^/]*\.json$/i.test(name) || /\.(log|tmp|part)$/.test(name)

/** '5m' | '90s' | '1h' | '2' (minutes) → ms; 30 s .. 60 min. */
export function parseInterval(v) {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(String(v ?? '').trim())
  if (!m) throw new UsageError('colabRemote.badInterval', { value: String(v) })
  const ms = Number(m[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? 'm'])
  if (!(ms >= 30_000 && ms <= 3_600_000)) throw new UsageError('colabRemote.badInterval', { value: String(v) })
  return Math.round(ms)
}

export function remoteOptions(sub, flags, env, cwd, root) {
  for (const f of Object.keys(flags)) if (!REMOTE_FLAGS[sub].includes(f)) throw new UsageError('colab.flagNotForSub', { flag: f, sub: `remote ${sub}` })
  const dirRaw = flags['--state-dir'] ?? env.MCMATE_COLAB_STATE_DIR
  const stateDir = dirRaw && String(dirRaw).trim() ? path.resolve(cwd, String(dirRaw).trim()) : path.join(root, 'data', 'colab-remote')
  const o = { stateDir, remoteDir: path.join(stateDir, 'remote'), json: Boolean(flags['--json']) }
  if (sub === 'stop' || sub === 'start') o.force = Boolean(flags['--force'])
  if (sub === 'start') {
    o.session = String(flags['--session'] ?? DEFAULTS.session)
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(o.session)) throw new UsageError('colabRemote.badSession', { value: o.session })
    o.highMem = Boolean(flags['--high-mem'])
    o.intervalMs = flags['--interval'] !== undefined ? parseInterval(flags['--interval']) : DEFAULTS.intervalMs
    o.source = String(flags['--source'] ?? 'package')
    if (!['package', 'git'].includes(o.source)) throw new UsageError('colabRemote.badSource', { value: o.source })
    o.repo = flags['--repo'] ? String(flags['--repo']) : 'https://github.com/kaladinhonor/mcmate.git'
    o.ref = flags['--ref'] ? String(flags['--ref']) : 'main'
    o.answers = flags['--answers'] ? path.resolve(cwd, String(flags['--answers'])) : null
    o.real = Boolean(flags['--real'])
    o.resetConnection = Boolean(flags['--reset-connection'])
    o.maxHours = flags['--max-hours'] !== undefined ? Number(flags['--max-hours']) : DEFAULTS.maxHours
    if (!(o.maxHours >= 0 && o.maxHours <= 24)) throw new UsageError('colab.invalidNumber', { name: '--max-hours', value: String(flags['--max-hours']), min: 0, max: 24 })
    o.foreground = Boolean(flags['--foreground'])
    o.keep = flags['--keep'] !== undefined ? Number(flags['--keep']) : DEFAULT_KEEP
    if (!Number.isInteger(o.keep) || o.keep < 2 || o.keep > 10) throw new UsageError('colab.invalidInteger', { name: '--keep', value: String(flags['--keep']), min: 2, max: 10 })
  }
  return o
}

// ---------------------------------------------------------------- Colab CLI

/**
 * Runs the Colab CLI: { code, stdout, stderr, error? }. code null + error 'ENOENT' when it is not installed.
 * After timeoutMs the process is killed (error 'timeout'); when it does not close within killGraceMs after that the
 * call ends anyway with { error: 'timeout', unclear: true } (Görev 35 E05): its outcome is unknown to the caller.
 */
export function makeColabRunner(ctx) {
  if (ctx.colabRunner) return ctx.colabRunner
  const bin = ctx.env.MCMATE_COLAB_CLI || 'colab'
  const env = { ...childEnv('helper', ctx.env, { platform: ctx.platform }), PYTHONIOENCODING: 'utf-8', NO_COLOR: '1', COLUMNS: '200', TERM: 'dumb' }
  // Görev 41 B2: on Windows the CLI is looked up through PATH + PATHEXT; a .cmd/.bat runs through cmd.exe with every
  // argument escaped (win-command.mjs), an .exe/.com directly. Codex 11 E07: only the full path found in an absolute
  // PATH folder (or the path given in MCMATE_COLAB_CLI) is run; nothing found = 'cli-missing' without a spawn (the
  // bare name is never handed to Node, whose own search could pick up a file from the current folder).
  const win = (ctx.platform ?? process.platform) === 'win32'
  const found = win ? resolveWindowsCommand(bin, ctx.env) : { file: bin, shell: false }
  if (!found) return async () => ({ code: null, stdout: '', stderr: '', error: 'ENOENT' })
  return (args, { timeoutMs = 600_000, killGraceMs = 15_000 } = {}) => new Promise((resolve) => {
    let child
    try {
      const run = found.shell ? cmdShimCommand(found.file, args, ctx.env) : { command: found.file, args, options: {} }
      child = ctx.spawn(run.command, run.args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...run.options })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', error: e?.code ?? String(e?.message ?? e) })
      return
    }
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    let hard = null
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(hard); resolve(r) }
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => {
      timedOut = true
      // Windows: the CLI (Python) runs under a launcher or cmd.exe; the whole tree goes.
      if (win && child.pid) { try { ctx.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })?.on?.('error', () => {}) } catch { /* best effort */ } }
      try { child.kill() } catch { /* gone */ }
      hard = setTimeout(() => finish({ code: null, stdout, stderr, error: 'timeout', unclear: true }), killGraceMs)
    }, timeoutMs)
    child.on('error', (e) => finish({ code: null, stdout, stderr, error: e?.code ?? String(e?.message ?? e) }))
    child.on('close', (code) => finish(timedOut ? { code, stdout, stderr, error: 'timeout' } : { code, stdout, stderr }))
  })
}

/** What a failed CLI call means: 'cli-missing' | 'not-signed-in' | 'machine-limit' | 'failed'. */
export function classifyCliFailure(r) {
  if (r.error === 'ENOENT') return 'cli-missing'
  const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  if (/not (?:logged|signed) in|log ?in first|sign ?in|credentials|oauth|unauthori[sz]ed|invalid_grant|token (?:has )?expired|reauth/i.test(text)) return 'not-signed-in'
  if (/too many|limit|quota|maximum number|concurrent|already have .* (?:session|runtime)s?|no (?:backend|machine)s? available|resource.?exhausted/i.test(text)) return 'machine-limit'
  return 'failed'
}

/**
 * Görev 45 (Codex 13 #3): the one real session line of `colab sessions`. Source: google-colab-cli 0.8.1,
 * colab_cli/commands/session.py `_format_session_line` (read from the installed package):
 *   `[name] endpoint | Hardware: X | Shape: Y | Variant: Z`   (`colab status` adds ` | Status: W`)
 * The name is "?" for a server-side assignment this device has no record of; older builds print only the Hardware part.
 * The WHOLE line must have this shape: `[WARNING] Service unavailable` and any other bracketed text is not a session.
 */
const SESSION_LINE = /^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s*\S.*$/

/** Names of the active sessions from `colab sessions` (lines like "[name] endpoint | Hardware: CPU ..."). */
export function parseSessions(stdout) {
  const out = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const m = SESSION_LINE.exec(line.trim())
    if (m) out.push({ name: m[1], endpoint: m[2] })
  }
  return out
}

/**
 * Görev 44 D2 / Görev 45 #3: what `colab sessions` printed, three ways apart:
 * 'empty' = the CLI said so explicitly ("[colab] No active sessions found on server."), 'list' = recognised session
 * lines (and nothing else but the CLI's own "[colab] ..." lines), 'unreadable' = empty output, any text that is neither
 * (a `[WARNING] ...` line, an unknown line next to a list: the session we look for could be in it) and a contradiction
 * ("no active sessions" together with session lines). Only the first two may confirm that a machine is gone.
 */
export function inspectSessions(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').replace(/\u001b\[[0-9;]*m/g, '')
  const list = []
  let empty = false
  let unknown = 0
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = SESSION_LINE.exec(line)
    if (m) { list.push({ name: m[1], endpoint: m[2] }); continue }
    if (/^\[colab\]\s+No active sessions found on server\.?$/i.test(line)) { empty = true; continue }
    if (/^\[colab\]\s+(?!Error)/i.test(line)) continue // the CLI's own notices
    unknown++
  }
  if (unknown) return { state: 'unreadable', list }
  if (empty && list.length) return { state: 'unreadable', list }
  if (list.length) return { state: 'list', list }
  return { state: empty ? 'empty' : 'unreadable', list: [] }
}

/**
 * Görev 46 (Codex 14 B): is this list entry OUR machine? By name, or (when the endpoint id of the machine we opened is
 * known) by endpoint: a machine this device has no local name for is listed as `[?] endpoint | ...` (google-colab-cli
 * 0.8.1), so the name alone can miss it.
 */
export const isOurSession = (x, session, endpoint) => x.name === session || Boolean(endpoint && x.endpoint === endpoint)

/**
 * Görev 46 (Codex 14 B): 'present' = a readable list shows our machine, 'absent' = a readable list shows it is not there
 * (and cannot hide it under a nameless entry), 'unknown' = the list is unreadable, or it holds a nameless `[?]` entry
 * while the endpoint of our machine is not known (that entry may be ours: the close is then never certain).
 */
export function sessionPresence(s, session, endpoint) {
  if (!s?.ok || !(s.state === 'empty' || s.state === 'list')) return 'unknown'
  if (s.list.some((x) => isOurSession(x, session, endpoint))) return 'present'
  if (!endpoint && s.list.some((x) => x.name === '?')) return 'unknown'
  return 'absent'
}

/** True only for a readable answer (empty or a list) that shows `session` (and its endpoint, when known) is not there. */
export function sessionGone(s, session, endpoint) {
  return sessionPresence(s, session, endpoint) === 'absent'
}

/** `s.state`, or 'unnamed' for a readable list whose nameless entry could be our machine (no endpoint known). */
const listState = (s, session, endpoint) => (s?.ok && s.state === 'list' && sessionPresence(s, session, endpoint) === 'unknown' ? 'unnamed' : s?.state)

/**
 * Görev 45 (Codex 13 #3): the session list, asked again (up to `extraTries` more times, 2 s apart) while the answer is
 * empty, unrecognised or contradictory. A failed command (ok: false) is returned as it is.
 */
export async function readSessions(ctx, remote, { extraTries = 2 } = {}) {
  let s = await remote.sessions()
  for (let i = 0; i < extraTries && s.ok && s.state === 'unreadable'; i++) {
    await (ctx.sleep ?? sleep)(2000)
    s = await remote.sessions()
  }
  return s
}

const shortText = (r) => `${r.stderr || ''}${r.stdout || ''}`.trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 400)

/**
 * Codex 11 (other checks): a ctx whose out/err mask the known secret values (`values`, a Set filled as they become
 * known) before anything is printed: the Colab CLI's own error text is shown to the user and may echo one.
 */
export function maskingCtx(ctx, values) {
  const mask = (line) => {
    let s = String(line)
    for (const v of values) if (typeof v === 'string' && v.length >= 6) s = s.split(v).join('***')
    return s
  }
  return { ...ctx, out: (l) => ctx.out(mask(l)), err: (l) => ctx.err(mask(l)) }
}

function cliError(ctx, r, step) {
  const kind = classifyCliFailure(r)
  const win = (ctx.platform ?? process.platform) === 'win32'
  const key = { 'cli-missing': win ? 'colabRemote.cliMissingWindows' : 'colabRemote.cliMissing', 'not-signed-in': 'colabRemote.notSignedIn', 'machine-limit': 'colabRemote.machineLimit' }[kind] ?? 'colabRemote.cliFailed'
  ctx.err(ctx.t(key, { step, code: r.code ?? '-', detail: shortText(r) || r.error || '-' }))
  return kind
}

/** A failed Remote.upload: the join check on the VM (Görev 41 B1), else the CLI failure (with the part, if any). */
function uploadFailed(ctx, r, what) {
  if (r.verify) {
    ctx.err(ctx.t('colabRemote.uploadVerifyFailed', { file: what, reason: r.verify.code ?? '-', parts: (r.verify.parts ?? []).join(', ') || '-', detail: r.verify.error ?? '-' }))
    return 'failed'
  }
  return cliError(ctx, r, r.join ? `colab exec (join ${what})` : r.parts > 1 ?`colab upload ${what}, part ${r.part}/${r.parts}` : `colab upload ${what}`)
}

// ---------------------------------------------------------------- uploads in parts (Görev 41 B1)

/**
 * Size of one upload part. google-colab-cli 0.8.1 sends a whole file base64-encoded in ONE Jupyter contents PUT, and
 * the request body is written under its 30 s connect timeout: ~12 MB sometimes failed ("The write operation timed
 * out"), and a retry sent the same big body again. A file above this size goes in parts of this size.
 */
export const CHUNK_BYTES = 4 * 1024 * 1024
/** Tries per part (a part is safe to send again: it is only a part file until the join). */
const PART_RETRIES = 3
const PART_TIMEOUT_MS = 300_000
/** First line of the join script's spec (also read by tests). */
export const JOIN_MARK = '# mcmate-join '

/**
 * Python for `colab exec`: joins the uploaded parts into `target` (through a temp file next to it, created with the
 * final mode: 0600 for secrets), checks each part's and the whole file's size and sha256 against the values computed
 * on this device, and removes the parts in every case. One result line. Prints no file content. Run again after a
 * lost connection, it finds the parts gone and the target already right: ok.
 */
export function joinScript({ target, parts, size, sha256, partSha, secret = false }) {
  const spec = { target, parts, size, sha256, partSha, mode: secret ? 0o600 : 0o644 }
  return `import hashlib, json, os
${JOIN_MARK}${JSON.stringify(spec)}
S = json.loads(${JSON.stringify(JSON.stringify(spec))})
TMP = S["target"] + ".mcmate-join"
def done(ok, **kw):
    print(${JSON.stringify(RESULT_PREFIX)} + json.dumps(dict(ok=ok, **kw)), flush=True)
def digest(f):
    h = hashlib.sha256()
    with open(f, "rb") as r:
        for b in iter(lambda: r.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()
try:
    missing = [i + 1 for i, p in enumerate(S["parts"]) if not os.path.isfile(p)]
    if missing:
        if len(missing) == len(S["parts"]) and os.path.isfile(S["target"]) and os.path.getsize(S["target"]) == S["size"] and digest(S["target"]) == S["sha256"]:
            done(True, already=True)
        else:
            done(False, code="part-missing", parts=missing)
    else:
        bad = [i + 1 for i, p in enumerate(S["parts"]) if digest(p) != S["partSha"][i]]
        if bad:
            done(False, code="part-mismatch", parts=bad)
        else:
            h = hashlib.sha256()
            n = 0
            fd = os.open(TMP, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, S["mode"])
            with os.fdopen(fd, "wb") as w:
                os.chmod(TMP, S["mode"])
                for p in S["parts"]:
                    with open(p, "rb") as r:
                        for b in iter(lambda: r.read(1 << 20), b""):
                            h.update(b)
                            w.write(b)
                            n += len(b)
            if n != S["size"] or h.hexdigest() != S["sha256"]:
                done(False, code="sha-mismatch", size=n)
            else:
                os.replace(TMP, S["target"])
                done(True)
except BaseException as e:
    done(False, code="join-failed", error=(type(e).__name__ + ": " + str(e))[-500:])
finally:
    for p in S["parts"] + [TMP]:
        try:
            os.remove(p)
        except OSError:
            pass
`
}

/** Python run by `colab exec -f`: one agent command, its one result line printed. No secret in it. */
export function agentScript(args, { app = VM.app, node = VM.node } = {}) {
  return [
    'import json, subprocess',
    `_r = subprocess.run([${JSON.stringify(`${node}/bin/node`)}, "tools/mcmate/colab-remote-agent.mjs", *json.loads(${JSON.stringify(JSON.stringify(args))})], cwd=${JSON.stringify(app)}, capture_output=True, text=True)`,
    `_l = [x for x in _r.stdout.splitlines() if x.startswith(${JSON.stringify(RESULT_PREFIX)})]`,
    `print(_l[-1] if _l else ${JSON.stringify(RESULT_PREFIX)} + json.dumps({"ok": False, "code": "agent-failed", "error": (_r.stderr or _r.stdout or "")[-1500:]}), flush=True)`,
    '',
  ].join('\n')
}

/** Result object of an agent call from the exec output, or null. */
export function parseAgentResult(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).filter((l) => l.includes(RESULT_PREFIX))
  if (!lines.length) return null
  try { return JSON.parse(lines[lines.length - 1].slice(lines[lines.length - 1].indexOf(RESULT_PREFIX) + RESULT_PREFIX.length)) } catch { return null }
}

/** The terminal UI for a progress bar: an injected one (tests), clack on a terminal, plain lines otherwise. */
async function progressUi(ctx) {
  if (ctx.ui) return ctx.ui
  if (ctx.promptable) { try { return await createUi({ input: ctx.stdin ?? process.stdin, output: ctx.stdoutStream ?? process.stdout, env: ctx.env }) } catch { /* plain lines */ } }
  return printUi({ out: ctx.out, err: ctx.err })
}

function tmpFile(ctx, name, data, mode = 0o600) {
  const dir = fs.mkdtempSync(path.join(ctx.tmpDir ?? os.tmpdir(), 'mcmate-remote-'))
  const f = path.join(dir, name)
  fs.writeFileSync(f, data, { mode })
  return { file: f, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } } }
}

export class Remote {
  constructor(ctx, session, endpoint = null) {
    this.ctx = ctx
    this.session = session
    // Görev 46 (Codex 14 B): the endpoint id of the machine that was opened (null while it is not known).
    this.endpoint = endpoint || null
    this.run = makeColabRunner(ctx)
  }
  cli(args, opts) { return this.run(args, opts) }
  async exec(code, { timeoutSec = 120, name = 'mcmate-exec.py' } = {}) {
    const t = tmpFile(this.ctx, name, code, 0o600)
    try {
      return await this.run(['exec', '-s', this.session, '-f', t.file, '--timeout', String(timeoutSec)], { timeoutMs: (timeoutSec + 60) * 1000 })
    } finally { t.cleanup() }
  }
  /**
   * One agent command → its result ({ ok, ... }); a transport failure → { ok: false, code: 'transport', error }.
   * The Colab CLI sometimes loses its connection or never reaches the kernel ("Connection was lost"); every agent
   * command is safe to repeat, so a call without a result line is tried again (`retries` times, 5 s apart).
   */
  async agent(args, { timeoutSec = 60, retries = 2, script } = {}) {
    let last
    for (let i = 0; i <= retries; i++) {
      if (i) await (this.ctx.sleep ?? sleep)(5000)
      const r = await this.exec(script ?? agentScript(args), { timeoutSec })
      const res = parseAgentResult(r.stdout)
      if (res) return i ? { ...res, retried: i } : res
      last = { ok: false, code: 'transport', retried: i, error: shortText(r) || r.error || `exit ${r.code}`, kind: classifyCliFailure(r) }
      if (last.kind === 'cli-missing' || last.kind === 'not-signed-in') break
    }
    return last
  }
  /** A CLI call repeated after a failure that is not a missing CLI or sign-in (uploads and downloads are safe to repeat). */
  async again(args, timeoutMs, retries = 2) {
    let r
    for (let i = 0; i <= retries; i++) {
      if (i) await (this.ctx.sleep ?? sleep)(5000)
      r = await this.run(args, { timeoutMs })
      if (r.code === 0) return r
      if (['cli-missing', 'not-signed-in'].includes(classifyCliFailure(r))) return r
    }
    return r
  }
  /**
   * Görev 41 B1: a file up to CHUNK_BYTES is one `colab upload` (as before). A bigger one goes in parts
   * (`<remote>.mcmate-partN`, each a 0600 temp file here, removed after its upload, each tried PART_RETRIES + 1
   * times), then one exec joins them on the VM and checks the sha256 computed here (joinScript). `secret`: the joined
   * file gets mode 0600. `onProgress({ done, total, rate, part, parts })` after each part.
   * → a CLI result; on failure also { part, parts } (the part that failed) or { verify: { code, parts, error } }.
   */
  async upload(local, remote, { secret = false, onProgress } = {}) {
    const size = fs.statSync(local).size
    const t0 = performance.now()
    const rate = (done) => done / Math.max(0.001, (performance.now() - t0) / 1000)
    if (size <= CHUNK_BYTES) {
      const r = await this.again(['upload', '-s', this.session, local, remote], 900_000)
      if (r.code === 0) onProgress?.({ done: size, total: size, rate: rate(size), part: 1, parts: 1 })
      return r
    }
    const parts = Math.ceil(size / CHUNK_BYTES)
    const names = []
    const partSha = []
    const whole = crypto.createHash('sha256')
    const fd = fs.openSync(local, 'r')
    try {
      for (let i = 0; i < parts; i++) {
        const len = Math.min(CHUNK_BYTES, size - i * CHUNK_BYTES)
        const buf = Buffer.alloc(len)
        fs.readSync(fd, buf, 0, len, i * CHUNK_BYTES)
        whole.update(buf)
        partSha.push(crypto.createHash('sha256').update(buf).digest('hex'))
        const name = `${remote}.mcmate-part${i + 1}`
        names.push(name)
        const tf = tmpFile(this.ctx, `part${i + 1}`, buf, 0o600)
        let r
        try { r = await this.again(['upload', '-s', this.session, tf.file, name], PART_TIMEOUT_MS, PART_RETRIES) } finally { tf.cleanup() }
        // Parts already sent stay on the VM until the machine closes (a failed start always closes it).
        if (r.code !== 0) return { ...r, part: i + 1, parts }
        const done = i * CHUNK_BYTES + len
        onProgress?.({ done, total: size, rate: rate(done), part: i + 1, parts })
      }
    } finally { fs.closeSync(fd) }
    const j = await this.agent([], { script: joinScript({ target: remote, parts: names, size, sha256: whole.digest('hex'), partSha, secret }), timeoutSec: 180 })
    if (j?.ok) return { code: 0, stdout: '', stderr: '', parts }
    if (j?.code === 'transport') return { code: 1, stdout: '', stderr: j.error ?? '', ...(j.kind === 'cli-missing' ? { error: 'ENOENT' } : {}), join: true, parts }
    return { code: 1, stdout: '', stderr: '', parts, verify: { code: j?.code ?? 'join-failed', parts: j?.parts, error: j?.error } }
  }
  download(remote, local) { return this.again(['download', '-s', this.session, remote, local], 900_000) }
  async sessions() {
    const r = await this.run(['sessions'], { timeoutMs: 120_000 })
    if (r.code !== 0) return { ok: false, list: [], state: 'failed', r }
    // ok = the command ran; state says whether the answer can be trusted (Görev 44 D2).
    const p = inspectSessions(r.stdout)
    return { ok: true, list: p.list, state: p.state, r }
  }
}

// ---------------------------------------------------------------- local files

const readJson = (f, def = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return def } }
function writeJson(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`)
  fs.renameSync(tmp, f)
}
const files = (o) => ({ remote: path.join(o.remoteDir, 'remote.json'), status: path.join(o.remoteDir, 'status.json'), control: path.join(o.remoteDir, 'control'), results: path.join(o.remoteDir, 'results'), metrics: path.join(o.remoteDir, 'metrics.jsonl'), log: path.join(o.remoteDir, 'sync.log'), inbox: path.join(o.remoteDir, 'inbox') })
/** Requests older than this are left over from a client that gave up; the loop drops them. */
const REQUEST_MAX_AGE_MS = 30 * 60_000

/** Pending loop requests (one file per command id), oldest first; each file is removed as it is taken. */
function takeRequests(F, now) {
  let names
  try { names = fs.readdirSync(F.control).filter((n) => n.endsWith('.json')) } catch { return [] }
  const reqs = []
  for (const n of names) {
    const f = path.join(F.control, n)
    const r = readJson(f)
    try { fs.rmSync(f, { force: true }) } catch { /* taken by another reader */ }
    if (r?.id && typeof r.op === 'string' && !(Date.parse(r.at) < now - REQUEST_MAX_AGE_MS)) reqs.push(r)
  }
  return reqs.sort((a, b) => String(a.at).localeCompare(String(b.at)))
}
const answerRequest = (F, id, result) => writeJson(path.join(F.results, `${id}.json`), { id, result })
const pidAlive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

/** Newest valid local snapshot: { stateDir, cand, meta, entries } or null. */
export function newestValid(stateDir) {
  const state = loadState(stateDir)
  for (const c of candidates(state)) {
    const r = readVerified(stateDir, c)
    if (r.ok) return { cand: c, meta: r.meta, entries: r.entries, savedAt: r.meta.savedAt }
  }
  return null
}

/**
 * The settings the VM's bot will run with (Codex 11 E04), for the key list and the sign-in kind: `colab run` keeps
 * a config restored from the snapshot and writes one from the answers file only when there is none. So: the config
 * inside the snapshot, else the answers file, else the local config file (the one uploaded without a snapshot).
 */
function effectiveConfig(ctx, snap, answers) {
  const localRel = relInside(ctx.root, ctx.configFile)
  if (snap) {
    const e = snap.entries.find((x) => x.path === localRel) ?? snap.entries.find((x) => /^config(\.local)?\.json$/.test(x.path))
    if (e) { try { return JSON.parse(stripBom(e.data.toString('utf8'))) } catch { /* below */ } }
  }
  if (answers) return { ...answers.answers }
  try { return readConfig(ctx.configFile) } catch { return null }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/**
 * Names of the secret environment values the bot needs: API keys of the configured providers, the Discord token of
 * an enabled channels.discord (the layout the setup wizard writes; Görev 35 E08), the login-plugin password. An answers
 * file (its providers are a list) is first turned into the config it builds, so both give the same list.
 */
export function neededSecretNames(input) {
  const names = new Set()
  const add = (n) => { if (typeof n === 'string' && ENV_NAME_RE.test(n)) names.add(n) }
  let cfg = input
  if (isObj(cfg) && Array.isArray(cfg.providers)) { try { cfg = buildConfig(cfg).config } catch { /* an incomplete answers file: read what is there */ } }
  if (isObj(cfg)) {
    try { for (const r of roleAuth(cfg)) if (r.mode === 'api-key') add(r.keyEnv) } catch { /* no roles */ }
    if (Array.isArray(cfg.providers)) {
      for (const p of cfg.providers) {
        const id = typeof p === 'string' ? p : isObj(p) ? (p.preset ?? p.id) : null
        const preset = typeof id === 'string' ? findPreset(id) : null
        if (preset?.apiKeyEnv) add(isObj(p) && typeof p.apiKeyEnv === 'string' ? p.apiKeyEnv : preset.apiKeyEnv)
      }
    }
    // channels.discord (config), discord (answers that did not build, older configs); switched off = no token
    for (const d of [cfg.channels?.discord, cfg.discord]) if (isObj(d) && d.enabled !== false) add(typeof d.tokenEnv === 'string' && d.tokenEnv.trim() ? d.tokenEnv.trim() : 'DISCORD_TOKEN')
    const lp = cfg.server?.loginPlugin
    if (isObj(lp) && lp.enabled !== false) add(lp.passwordEnv)
  }
  return [...names].sort()
}

/** The setup fields of an answers file (Görev 35 E06): nothing else goes to the VM. */
const ANSWER_FIELDS = Object.freeze(['language', 'playerMode', 'providers', 'roles', 'server', 'budget', 'botName', 'owner', 'friends', 'discord', 'voice', 'microsoftLoginNow', 'autonomy'])

/**
 * answersForVm(answers) → { answers, values }: a copy with the setup fields only and without key values
 * (providers[].apiKey, discord.token); `values` maps each removed value to its variable name, for the secrets file.
 */
export function answersForVm(answers) {
  const out = {}
  const values = {}
  if (!isObj(answers)) return { answers: out, values }
  for (const k of ANSWER_FIELDS) if (answers[k] !== undefined) out[k] = structuredClone(answers[k])
  // Codex 6 B01: the idle-play choice goes to the VM, checked here (SetupError before any machine opens) and as a plain boolean.
  if (answers.autonomy !== undefined) out.autonomy = autonomyFromAnswers(answers.autonomy)
  if (Array.isArray(out.providers)) {
    out.providers = out.providers.map((p) => {
      if (!isObj(p)) return p
      const { apiKey, ...rest } = p
      if (typeof apiKey === 'string' && apiKey.trim()) {
        const preset = findPreset(String(p.preset ?? p.id ?? ''))
        const env = typeof p.apiKeyEnv === 'string' && p.apiKeyEnv.trim() ? p.apiKeyEnv.trim() : preset?.apiKeyEnv
        if (env && ENV_NAME_RE.test(env)) values[env] = apiKey.trim()
      }
      return rest
    })
  }
  if (isObj(out.discord)) {
    const { token, ...rest } = out.discord
    const env = typeof rest.tokenEnv === 'string' && rest.tokenEnv.trim() ? rest.tokenEnv.trim() : 'DISCORD_TOKEN'
    if (typeof token === 'string' && token.trim() && ENV_NAME_RE.test(env)) values[env] = token.trim()
    out.discord = rest
  }
  return { answers: out, values }
}

/**
 * gzip'd ustar of the code that runs on the VM, from an explicit allowlist (Görev 35 E06/E07):
 *   kind 'source' (git checkout, unpacked tree): SOURCE_ALLOW (sources, lock file, build scripts); the VM builds.
 *   kind 'npm' | 'npx' (installed package): the package folder as installed, built output included, node_modules only
 *   for what npm bundled: bundleDependencies and all their dependencies inside the install (Codex 11 E10: the private
 *   26.3 stack copies such as prismarine-chunk are dependencies of a bundled module, same version numbers as the
 *   registry), plus BUNDLE_MANIFEST with the content digest of every carried package; the VM installs the rest. In
 *   the archive copy, a carried package's git/URL dependency spec on another carried package is pinned to that
 *   package's version (pinSpecs), so the VM's npm keeps the carried copy.
 * Never: .env files, answers, settings, data, notes, logs.
 * → { buf, files, paths, patchedDirs, patchProblems, bundleDirs, stackProblems }
 */
export function packInstall(codeRoot, { kind = 'source' } = {}) {
  const packaged = isPackagedKind(kind)
  // Codex 11 E09: the package folders of the patched files as they really resolve (a patched dependency of a bundled
  // module, e.g. prismarine-physics, is hoisted next to it but is not in bundleDependencies).
  const patched = packaged ? patchedPackageDirs(codeRoot) : { dirs: [], problems: [] }
  // Codex 11 E10: every package npm shipped inside the install (the closure of bundleDependencies), patched ones too.
  const dirs = packaged ? bundleClosure(codeRoot, { extraDirs: patched.dirs }) : []
  const onBundlePath = (rel) => dirs.some((d) => d.startsWith(`${rel}/`)) || ownerDir(dirs, rel) !== null
  const ownDeny = packaged ? new Set([...CODE_DENY_DIRS].filter((d) => d !== 'dist' && d !== 'node_modules')) : CODE_DENY_DIRS
  const allowed = (rel) => {
    const parts = rel.split('/')
    if (CODE_DENY_FILE(parts[parts.length - 1])) return false
    if (!packaged) return SOURCE_ALLOW.some((re) => re.test(rel)) && !parts.slice(0, -1).some((p) => CODE_DENY_DIRS.has(p))
    if (parts[0] === 'node_modules') return ownerDir(dirs, rel) !== null // a file of a carried package
    return !parts.slice(0, -1).some((p) => ownDeny.has(p) || p === 'node_modules')
  }
  const enterDir = (rel) => {
    const parts = rel.split('/')
    const name = parts[parts.length - 1]
    if (packaged && parts[0] === 'node_modules') return parts.length === 1 || onBundlePath(rel)
    return !(name === 'node_modules' || ownDeny.has(name) || name === '.git' || name.startsWith('.tmp'))
  }
  const entries = []
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, d.name)
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) { if (enterDir(r)) walk(abs, r) } else if (d.isFile() && allowed(r)) {
        const st = fs.statSync(abs)
        entries.push({ path: r, data: fs.readFileSync(abs), mode: st.mode & 0o777 || 0o644, mtimeMs: st.mtimeMs })
      }
    }
  }
  walk(codeRoot, '')
  let stackProblems = []
  let pinnedSpecs = []
  if (packaged) {
    const pin = pinSpecs(codeRoot, dirs, entries)
    pinnedSpecs = pin.rewritten
    const manifest = bundleManifest(codeRoot, dirs, entries, { pinned: pin.pinned })
    stackProblems = missingStack(manifest).map((n) => `node_modules/${n}: not in the installed package`)
    entries.push({ path: BUNDLE_MANIFEST, data: Buffer.from(`${JSON.stringify(manifest, null, 1)}\n`), mode: 0o644, mtimeMs: Date.now() })
  }
  return { buf: zlib.gzipSync(packTar(entries)), files: entries.length, paths: entries.map((e) => e.path), patchedDirs: patched.dirs, patchProblems: [...patched.problems, ...stackProblems], bundleDirs: dirs, stackProblems, pinnedSpecs }
}

/**
 * Codex 11 E09: every target of packages/mcp/vendor-patches.json of an installed package, resolved the way the MCP
 * server resolves it (patch-integrity.ts: from packages/mcp, `kimden` first), checked against its patched sha256 on
 * this device. → { dirs: package folders relative to codeRoot (posix), problems: ['<pkg>/<file>: <why>'] }
 */
export function patchedPackageDirs(codeRoot) {
  const mcp = path.join(codeRoot, 'packages', 'mcp')
  let list
  try { list = JSON.parse(stripBom(fs.readFileSync(path.join(mcp, 'vendor-patches.json'), 'utf8'))).yamalar } catch { list = null }
  if (!Array.isArray(list) || !list.length) return { dirs: [], problems: ['packages/mcp/vendor-patches.json: unreadable'] }
  const dirs = new Set()
  const problems = []
  const req = createRequire(path.join(mcp, 'package.json'))
  // require.resolve answers with real paths, so compare with the install's real path (a temp dir or prefix behind a link, e.g. macOS /var -> /private/var)
  let realRoot = codeRoot
  try { realRoot = fs.realpathSync(codeRoot) } catch { /* keep as given */ }
  for (const y of list) {
    const label = `${y?.paket}/${y?.dosya}`
    let dir
    try {
      const from = y.kimden ? createRequire(req.resolve(`${y.kimden}/package.json`)) : req
      dir = path.dirname(from.resolve(`${y.paket}/package.json`))
    } catch { problems.push(`${label}: not found`); continue }
    const rel = path.relative(realRoot, fs.realpathSync(dir)).split(path.sep).join('/')
    if (!rel || rel.startsWith('../') || rel === '..' || path.isAbsolute(rel) || !rel.startsWith('node_modules/')) { problems.push(`${label}: resolves outside the install (${dir})`); continue }
    dirs.add(rel)
    let h = null
    try { h = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, y.dosya))).digest('hex') } catch { /* missing */ }
    if (h === null) problems.push(`${label}: missing`)
    else if (h !== y.yamali) problems.push(`${label}: not the patched file here (sha256 ${h.slice(0, 12)})`)
  }
  return { dirs: [...dirs].sort(), problems }
}

/**
 * What a code upload lacks to run on the VM ([] = complete). Checked before a machine is opened (Görev 35 E07).
 * `patchProblems` (packInstall, installed package): patched files that are not right on this device (Codex 11 E09).
 */
export function codePackProblems(kind, paths, patchProblems = []) {
  const have = new Set(paths)
  const missing = ['package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs'].filter((p) => !have.has(p))
  if (isPackagedKind(kind)) {
    for (const pre of ['packages/supervisor/dist/', 'packages/mcp/dist/']) if (!paths.some((p) => p.startsWith(pre))) missing.push(`${pre}*`)
  } else {
    if (!have.has('package-lock.json') && !have.has('npm-shrinkwrap.json')) missing.push('package-lock.json')
    if (!paths.some((p) => /^packages\/[^/]+\/package\.json$/.test(p))) missing.push('packages/*/package.json')
  }
  if (isPackagedKind(kind)) missing.push(...patchProblems)
  return missing
}

/** Bootstrap Python for the VM: Node (sha256 checked), code, build. Prints progress and one result line. */
export function bootstrapScript({ source, repo, ref, nodeVersion = NODE_VERSION }) {
  return `import hashlib, json, os, platform, shutil, subprocess, sys, time, urllib.request
NODE_V = ${JSON.stringify(nodeVersion)}; NODE_DIR = ${JSON.stringify(VM.node)}; APP = ${JSON.stringify(VM.app)}
SOURCE = ${JSON.stringify(source)}; REPO = ${JSON.stringify(repo)}; REF = ${JSON.stringify(ref)}
T = {}
def say(m): print("[mcmate-remote] " + m, flush=True)
def run(cmd, **kw):
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, **kw)
    for line in p.stdout: print(line.rstrip()[-300:], flush=True)
    if p.wait() != 0: raise SystemExit(f"step failed ({p.returncode}): {' '.join(cmd)}")
def done(ok, **kw):
    print(${JSON.stringify(RESULT_PREFIX)} + json.dumps(dict(ok=ok, timings=T, **kw)), flush=True)
try:
    t = time.time()
    for d in (${JSON.stringify(VM.state + '/snapshots')}, ${JSON.stringify(VM.work)}): os.makedirs(d, exist_ok=True)
    node = os.path.join(NODE_DIR, "bin", "node")
    if not (os.path.exists(node) and subprocess.run([node, "--version"], capture_output=True, text=True).stdout.strip() == "v" + NODE_V):
        arch = {"x86_64": "x64", "aarch64": "arm64"}[platform.machine()]
        name = f"node-v{NODE_V}-linux-{arch}.tar.xz"; base = f"https://nodejs.org/dist/v{NODE_V}/"
        sums = urllib.request.urlopen(base + "SHASUMS256.txt", timeout=60).read().decode()
        want = next(l.split()[0] for l in sums.splitlines() if l.split()[1:] == [name])
        urllib.request.urlretrieve(base + name, "/content/" + name)
        h = hashlib.sha256(open("/content/" + name, "rb").read()).hexdigest()
        if h != want: raise SystemExit(f"Node.js checksum mismatch: {h}")
        shutil.rmtree(NODE_DIR, ignore_errors=True); os.makedirs(NODE_DIR)
        run(["tar", "-xJf", "/content/" + name, "-C", NODE_DIR, "--strip-components=1"]); os.remove("/content/" + name)
    os.environ["PATH"] = os.path.join(NODE_DIR, "bin") + os.pathsep + os.environ.get("PATH", "")
    T["nodeSec"] = round(time.time() - t, 1); t = time.time()
    if SOURCE == "git":
        if not os.path.isdir(os.path.join(APP, ".git")):
            run(["git", "clone", "--filter=blob:none", REPO, APP]); run(["git", "-C", APP, "checkout", "--quiet", REF])
    else:
        os.makedirs(APP, exist_ok=True)
        if os.path.exists(${JSON.stringify(VM.work + '/code.tgz')}):
            run(["tar", "-xzf", ${JSON.stringify(VM.work + '/code.tgz')}, "-C", APP]); os.remove(${JSON.stringify(VM.work + '/code.tgz')})
        elif not os.path.exists(os.path.join(APP, "package.json")): raise SystemExit("the code archive is missing")
    T["codeSec"] = round(time.time() - t, 1); t = time.time()
    env = dict(os.environ, NODE_ENV="")
    # "installed": an installed npm package (built, bundled modules inside): only its registry dependencies are missing.
    steps = ((["npm", "install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"],) if SOURCE == "installed"
             else (["npm", "run", "vendor:stack"], ["npm", "ci", "--include=dev", "--no-audit", "--no-fund"], ["npm", "run", "build"]))
    for step in steps:
        run(step, cwd=APP, env=env)
    T["buildSec"] = round(time.time() - t, 1)
    done(True)
except BaseException as e:
    done(False, code="bootstrap-failed", error=f"{type(e).__name__}: {e}"[-1500:])
`
}

// ---------------------------------------------------------------- first-start seed (Görev 41 EK2)

/** No snapshot and no manifest in the device's state folder: this is the first start of colab remote here. */
export function noRecord(stateDir) {
  if ([MANIFEST_FILE, MANIFEST_BAK_FILE].some((n) => fs.existsSync(path.join(stateDir, n)))) return false
  try { return fs.readdirSync(path.join(stateDir, SNAPSHOT_DIR)).length === 0 } catch { return true }
}

/**
 * What the first-start seed carries: the state files of the plan whose place is the same on this device and on the
 * VM (the VM's restore allowlist takes them): everything under data/ (Microsoft sign-in cache, notes, spend ledger,
 * in-game name, knowledge library), the voice ledger, subscription logins and, without an answers file, the settings.
 * Not: the memory database and transcripts (an npm install keeps them under bot/, the VM under packages/bot/, so the
 * VM would skip them) and the session record (a session does not resume on another machine).
 */
export function isSeedRel(rel, { withConfig = true, configRel = null } = {}) {
  if (rel.startsWith('data/')) return true
  if (rel === '.runtime/voice-cost.json' || rel === '.runtime/voice-cost.json.hold' || rel === 'secrets/subscriptions.json') return true
  return withConfig && (rel === configRel || /^config(\.local)?\.json$/.test(rel))
}
const SEED_SECRET = /^(data\/ms-cache\/|secrets\/)/

/**
 * One-way seed: snapshot 1, made from this install's own files (read only: no restore marker, nothing written in the
 * install except the usual temporary SQLite/ledger stage, removed again) into `seedDir`, a folder of this start only
 * (Codex 11 E01): the device's state folder gets it only when the start succeeded (commitSeed). Sign-in caches and
 * logins get mode 0600 inside the archive. → { ok, paths, bytes } | { ok: false, code, error }
 */
export async function seedFromDevice(ctx, o, seedDir, { withConfig = true, timezone = '' } = {}) {
  const warnings = []
  const env = ctx.configExplicit ? { ...ctx.env, MCMATE_CONFIG: ctx.configExplicit } : ctx.env
  const configRel = relInside(ctx.root, ctx.configFile)
  const got = await collectEntries({ root: ctx.root, env, now: () => nowMs(ctx), warnings, filter: (rel) => isSeedRel(rel, { withConfig, configRel }), ...(ctx.ledgerChecks ? { ledgerChecks: ctx.ledgerChecks } : {}) })
  if (!got.ok) return { ok: false, code: got.code, error: got.error }
  if (!got.entries.length) return { ok: false, code: 'empty', error: 'no state files on this device' }
  const entries = got.entries.map((e) => (SEED_SECRET.test(e.path) ? { ...e, mode: 0o600 } : e))
  fs.mkdirSync(path.join(seedDir, SNAPSHOT_DIR), { recursive: true, mode: 0o700 })
  const r = writeSnapshot({ stateDir: seedDir, state: loadState(seedDir), entries, budgeted: got.plan.budgeted, seq: 1, savedAt: new Date(nowMs(ctx)).toISOString(), sessionId: 'device-seed', reason: 'seed', keep: o.keep ?? DEFAULT_KEEP, timezone, installRoot: ctx.root, warnings })
  if (!r.ok) return { ok: false, code: r.code ?? 'write-failed', error: r.error }
  let bytes = 0
  try { bytes = fs.statSync(path.join(seedDir, SNAPSHOT_DIR, snapshotName(1))).size } catch { /* shown as 0 */ }
  return { ok: true, paths: entries.map((e) => e.path), bytes }
}

/**
 * The start lock of a state folder (Codex 11 E01): one `colab remote start` at a time per state folder. → { release }
 * or { heldBy: pid } while a live process holds it (the lock of a dead process is taken over). The lock names this
 * call by a random token as well, so a second start in the same process is refused too.
 */
export function takeStartLock(o) {
  const f = path.join(o.remoteDir, 'start.lock')
  fs.mkdirSync(o.remoteDir, { recursive: true })
  const mine = `${process.pid} ${crypto.randomBytes(8).toString('hex')}`
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(f, 'wx', 0o600)
      try { fs.writeSync(fd, mine) } finally { fs.closeSync(fd) }
      return { release: () => { try { if (fs.readFileSync(f, 'utf8') === mine) fs.rmSync(f, { force: true }) } catch { /* gone */ } } }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let pid = NaN
      try { pid = Number(fs.readFileSync(f, 'utf8').trim().split(/\s+/)[0]) } catch { /* unreadable: stale */ }
      if (pidAlive(pid)) return { heldBy: pid }
      try { fs.rmSync(f, { force: true }) } catch { /* taken meanwhile */ }
    }
  }
  return { heldBy: null }
}

/**
 * Moves the seed of a successful start into the device's state folder (Codex 11 E01). Only when the folder still has
 * no record: a record written meanwhile by someone else (a newer generation) is never touched, the seed is then not
 * kept (the sync loop's first transfer finds no matching base and makes a full one). The moved archive and manifest
 * are read back; if they do not read back as the newest valid snapshot, exactly the files moved here (same checksum)
 * are removed again. → 'kept' | 'record-exists' | 'failed'
 */
export function commitSeed(stateDir, seedDir, snap) {
  if (!noRecord(stateDir)) return 'record-exists'
  const file = snap.cand.file
  const from = path.join(seedDir, SNAPSHOT_DIR, file)
  const to = path.join(stateDir, SNAPSHOT_DIR, file)
  const manFrom = path.join(seedDir, MANIFEST_FILE)
  const manTo = path.join(stateDir, MANIFEST_FILE)
  let archiveSha
  let manBody
  try {
    archiveSha = crypto.createHash('sha256').update(fs.readFileSync(from)).digest('hex')
    manBody = fs.readFileSync(manFrom)
    fs.mkdirSync(path.join(stateDir, SNAPSHOT_DIR), { recursive: true })
    if (fs.existsSync(to)) return 'record-exists'
    fs.renameSync(from, to)
    if (fs.existsSync(manTo)) { undoSeedFiles(to, archiveSha, null, null); return 'record-exists' }
    const tmp = `${manTo}.${process.pid}.seed.tmp`
    fs.writeFileSync(tmp, manBody)
    fs.renameSync(tmp, manTo)
  } catch {
    undoSeedFiles(to, archiveSha, manTo, manBody)
    return 'failed'
  }
  const nv = newestValid(stateDir)
  if (nv && nv.cand.seq === snap.cand.seq && listId(nv.meta.files) === listId(snap.meta.files)) return 'kept'
  undoSeedFiles(to, archiveSha, manTo, manBody)
  return 'failed'
}

/** Removes a moved seed archive / manifest only when the file is still exactly what this start put there. */
function undoSeedFiles(archive, archiveSha, manifest, manBody) {
  const same = (f, test) => { try { return test(fs.readFileSync(f)) } catch { return false } }
  if (archive && archiveSha && same(archive, (b) => crypto.createHash('sha256').update(b).digest('hex') === archiveSha)) { try { fs.rmSync(archive, { force: true }) } catch { /* gone */ } }
  if (manifest && manBody && same(manifest, (b) => b.equals(manBody))) { try { fs.rmSync(manifest, { force: true }) } catch { /* gone */ } }
}

/** Removes the private seed folders of this state folder (the caller holds the start lock: none is in use). */
function dropSeedDirs(o) {
  let names = []
  try { names = fs.readdirSync(o.remoteDir).filter((n) => /^seed-/.test(n)) } catch { return }
  for (const n of names) { try { fs.rmSync(path.join(o.remoteDir, n), { recursive: true, force: true }) } catch { /* best effort */ } }
}

/** The kinds of state in a seed, as words for one line. */
function seedKinds(t, paths) {
  const kinds = new Set()
  for (const p of paths) {
    kinds.add(p.startsWith('data/ms-cache/') ? 'microsoft' : p.startsWith('data/notes/') ? 'notes' : /ledger|voice-cost/.test(p) ? 'ledger' : p.startsWith('data/knowledge') ? 'knowledge' : /^config/.test(p) ? 'settings' : 'other')
  }
  return ['settings', 'microsoft', 'notes', 'ledger', 'knowledge', 'other'].filter((k) => kinds.has(k)).map((k) => t(`colabRemote.seedKind.${k}`)).join(', ')
}

// ---------------------------------------------------------------- Microsoft sign-in on the VM (Görev 41 EK2)

/** How long `start` looks for a device-code prompt, then waits for the sign-in (device codes last ~15 min). */
export const LOGIN_WATCH = Object.freeze({ detectMs: 120_000, waitMs: 15 * 60_000, pollMs: 5000 })

/**
 * After the bot started: reads the sign-in state on the VM (agent `login`, from bot.log) until there is no prompt
 * for detectMs, or the sign-in is done / failed, or waitMs passed. A prompt is printed here once per link.
 * → 'none' | 'done' | 'pending' (still waiting) | 'failed' | 'bot-exited' (the agent reports the bot process stopped)
 */
async function watchLogin(ctx, remote) {
  const { t } = ctx
  const t0 = nowMs(ctx)
  let shown = null
  for (;;) {
    const r = await remote.agent(['login', '--work', VM.work], { timeoutSec: 60, retries: 1 })
    // Codex 11 E05: the bot process is gone (the agent says so): no sign-in is coming, the start fails.
    if (r?.ok && r.bot && r.bot.running === false) return 'bot-exited'
    const st = r?.ok ? r.state : 'unknown'
    if (st === 'done') { if (shown) ctx.out(t('colabRemote.msLoginDone')); return 'done' }
    if (st === 'failed') return 'failed'
    if (st === 'pending') {
      if (r.link !== shown) { shown = r.link; ctx.out(t('colabRemote.msLoginWaiting', { link: r.link, code: r.code ?? '-', url: r.url ?? r.link, minutes: Math.round(LOGIN_WATCH.waitMs / 60_000) })) }
      if (nowMs(ctx) - t0 >= LOGIN_WATCH.waitMs) { ctx.err(t('colabRemote.msLoginStillWaiting', { link: shown })); return 'pending' }
    } else if (nowMs(ctx) - t0 >= LOGIN_WATCH.detectMs) return 'none'
    await (ctx.sleep ?? sleep)(LOGIN_WATCH.pollMs)
  }
}

/** How long `start` waits for the bot to be in the game (first poll of the MCP server, Microsoft sign-in done). */
// queueGraceMs: the CLI watches a little past the bot's own queue limit, so it sees the bot's stopped_queue_timeout
// (and closes the machine) instead of giving up at the same moment and leaving an idle machine open (real-Colab run).
export const GAME_WATCH = Object.freeze({ waitMs: 3 * 60_000, pollMs: 5000, queueWaitMs: 120 * 60_000, queueShowEveryMs: 60_000, queueGraceMs: 3 * 60_000, queueStaleSec: 60 })

/**
 * Görev 43 / 44 D1: MCMATE_QUEUE_WAIT_MIN as ONE whole number of minutes (from the environment or the install .env), the
 * value the bot uses (minecraft-agent-mcp body/connection.ts queueWaitMin is the twin): default 120, a fraction is
 * rounded to a whole minute, at least 1, at most 1440. The same integer goes to the VM, so 0.4 cannot become 0 there and
 * fall back to the default.
 */
export function queueWaitMin(env = {}) {
  const raw = Number(env.MCMATE_QUEUE_WAIT_MIN)
  if (!Number.isFinite(raw) || raw <= 0) return GAME_WATCH.queueWaitMs / 60_000
  return Math.min(24 * 60, Math.max(1, Math.round(raw)))
}

export function queueWaitMs(env = {}) { return queueWaitMin(env) * 60_000 }

/**
 * Görev 50 (Codex 17 B): stops that are saved with the state and block every later login until --reset-connection. Twin
 * of PERMANENT_STOP_STATES / isPermanentStop in minecraft-agent-mcp src/kick-policy.ts (the CLI does not load the MCP
 * build; tools/test/g50-stop-twin.test.mjs checks the two lists match). Transient stops (stopped_queue_timeout,
 * stopped_reconnect_limit, ...) end with the next start and get no reset hint.
 */
export const PERMANENT_STOP_STATES = Object.freeze([
  'stopped_duplicate_login', 'stopped_banned', 'stopped_verification', 'stopped_forbidden_account',
  'stopped_anticheat', 'stopped_kicked', 'stopped_whitelist', 'stopped_selfquit'
])
export const isPermanentStop = (state) => !!state && PERMANENT_STOP_STATES.includes(String(state))

/** Görev 43: "647/711, ~11 dk" from the MCP's queue field. */
export function queueText(q) {
  if (!q || typeof q.position !== 'number') return null
  const pos = typeof q.total === 'number' ? `${q.position}/${q.total}` : String(q.position)
  return pos
}

/** Görev 43: the server's own estimate in minutes, '?' when it gave none. */
export function queueEtaMin(q) { return typeof q?.etaSec === 'number' ? String(Math.max(1, Math.round(q.etaSec / 60))) : '?' }

/**
 * Codex 11 E09: reads the supervisor's /health through the agent (`status`): mcp.connected, mcp.connectionState and
 * sorunlar. → { result: 'connected' | 'stopped' (a stopped_* MCP state: it does not recover by itself) |
 * 'bot-exited' | 'unverified' (no answer in time, no MCP, or an agent that does not report health), state?, problems? }
 */
async function watchGame(ctx, remote, queueLimitMs = GAME_WATCH.queueWaitMs) {
  // Görev 44 D1: what the CLI waits on screen is not the bot's connection lifetime. The bot keeps its connection until its
  // own hard limit (MCMATE_QUEUE_WAIT_MIN, QUEUE_TIMEOUT -> stopped_queue_timeout); the CLI watches the queue up to the same
  // limit plus a grace, then says "not verified (queued)" and leaves the machine open. Nothing here closes the bot's connection.
  // Görev 45 (Codex 13 #1): the clocks start HERE, after the Microsoft sign-in wait (up to 15 min) and not before the bot was
  // started: the queue clock at the first `queued` sighting, the plain wait at the start of this watch. A long sign-in can no
  // longer use up the queue watch (the bot's own limit only starts running once it is in the queue).
  const t0 = nowMs(ctx)
  let last = {}
  // Görev 43: a server join queue (proxy waiting world) extends the wait to the queue limit; the
  // server's own time estimate is not trusted (12 min shown, ~34 min measured).
  let queuedSince = null
  // Görev 44 D5: the first queue info at once, then at most one current summary a minute, state changes at once.
  let wasQueued = false
  let shownAt = null
  for (;;) {
    const r = await remote.agent(['status', '--work', VM.work], { timeoutSec: 60, retries: 1 })
    if (r?.ok) {
      if (r.bot && r.bot.running === false) return { result: 'bot-exited' }
      if (r.health === undefined) return { result: 'unverified', state: 'no-health' }
      const b = r.health?.body
      if (b) {
        const cs = b.mcp?.connectionState
        const stopped = (b.sorunlar ?? []).filter((x) => /^mcp_durdu:/.test(x))
        if ((typeof cs === 'string' && cs.startsWith('stopped')) || stopped.length) return { result: 'stopped', state: typeof cs === 'string' && cs.startsWith('stopped') ? cs : stopped[0].slice('mcp_durdu:'.length), problems: b.sorunlar ?? [] }
        // Görev 45 (Codex 13 #4): in the game = the MCP reports a real spawn (connected) AND its connection state says connected.
        if (b.mcp?.connected === true && cs === 'connected') return { result: 'connected', state: cs }
        // A `queued` state alone extends the wait (an older agent sends no queue numbers).
        const qt = cs === 'queued' ? (queueText(b.mcp?.queue) ?? '?') : null
        if (qt) {
          const at = nowMs(ctx)
          if (queuedSince === null) queuedSince = at
          if (!wasQueued || shownAt === null || at - shownAt >= GAME_WATCH.queueShowEveryMs) {
            shownAt = at
            // Görev 45 (#6): a queue line that is old says so (silence does not end a queue, it only makes the numbers stale).
            const age = b.mcp?.queue?.ageSec
            const ageNote = Number.isFinite(age) && age > GAME_WATCH.queueStaleSec ? ctx.t('colabRemote.queueAgeNote', { age: Math.round(age) }) : ''
            ctx.out(ctx.t('colabRemote.gameQueued', { queue: qt, eta: queueEtaMin(b.mcp?.queue), minutes: Math.round(queueLimitMs / 60_000), ageNote }))
          }
          wasQueued = true
        } else if (wasQueued) {
          // left the queue without being in the game yet (e.g. reconnecting): a state change is shown at once
          wasQueued = false
          shownAt = null
          ctx.out(ctx.t('colabRemote.gameQueueLeft', { state: cs ?? '-' }))
        }
        if (b.mcp === null) return { result: 'unverified', state: 'no-mcp' }
        last = { state: cs ?? null, problems: b.sorunlar ?? [] }
      } else last = { state: r.health?.error ?? 'no-answer' }
    }
    const deadline = queuedSince !== null ? queuedSince + queueLimitMs + GAME_WATCH.queueGraceMs : t0 + GAME_WATCH.waitMs
    if (nowMs(ctx) >= deadline) return { result: 'unverified', ...last, ...(queuedSince !== null ? { queued: true } : {}) }
    await (ctx.sleep ?? sleep)(GAME_WATCH.pollMs)
  }
}

// ---------------------------------------------------------------- command

export async function cmdColabRemote(ctx, { positionals, flags }) {
  const [sub, extra] = positionals
  const all = [...REMOTE_SUBS, 'sync']
  if (!sub) {
    // Görev 41 B3: a short list with one line each, `remote start` first.
    ctx.out(ctx.t('colabRemote.chooseSub'))
    for (const l of subGroupLines(ctx.t, 'colab', { prefix: 'remote ' })) ctx.out(l)
    ctx.out(ctx.t('cli.seeCommandHelp', { command: 'colab' }))
    return 2
  }
  if (!all.includes(sub)) throw new UsageError('cli.unknownSub', { command: 'colab remote', sub, list: REMOTE_SUBS.join(', ') })
  if (extra !== undefined) throw new UsageError('cli.unexpectedArgument', { command: `colab remote ${sub}`, value: extra })
  const o = remoteOptions(sub, flags, ctx.env, ctx.cwd, ctx.root)
  switch (sub) {
    case 'start': return remoteStart(ctx, o)
    case 'status': return remoteStatus(ctx, o)
    case 'save': return remoteSave(ctx, o)
    case 'stop': return remoteStop(ctx, o)
    case 'sync': return remoteSyncLoop(ctx, o)
  }
  return 2
}

// ---------------------------------------------------------------- start

async function remoteStart(ctx0, o) {
  const { t } = ctx0
  fs.mkdirSync(o.remoteDir, { recursive: true })
  // Codex 11 E01: one start at a time per state folder; a second one is refused before it touches anything.
  const lock = takeStartLock(o)
  if (!lock.release) { ctx0.err(t('colabRemote.startLocked', { dir: o.stateDir, pid: lock.heldBy ?? '-' })); return 1 }
  // Codex 11 (other checks): known secret values never reach the terminal, e.g. inside a CLI error text.
  const secretValues = new Set(Object.entries(ctx0.env ?? {}).filter(([k]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(k)).map(([, v]) => String(v)))
  const ctx = maskingCtx(ctx0, secretValues)
  let r
  try {
    dropSeedDirs(o) // left by a start that ended abruptly (we hold the lock: none is in use)
    r = await startMachine(ctx, o, secretValues)
  } finally {
    dropSeedDirs(o)
    lock.release()
  }
  if (r !== 'started') return r
  const F = files(o)
  // 7. Sync loop.
  if (o.foreground) return remoteSyncLoop(ctx, o, { foreground: true })
  const codeRoot = ctx.codeRoot ?? CODE_ROOT
  const logFd = fs.openSync(F.log, 'a')
  // The installed CLI (code path) with this data root (Görev 35 E07: a global npm install has no tools/ in its root).
  const child = ctx.spawn(process.execPath, [path.join(codeRoot, 'tools', 'cli.mjs'), '--root', ctx.root, 'colab', 'remote', 'sync', '--state-dir', o.stateDir], { cwd: ctx.root, env: childEnv('helper', ctx.env, { platform: ctx.platform }), stdio: ['ignore', logFd, logFd], detached: true, windowsHide: true })
  child.unref?.()
  fs.closeSync(logFd)
  writeJson(F.remote, { ...readJson(F.remote), syncPid: child.pid })
  ctx.out(t('colabRemote.syncStarted', { pid: child.pid, log: F.log }))
  return 0
}

/**
 * Stops our machine and checks the session list that it is gone (up to 3 looks, a second stop after the second).
 * → { stopCode, gone } (Codex 11 E03: a stop whose result is not confirmed is never recorded as stopped).
 */
export async function closeMachine(ctx, remote) {
  const st = await remote.cli(['stop', '-s', remote.session], { timeoutMs: 300_000 })
  let gone = false
  let sessionsState = 'unchecked'
  for (let i = 0; i < 3 && !gone; i++) {
    // Görev 44 D2 / 45: an empty, unrecognised, contradictory or incomplete answer is asked again; it never counts as "gone".
    const s = await readSessions(ctx, remote)
    sessionsState = listState(s, remote.session, remote.endpoint)
    gone = sessionGone(s, remote.session, remote.endpoint)
    if (!gone) { await (ctx.sleep ?? sleep)(5000); if (i === 1) await remote.cli(['stop', '-s', remote.session], { timeoutMs: 300_000 }) }
  }
  // The session name is kept whenever the close is not confirmed (the user needs it to close the machine by hand).
  return { stopCode: st.code, gone, sessionsState, ...(gone ? {} : { unconfirmedSession: remote.session }) }
}

/** The warning lines of a close that could not be confirmed; `state` 'unreadable' says the session list itself was the problem. */
function warnStopUnconfirmed(ctx, session, state) {
  ctx.err(ctx.t('colabRemote.stopUnconfirmed', { session }))
  if (state === 'unreadable') ctx.err(ctx.t('colabRemote.sessionsUnreadable', { session }))
  if (state === 'unnamed') ctx.err(ctx.t('colabRemote.sessionUnnamed', { session }))
}

/**
 * Görev 46 (Codex 14 D): the record after a stop that ran to the end. A machine that is really gone clears `keptOpen` and
 * `unconfirmedSession` (they only described the earlier, failed attempt) and keeps that attempt as `previousUnconfirmed`;
 * a close that is still not confirmed has no `keptOpen` any more (the machine was told to stop) but names the session.
 */
function closedRecord(rec, res, at) {
  const out = { ...(rec ?? {}) }
  delete out.keptOpen
  delete out.unconfirmedSession
  if (res.machineGone) {
    if (rec?.unconfirmedSession) out.previousUnconfirmed = { session: rec.unconfirmedSession, at: rec.lastStopAttempt?.at ?? rec.stoppedAt ?? null }
    return { ...out, status: 'stopped', stoppedAt: at, stop: res }
  }
  return { ...out, status: 'stop-unconfirmed', stoppedAt: at, stop: res, unconfirmedSession: res.unconfirmedSession ?? rec?.session }
}

/**
 * Görev 46 (Codex 14 A): a start-bot call that did not return a positive result (a lost connection after the command was
 * sent, an agent error). True only when the bot certainly never ran: the first call had no CLI executable,
 * or the agent's status says no bot was ever started (no pid) and the supervisor does not answer. Anything else
 * (no answer to the status either) means the bot may be running and writing: the failed start then saves like a stop.
 */
async function botNeverRan(remote, sres) {
  // A later failure cannot rule out an earlier launch. Auth text alone does not prove delivery failed.
  if (sres?.code === 'transport' && sres.kind === 'cli-missing' && sres.retried === 0) return true
  const st = await remote.agent(['status', '--work', VM.work], { timeoutSec: 60 })
  return Boolean(st?.ok && st.bot && st.bot.pid == null && st.bot.running === false && st.health?.ms == null)
}

/** Görev 45: the record of a session whose close was never confirmed, saved in a file of its own (never overwritten). */
function archiveUnresolved(o, prev) {
  const base = `unresolved-${String(prev.session).replace(/[^A-Za-z0-9_-]/g, '_')}`
  let f = path.join(o.remoteDir, `${base}.json`)
  for (let i = 2; fs.existsSync(f); i++) f = path.join(o.remoteDir, `${base}-${i}.json`)
  writeJson(f, prev)
  return f
}

/**
 * Görev 45 (Codex 13 #2): a start that fails AFTER the bot was started on the VM (the game stopped, the bot exited, a queue
 * timeout, a failed sign-in) closes the machine the way `remote stop` does: stop the bot, take and verify the last record,
 * and only then wipe and close. The VM may hold changes (sign-in cache, spend ledger, notes) that exist nowhere else. A last
 * record that cannot be verified leaves the machine OPEN, with the session name and the recovery step on screen and in the
 * record. A start that failed before the bot existed is not handled here (nothing on the VM is worth saving).
 */
async function closeAfterBotFailure(ctx, o, remote, info) {
  const { t } = ctx
  const F = files(o)
  ctx.err(t('colabRemote.failureSaving', { session: o.session }))
  const log = (m) => { try { fs.appendFileSync(F.log, `[${new Date(nowMs(ctx)).toISOString()}] ${m}\n`) } catch { /* best effort */ } }
  let res
  try {
    res = await stopSequence(ctx, o, remote, { keep: o.keep, log, force: false })
  } catch (e) {
    const error = String(e?.message ?? e)
    res = { session: o.session, botStopped: false, saved: false, keptOpen: true, error, lastSync: { error } }
  }
  const nl = newestLocal(o.stateDir)
  const base = { ...info, stoppedAt: new Date(nowMs(ctx)).toISOString(), failed: true, stop: res }
  if (res.keptOpen) {
    writeJson(F.remote, { ...base, status: 'stop-unconfirmed', keptOpen: true, unconfirmedSession: o.session, lastStopAttempt: { at: base.stoppedAt, botStopped: res.botStopped, saved: res.saved } })
    ctx.err(t('colabRemote.failureKeptOpen', { session: o.session, cause: res.botStopped ? 'last-save' : 'bot', error: res.lastSync?.error ?? res.bot?.error ?? res.error ?? '-', seq: nl?.seq ?? '-' }))
    if (res.sessionUnknown) ctx.err(t('colabRemote.stopSessionUnknown', { session: o.session }))
    return
  }
  writeJson(F.remote, { ...base, status: res.machineGone ? 'stopped' : 'stop-unconfirmed', stopCode: res.stopCode, sessionsState: res.sessionsState, ...(res.machineGone ? {} : { unconfirmedSession: o.session }) })
  if (res.machineGone) ctx.out(t('colabRemote.failureSaved', { session: o.session, seq: res.lastSync?.seq ?? nl?.seq ?? '-' }))
  else warnStopUnconfirmed(ctx, o.session, res.sessionsState)
}

/** Steps 1-6 of a start, under the start lock. → 'started' or an exit code. */
async function startMachine(ctx, o, secretValues) {
  const { t } = ctx
  const F = files(o)
  const T0 = performance.now()
  const timings = {}
  const lap = (k, s) => { timings[k] = Math.round((performance.now() - s) / 100) / 10 }
  const prev = readJson(F.remote)
  if (prev?.status === 'running' && prev.session) {
    // Görev 46 (Codex 14 C): a running record is replaced only when the list shows that machine is gone. Listed: already
    // running. Not readable (or a nameless entry that may be it): like an unconfirmed close, no new machine and the old
    // record stays; --force starts anyway and keeps the old record in a file of its own.
    const s0 = await readSessions(ctx, new Remote(ctx, prev.session, prev.endpoint))
    const here = sessionPresence(s0, prev.session, prev.endpoint)
    if (here === 'present') { ctx.err(t('colabRemote.alreadyRunning', { session: prev.session, dir: o.stateDir })); return 1 }
    if (here === 'unknown') {
      if (!o.force) { ctx.err(t('colabRemote.prevUnresolved', { session: prev.session, state: listState(s0, prev.session, prev.endpoint) ?? 'failed', dir: o.stateDir })); return 1 }
      ctx.err(t('colabRemote.prevUnresolvedForced', { session: prev.session, file: archiveUnresolved(o, prev) }))
    }
  }
  const remote = new Remote(ctx, o.session)

  // 1. Colab CLI installed and signed in; our session name free (other sessions are only listed, never touched).
  const s = await readSessions(ctx, remote)
  if (!s.ok) { cliError(ctx, s.r, 'colab sessions'); return 1 }
  // Görev 45 (Codex 13 #3): an earlier session whose close was never confirmed may still be open and billing. While the list
  // cannot say it is gone (unreadable, or it is still listed) no new machine is opened and the old record stays as it is;
  // --force starts anyway and keeps the old record in a file of its own.
  const unresolved = prev?.status === 'stop-unconfirmed' && prev.session ? prev : null
  if (unresolved && !sessionGone(s, unresolved.session, unresolved.endpoint)) {
    if (!o.force) { ctx.err(t('colabRemote.prevUnresolved', { session: unresolved.session, state: listState(s, unresolved.session, unresolved.endpoint), dir: o.stateDir })); return 1 }
    ctx.err(t('colabRemote.prevUnresolvedForced', { session: unresolved.session, file: archiveUnresolved(o, unresolved) }))
  }
  if (s.list.some((x) => x.name === o.session)) { ctx.err(t('colabRemote.sessionExists', { session: o.session })); return 1 }
  if (s.list.length) ctx.out(t('colabRemote.otherSessions', { count: s.list.length }))

  // 2. Code, local state, settings and keys before a machine is opened (nothing is paid for a start that cannot work).
  // The code comes from the folder of the running CLI, not from the data root (Görev 35 E07).
  const codeRoot = ctx.codeRoot ?? CODE_ROOT
  const kind = ctx.installKind ?? installKind({ codeRoot })
  const packaged = isPackagedKind(kind)
  let pk = null
  if (o.source === 'package') {
    pk = packInstall(codeRoot, { kind: packaged ? kind : 'source' })
    const problems = codePackProblems(packaged ? kind : 'source', pk.paths, pk.patchProblems)
    if (problems.length) { ctx.err(t('colabRemote.codeIncomplete', { dir: codeRoot, files: pk.files, missing: problems.join(', ') })); return 2 }
  }
  let snap = newestValid(o.stateDir)
  if (snap) ctx.out(t('colabRemote.localSnapshot', { seq: snap.cand.seq, savedAt: snap.savedAt ?? '-', files: snap.entries.length }))
  else ctx.out(t('colabRemote.noLocalSnapshot', { dir: o.stateDir }))
  let configUpload = null
  let answers = null
  if (o.answers) {
    if (!fs.existsSync(o.answers)) { ctx.err(t('colabRemote.answersMissing', { file: o.answers })); return 2 }
    const raw = readJson(o.answers)
    if (!isObj(raw)) { ctx.err(t('colabRemote.answersInvalid', { file: o.answers })); return 2 }
    try {
      answers = answersForVm(raw)
    } catch (e) {
      if (!(e instanceof SetupError)) throw e
      ctx.err(t(`setup.error.${e.code}`, e.vars))
      return 2
    }
    for (const v of Object.values(answers.values)) secretValues.add(v)
  }
  if (!snap && !answers) {
    if (fs.existsSync(ctx.configFile) && relInside(ctx.root, ctx.configFile)) configUpload = relInside(ctx.root, ctx.configFile)
    else { ctx.err(t('colabRemote.noSettings', { dir: o.stateDir })); return 2 }
  }
  const installEnv = loadInstallEnv(ctx.root, ctx.env)

  // Görev 41 EK2: first start here (no record in the state folder): this device's state goes to the VM once, as
  // snapshot 1 (Microsoft sign-in, notes, ledger, settings; see isSeedRel), so the bot does not start from nothing.
  // Codex 11 E01/E02: made in a folder of this start only (remote/seed-*), uploaded from there, and moved into the
  // state folder only when the whole start succeeded; any failure (before or after the machine opened) leaves the
  // state folder as it was, and the next start seeds afresh from the device's current state.
  let seeded = false
  let snapDir = o.stateDir
  const seedDir = path.join(o.remoteDir, `seed-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  if (!snap && noRecord(o.stateDir)) {
    const sd = await seedFromDevice(ctx, o, seedDir, { withConfig: !answers, timezone: installEnv.MCMATE_TIMEZONE ?? '' })
    if (sd.ok) {
      snap = newestValid(seedDir)
      seeded = Boolean(snap)
      if (seeded) { snapDir = seedDir; configUpload = null; ctx.out(t('colabRemote.seeded', { files: sd.paths.length, what: seedKinds(t, sd.paths), bytes: sd.bytes, size: sizeText(sd.bytes) })) }
    } else if (sd.code !== 'empty') ctx.err(t('colabRemote.seedFailed', { error: `${sd.code}: ${sd.error ?? '-'}` }))
  }
  // Codex 11 E04: keys and sign-in kind from the settings the VM's bot will really use.
  const cfg = effectiveConfig(ctx, snap, answers)
  const names = neededSecretNames(cfg)
  const secretValue = (n) => installEnv[n] || answers?.values[n] || ''
  for (const n of names) if (secretValue(n)) secretValues.add(String(secretValue(n)))
  const missing = names.filter((n) => !secretValue(n))
  if (missing.length) { ctx.err(t('colabRemote.secretMissing', { names: missing.join(', ') })); return 2 }
  const microsoft = cfg?.server?.auth === 'microsoft'

  // 3. The machine.
  let s0 = performance.now()
  ctx.out(t('colabRemote.opening', { session: o.session, shape: o.highMem ? 'high-mem CPU' : 'standard CPU' }))
  const nr = await remote.cli(['new', '-s', o.session, ...(o.highMem ? ['--high-mem'] : [])], { timeoutMs: 600_000 })
  if (nr.code !== 0) { cliError(ctx, nr, 'colab new'); return 1 }
  lap('machineSec', s0)
  // Görev 46 (Codex 14 B): which machine this is. The session list names it by endpoint; later closes, syncs and status
  // checks compare that id as well as the name. A list that cannot say leaves it null (closes are then never certain
  // while a nameless entry is listed).
  const made = await readSessions(ctx, remote, { extraTries: 1 })
  remote.endpoint = (made.ok ? made.list.find((x) => x.name === o.session)?.endpoint : null) || null
  const info = { status: 'starting', session: o.session, endpoint: remote.endpoint, highMem: o.highMem, startedAt: new Date(nowMs(ctx)).toISOString(), intervalMs: o.intervalMs, keep: o.keep, source: o.source }
  writeJson(F.remote, info)
  let ok = false
  // Görev 45: true once the bot was started on the VM (from then on a failed start saves the VM's state before it closes it).
  let botStarted = false
  try {
    // 4. Private folders first (Codex 11, other checks: 0700 before anything is uploaded), then code and build.
    s0 = performance.now()
    const mkCode = `import os\nfor d in (${JSON.stringify(VM.work)}, ${JSON.stringify(VM.state)}, ${JSON.stringify(VM.state + '/snapshots')}):\n    os.makedirs(d, mode=0o700, exist_ok=True)\n    os.chmod(d, 0o700)\nprint("ok")\n`
    const mk = await remote.exec(mkCode, { timeoutSec: 60 })
    if (mk.code !== 0) {
      const again = await remote.exec(mkCode, { timeoutSec: 60 })
      if (again.code !== 0) { cliError(ctx, again, 'colab exec'); return 1 }
    }
    if (o.source === 'package') {
      const tf = tmpFile(ctx, 'code.tgz', pk.buf, 0o644)
      ctx.out(t('colabRemote.uploadingCode', { files: pk.files, bytes: pk.buf.length }))
      info.codeBytes = pk.buf.length
      // Görev 41 B1: in parts, with the progress bar of the setup (a plain line per update without a terminal).
      const bar = (await progressUi(ctx)).progress({ t })
      let up
      try {
        up = await remote.upload(tf.file, `${VM.work}/code.tgz`, { onProgress: (p) => bar.update({ done: p.done, total: p.total, rate: p.rate, label: t('colabRemote.uploadPart', { part: p.part, parts: p.parts }) }) })
      } finally { tf.cleanup() }
      if (up.code !== 0) { bar.fail(t('colabRemote.uploadCodeFailed')); uploadFailed(ctx, up, 'code.tgz'); return 1 }
      bar.stop(t('colabRemote.uploadedCode', { bytes: pk.buf.length, parts: up.parts ?? 1 }))
    }
    lap('uploadSec', s0)
    s0 = performance.now()
    ctx.out(t('colabRemote.building'))
    const bres = await remote.agent([], { script: bootstrapScript({ source: o.source === 'git' ? 'git' : packaged ? 'installed' : 'package', repo: o.repo, ref: o.ref }), timeoutSec: 300 })
    if (!bres?.ok) { ctx.err(t('colabRemote.buildFailed', { error: bres?.error ?? '-' })); return 1 }
    // Codex 11 E09: the MCP server's own patch check on the installed code, before the bot can start; a mismatch
    // (e.g. an unpatched copy fetched by npm on the VM) stops here with file and state, and the machine closes.
    const pc = await remote.agent(['patches', '--work', VM.work], { timeoutSec: 120 })
    if (!pc?.ok) {
      const what = Array.isArray(pc?.problems) && pc.problems.length ? pc.problems.map((x) => `${x.file}=${x.status}`).join(', ') : `${pc?.code ?? '-'} ${pc?.error ?? ''}`.trim()
      ctx.err(t('colabRemote.patchesMismatch', { problems: what, checked: pc?.checked ?? '-' }))
      return 1
    }
    // Codex 11 E10: an installed package's private 26.3 stack must still be the carried one after the VM's npm install
    // (content digests of code.tgz's manifest, no registry copy anywhere) and must load 26.3; else no bot.
    if (packaged && o.source === 'package') {
      const sc = await remote.agent(['stack', '--work', VM.work], { timeoutSec: 180 })
      if (!sc?.ok) {
        const what = Array.isArray(sc?.problems) && sc.problems.length ? sc.problems.slice(0, 8).join(', ') : `${sc?.code ?? '-'} ${sc?.error ?? ''}`.trim()
        ctx.err(t('colabRemote.stackMismatch', { problems: what, checked: sc?.checked ?? '-' }))
        return 1
      }
    }
    lap('buildSec', s0)
    Object.assign(timings, { vmNodeSec: bres.timings?.nodeSec, vmCodeSec: bres.timings?.codeSec, vmBuildSec: bres.timings?.buildSec })

    // 5. State: the newest valid local snapshot (or this start's seed) goes to the VM's state folder; the VM's
    // `colab run` restores it.
    s0 = performance.now()
    if (snap) {
      // a snapshot holds sign-in caches: joined with mode 0600 on the VM (Görev 41 EK2)
      const up = await remote.upload(path.join(snapDir, SNAPSHOT_DIR, snap.cand.file), `${VM.state}/snapshots/${snap.cand.file}`, { secret: true })
      if (up.code !== 0) { uploadFailed(ctx, up, snap.cand.file); return 1 }
    } else if (configUpload) {
      const up = await remote.upload(ctx.configFile, `${VM.app}/${configUpload}`)
      if (up.code !== 0) { uploadFailed(ctx, up, configUpload); return 1 }
    }
    // Görev 35 E03: the VM must accept exactly the generation and file list that was uploaded (or report a first use
    // when nothing was); anything else stops the start before the bot or the sync loop runs.
    const expectId = snap ? listId(snap.meta.files) : ''
    const init = await remote.agent(['init', '--state-dir', VM.state, '--work', VM.work, ...(snap ? ['--expect-seq', String(snap.cand.seq), '--expect-id', expectId] : ['--empty'])])
    if (!init.ok) { ctx.err(t('colabRemote.agentFailed', { step: 'init', error: `${init.code ?? ''} ${init.error ?? '-'}`.trim() })); return 1 }
    const initOk = snap ? init.ackedSeq === snap.cand.seq && init.ackedId === expectId : init.firstUse === true
    if (!initOk) { ctx.err(t('colabRemote.initMismatch', { seq: snap?.cand.seq ?? '-', got: init.ackedSeq ?? '-' })); return 1 }
    if (answers) {
      const tf = tmpFile(ctx, 'answers.json', `${JSON.stringify(answers.answers, null, 2)}\n`, 0o600)
      let up
      try { up = await remote.upload(tf.file, `${VM.work}/answers.json`, { secret: true }) } finally { tf.cleanup() }
      if (up.code !== 0) { uploadFailed(ctx, up, 'answers.json'); return 1 }
    }
    lap('stateSec', s0)

    // 6. Keys: a file with NAME=value lines, uploaded to RAM (/dev/shm) and deleted by the VM as soon as it read it.
    s0 = performance.now()
    const startArgs = ['start-bot', '--state-dir', VM.state, '--work', VM.work, '--max-hours', String(o.maxHours)]
    if (answers) startArgs.push('--answers', `${VM.work}/answers.json`)
    if (o.real) startArgs.push('--real')
    if (o.resetConnection) startArgs.push('--reset-connection')
    if (names.length) {
      const body = names.map((n) => `${n}=${String(secretValue(n)).replace(/[\r\n]/g, '')}`).join('\n') + '\n'
      const tf = tmpFile(ctx, 'mcmate-secrets.env', body, 0o600)
      let up
      try { up = await remote.upload(tf.file, VM.secrets, { secret: true }) } finally { tf.cleanup() }
      if (up.code !== 0) { uploadFailed(ctx, up, 'secrets'); return 1 }
      startArgs.push('--secrets', VM.secrets)
    }
    const tz = installEnv.MCMATE_TIMEZONE
    let sres = await remote.agent(startArgs, { script: agentScript(startArgs).replace('import json, subprocess', `import json, os, subprocess\n${tz ? `os.environ["MCMATE_TIMEZONE"] = ${JSON.stringify(tz)}\n` : ''}os.environ["MCMATE_QUEUE_WAIT_MIN"] = ${JSON.stringify(String(queueWaitMin({ ...installEnv, ...ctx.env })))}`) })
    // A repeated call after a lost connection finds the bot already started by the first one.
    if (!sres?.ok && sres?.code === 'already-running' && sres.retried) sres = { ok: true, pid: sres.pid, secretNames: names }
    if (!sres?.ok) {
      ctx.err(t('colabRemote.agentFailed', { step: 'start-bot', error: sres?.error ?? '-' }))
      // Görev 46 (Codex 14 A): the call may have been SENT and its answer lost (the VM then runs a bot that writes notes and
      // ledgers). Only a bot that certainly never ran lets this start close the machine directly.
      if (!(await botNeverRan(remote, sres))) { botStarted = true; ctx.err(t('colabRemote.startBotUnknown', { session: o.session })) }
      return 1
    }
    botStarted = true
    ctx.out(t('colabRemote.botStarted', { pid: sres.pid, keys: (sres.secretNames ?? []).join(', ') || '-' }))
    // Görev 41 EK2: a device-code sign-in the bot still needs is shown here and waited for (it was only in bot.log).
    if (microsoft) {
      const lw = await watchLogin(ctx, remote)
      if (lw === 'failed') { ctx.err(t('colabRemote.msLoginFailed')); return 1 }
      if (lw === 'bot-exited') { ctx.err(t('colabRemote.botExited', { session: o.session })); return 1 }
      info.login = lw
    }
    // Codex 11 E09: in the game only when the supervisor's /health says mcp.connected; a stopped MCP is a failure.
    const gw = info.login === 'pending' ? { result: 'unverified', state: 'login-pending' } : await watchGame(ctx, remote, queueWaitMs({ ...installEnv, ...ctx.env }))
    if (gw.result === 'bot-exited') { ctx.err(t('colabRemote.botExited', { session: o.session })); return 1 }
    if (gw.result === 'stopped') { ctx.err(t('colabRemote.gameStopped', { state: gw.state ?? '-', problems: (gw.problems ?? []).join(', ') || '-' })); if (isPermanentStop(gw.state)) ctx.err(t('colabRemote.gameStoppedReset')); return 1 }
    if (gw.result === 'connected') ctx.out(t('colabRemote.gameConnected'))
    else ctx.err(t('colabRemote.gameUnverified', { state: gw.state ?? '-', minutes: Math.round((gw.queued ? queueWaitMs({ ...installEnv, ...ctx.env }) : GAME_WATCH.waitMs) / 60_000) }))
    info.game = gw.result
    lap('botStartSec', s0)
    timings.totalSec = Math.round((performance.now() - T0) / 100) / 10
    // Codex 11 E01: the seed joins the device's state folder now, only if that folder still has no record.
    if (seeded) {
      const c = commitSeed(o.stateDir, seedDir, snap)
      if (c !== 'kept') ctx.err(t('colabRemote.seedNotKept', { reason: c }))
    }
    Object.assign(info, { status: 'running', timings, botPid: sres.pid, ackedSeq: init.ackedSeq ?? null })
    writeJson(F.remote, info)
    ok = true
  } finally {
    if (!ok && botStarted) {
      await closeAfterBotFailure(ctx, o, remote, info)
    } else if (!ok) {
      // A start that failed half way (before the bot existed) does not leave a paid machine behind; Codex 11 E03: "stopped"
      // only when the session list confirms it.
      ctx.err(t('colabRemote.closingAfterFailure', { session: o.session }))
      const c = await closeMachine(ctx, remote)
      writeJson(F.remote, { ...info, status: c.gone ? 'stopped' : 'stop-unconfirmed', stoppedAt: new Date(nowMs(ctx)).toISOString(), failed: true, stopCode: c.stopCode, sessionsState: c.sessionsState, ...(c.gone ? {} : { unconfirmedSession: o.session }) })
      if (!c.gone) warnStopUnconfirmed(ctx, o.session, c.sessionsState)
    }
  }
  ctx.out(t('colabRemote.started', { session: o.session, sec: timings.totalSec, interval: Math.round(o.intervalMs / 1000) }))
  if (o.json) ctx.out(JSON.stringify({ ok: true, session: o.session, timings }, null, 2))
  return 'started'
}

/** 1234567 → '1.2 MB' (for one line). */
function sizeText(bytes) {
  const n = Number(bytes) || 0
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`
}

// ---------------------------------------------------------------- sync

/**
 * The device's transfer lock (Görev 35 E05): one owner per session for delta, download, merge and ack. Returns a
 * release function, or null while a live process holds it (a lock of a dead process is taken over).
 */
function takeTransferLock(o) {
  const f = path.join(o.remoteDir, 'transfer.lock')
  fs.mkdirSync(o.remoteDir, { recursive: true })
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(f, 'wx')
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      return () => { try { if (fs.readFileSync(f, 'utf8') === String(process.pid)) fs.rmSync(f, { force: true }) } catch { /* gone */ } }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let pid = NaN
      try { pid = Number(fs.readFileSync(f, 'utf8').trim()) } catch { /* unreadable: stale */ }
      if (pidAlive(pid)) return null
      fs.rmSync(f, { force: true })
    }
  }
  return null
}

/** The newest valid local snapshot as { seq, id } (id = its file list id), or null. */
function newestLocal(stateDir) {
  const nv = newestValid(stateDir)
  return nv ? { seq: nv.cand.seq, id: listId(nv.meta.files), savedAt: nv.savedAt ?? null } : null
}

/**
 * One transfer: delta on the VM → download → merge into a full local snapshot → read back → ack. A metrics record:
 *   { ok: true, seq, verified: true, ... }            stored and verified (the newest local snapshot has the VM's list)
 *   { ok: true, skipped: 'no-change', verified }      verified = the VM's list id is the newest local snapshot's
 *   { ok: true, skipped: 'busy' | 'restore-pending' } nothing done (another transfer runs, or the VM still restores)
 *   { ok: false, code, error }                        nothing new stored
 * A delta on another base than the newest local snapshot (lost ack, Görev 35 E02) or an unverifiable "no change" is
 * reconciled at once: the VM is reset and one full transfer follows (`reconciled: true`).
 */
export async function syncOnce(ctx, o, remote, scope, { reason = 'periodic', keep = DEFAULT_KEEP } = {}) {
  const release = takeTransferLock(o)
  if (!release) return { at: new Date(nowMs(ctx)).toISOString(), scope, reason, ok: true, skipped: 'busy', owner: 'device' }
  try {
    const r = await transferOnce(ctx, o, remote, scope, { reason, keep })
    if (!r.needsFull) return r
    const rs = await remote.agent(['reset', '--work', VM.work])
    if (!rs?.ok) return { ...r, needsFull: undefined, error: `${r.error ?? r.code}; reset failed: ${rs?.error ?? rs?.code ?? '-'}` }
    const r2 = await transferOnce(ctx, o, remote, 'all', { reason, keep })
    return { ...r2, needsFull: undefined, reconciled: true, reconcileCause: r.code }
  } finally { release() }
}

async function transferOnce(ctx, o, remote, scope, { reason, keep }) {
  const T0 = performance.now()
  const rec = { at: new Date(nowMs(ctx)).toISOString(), scope, reason }
  const d = await remote.agent(['delta', '--scope', scope, '--work', VM.work], { timeoutSec: 300 })
  rec.vmMs = Math.round(performance.now() - T0)
  if (!d.ok) return { ...rec, ok: false, code: d.code, error: d.error }
  Object.assign(rec, { vmBuildMs: d.ms, sqliteMs: d.sqliteMs, healthMs: d.healthMs })
  if (d.busy) return { ...rec, ok: true, skipped: d.waiting === 'restore' ? 'restore-pending' : 'busy' }
  if (d.skipped) {
    const nl = newestLocal(o.stateDir)
    const totalMs = Math.round(performance.now() - T0)
    if (d.id && nl && nl.id === d.id) return { ...rec, ok: true, skipped: 'no-change', verified: true, seq: nl.seq, totalMs }
    if (d.id) return { ...rec, ok: false, code: 'no-change-unverified', error: `the VM's list is not the newest local snapshot (${nl ? nl.seq : 'none'})`, needsFull: true, totalMs }
    return { ...rec, ok: true, skipped: 'no-change', verified: false, totalMs }
  }
  const F = files(o)
  fs.mkdirSync(F.inbox, { recursive: true })
  const local = path.join(F.inbox, `${path.posix.basename(d.file)}`)
  const t1 = performance.now()
  const dl = await remote.download(d.file, local)
  rec.downloadMs = Math.round(performance.now() - t1)
  if (dl.code !== 0 || !fs.existsSync(local)) { try { fs.rmSync(local, { force: true }) } catch { /* none */ } return { ...rec, ok: false, code: 'download-failed', error: shortText(dl) || dl.error } }
  const buf = fs.readFileSync(local)
  Object.assign(rec, { bytes: buf.length, changed: d.changed, changedBytes: d.changedBytes, files: d.files, full: d.full })
  const t2 = performance.now()
  const m = mergeDelta({ stateDir: o.stateDir, buf, keep, reason })
  rec.mergeMs = Math.round(performance.now() - t2)
  fs.rmSync(local, { force: true })
  if (!m.ok) return { ...rec, ok: false, code: m.code, error: m.error, ...(['base-missing', 'base-stale', 'base-mismatch'].includes(m.code) ? { needsFull: true } : {}) }
  // Read back: the newest valid local snapshot must now be this one, with the VM's file list.
  const nl = newestLocal(o.stateDir)
  if (!nl || nl.seq !== m.seq || nl.id !== m.id) return { ...rec, ok: false, code: 'verify-failed', error: `snapshot ${m.seq} does not read back as the newest valid snapshot` }
  rec.seq = m.seq
  rec.snapshotBytes = m.bytes
  rec.verified = true
  // A lost ack is safe: the next delta then has an older base, is refused and reconciled (E02).
  const a = await remote.agent(['ack', '--id', m.id, '--work', VM.work])
  if (!a.ok) rec.ackError = a.error ?? a.code
  rec.totalMs = Math.round(performance.now() - T0)
  return { ...rec, ok: true }
}

/**
 * A transfer that must end verified (manual save, last save before stop): busy, restore pending and failures are
 * tried again. → the syncOnce record with ok: true only for a verified new snapshot or a verified "no change".
 */
export async function verifiedSave(ctx, o, remote, { keep = DEFAULT_KEEP, reason = 'manual', attempts = 4, log = () => {} } = {}) {
  let r = null
  for (let i = 0; i < attempts; i++) {
    if (i) await (ctx.sleep ?? sleep)(r?.ok ? 10_000 : 5_000)
    r = await syncOnce(ctx, o, remote, 'all', { reason, keep })
    log(`${reason} transfer (try ${i + 1}): ${JSON.stringify(r)}`)
    if (r.ok && r.verified) return { ...r, attempts: i + 1 }
    if (r.ok && r.skipped === 'no-change') break // an old VM agent that does not name its list: not verifiable
  }
  return { ...r, ok: false, verified: false, attempts, code: r?.ok ? (r.skipped ?? 'unverified') : (r?.code ?? 'failed'), error: r?.error ?? (r?.skipped ? `still ${r.skipped}` : '-') }
}

/**
 * Stop: bot, verified last save, then (only when both worked, or with force) wipe and close. Görev 35 E01.
 * → { session, bot, botStopped, lastSync, saved, keptOpen?, forced?, wiped?, stopCode?, machineGone? }
 */
async function stopSequence(ctx, o, remote, { keep, log, force = false }) {
  const res = { session: remote.session }
  const sb = await remote.agent(['stop-bot', '--wait-sec', String(DEFAULTS.stopWaitSec), '--work', VM.work], { timeoutSec: DEFAULTS.stopWaitSec + 60 })
  res.bot = sb
  res.botStopped = Boolean(sb?.ok && (sb.wasRunning === false || sb.gone === true || (sb.gone === undefined && sb.stopped === true)))
  log(`stop-bot: ${JSON.stringify(sb)}`)
  res.lastSync = await verifiedSave(ctx, o, remote, { keep, reason: 'shutdown', attempts: 8, log })
  res.saved = Boolean(res.lastSync.ok && res.lastSync.verified)
  if (!(res.botStopped && res.saved)) {
    if (!force) {
      // The machine stays open: the bot may still write, or the last state is only on the VM. Codex 6: whatever the
      // session list says (empty, unreadable, unrecognized), nothing is wiped and no stop is sent without --force.
      const s = await remote.sessions()
      res.keptOpen = true
      if (!s.ok || !s.list.some((x) => isOurSession(x, remote.session, remote.endpoint))) res.sessionUnknown = true
      log(`machine kept open (bot stopped: ${res.botStopped}, last save verified: ${res.saved}${res.sessionUnknown ? ', session not listed or list unreadable' : ''})`)
      return res
    }
    res.forced = true
  }
  const w = await remote.exec(`import os, shutil\nfor p in (${JSON.stringify(VM.secrets)}, ${JSON.stringify(VM.app + '/.env')}, ${JSON.stringify(VM.work + '/answers.json')}):\n    try: os.remove(p)\n    except FileNotFoundError: pass\nfor d in (${JSON.stringify(VM.app + '/data/ms-cache')}, ${JSON.stringify(VM.app + '/secrets')}):\n    shutil.rmtree(d, ignore_errors=True)\nprint("wiped")\n`, { timeoutSec: 60 })
  res.wiped = w.code === 0 && /wiped/.test(w.stdout)
  const c = await closeMachine(ctx, remote)
  res.stopCode = c.stopCode
  res.machineGone = c.gone
  res.sessionsState = c.sessionsState
  if (!c.gone) res.unconfirmedSession = remote.session
  return res
}

/** Exit code of a finished stop: 0 only when the bot is gone, the last save is verified and the machine is closed. */
const stopExit = (res) => (res && !res.keptOpen && !res.forced && res.botStopped && res.saved && res.machineGone ? 0 : 1)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** ctx.now() is a Date in the CLI and may be a number in tests. */
const nowMs = (ctx) => Number(ctx.now ? ctx.now() : Date.now())

/**
 * The sync loop (detached `colab remote sync`, or `start --foreground`). Owns the session while it runs: status/save/
 * stop from other terminals talk to it through remote/control.json and read remote/status.json.
 */
export async function remoteSyncLoop(ctx, o, { foreground = false } = {}) {
  const F = files(o)
  const info = readJson(F.remote)
  if (!info?.session) { ctx.err(ctx.t('colabRemote.notStarted', { dir: o.stateDir })); return 1 }
  const remote = new Remote(ctx, info.session, info.endpoint)
  const keep = info.keep ?? DEFAULT_KEEP
  const log = (m) => ctx.out(`[${new Date(nowMs(ctx)).toISOString()}] ${m}`)
  const counts = { syncs: 0, important: 0, skippedNoChange: 0, skippedOverlap: 0, failures: 0, consecutiveFailures: 0 }
  let intervalMs = info.intervalMs ?? DEFAULTS.intervalMs
  let nextDue = nowMs(ctx) + intervalMs
  let last = null
  let bot = null
  let login = null
  let stopReq = null
  const status = (phase, extra = {}) => writeJson(F.status, { pid: process.pid, session: info.session, phase, intervalMs, nextDue: new Date(nextDue).toISOString(), counts, last, bot, login, updatedAt: new Date(nowMs(ctx)).toISOString(), ...extra })
  const record = (r) => {
    last = r
    fs.appendFileSync(F.metrics, `${JSON.stringify(r)}\n`)
    if (!r.ok) { counts.failures++; counts.consecutiveFailures++ } else counts.consecutiveFailures = 0
    if (r.ok && r.skipped === 'no-change') counts.skippedNoChange++
    else if (r.ok && !r.skipped) { counts.syncs++; if (r.scope === 'important') counts.important++ }
    log(`${r.scope} ${r.reason}: ${r.ok ? (r.skipped ? `skipped (${r.skipped})` : `snapshot ${r.seq}, ${r.bytes} bytes, ${r.changed} changed, ${r.totalMs} ms${r.reconciled ? ', reconciled' : ''}${r.ackError ? `, ack failed: ${r.ackError}` : ''}`) : `FAILED ${r.code}: ${r.error}`}`)
  }
  const sync = async (scope, reason) => {
    const r = await syncOnce(ctx, o, remote, scope, { reason, keep })
    record(r)
    // One transfer at a time: periods that fell due while a periodic transfer still ran are skipped and counted.
    if (reason === 'periodic') {
      const now = nowMs(ctx)
      nextDue += intervalMs
      while (nextDue <= now) { nextDue += intervalMs; counts.skippedOverlap++ }
    }
    return r
  }
  const onSignal = () => { stopReq = stopReq ?? { id: 'signal', op: 'stop' } }
  if (foreground) { process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal) }
  writeJson(F.remote, { ...info, syncPid: process.pid })
  log(`sync loop for session ${info.session}, every ${Math.round(intervalMs / 1000)} s`)
  try {
    // First transfer at once: the device copy matches the VM from the start (a full one on a first run).
    await sync('all', 'initial')
    for (;;) {
      status('waiting')
      for (const req of stopReq ? [] : takeRequests(F, nowMs(ctx))) {
        if (req.op === 'stop') { stopReq = req; break }
        if (req.op === 'interval') { try { intervalMs = parseInterval(req.value); nextDue = nowMs(ctx) + intervalMs; log(`interval now ${Math.round(intervalMs / 1000)} s`) } catch { log(`bad interval ${req.value}`) } answerRequest(F, req.id, { ok: true }) }
        else if (req.op === 'save') { const r = await verifiedSave(ctx, o, remote, { keep, reason: 'manual', attempts: 4, log }); record(r); answerRequest(F, req.id, r) }
        else answerRequest(F, req.id, { ok: false, code: 'usage', error: `unknown request ${req.op}` })
      }
      if (stopReq) {
        status('stopping')
        log(`stopping${stopReq.force ? ' (forced)' : ''}: bot, last transfer, machine`)
        const res = await stopSequence(ctx, o, remote, { keep, log, force: Boolean(stopReq.force) })
        if (res.keptOpen) {
          // Görev 35 E01: the machine stays open; this loop keeps copying so that a later stop or save can succeed.
          if (stopReq.id !== 'signal') answerRequest(F, stopReq.id, res)
          writeJson(F.remote, { ...readJson(F.remote), lastStopAttempt: { at: new Date(nowMs(ctx)).toISOString(), botStopped: res.botStopped, saved: res.saved } })
          if (stopReq.id === 'signal') { log('machine kept open; run `mcmate colab remote stop` again (or with --force)'); status('kept-open'); return 1 }
          stopReq = null
          continue
        }
        writeJson(F.remote, closedRecord(readJson(F.remote), res, new Date(nowMs(ctx)).toISOString()))
        if (stopReq.id !== 'signal') answerRequest(F, stopReq.id, res)
        status(res.machineGone ? 'stopped' : 'stop-unconfirmed')
        log(`stopped: ${JSON.stringify(res)}`)
        return stopExit(res)
      }
      const remaining = nextDue - nowMs(ctx)
      if (remaining <= 0) { await sync('all', 'periodic'); continue }
      const w = await remote.agent(['wait', '--max-sec', String(Math.min(DEFAULTS.waitSliceSec, Math.ceil(remaining / 1000))), '--work', VM.work], { timeoutSec: DEFAULTS.waitSliceSec + 20, retries: 0 })
      if (!w.ok) {
        counts.failures++
        counts.consecutiveFailures++
        log(`wait failed: ${w.code} ${w.error}`)
        const s = await remote.sessions()
        if (sessionGone(s, info.session, info.endpoint)) {
          log('the machine is gone; the newest valid local snapshot is kept')
          writeJson(F.remote, { ...readJson(F.remote), status: 'lost', lostAt: new Date(nowMs(ctx)).toISOString() })
          status('lost')
          return 1
        }
        await (ctx.sleep ?? sleep)(10_000)
        continue
      }
      bot = w.bot ?? bot
      login = w.login ?? login
      if (w.changed) {
        const r = await sync('important', 'important')
        // A change stays "changed" on the VM until it is acked (E04): do not spin while a transfer keeps failing.
        if (!r.ok || r.ackError || r.skipped === 'busy') await (ctx.sleep ?? sleep)(10_000)
      }
    }
  } finally {
    if (foreground) { process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal) }
  }
}

// ---------------------------------------------------------------- status / save / stop

async function remoteStatus(ctx, o) {
  const { t } = ctx
  const F = files(o)
  const info = readJson(F.remote)
  const st = readJson(F.status)
  const snap = newestValid(o.stateDir)
  let machine = null
  if (info?.session) {
    const s = await new Remote(ctx, info.session, info.endpoint).sessions()
    const here = sessionPresence(s, info.session, info.endpoint)
    machine = here === 'unknown' ? null : here === 'present'
  }
  const loopAlive = Boolean(st && pidAlive(st.pid) && info?.status === 'running')
  // Görev 41 EK2: is the bot waiting for a Microsoft sign-in? From the loop's status file, else asked on the VM.
  let login = loopAlive ? (st.login ?? null) : null
  if (!loopAlive && machine === true && info?.status === 'running') {
    const r = await new Remote(ctx, info.session, info.endpoint).agent(['login', '--work', VM.work], { timeoutSec: 60, retries: 0 })
    if (r?.ok && typeof r.state === 'string') login = { state: r.state, ...(r.link ? { link: r.link, code: r.code ?? null, url: r.url ?? null } : {}) }
  }
  const out = { session: info?.session ?? null, status: info?.status ?? 'never-started', machine, syncLoop: loopAlive, bot: st?.bot ?? null, login, counts: st?.counts ?? null, last: st?.last ?? null, newestLocal: snap ? { seq: snap.cand.seq, savedAt: snap.savedAt } : null, timings: info?.timings ?? null }
  if (o.json) { ctx.out(JSON.stringify(out, null, 2)); return 0 }
  ctx.out(t('colabRemote.status.session', { session: out.session ?? '-', status: out.status, machine: machine === null ? '?' : machine ? 'open' : 'closed' }))
  ctx.out(t('colabRemote.status.bot', { running: out.bot?.running ? 'yes' : out.bot ? 'no' : '?', loop: out.syncLoop ? 'yes' : 'no' }))
  if (login?.state === 'pending') ctx.out(t('colabRemote.status.login', { link: login.link ?? '-', code: login.code ?? '-' }))
  ctx.out(t('colabRemote.status.last', { seq: out.newestLocal?.seq ?? '-', savedAt: out.newestLocal?.savedAt ?? '-' }))
  if (out.counts) ctx.out(t('colabRemote.status.counts', out.counts))
  return 0
}

async function viaLoop(ctx, o, op, waitMs, extra = {}) {
  const F = files(o)
  const st = readJson(F.status)
  const info = readJson(F.remote)
  if (!(st && pidAlive(st.pid) && info?.status === 'running')) return null
  // One request file and one result file per command id (Görev 35 E05): concurrent clients never share an answer.
  const id = crypto.randomUUID()
  writeJson(path.join(F.control, `${id}.json`), { op, id, at: new Date(nowMs(ctx)).toISOString(), ...extra })
  const resultFile = path.join(F.results, `${id}.json`)
  const end = nowMs(ctx) + waitMs
  while (nowMs(ctx) < end) {
    await (ctx.sleep ?? sleep)(1000)
    const r = readJson(resultFile)
    if (r?.id === id) { try { fs.rmSync(resultFile, { force: true }) } catch { /* gone */ } return { handled: r.result } }
    if (!pidAlive(st.pid)) return { handled: op === 'stop' ? (readJson(F.remote)?.stop ?? null) : null }
  }
  try { fs.rmSync(path.join(F.control, `${id}.json`), { force: true }) } catch { /* taken */ }
  return { timeout: true }
}

async function remoteSave(ctx, o) {
  const { t } = ctx
  const info = readJson(files(o).remote)
  if (!info?.session || info.status !== 'running') { ctx.err(t('colabRemote.notRunning', { dir: o.stateDir })); return 1 }
  let r = await viaLoop(ctx, o, 'save', 15 * 60_000)
  if (r?.timeout) { ctx.err(t('colabRemote.loopTimeout')); return 1 }
  r = r ? r.handled : await verifiedSave(ctx, o, new Remote(ctx, info.session, info.endpoint), { reason: 'manual', keep: info.keep ?? DEFAULT_KEEP })
  if (o.json) ctx.out(JSON.stringify(r, null, 2))
  const ok = Boolean(r?.ok && r.verified)
  if (ok) ctx.out(r.skipped ? t('colabRemote.saveNoChange') : t('colabRemote.saved', { seq: r.seq, bytes: r.bytes, changed: r.changed }))
  // Görev 35 E01: busy or a restore still running is not a save.
  else if (['busy', 'restore-pending'].includes(r?.code)) ctx.err(t('colabRemote.saveBusy', { reason: r.code }))
  else ctx.err(t('colabRemote.saveFailed', { code: r?.code ?? '-', error: r?.error ?? '-' }))
  return ok ? 0 : 1
}

async function remoteStop(ctx, o) {
  const { t } = ctx
  const F = files(o)
  const info = readJson(F.remote)
  if (!info?.session || !['running', 'starting', 'lost', 'stop-unconfirmed'].includes(info.status)) { ctx.err(t('colabRemote.notRunning', { dir: o.stateDir })); return 1 }
  const force = Boolean(o.force)
  let res = await viaLoop(ctx, o, 'stop', 20 * 60_000, { force })
  if (res?.timeout) { ctx.err(t('colabRemote.loopTimeout')); return 1 }
  if (res) res = res.handled
  else {
    res = await stopSequence(ctx, o, new Remote(ctx, info.session, info.endpoint), { keep: info.keep ?? DEFAULT_KEEP, log: (m) => ctx.out(m), force })
    if (res.keptOpen) writeJson(F.remote, { ...info, lastStopAttempt: { at: new Date(nowMs(ctx)).toISOString(), botStopped: res.botStopped, saved: res.saved } })
    else writeJson(F.remote, closedRecord(info, res, new Date(nowMs(ctx)).toISOString()))
  }
  if (o.json) ctx.out(JSON.stringify(res, null, 2))
  const nl = newestLocal(o.stateDir)
  if (res?.keptOpen) {
    ctx.err(t('colabRemote.stopKeptOpen', { session: info.session, cause: res.botStopped ? 'last-save' : 'bot', error: res.lastSync?.error ?? res.bot?.error ?? '-', seq: nl?.seq ?? '-' }))
    if (res.sessionUnknown) ctx.err(t('colabRemote.stopSessionUnknown', { session: info.session }))
    return 1
  }
  if (res?.machineGone && !res.forced) ctx.out(t('colabRemote.stopped', { session: info.session, seq: res.lastSync?.seq ?? nl?.seq ?? '-' }))
  else if (!res?.machineGone) warnStopUnconfirmed(ctx, info.session, res?.sessionsState)
  if (res?.forced) ctx.err(t('colabRemote.forcedLoss', { seq: nl?.seq ?? '-', savedAt: nl?.savedAt ?? '-', bot: res.botStopped ? 'stopped' : 'not-confirmed' }))
  else if (res && !res.saved) ctx.err(t('colabRemote.finalSyncFailed', { error: res.lastSync?.error ?? '-' }))
  return stopExit(res)
}
