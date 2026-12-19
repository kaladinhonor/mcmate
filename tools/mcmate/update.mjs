// `mcmate update` (Görev 30, contract §4): find how this copy was installed and update it, or say how.
//   npm-global  npm i -g mcmate@latest           (asks first; --yes runs it; no terminal and no --yes: print only)
//   npm-local   npm i mcmate@latest              (suggestion only: the project owns its dependencies)
//   npx         npx mcmate@latest                (suggestion only)
//   git         git pull --ff-only + npm run bootstrap in the checkout (refused when `git status --porcelain` is
//               not empty; confirmation rules as for npm-global)
//   source      where to download the newest release
// A running bot (the process records `mcmate status` and `mcmate stop` use) is never updated under it: the command
// says "mcmate stop first" and exits 1. The explicit request ignores the update-notice switches; the timeout stays short.
// Windows: npm is a .cmd shim, so it runs through cmd.exe with every value quoted by the shared helper (no other
// shell use). Every process call goes through ctx.spawnSync (injectable).
import fs from 'node:fs'
import path from 'node:path'
import { CODE_ROOT, GITHUB_REPO, NPM_PACKAGE, installKind, packageVersion } from '../install-kind.mjs'
import { shellStep } from '../platform.mjs'
import { childEnv } from '../child-env.mjs'
import { gatherStatus } from './status.mjs'
import { GITHUB_RELEASES_URL, checkForUpdate, updateSource } from './update-check.mjs'

const YES = /^(y|yes|e|evet)$/i

/** A process step for `platform`: npm/npx through cmd.exe on Windows (quoted), everything else without a shell. */
export function updateStep(program, args, platform = process.platform) {
  const win = platform === 'win32'
  const shim = win && (program === 'npm' || program === 'npx')
  const step = shellStep(shim ? `${program}.cmd` : program, args, { shell: shim })
  return { ...step, display: [program, ...args].join(' ') }
}

/**
 * spawnSync arguments of a step: a shell step is one line (every value already quoted by shellStep; Node warns about
 * an args array together with `shell`), any other step keeps its argument list and runs without a shell.
 */
export function spawnArgs(step) {
  return step.shell ? [[step.command, ...step.args].join(' '), [], { shell: true }] : [step.command, step.args, {}]
}

const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix)

/** true when `child` is `parent` or inside it (case-insensitive on Windows). */
export function isInside(child, parent, platform = process.platform) {
  const p = pathFor(platform)
  const norm = (s) => (platform === 'win32' ? String(s).toLowerCase() : String(s))
  const rel = p.relative(norm(p.resolve(parent)), norm(p.resolve(child)))
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel))
}

/**
 * Install kind for the update: installKind() with 'npm' split by `npm root -g` into 'npm-global' (the code folder
 * is inside the global node_modules) and 'npm-local'. A failing `npm root -g` gives 'npm-local' (suggestion only).
 */
export function updateKind({ codeRoot = CODE_ROOT, base, platform = process.platform, spawnSyncImpl, env, realpath = (p) => fs.realpathSync.native(p) } = {}) {
  const kind = base ?? installKind({ codeRoot })
  if (kind !== 'npm') return kind
  const real = (p) => { try { return realpath(p) } catch { return p } }
  try {
    const s = updateStep('npm', ['root', '-g'], platform)
    const [file, args, shell] = spawnArgs(s)
    const r = spawnSyncImpl(file, args, { encoding: 'utf8', timeout: 20_000, windowsHide: true, ...shell, ...(env ? { env } : {}) })
    const dir = String(r?.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop()
    if (!r?.error && r?.status === 0 && dir && isInside(real(codeRoot), real(dir), platform)) return 'npm-global'
  } catch {}
  return 'npm-local'
}

/** Commands for a kind: { mode: 'run' | 'suggest', steps: [{ command, args, shell?, display }] }. */
export function updatePlan(kind, platform = process.platform) {
  const s = (program, args) => updateStep(program, args, platform)
  switch (kind) {
    case 'npm-global': return { mode: 'run', steps: [s('npm', ['i', '-g', `${NPM_PACKAGE}@latest`])] }
    case 'npm-local': return { mode: 'suggest', steps: [s('npm', ['i', `${NPM_PACKAGE}@latest`])] }
    case 'npx': return { mode: 'suggest', steps: [s('npx', [`${NPM_PACKAGE}@latest`])] }
    case 'git': return { mode: 'run', steps: [s('git', ['pull', '--ff-only']), s('npm', ['run', 'bootstrap'])] }
    default: return { mode: 'suggest', steps: [] }
  }
}

/** Running mcmate processes by the same records and identity check as `mcmate status` (names), [] when none. */
export async function runningProcesses(ctx) {
  try {
    const s = await gatherStatus({ root: ctx.root, configFile: ctx.configFile, procs: ctx.procs, fetchImpl: ctx.fetch })
    return s.processes.filter((p) => p.running).map((p) => `${p.name} (pid ${p.pid})`)
  } catch {
    return []
  }
}

/** `git status --porcelain` in the checkout: { clean: true } | { clean: false, files } | { error }. */
export function gitClean(ctx, codeRoot) {
  try {
    const r = ctx.spawnSync('git', ['status', '--porcelain'], { cwd: codeRoot, encoding: 'utf8', timeout: 30_000, windowsHide: true, env: helperEnv(ctx) })
    if (r?.error || r?.status !== 0) return { error: String(r?.error?.code ?? r?.error?.message ?? `exit code ${r?.status}`).slice(0, 120) }
    const files = String(r.stdout ?? '').split(/\r?\n/).filter((l) => l.trim())
    return files.length ? { clean: false, files } : { clean: true }
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 120) }
  }
}

const helperEnv = (ctx) => childEnv('helper', ctx.env, { platform: ctx.platform })

/** The options update-check.mjs needs, from the CLI context (ctx.update overrides version, kind, codeRoot, hostEnv, fetch, timeoutMs). */
export function updateContext(ctx) {
  const o = ctx.update ?? {}
  const codeRoot = o.codeRoot ?? CODE_ROOT
  return {
    codeRoot,
    version: Object.prototype.hasOwnProperty.call(o, 'version') ? o.version : packageVersion(codeRoot),
    baseKind: o.kind ?? installKind({ codeRoot }),
    hostEnv: o.hostEnv ?? process.env,
    fetchImpl: o.fetch ?? ctx.fetch,
    timeoutMs: o.timeoutMs,
  }
}

export async function cmdUpdate(ctx, { flags }) {
  const { t } = ctx
  const json = Boolean(flags['--json'])
  const u = updateContext(ctx)
  const report = (obj, code) => {
    if (json) ctx.out(JSON.stringify({ ...obj, exitCode: code }, null, 2))
    return code
  }
  const say = (key, vars) => { if (!json) ctx.out(t(key, vars)) }
  const warn = (key, vars) => { if (!json) ctx.err(t(key, vars)) }

  // Private layout: no open-source version to compare with.
  if (!u.version) {
    say('update.private')
    return report({ kind: u.baseKind, current: null, latest: null, source: null, available: false, action: 'none', reason: 'private', commands: [] }, 0)
  }
  const kind = updateKind({ codeRoot: u.codeRoot, base: u.baseKind, platform: ctx.platform, spawnSyncImpl: ctx.spawnSync, env: helperEnv(ctx) })
  const plan = updatePlan(kind, ctx.platform)
  const commands = plan.steps.map((s) => s.display)
  const base = { kind, current: u.version, source: updateSource(kind) }

  const r = await checkForUpdate({ root: ctx.root, kind, version: u.version, fetchImpl: u.fetchImpl, now: ctx.now, force: true, timeoutMs: u.timeoutMs })
  if (!r.latest) {
    warn('update.checkFailed', { source: r.source })
    return report({ ...base, latest: null, available: false, action: 'unknown', reason: 'check-failed', commands }, 1)
  }
  const result = { ...base, latest: r.latest, available: r.available }
  if (!r.available) {
    say('update.upToDate', { current: u.version, latest: r.latest })
    return report({ ...result, action: 'none', commands: [] }, 0)
  }
  say('update.available', { current: u.version, latest: r.latest, kind })

  const running = await runningProcesses(ctx)
  if (running.length) {
    warn('update.running', { names: running.join(', ') })
    return report({ ...result, action: 'refused', reason: 'running', running, commands }, 1)
  }

  if (plan.mode === 'suggest') {
    if (kind === 'npm-local') say('update.suggestLocal', { command: commands[0] })
    else if (kind === 'npx') say('update.suggestNpx', { command: commands[0] })
    else say('update.suggestSource', { url: GITHUB_RELEASES_URL, repo: `https://github.com/${GITHUB_REPO}` })
    return report({ ...result, action: 'suggest', commands, ...(kind === 'source' ? { url: GITHUB_RELEASES_URL } : {}) }, 0)
  }

  if (kind === 'git') {
    const g = gitClean(ctx, u.codeRoot)
    if (g.error) {
      warn('update.gitFailed', { dir: u.codeRoot, reason: g.error })
      return report({ ...result, action: 'refused', reason: 'git-failed', commands }, 1)
    }
    if (!g.clean) {
      warn('update.dirty', { dir: u.codeRoot, count: g.files.length, files: g.files.slice(0, 10).join('; ') })
      return report({ ...result, action: 'refused', reason: 'dirty', commands }, 1)
    }
  }

  // git runs in the checkout. npm -g runs from the home folder: on Windows a process whose working folder is the
  // package folder keeps it busy, and npm has to replace exactly that folder.
  const runDir = kind === 'git' ? u.codeRoot : ctx.home
  if (kind === 'git') say('update.commandsIn', { dir: runDir })
  else say('update.commands')
  for (const c of commands) say('update.commandLine', { command: c })
  if (kind === 'npm-global') say('update.voiceNote')

  if (!flags['--yes']) {
    if (!ctx.interactive || json) {
      say('update.printOnly')
      return report({ ...result, action: 'print', commands }, 0)
    }
    const { createPrompter } = await import('./setup.mjs')
    const p = ctx.prompter ?? createPrompter({ input: ctx.stdin, output: ctx.stdoutStream })
    let answer = ''
    try { answer = await p.ask(`${t('update.confirm')} (${t('setup.yesNo')})`, t('setup.no')) } finally { if (!ctx.prompter) p.close?.() }
    if (!(YES.test(String(answer).trim()) || String(answer).trim().toLowerCase() === t('setup.yes').toLowerCase())) {
      say('update.declined')
      return report({ ...result, action: 'declined', commands }, 0)
    }
  }

  // Run: with --json the commands' own output goes to stderr, so stdout stays one JSON document.
  const env = helperEnv(ctx)
  for (const s of plan.steps) {
    say('update.runningStep', { command: s.display })
    let res
    try {
      const [file, args, shell] = spawnArgs(s)
      res = ctx.spawnSync(file, args, { cwd: runDir, env, windowsHide: true, stdio: json ? ['ignore', 2, 2] : 'inherit', ...shell })
    } catch (e) {
      res = { status: null, error: e }
    }
    const code = res?.status ?? 1
    if (res?.error || code !== 0) {
      warn('update.stepFailed', { command: s.display, code: res?.error ? String(res.error.code ?? res.error.message ?? 'error') : code })
      return report({ ...result, action: 'failed', failed: s.display, commands }, 1)
    }
  }
  say('update.done')
  return report({ ...result, action: 'updated', commands }, 0)
}
