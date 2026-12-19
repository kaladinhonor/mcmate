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
//          <session>`, and a check that the machine is gone.
//
// Sync loop: every --interval (default 5m) a FULL check (only changed files cross the network, see colab-delta.mjs);
// in between the loop waits on the VM for an important file (spend/voice ledger, notes) to change and then sends just
// those at once. No change = no transfer. One transfer at a time: a period that falls due while a transfer still runs
// is skipped and counted. Every transfer is measured (remote/metrics.jsonl).
//
// Never touches a Colab session that this command did not open: every CLI call names our session; `colab stop --all`
// is never used. A failed transfer writes nothing locally: the last valid snapshot stays the newest.
//
// Injectable for tests (ctx): ctx.colabRunner (args, opts) → Promise<{ code, stdout, stderr, error? }> instead of the
// real CLI, ctx.timers ({ setTimeout, clearTimeout }), ctx.sleep(ms).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { UsageError } from '../cli-args.mjs'
import { childEnv } from '../child-env.mjs'
import { loadInstallEnv, readConfig } from './config-store.mjs'
import { roleAuth, findPreset } from './providers.mjs'
import { packTar } from './tar-lite.mjs'
import { mergeDelta } from './colab-delta.mjs'
import { loadState, candidates, readVerified } from './colab-state-storage.mjs'
import { configCandidates, relInside, stripBom, DEFAULT_KEEP } from './colab-state-plan.mjs'
import { RESULT_PREFIX } from './colab-remote-agent.mjs'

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
  start: ['--state-dir', '--session', '--high-mem', '--interval', '--source', '--repo', '--ref', '--answers', '--real', '--max-hours', '--foreground', '--keep', '--json'],
  status: ['--state-dir', '--json'],
  stop: ['--state-dir', '--json'],
  save: ['--state-dir', '--json'],
  sync: ['--state-dir'],
})
/** Folders and files never packed into the code upload (state, secrets, build output, dependencies). */
const CODE_EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', 'data', '.runtime', 'secrets', 'logs', 'loglar', 'models', '.cache', 'coverage', '.colab-remote'])
const CODE_EXCLUDED_FILE = (name) => name === '.env' || name.startsWith('.env.') || /\.(log|lock|tmp|part)$/.test(name)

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
    o.maxHours = flags['--max-hours'] !== undefined ? Number(flags['--max-hours']) : DEFAULTS.maxHours
    if (!(o.maxHours >= 0 && o.maxHours <= 24)) throw new UsageError('colab.invalidNumber', { name: '--max-hours', value: String(flags['--max-hours']), min: 0, max: 24 })
    o.foreground = Boolean(flags['--foreground'])
    o.keep = flags['--keep'] !== undefined ? Number(flags['--keep']) : DEFAULT_KEEP
    if (!Number.isInteger(o.keep) || o.keep < 2 || o.keep > 10) throw new UsageError('colab.invalidInteger', { name: '--keep', value: String(flags['--keep']), min: 2, max: 10 })
  }
  return o
}

// ---------------------------------------------------------------- Colab CLI

/** Runs the Colab CLI: { code, stdout, stderr, error? }. code null + error 'ENOENT' when it is not installed. */
export function makeColabRunner(ctx) {
  if (ctx.colabRunner) return ctx.colabRunner
  const bin = ctx.env.MCMATE_COLAB_CLI || 'colab'
  const env = { ...childEnv('helper', ctx.env, { platform: ctx.platform }), PYTHONIOENCODING: 'utf-8', NO_COLOR: '1', COLUMNS: '200', TERM: 'dumb' }
  return (args, { timeoutMs = 600_000 } = {}) => new Promise((resolve) => {
    let child
    try {
      child = ctx.spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', error: e?.code ?? String(e?.message ?? e) })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => { try { child.kill() } catch { /* gone */ } }, timeoutMs)
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout, stderr, error: e?.code ?? String(e?.message ?? e) }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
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

/** Names of the active sessions from `colab sessions` (lines like "[name] endpoint"). */
export function parseSessions(stdout) {
  const out = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const m = /^\s*\[([^\]]+)\]\s+(\S+)/.exec(line)
    if (m && m[1] !== 'colab') out.push({ name: m[1], endpoint: m[2] })
  }
  return out
}

const shortText = (r) => `${r.stderr || ''}${r.stdout || ''}`.trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 400)

function cliError(ctx, r, step) {
  const kind = classifyCliFailure(r)
  const key = { 'cli-missing': 'colabRemote.cliMissing', 'not-signed-in': 'colabRemote.notSignedIn', 'machine-limit': 'colabRemote.machineLimit' }[kind] ?? 'colabRemote.cliFailed'
  ctx.err(ctx.t(key, { step, code: r.code ?? '-', detail: shortText(r) || r.error || '-' }))
  return kind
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

function tmpFile(ctx, name, data, mode = 0o600) {
  const dir = fs.mkdtempSync(path.join(ctx.tmpDir ?? os.tmpdir(), 'mcmate-remote-'))
  const f = path.join(dir, name)
  fs.writeFileSync(f, data, { mode })
  return { file: f, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } } }
}

export class Remote {
  constructor(ctx, session) {
    this.ctx = ctx
    this.session = session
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
      last = { ok: false, code: 'transport', error: shortText(r) || r.error || `exit ${r.code}`, kind: classifyCliFailure(r) }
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
  upload(local, remote) { return this.again(['upload', '-s', this.session, local, remote], 900_000) }
  download(remote, local) { return this.again(['download', '-s', this.session, remote, local], 900_000) }
  async sessions() {
    const r = await this.run(['sessions'], { timeoutMs: 120_000 })
    return { ok: r.code === 0, list: r.code === 0 ? parseSessions(r.stdout) : [], r }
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
const files = (o) => ({ remote: path.join(o.remoteDir, 'remote.json'), status: path.join(o.remoteDir, 'status.json'), control: path.join(o.remoteDir, 'control.json'), metrics: path.join(o.remoteDir, 'metrics.jsonl'), log: path.join(o.remoteDir, 'sync.log'), inbox: path.join(o.remoteDir, 'inbox') })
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

/** Config object used for the key list: the one inside the snapshot, else the local config file. */
function configFor(ctx, snap) {
  const localRel = relInside(ctx.root, ctx.configFile)
  if (snap) {
    const e = snap.entries.find((x) => x.path === localRel) ?? snap.entries.find((x) => /^config(\.local)?\.json$/.test(x.path))
    if (e) { try { return JSON.parse(stripBom(e.data.toString('utf8'))) } catch { /* below */ } }
  }
  try { return readConfig(ctx.configFile) } catch { return null }
}

/** Names of the secret environment values the bot needs (API keys of the configured providers, Discord token). */
export function neededSecretNames(cfg) {
  const names = new Set()
  if (cfg && typeof cfg === 'object') {
    try { for (const r of roleAuth(cfg)) if (r.mode === 'api-key' && r.keyEnv) names.add(r.keyEnv) } catch { /* no roles */ }
    // An answers file (first start) lists provider ids: their preset key names.
    if (Array.isArray(cfg.providers)) for (const id of cfg.providers) { const k = typeof id === 'string' ? findPreset(id)?.apiKeyEnv : null; if (k) names.add(k) }
    const d = cfg.discord?.tokenEnv
    if (typeof d === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(d)) names.add(d)
  }
  return [...names].sort()
}

/** gzip'd ustar of the install (code only: no state, secrets, dependencies or build output). */
export function packInstall(root, env = process.env) {
  const configs = new Set(configCandidates(root, env).map((f) => path.resolve(f)))
  const entries = []
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, d.name)
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) {
        if (CODE_EXCLUDED_DIRS.has(d.name) || d.name.startsWith('.tmp')) continue
        walk(abs, r)
      } else if (d.isFile()) {
        if (CODE_EXCLUDED_FILE(d.name) || configs.has(path.resolve(abs))) continue
        const st = fs.statSync(abs)
        entries.push({ path: r, data: fs.readFileSync(abs), mode: st.mode & 0o777 || 0o644, mtimeMs: st.mtimeMs })
      }
    }
  }
  walk(root, '')
  return { buf: zlib.gzipSync(packTar(entries)), files: entries.length }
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
    for step in (["npm", "run", "vendor:stack"], ["npm", "ci", "--include=dev", "--no-audit", "--no-fund"], ["npm", "run", "build"]):
        run(step, cwd=APP, env=env)
    T["buildSec"] = round(time.time() - t, 1)
    done(True)
except BaseException as e:
    done(False, code="bootstrap-failed", error=f"{type(e).__name__}: {e}"[-1500:])
`
}

// ---------------------------------------------------------------- command

export async function cmdColabRemote(ctx, { positionals, flags }) {
  const [sub, extra] = positionals
  const all = [...REMOTE_SUBS, 'sync']
  if (!sub || !all.includes(sub)) throw new UsageError(sub ? 'cli.unknownSub' : 'colab.subRequired', { command: 'colab remote', sub, list: REMOTE_SUBS.join(', ') })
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

async function remoteStart(ctx, o) {
  const { t } = ctx
  const F = files(o)
  const T0 = performance.now()
  const timings = {}
  const lap = (k, s) => { timings[k] = Math.round((performance.now() - s) / 100) / 10 }
  fs.mkdirSync(o.remoteDir, { recursive: true })
  const prev = readJson(F.remote)
  if (prev?.status === 'running' && (pidAlive(prev.syncPid) || prev.session)) {
    const r0 = new Remote(ctx, prev.session)
    const s = await r0.sessions()
    if (s.ok && s.list.some((x) => x.name === prev.session)) { ctx.err(t('colabRemote.alreadyRunning', { session: prev.session, dir: o.stateDir })); return 1 }
  }
  const remote = new Remote(ctx, o.session)

  // 1. Colab CLI installed and signed in; our session name free (other sessions are only listed, never touched).
  const s = await remote.sessions()
  if (!s.ok) { cliError(ctx, s.r, 'colab sessions'); return 1 }
  if (s.list.some((x) => x.name === o.session)) { ctx.err(t('colabRemote.sessionExists', { session: o.session })); return 1 }
  if (s.list.length) ctx.out(t('colabRemote.otherSessions', { count: s.list.length }))

  // 2. Local state, settings and keys before a machine is opened (nothing is paid for a start that cannot work).
  const snap = newestValid(o.stateDir)
  if (snap) ctx.out(t('colabRemote.localSnapshot', { seq: snap.cand.seq, savedAt: snap.savedAt ?? '-', files: snap.entries.length }))
  else ctx.out(t('colabRemote.noLocalSnapshot', { dir: o.stateDir }))
  const cfg = configFor(ctx, snap)
  let configUpload = null
  if (!snap) {
    if (o.answers) { if (!fs.existsSync(o.answers)) { ctx.err(t('colabRemote.answersMissing', { file: o.answers })); return 2 } }
    else if (fs.existsSync(ctx.configFile) && relInside(ctx.root, ctx.configFile)) configUpload = relInside(ctx.root, ctx.configFile)
    else { ctx.err(t('colabRemote.noSettings', { dir: o.stateDir })); return 2 }
  }
  const installEnv = loadInstallEnv(ctx.root, ctx.env)
  const names = neededSecretNames(cfg ?? (o.answers ? readJson(o.answers) : null))
  const missing = names.filter((n) => !installEnv[n])
  if (missing.length) { ctx.err(t('colabRemote.secretMissing', { names: missing.join(', ') })); return 2 }

  // 3. The machine.
  let s0 = performance.now()
  ctx.out(t('colabRemote.opening', { session: o.session, shape: o.highMem ? 'high-mem CPU' : 'standard CPU' }))
  const nr = await remote.cli(['new', '-s', o.session, ...(o.highMem ? ['--high-mem'] : [])], { timeoutMs: 600_000 })
  if (nr.code !== 0) { cliError(ctx, nr, 'colab new'); return 1 }
  lap('machineSec', s0)
  const info = { status: 'starting', session: o.session, highMem: o.highMem, startedAt: new Date(nowMs(ctx)).toISOString(), intervalMs: o.intervalMs, keep: o.keep, source: o.source }
  writeJson(F.remote, info)
  let ok = false
  try {
    // 4. Code and build.
    s0 = performance.now()
    if (o.source === 'package') {
      const pk = packInstall(ctx.root, ctx.env)
      const tf = tmpFile(ctx, 'code.tgz', pk.buf, 0o644)
      ctx.out(t('colabRemote.uploadingCode', { files: pk.files, bytes: pk.buf.length }))
      info.codeBytes = pk.buf.length
      // The bootstrap creates the work folder; the code archive goes there first (the CLI creates missing folders? not
      // assumed: an exec makes the folder before the upload).
      const mk = await remote.exec(`import os\nos.makedirs(${JSON.stringify(VM.work)}, exist_ok=True)\nprint("ok")\n`, { timeoutSec: 60 })
      if (mk.code !== 0) {
        const again = await remote.exec(`import os\nos.makedirs(${JSON.stringify(VM.work)}, exist_ok=True)\nprint("ok")\n`, { timeoutSec: 60 })
        if (again.code !== 0) { cliError(ctx, again, 'colab exec'); tf.cleanup(); return 1 }
      }
      const up = await remote.upload(tf.file, `${VM.work}/code.tgz`)
      tf.cleanup()
      if (up.code !== 0) { cliError(ctx, up, 'colab upload'); return 1 }
    }
    lap('uploadSec', s0)
    s0 = performance.now()
    ctx.out(t('colabRemote.building'))
    const bres = await remote.agent([], { script: bootstrapScript({ source: o.source, repo: o.repo, ref: o.ref }), timeoutSec: 300 })
    if (!bres?.ok) { ctx.err(t('colabRemote.buildFailed', { error: bres?.error ?? '-' })); return 1 }
    lap('buildSec', s0)
    Object.assign(timings, { vmNodeSec: bres.timings?.nodeSec, vmCodeSec: bres.timings?.codeSec, vmBuildSec: bres.timings?.buildSec })

    // 5. State: the newest valid local snapshot goes to the VM's state folder; the VM's `colab run` restores it.
    s0 = performance.now()
    if (snap) {
      const up = await remote.upload(path.join(o.stateDir, 'snapshots', snap.cand.file), `${VM.state}/snapshots/${snap.cand.file}`)
      if (up.code !== 0) { cliError(ctx, up, 'colab upload'); return 1 }
    } else if (configUpload) {
      const up = await remote.upload(ctx.configFile, `${VM.app}/${configUpload}`)
      if (up.code !== 0) { cliError(ctx, up, 'colab upload'); return 1 }
    }
    const init = await remote.agent(['init', '--state-dir', VM.state, '--work', VM.work])
    if (!init.ok) { ctx.err(t('colabRemote.agentFailed', { step: 'init', error: init.error ?? '-' })); return 1 }
    if (o.answers) {
      const up = await remote.upload(o.answers, `${VM.work}/answers.json`)
      if (up.code !== 0) { cliError(ctx, up, 'colab upload'); return 1 }
    }
    lap('stateSec', s0)

    // 6. Keys: a file with NAME=value lines, uploaded to RAM (/dev/shm) and deleted by the VM as soon as it read it.
    s0 = performance.now()
    const startArgs = ['start-bot', '--state-dir', VM.state, '--work', VM.work, '--max-hours', String(o.maxHours)]
    if (o.answers) startArgs.push('--answers', `${VM.work}/answers.json`)
    if (o.real) startArgs.push('--real')
    if (names.length) {
      const body = names.map((n) => `${n}=${String(installEnv[n]).replace(/[\r\n]/g, '')}`).join('\n') + '\n'
      const tf = tmpFile(ctx, 'mcmate-secrets.env', body, 0o600)
      let up
      try { up = await remote.upload(tf.file, VM.secrets) } finally { tf.cleanup() }
      if (up.code !== 0) { cliError(ctx, up, 'colab upload'); return 1 }
      startArgs.push('--secrets', VM.secrets)
    }
    // Test hook (Görev 32 live run, not documented): a Python file run on the machine right before the bot starts,
    // e.g. to start a local test server there.
    const pre = ctx.env.MCMATE_COLAB_REMOTE_PRESTART
    if (pre) {
      const pr = await remote.exec(fs.readFileSync(pre, 'utf8'), { timeoutSec: 900, name: 'mcmate-prestart.py' })
      ctx.out(shortText(pr))
      if (pr.code !== 0 || !/PRESTART_OK/.test(pr.stdout)) { ctx.err(t('colabRemote.agentFailed', { step: 'prestart', error: shortText(pr) })); return 1 }
    }
    const tz = installEnv.MCMATE_TIMEZONE
    let sres = await remote.agent(startArgs, { script: agentScript(startArgs).replace('import json, subprocess', `import json, os, subprocess\n${tz ? `os.environ["MCMATE_TIMEZONE"] = ${JSON.stringify(tz)}` : ''}`) })
    // A repeated call after a lost connection finds the bot already started by the first one.
    if (!sres?.ok && sres?.code === 'already-running' && sres.retried) sres = { ok: true, pid: sres.pid, secretNames: names }
    if (!sres?.ok) { ctx.err(t('colabRemote.agentFailed', { step: 'start-bot', error: sres?.error ?? '-' })); return 1 }
    ctx.out(t('colabRemote.botStarted', { pid: sres.pid, keys: (sres.secretNames ?? []).join(', ') || '-' }))
    lap('botStartSec', s0)
    timings.totalSec = Math.round((performance.now() - T0) / 100) / 10
    Object.assign(info, { status: 'running', timings, botPid: sres.pid, ackedSeq: init.ackedSeq ?? null })
    writeJson(F.remote, info)
    ok = true
  } finally {
    if (!ok) {
      // A start that failed half way does not leave a paid machine behind.
      ctx.err(t('colabRemote.closingAfterFailure', { session: o.session }))
      await remote.cli(['stop', '-s', o.session], { timeoutMs: 180_000 })
      writeJson(F.remote, { ...info, status: 'stopped', stoppedAt: new Date(nowMs(ctx)).toISOString(), failed: true })
    }
  }
  ctx.out(t('colabRemote.started', { session: o.session, sec: timings.totalSec, interval: Math.round(o.intervalMs / 1000) }))
  if (o.json) ctx.out(JSON.stringify({ ok: true, session: o.session, timings }, null, 2))

  // 7. Sync loop.
  if (o.foreground) return remoteSyncLoop(ctx, o, { foreground: true })
  const logFd = fs.openSync(F.log, 'a')
  const child = ctx.spawn(process.execPath, [path.join(ctx.root, 'tools', 'cli.mjs'), 'colab', 'remote', 'sync', '--state-dir', o.stateDir], { cwd: ctx.root, env: childEnv('helper', ctx.env, { platform: ctx.platform }), stdio: ['ignore', logFd, logFd], detached: true, windowsHide: true })
  child.unref?.()
  fs.closeSync(logFd)
  writeJson(F.remote, { ...readJson(F.remote), syncPid: child.pid })
  ctx.out(t('colabRemote.syncStarted', { pid: child.pid, log: F.log }))
  return 0
}

// ---------------------------------------------------------------- sync

/** One transfer: delta on the VM → download → merge into a full local snapshot → ack. Returns a metrics record. */
export async function syncOnce(ctx, o, remote, scope, { reason = 'periodic', keep = DEFAULT_KEEP } = {}) {
  const T0 = performance.now()
  const rec = { at: new Date(nowMs(ctx)).toISOString(), scope, reason }
  const d = await remote.agent(['delta', '--scope', scope, '--work', VM.work], { timeoutSec: 300 })
  rec.vmMs = Math.round(performance.now() - T0)
  if (!d.ok) return { ...rec, ok: false, code: d.code, error: d.error }
  Object.assign(rec, { vmBuildMs: d.ms, sqliteMs: d.sqliteMs, healthMs: d.healthMs })
  if (d.busy) return { ...rec, ok: true, skipped: d.waiting === 'restore' ? 'restore-pending' : 'busy' }
  if (d.skipped) return { ...rec, ok: true, skipped: 'no-change', totalMs: Math.round(performance.now() - T0) }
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
  if (!m.ok) {
    if (m.code === 'base-missing' || m.code === 'base-mismatch') await remote.agent(['reset', '--work', VM.work])
    return { ...rec, ok: false, code: m.code, error: m.error }
  }
  rec.seq = m.seq
  rec.snapshotBytes = m.bytes
  const a = await remote.agent(['ack', '--id', m.id, '--work', VM.work])
  if (!a.ok) rec.ackError = a.error ?? a.code
  rec.totalMs = Math.round(performance.now() - T0)
  return { ...rec, ok: true }
}

async function stopSequence(ctx, o, remote, { keep, log }) {
  const res = { session: remote.session }
  const sb = await remote.agent(['stop-bot', '--wait-sec', String(DEFAULTS.stopWaitSec), '--work', VM.work], { timeoutSec: DEFAULTS.stopWaitSec + 60 })
  res.bot = sb
  log(`stop-bot: ${JSON.stringify(sb)}`)
  for (let i = 0; i < 3; i++) {
    const r = await syncOnce(ctx, o, remote, 'all', { reason: 'shutdown', keep })
    res.lastSync = r
    log(`final sync: ${JSON.stringify(r)}`)
    if (r.ok) break
  }
  const w = await remote.exec(`import os, shutil\nfor p in (${JSON.stringify(VM.secrets)}, ${JSON.stringify(VM.app + '/.env')}):\n    try: os.remove(p)\n    except FileNotFoundError: pass\nfor d in (${JSON.stringify(VM.app + '/data/ms-cache')}, ${JSON.stringify(VM.app + '/secrets')}):\n    shutil.rmtree(d, ignore_errors=True)\nprint("wiped")\n`, { timeoutSec: 60 })
  res.wiped = w.code === 0 && /wiped/.test(w.stdout)
  const st = await remote.cli(['stop', '-s', remote.session], { timeoutMs: 300_000 })
  res.stopCode = st.code
  let gone = false
  for (let i = 0; i < 3 && !gone; i++) {
    const s = await remote.sessions()
    gone = s.ok && !s.list.some((x) => x.name === remote.session)
    if (!gone) { await (ctx.sleep ?? sleep)(5000); if (i === 1) await remote.cli(['stop', '-s', remote.session], { timeoutMs: 300_000 }) }
  }
  res.machineGone = gone
  return res
}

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
  const remote = new Remote(ctx, info.session)
  const keep = info.keep ?? DEFAULT_KEEP
  const log = (m) => ctx.out(`[${new Date(nowMs(ctx)).toISOString()}] ${m}`)
  const counts = { syncs: 0, important: 0, skippedNoChange: 0, skippedOverlap: 0, failures: 0, consecutiveFailures: 0 }
  let intervalMs = info.intervalMs ?? DEFAULTS.intervalMs
  let nextDue = nowMs(ctx) + intervalMs
  let last = null
  let bot = null
  let stopReq = null
  const status = (phase, extra = {}) => writeJson(F.status, { pid: process.pid, session: info.session, phase, intervalMs, nextDue: new Date(nextDue).toISOString(), counts, last, bot, updatedAt: new Date(nowMs(ctx)).toISOString(), ...extra })
  const record = (r) => {
    last = r
    fs.appendFileSync(F.metrics, `${JSON.stringify(r)}\n`)
    if (!r.ok) { counts.failures++; counts.consecutiveFailures++ } else counts.consecutiveFailures = 0
    if (r.ok && r.skipped === 'no-change') counts.skippedNoChange++
    else if (r.ok && !r.skipped) { counts.syncs++; if (r.scope === 'important') counts.important++ }
    log(`${r.scope} ${r.reason}: ${r.ok ? (r.skipped ? `skipped (${r.skipped})` : `snapshot ${r.seq}, ${r.bytes} bytes, ${r.changed} changed, ${r.totalMs} ms`) : `FAILED ${r.code}: ${r.error}`}`)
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
  const onSignal = () => { stopReq = stopReq ?? { id: 'signal' } }
  if (foreground) { process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal) }
  writeJson(F.remote, { ...info, syncPid: process.pid })
  log(`sync loop for session ${info.session}, every ${Math.round(intervalMs / 1000)} s`)
  try {
    // First transfer at once: the device copy matches the VM from the start (a full one on a first run).
    await sync('all', 'initial')
    for (;;) {
      status('waiting')
      const ctl = readJson(F.control)
      if (ctl) {
        fs.rmSync(F.control, { force: true })
        if (ctl.op === 'stop') stopReq = ctl
        else if (ctl.op === 'interval') { try { intervalMs = parseInterval(ctl.value); nextDue = nowMs(ctx) + intervalMs; log(`interval now ${Math.round(intervalMs / 1000)} s`) } catch { log(`bad interval ${ctl.value}`) } }
        else if (ctl.op === 'save') { const r = await sync('all', 'manual'); status('waiting', { handled: { id: ctl.id, result: r } }) }
      }
      if (stopReq) break
      const remaining = nextDue - nowMs(ctx)
      if (remaining <= 0) { await sync('all', 'periodic'); continue }
      const w = await remote.agent(['wait', '--max-sec', String(Math.min(DEFAULTS.waitSliceSec, Math.ceil(remaining / 1000))), '--work', VM.work], { timeoutSec: DEFAULTS.waitSliceSec + 20, retries: 0 })
      if (!w.ok) {
        counts.failures++
        counts.consecutiveFailures++
        log(`wait failed: ${w.code} ${w.error}`)
        const s = await remote.sessions()
        if (s.ok && !s.list.some((x) => x.name === info.session)) {
          log('the machine is gone; the newest valid local snapshot is kept')
          writeJson(F.remote, { ...readJson(F.remote), status: 'lost', lostAt: new Date(nowMs(ctx)).toISOString() })
          status('lost')
          return 1
        }
        await (ctx.sleep ?? sleep)(10_000)
        continue
      }
      bot = w.bot ?? bot
      if (w.changed) await sync('important', 'important')
    }
    status('stopping')
    log('stopping: bot, last transfer, machine')
    const res = await stopSequence(ctx, o, remote, { keep, log })
    writeJson(F.remote, { ...readJson(F.remote), status: res.machineGone ? 'stopped' : 'stop-unconfirmed', stoppedAt: new Date(nowMs(ctx)).toISOString(), stop: res })
    status(res.machineGone ? 'stopped' : 'stop-unconfirmed', { handled: stopReq?.id ? { id: stopReq.id, result: res } : undefined })
    log(`stopped: ${JSON.stringify(res)}`)
    return res.machineGone && res.lastSync?.ok ? 0 : 1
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
    const s = await new Remote(ctx, info.session).sessions()
    machine = s.ok ? s.list.some((x) => x.name === info.session) : null
  }
  const out = { session: info?.session ?? null, status: info?.status ?? 'never-started', machine, syncLoop: Boolean(st && pidAlive(st.pid) && info?.status === 'running'), bot: st?.bot ?? null, counts: st?.counts ?? null, last: st?.last ?? null, newestLocal: snap ? { seq: snap.cand.seq, savedAt: snap.savedAt } : null, timings: info?.timings ?? null }
  if (o.json) { ctx.out(JSON.stringify(out, null, 2)); return 0 }
  ctx.out(t('colabRemote.status.session', { session: out.session ?? '-', status: out.status, machine: machine === null ? '?' : machine ? 'open' : 'closed' }))
  ctx.out(t('colabRemote.status.bot', { running: out.bot?.running ? 'yes' : out.bot ? 'no' : '?', loop: out.syncLoop ? 'yes' : 'no' }))
  ctx.out(t('colabRemote.status.last', { seq: out.newestLocal?.seq ?? '-', savedAt: out.newestLocal?.savedAt ?? '-' }))
  if (out.counts) ctx.out(t('colabRemote.status.counts', out.counts))
  return 0
}

async function viaLoop(ctx, o, op, waitMs) {
  const F = files(o)
  const st = readJson(F.status)
  const info = readJson(F.remote)
  if (!(st && pidAlive(st.pid) && info?.status === 'running')) return null
  const id = crypto.randomUUID()
  writeJson(F.control, { op, id })
  const end = nowMs(ctx) + waitMs
  while (nowMs(ctx) < end) {
    await (ctx.sleep ?? sleep)(1000)
    const s = readJson(F.status)
    if (s?.handled?.id === id) return { handled: s.handled.result }
    if (op === 'stop' && !pidAlive(st.pid)) return { handled: readJson(F.remote)?.stop ?? null }
  }
  return { timeout: true }
}

async function remoteSave(ctx, o) {
  const { t } = ctx
  const info = readJson(files(o).remote)
  if (!info?.session || info.status !== 'running') { ctx.err(t('colabRemote.notRunning', { dir: o.stateDir })); return 1 }
  let r = await viaLoop(ctx, o, 'save', 15 * 60_000)
  if (r?.timeout) { ctx.err(t('colabRemote.loopTimeout')); return 1 }
  r = r ? r.handled : await syncOnce(ctx, o, new Remote(ctx, info.session), 'all', { reason: 'manual', keep: info.keep ?? DEFAULT_KEEP })
  if (o.json) ctx.out(JSON.stringify(r, null, 2))
  else if (r?.ok) ctx.out(r.skipped ? t('colabRemote.saveNoChange') : t('colabRemote.saved', { seq: r.seq, bytes: r.bytes, changed: r.changed }))
  else ctx.err(t('colabRemote.saveFailed', { code: r?.code ?? '-', error: r?.error ?? '-' }))
  return r?.ok ? 0 : 1
}

async function remoteStop(ctx, o) {
  const { t } = ctx
  const F = files(o)
  const info = readJson(F.remote)
  if (!info?.session || !['running', 'starting', 'lost', 'stop-unconfirmed'].includes(info.status)) { ctx.err(t('colabRemote.notRunning', { dir: o.stateDir })); return 1 }
  let res = await viaLoop(ctx, o, 'stop', 20 * 60_000)
  if (res?.timeout) { ctx.err(t('colabRemote.loopTimeout')); return 1 }
  if (res) res = res.handled
  else {
    res = await stopSequence(ctx, o, new Remote(ctx, info.session), { keep: info.keep ?? DEFAULT_KEEP, log: (m) => ctx.out(m) })
    writeJson(F.remote, { ...info, status: res.machineGone ? 'stopped' : 'stop-unconfirmed', stoppedAt: new Date(nowMs(ctx)).toISOString(), stop: res })
  }
  if (o.json) ctx.out(JSON.stringify(res, null, 2))
  const ok = Boolean(res?.machineGone)
  if (ok) ctx.out(t('colabRemote.stopped', { session: info.session, seq: res.lastSync?.seq ?? '-' }))
  else ctx.err(t('colabRemote.stopUnconfirmed', { session: info.session }))
  if (res && res.lastSync && !res.lastSync.ok) ctx.err(t('colabRemote.finalSyncFailed', { error: res.lastSync.error ?? '-' }))
  return ok && res.lastSync?.ok !== false ? 0 : 1
}
