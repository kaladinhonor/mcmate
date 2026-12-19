#!/usr/bin/env node
// Smoke test of a packed mcmate tarball, installed the way users install it. No dependencies.
//
//   node scripts/package-smoke.mjs <mcmate-x.y.z.tgz> [--work DIR] [--keep] [--json] [--annotate]
//
// Installs the tarball into a temporary global prefix (`npm i -g --prefix <tmp> <tgz>`) and runs, each as its own
// step (a failed step does not stop the others):
//   install, bundle-intact (npm kept the bundled tree as packed), help (`mcmate --help`),
//   setup (`mcmate setup --answers <file> --skip-knowledge`: offline server on a closed loopback port, local model
//   preset, no keys), config-location (config.json is in the user data folder, not in the package folder),
//   doctor (`mcmate doctor --json` is parsed; the node, config and update rows are checked, not the exit code),
//   start-dry-run (`mcmate start --dry-run` names the packaged supervisor), update (`mcmate update --json`,
//   non-interactive: passes with or without network), load-test (minecraft-data / minecraft-protocol / mineflayer
//   26.3 from the installed package, patched files by sha256), package-unchanged (no command wrote into the package
//   folder: file list + sha256 before and after), uninstall (`npm rm -g`; bin and package folder are gone).
// The commands get a temporary HOME / USERPROFILE / APPDATA / XDG_DATA_HOME and no MCMATE_ROOT, so the default data
// root rule of a packaged install is what is tested and nothing is written into the real user folders.
// On GitHub Actions (or with --annotate) every failed step prints `::error title=...::` with its first lines.
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkPatchedFiles, readTar, runLoadTest, runNpm, toPosix } from './npm-pack.mjs'

const STEP_TIMEOUT_MS = 180000

export function parseArgs(argv) {
  const o = { tgz: null, work: null, keep: false, json: false, annotate: process.env.GITHUB_ACTIONS === 'true', help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--work') { o.work = argv[++i]; if (!o.work) throw new Error('--work needs a value') }
    else if (a === '--keep') o.keep = true
    else if (a === '--json') o.json = true
    else if (a === '--annotate') o.annotate = true
    else if (a === '-h' || a === '--help') o.help = true
    else if (a.startsWith('--')) throw new Error(`unknown argument: ${a}`)
    else if (!o.tgz) o.tgz = a
    else throw new Error(`unexpected argument: ${a}`)
  }
  return o
}

/** Where a packaged install keeps its data when MCMATE_ROOT is not set (same rule as tools/install-kind.mjs). */
export function expectedDataRoot({ platform = process.platform, env }) {
  if (platform === 'win32') return path.win32.join(env.APPDATA, 'mcmate')
  if (platform === 'darwin') return path.posix.join(env.HOME, 'Library', 'Application Support', 'mcmate')
  return path.posix.join(env.XDG_DATA_HOME, 'mcmate')
}

/** Global install layout of npm for `prefix`. */
export function globalLayout(prefix, platform = process.platform) {
  return platform === 'win32'
    ? { pkgDir: path.join(prefix, 'node_modules', 'mcmate'), bin: path.join(prefix, 'mcmate.cmd') }
    : { pkgDir: path.join(prefix, 'lib', 'node_modules', 'mcmate'), bin: path.join(prefix, 'bin', 'mcmate') }
}

/**
 * Environment of the mcmate commands: the parent environment without mcmate / npm lifecycle variables, user folders
 * moved into the work folder, npm's global prefix pointing at the test prefix (so `mcmate update` sees a global
 * install), node on PATH (the POSIX bin shim runs `env node`).
 */
export function childEnv(base, { work, prefix, execPath = process.execPath, platform = process.platform }) {
  const env = {}
  for (const [k, v] of Object.entries(base)) {
    if (/^(MCMATE_|MCAI_)/i.test(k) || /^npm_/i.test(k)) continue
    env[k] = v
  }
  const home = path.join(work, 'home')
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(work, 'appdata'),
    LOCALAPPDATA: path.join(work, 'localappdata'),
    XDG_DATA_HOME: path.join(work, 'xdg-data'),
    XDG_CONFIG_HOME: path.join(work, 'xdg-config'),
    XDG_CACHE_HOME: path.join(work, 'xdg-cache'),
    MCMATE_LANG: 'en',
    npm_config_prefix: prefix,
  })
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  env[pathKey] = [path.dirname(execPath), env[pathKey] ?? ''].filter(Boolean).join(path.delimiter)
  if (platform !== 'win32') env.PATH = env[pathKey]
  return env
}

/**
 * File list + sha256 of a folder: Map(rel -> sha256). Folders are entries too (`rel/` -> '(dir)'): creating a folder in
 * the package folder is a write as well (it fails in a root-owned global prefix).
 */
export function snapshot(dir) {
  const out = new Map()
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) { out.set(`${r}/`, '(dir)'); walk(r) }
      else if (e.isFile()) out.set(r, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex'))
      else out.set(r, `(${e.isSymbolicLink() ? 'link' : 'other'})`)
    }
  }
  walk('')
  return out
}

export function diffSnapshots(before, after) {
  const added = [], changed = [], removed = []
  for (const [k, v] of after) { if (!before.has(k)) added.push(k); else if (before.get(k) !== v) changed.push(k) }
  for (const k of before.keys()) if (!after.has(k)) removed.push(k)
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() }
}

const PKG_JSON = /^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)*node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/

/** Package folders (posix, relative) in a tar listing (paths without the leading package/). */
export function packagesInListing(paths) {
  return paths.filter((p) => PKG_JSON.test(p)).map((p) => p.slice(0, -'/package.json'.length)).sort()
}

/** Package folders under `dir`/node_modules, recursively (posix, relative to dir). */
export function installedPackages(dir) {
  const out = []
  const visit = (nmRel) => {
    const abs = path.join(dir, nmRel)
    if (!fs.existsSync(abs)) return
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      if (e.name.startsWith('.')) continue
      if (e.name.startsWith('@')) {
        for (const s of fs.readdirSync(path.join(abs, e.name), { withFileTypes: true })) {
          const rel = `${nmRel}/${e.name}/${s.name}`
          if (fs.existsSync(path.join(dir, rel, 'package.json'))) { out.push(rel); visit(`${rel}/node_modules`) }
        }
        continue
      }
      const rel = `${nmRel}/${e.name}`
      if (fs.existsSync(path.join(dir, rel, 'package.json'))) { out.push(rel); visit(`${rel}/node_modules`) }
    }
  }
  visit('node_modules')
  return out.sort()
}

/** Bundled tree check: every packed package is installed unchanged, and npm added nothing inside a bundled package. */
export function bundleProblems(packed, installed, samePackageJson) {
  const problems = []
  const inst = new Set(installed)
  for (const p of packed) {
    if (!inst.has(p)) problems.push(`bundled ${p} is missing after install`)
    else if (!samePackageJson(p)) problems.push(`bundled ${p}/package.json changed during install`)
  }
  const packedSet = new Set(packed)
  for (const p of installed) {
    if (packedSet.has(p)) continue
    const owner = packed.find((b) => p.startsWith(`${b}/node_modules/`))
    if (owner) problems.push(`npm installed ${p} inside the bundled ${owner}`)
  }
  return problems
}

const firstLines = (s, n = 12) => String(s ?? '').replace(/\r/g, '').split('\n').filter((l) => l.trim()).slice(0, n)

/**
 * The `update` step from the result of `mcmate update --json` ({ code, stdout, stderr }). It passes with or without
 * network: exit 0 with a JSON report, or exit 1 whose report says only the release check got no answer
 * (reason "check-failed": offline, firewalled runner). Any other exit or a missing report fails.
 */
export function updateStepResult(r) {
  const failed = (what) => ({ ok: false, detail: [what, `exit ${r.code}`, ...firstLines(r.stderr, 8), ...firstLines(r.stdout, 8)] })
  let j
  const at = r.stdout.indexOf('{')
  try { j = at < 0 ? null : JSON.parse(r.stdout.slice(at)) } catch (e) { return failed(`mcmate update --json printed no JSON (${e.message})`) }
  if (!j || typeof j !== 'object') return failed('mcmate update --json printed no JSON')
  if (r.code === 0) return { ok: true, detail: firstLines(r.stdout, 4) }
  if (r.code === 1 && j?.reason === 'check-failed') return { ok: true, detail: [`no answer from the release source (${j.source ?? '-'}): passes offline`, `kind ${j.kind ?? '-'}`] }
  return failed('mcmate update --json')
}
const escapeData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const escapeProp = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
const quoteWin = (a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)
const samePath = (a, b) => {
  const n = (p) => toPosix(path.resolve(p)).replace(/\/+$/, '')
  return process.platform === 'win32' || process.platform === 'darwin' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b)
}

function freeClosedPort() {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
    srv.on('error', () => resolve(25599))
  })
}

export async function runSmoke({ tgz, work, keep = false, log = () => {} }) {
  tgz = path.resolve(tgz)
  if (!fs.existsSync(tgz)) throw new Error(`tarball not found: ${tgz}`)
  work = path.resolve(work ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-smoke-')))
  fs.rmSync(work, { recursive: true, force: true })
  const prefix = path.join(work, 'prefix')
  for (const d of ['prefix', 'home', 'appdata', 'localappdata', 'xdg-data', 'xdg-config', 'xdg-cache', 'cwd']) fs.mkdirSync(path.join(work, d), { recursive: true })
  const { pkgDir, bin } = globalLayout(prefix)
  const env = childEnv(process.env, { work, prefix })
  const dataRoot = expectedDataRoot({ env })
  const steps = []
  const state = {}

  const step = async (name, fn, { needs = [] } = {}) => {
    const t0 = Date.now()
    const missing = needs.filter((n) => !steps.find((s) => s.name === n)?.ok)
    let r
    if (missing.length) r = { ok: false, skipped: true, detail: [`skipped: ${missing.join(', ')} failed`] }
    else {
      try { r = await fn() } catch (e) { r = { ok: false, detail: firstLines(e?.stack ?? e) } }
    }
    const s = { name, ok: Boolean(r.ok), ms: Date.now() - t0, ...(r.skipped ? { skipped: true } : {}), detail: r.detail ?? [] }
    steps.push(s)
    log(`${s.ok ? 'ok  ' : 'FAIL'} ${name} (${(s.ms / 1000).toFixed(1)}s)${s.ok ? '' : `\n${s.detail.map((l) => `     ${l}`).join('\n')}`}`)
    return s
  }

  const mcmate = (args) => {
    const r = process.platform === 'win32'
      ? spawnSync([bin, ...args].map(quoteWin).join(' '), { cwd: path.join(work, 'cwd'), env, encoding: 'utf8', shell: true, timeout: STEP_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
      : spawnSync(bin, args, { cwd: path.join(work, 'cwd'), env, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
    return { code: r.status, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? `\n${r.error.message}` : '') }
  }
  const fail = (what, r) => ({ ok: false, detail: [what, `exit ${r.code}`, ...firstLines(r.stderr, 8), ...firstLines(r.stdout, 8)] })

  await step('install', () => {
    const r = runNpm(['install', '-g', '--prefix', prefix, tgz, '--no-audit', '--no-fund'], { cwd: work })
    if (r.status !== 0) return { ok: false, detail: [`npm install -g exit ${r.status}`, ...firstLines(r.stderr, 15)] }
    if (!fs.existsSync(path.join(pkgDir, 'package.json')) || !fs.existsSync(bin)) return { ok: false, detail: [`package folder or bin missing: ${pkgDir}, ${bin}`] }
    return { ok: true, detail: firstLines(r.stderr, 5) }
  })

  await step('bundle-intact', () => {
    const { entries, buffer } = readTar(fs.readFileSync(tgz))
    const files = new Map(entries.filter((e) => e.type === '0' && e.path.startsWith('package/')).map((e) => [e.path.slice(8), e]))
    const packed = packagesInListing([...files.keys()])
    const installed = installedPackages(pkgDir)
    const same = (p) => {
      const e = files.get(`${p}/package.json`)
      return buffer.subarray(e.offset, e.offset + e.size).equals(fs.readFileSync(path.join(pkgDir, p, 'package.json')))
    }
    const problems = bundleProblems(packed, installed, same)
    state.installedPackages = installed.length
    return problems.length ? { ok: false, detail: problems.slice(0, 20) } : { ok: true, detail: [`${packed.length} bundled, ${installed.length} installed packages`] }
  }, { needs: ['install'] })

  if (fs.existsSync(pkgDir)) state.before = snapshot(pkgDir)

  await step('help', () => {
    const r = mcmate(['--help'])
    if (r.code !== 0 || !/mcmate/i.test(r.stdout)) return fail('mcmate --help', r)
    return { ok: true }
  }, { needs: ['install'] })

  await step('setup', async () => {
    const answers = {
      language: 'en',
      providers: [{ preset: 'ollama' }],
      roles: { player: { provider: 'ollama', model: 'qwen3:8b' }, advisor: { provider: 'ollama', model: 'qwen3:8b' } },
      server: { host: '127.0.0.1', port: await freeClosedPort(), auth: 'offline', username: 'SmokeBot' },
      owner: { minecraftName: 'SmokeOwner' },
    }
    const file = path.join(work, 'answers.json')
    fs.writeFileSync(file, JSON.stringify(answers, null, 2))
    const r = mcmate(['setup', '--answers', file, '--skip-knowledge'])
    return r.code === 0 ? { ok: true } : fail('mcmate setup --answers --skip-knowledge', r)
  }, { needs: ['install'] })

  await step('config-location', () => {
    const want = path.join(dataRoot, 'config.json')
    const problems = []
    if (!fs.existsSync(want)) problems.push(`config.json is not in the data root: ${want}`)
    if (fs.existsSync(path.join(pkgDir, 'config.json'))) problems.push(`config.json was written into the package folder: ${path.join(pkgDir, 'config.json')}`)
    return problems.length ? { ok: false, detail: problems } : { ok: true, detail: [want] }
  }, { needs: ['setup'] })

  await step('doctor', () => {
    const r = mcmate(['doctor', '--json'])
    const i = r.stdout.indexOf('{')
    let j
    try { j = JSON.parse(r.stdout.slice(i)) } catch (e) { return fail(`mcmate doctor --json printed no JSON (${e.message})`, r) }
    const checks = Array.isArray(j.checks) ? j.checks : []
    const problems = []
    if (!checks.length) problems.push('no checks in the report')
    const node = checks.find((c) => c.id === 'node')
    if (node?.level !== 'ok') problems.push(`node row: ${node ? `${node.level} ${node.message}` : 'missing'}`)
    const cfg = checks.find((c) => c.id === 'config')
    if (!cfg) problems.push('config row missing')
    else {
      if (cfg.level === 'fail') problems.push(`config row: ${cfg.message}`)
      if (cfg.file && !samePath(cfg.file, path.join(dataRoot, 'config.json'))) problems.push(`config row reads ${cfg.file}, expected ${path.join(dataRoot, 'config.json')}`)
    }
    if (!('update' in j) && !checks.some((c) => /^update/.test(String(c.id)))) problems.push('no update field or row in doctor --json')
    const failed = checks.filter((c) => c.level === 'fail').map((c) => `fail ${c.id}: ${c.message}`)
    return problems.length ? { ok: false, detail: [...problems, ...failed.slice(0, 6)] } : { ok: true, detail: [`${checks.length} checks, exit ${r.code}`, ...failed.slice(0, 6)] }
  }, { needs: ['setup'] })

  await step('start-dry-run', () => {
    const r = mcmate(['start', '--dry-run'])
    if (r.code !== 0) return fail('mcmate start --dry-run', r)
    const want = path.join('packages', 'supervisor', 'dist', 'index.js')
    const out = r.stdout.replace(/\\\\/g, '\\')
    const roots = [pkgDir, fs.realpathSync(pkgDir)]
    const hit = roots.some((d) => {
      const p = path.join(d, want)
      return out.includes(p) || out.toLowerCase().includes(p.toLowerCase()) || out.includes(toPosix(p))
    })
    return hit ? { ok: true } : { ok: false, detail: [`the dry run does not start ${path.join(pkgDir, want)}`, ...firstLines(r.stdout, 6)] }
  }, { needs: ['setup'] })

  await step('update', () => updateStepResult(mcmate(['update', '--json'])), { needs: ['install'] })

  await step('load-test', () => {
    const lt = runLoadTest(pkgDir, { env })
    const patched = checkPatchedFiles(pkgDir)
    const problems = [...(lt.ok ? [] : firstLines(lt.error, 12)), ...patched.problems]
    return problems.length ? { ok: false, detail: problems } : { ok: true, detail: [JSON.stringify(lt.result), `${patched.checked} patched files match`] }
  }, { needs: ['install'] })

  await step('package-unchanged', () => {
    if (!state.before) return { ok: false, detail: ['no snapshot after install'] }
    const d = diffSnapshots(state.before, snapshot(pkgDir))
    const n = d.added.length + d.changed.length + d.removed.length
    if (!n) return { ok: true, detail: [`${state.before.size} files unchanged`] }
    return { ok: false, detail: [`${n} file(s) in the package folder changed:`, ...d.added.slice(0, 15).map((f) => `added ${f}`), ...d.changed.slice(0, 10).map((f) => `changed ${f}`), ...d.removed.slice(0, 5).map((f) => `removed ${f}`)] }
  }, { needs: ['install'] })

  await step('uninstall', () => {
    const r = runNpm(['rm', '-g', '--prefix', prefix, 'mcmate'], { cwd: work })
    const problems = []
    if (r.status !== 0) problems.push(`npm rm -g exit ${r.status}`, ...firstLines(r.stderr, 8))
    if (fs.existsSync(pkgDir)) problems.push(`package folder still exists: ${pkgDir}`)
    if (fs.existsSync(bin)) problems.push(`bin still exists: ${bin}`)
    return problems.length ? { ok: false, detail: problems } : { ok: true }
  }, { needs: ['install'] })

  const npmV = runNpm(['--version'], { cwd: work }).stdout.trim()
  const report = {
    ok: steps.every((s) => s.ok),
    tarball: tgz,
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    npm: npmV,
    dataRoot,
    work,
    passed: steps.filter((s) => s.ok).length,
    failed: steps.filter((s) => !s.ok).length,
    steps,
  }
  if (!keep) { try { fs.rmSync(work, { recursive: true, force: true }) } catch {} }
  return report
}

export function annotations(report) {
  const out = []
  for (const s of report.steps.filter((x) => !x.ok && !x.skipped)) {
    out.push(`::error title=${escapeProp(`package-smoke ${report.platform} node ${report.node}: ${s.name}`)}::${escapeData(s.detail.slice(0, 15).join('\n'))}`)
  }
  const skipped = report.steps.filter((x) => x.skipped).map((x) => x.name)
  if (report.failed) out.unshift(`::error title=${escapeProp(`package-smoke: ${report.failed} of ${report.steps.length} steps failed`)}::${escapeData(`failed: ${report.steps.filter((x) => !x.ok).map((x) => x.name).join(', ')}${skipped.length ? `\nskipped (a step they need failed): ${skipped.join(', ')}` : ''}`)}`)
  else out.push(`::notice title=package-smoke::${escapeData(`${report.passed} steps passed in ${(report.steps.reduce((s, x) => s + x.ms, 0) / 1000).toFixed(0)} s (install ${(report.steps[0].ms / 1000).toFixed(0)} s)`)}`)
  // GitHub keeps 10 error annotations per step; the step wrapper of the CI may add one more.
  return out.slice(0, 9)
}

const HELP = `Usage: node scripts/package-smoke.mjs <mcmate-x.y.z.tgz> [--work DIR] [--keep] [--json] [--annotate]

Installs the tarball into a temporary npm prefix and runs help, setup, doctor, start --dry-run, update, a load test of
the bundled Minecraft stack and uninstall, with temporary user folders. Exit 0 when every step passes.`

async function main(argv) {
  let o
  try { o = parseArgs(argv) } catch (e) { console.error(`package-smoke: ${e.message}\n\n${HELP}`); return 2 }
  if (o.help || !o.tgz) { console.log(HELP); return o.help ? 0 : 2 }
  let report
  try {
    report = await runSmoke({ tgz: o.tgz, work: o.work, keep: o.keep, log: o.json ? () => {} : (s) => console.log(s) })
  } catch (e) {
    console.error(`package-smoke: ${e.message}`)
    if (o.annotate) console.log(`::error title=package-smoke failed::${escapeData(String(e.message))}`)
    return 1
  }
  if (o.json) console.log(JSON.stringify(report, null, 2))
  else console.log(`package-smoke: ${report.passed}/${report.steps.length} steps passed (${report.platform}, node ${report.node}, npm ${report.npm})`)
  if (o.annotate) for (const l of annotations(report)) console.log(l)
  return report.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
