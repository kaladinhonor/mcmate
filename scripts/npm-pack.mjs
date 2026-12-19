#!/usr/bin/env node
// Builds the single npm package `mcmate` from a built (bootstrapped) open-source tree. No dependencies.
//
//   node scripts/npm-pack.mjs [--root DIR] [--out DIR] [--json] [--keep-extract]
//
// Steps (each one fails the run with a clear message):
//   1. The files npm would publish from the source package.json (`npm pack --dry-run --json`) are copied into a
//      publish folder (default <root>/.cache/npm-pack/mcmate).
//   2. A publish package.json is written: no workspaces, devDependencies, overrides or scripts; the runtime
//      dependencies of the workspace packages are merged and pinned to the installed versions; the whole runtime
//      dependency closure of the MCP server (the patched PrismarineJS 26.3 stack, mineflayer-pathfinder and
//      prismarine-world with the anti-cheat patches already applied) is copied from the tested tree and listed in
//      bundleDependencies; the voice native module (sherpa-onnx-node) is an optionalDependency (a failed install
//      leaves voice off). Opus comes from opusscript, a plain dependency without an install script (Görev 38).
//      The package has no install scripts: the patches are already in the bundled copies.
//   3. Bedrock Edition data is removed from the bundled minecraft-data (mcmate is Java Edition only; the `common`
//      folder that index.js reads stays), then a load test touches every field of minecraft-data 26.3 and creates a
//      minecraft-protocol client and a mineflayer bot for 26.3 without a network connection.
//   4. `npm pack` writes <out>/mcmate-<version>.tgz. The tarball is read back and checked: forbidden files (tests,
//      fixtures, TypeScript sources, source maps, caches, settings, secrets, .git), expected files (bin, entry points,
//      locales, licences, the licence of every patched module), the sha256 of every patched file, the bundle is
//      complete, every relative import of our own files resolves and every bare import is a declared dependency,
//      and the leak gate (tools/leak-gate.mjs) finds nothing.
//   5. A size report: packed and unpacked size, file count, the 15 largest folders, Bedrock pruning before/after.
//      `--json` prints it; it is also written to <out>/report.json.
//
//   node scripts/npm-pack.mjs --publish-guard   (the source package.json's prepublishOnly: refuses `npm publish` of
//                                                the source tree and points at the prepared tarball)
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..')

/** Workspace folders whose runtime dependencies make up the package (packages/<name>). */
export const WORKSPACES = Object.freeze(['mcp', 'supervisor', 'voice'])
/** The workspace whose whole runtime dependency closure is bundled (patched protocol stack). */
export const BUNDLED_WORKSPACE = 'mcp'
/**
 * Native voice modules: optional, so a failed install leaves the package installed. Görev 38: @discordjs/opus is gone
 * (replaced by opusscript, WebAssembly, a plain dependency): its install script is blocked by newer npm versions and
 * its build tool brought tar@6, rimraf@3, glob@7, npmlog and six deprecation warnings into every install.
 */
export const OPTIONAL_NATIVE = Object.freeze(['sherpa-onnx-node'])
/** Patched modules whose licence file must be in the package (MIT notices of the bundled, modified copies). */
export const PATCHED_MODULES = Object.freeze(['minecraft-data', 'minecraft-protocol', 'mineflayer', 'prismarine-chunk', 'prismarine-physics', 'mineflayer-pathfinder', 'prismarine-world'])
/** Never bundled: platform binaries arrive through the SDK's own optionalDependencies at install time. */
export const NEVER_BUNDLED = /^@anthropic-ai\/claude-agent-sdk/
export const MC_VERSION = '26.3'

/** Files that must be in the package (paths inside the package folder). */
export const EXPECTED_FILES = Object.freeze([
  'package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md',
  'tools/cli.mjs', 'tools/install-kind.mjs', 'tools/mcmate/setup.mjs', 'tools/mcmate/doctor.mjs',
  'locales/en.json', 'locales/tr.json',
  'packages/mcp/package.json', 'packages/mcp/dist/mcp-server.js', 'packages/mcp/vendor-patches.json',
  'packages/supervisor/package.json', 'packages/supervisor/dist/index.js', 'packages/supervisor/dist/settings/schema.js',
  'packages/voice/package.json', 'packages/voice/src/bridge.js',
  'packages/bot/mcp-profiles.json', 'THIRD_PARTY_LICENSES.md',
])

// ------------------------------------------------------------------------------------------------- pure helpers

export function parseArgs(argv) {
  const o = { root: null, out: null, json: false, keepExtract: false, publishGuard: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
      return v
    }
    switch (a) {
      case '--root': o.root = value(); break
      case '--out': o.out = value(); break
      case '--json': o.json = true; break
      case '--keep-extract': o.keepExtract = true; break
      case '--publish-guard': o.publishGuard = true; break
      case '-h': case '--help': o.help = true; break
      default: throw new Error(`unknown argument: ${a}`)
    }
  }
  return o
}

export const toPosix = (p) => p.split(path.sep).join('/')
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const REGISTRY_SPEC = /^(?:[~^<>=]|\d|\*|latest$|x$)/

/** `name` of a bare import specifier (`pkg/sub` → pkg, `@s/p/sub` → @s/p), or null for relative / URL / builtin. */
export function bareName(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(spec)) return null
  const parts = spec.split('/')
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  if (builtinModules.includes(name) || builtinModules.includes(spec)) return null
  return name
}

/** Import / require specifiers that are string literals (static, dynamic, side-effect, re-export, require). */
export function importSpecifiers(text) {
  const out = new Set()
  const res = [
    /(?:^|[^\w$.])(?:import|export)\s[^'"`;]*?\sfrom\s*(['"])([^'"\n]+)\1/g,
    /(?:^|[^\w$.])import\s*(['"])([^'"\n]+)\1/g,
    /(?:^|[^\w$.])import\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /(?:^|[^\w$.])require\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  ]
  // Comments are not code: a commented-out require of a removed file is not a missing file.
  // Template literals are generated text (plugin scaffolds, harness files), not imports of this file.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1').replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``')
  for (const re of res) for (const m of code.matchAll(re)) out.add(m[2])
  return [...out]
}

/**
 * Forbidden paths. Our own files (outside node_modules) get the full list; bundled third-party files only the
 * entries that can never be right in a package (secrets, local state, VCS folders).
 */
export function forbiddenReason(rel) {
  const own = !rel.split('/').includes('node_modules')
  const always = [
    [/(^|\/)\.git(\/|$)/, '.git'],
    [/(^|\/)\.env(?!\.example$)[^/]*$/, '.env file'],
    [/(^|\/)gizli(\/|$)/, 'secrets folder (gizli)'],
    [/(^|\/)secrets?\//, 'secrets folder'],
    [/(^|\/)\.cache\//, '.cache'],
    [/(^|\/)\.runtime\//, '.runtime'],
    [/(^|\/)config\.local\.json$/, 'local settings'],
    [/\.(pem|key|p12|pfx|sqlite\d?|log)$/i, 'key, database or log file'],
  ]
  const ownOnly = [
    [/\.test\.[cm]?[jt]s$/, 'test file'],
    [/(^|\/)tests?\//, 'test folder'],
    [/(^|\/)fixtures?\/|[-.]fixtures?\.[cm]?js$/, 'fixture'],
    [/\.d\.[cm]?ts$/, 'type declaration'],
    [/\.[cm]?ts$/, 'TypeScript source'],
    [/\.map$/, 'source map'],
    [/(^|\/)config\.json$/, 'settings file (config.json)'],
    [/(^|\/)tsconfig[^/]*\.json$/, 'tsconfig'],
    [/(^|\/)(data|logs|loglar|bot\/data)\//, 'data folder'],
    [/(^|\/)__pycache__\//, 'Python cache'],
    [/(^|\/)vendor\/packages\//, 'vendor tarball'],
  ]
  for (const [re, why] of always) if (re.test(rel)) return why
  if (own) for (const [re, why] of ownOnly) if (re.test(rel)) return why
  return null
}

/** Size unit of a path: the innermost package folder inside node_modules, otherwise the first two segments. */
export function sizeUnit(rel) {
  const parts = rel.split('/')
  let i = parts.lastIndexOf('node_modules')
  if (i >= 0 && i < parts.length - 2) {
    const n = parts[i + 1].startsWith('@') ? 3 : 2
    return parts.slice(0, Math.min(parts.length - 1, i + n)).join('/')
  }
  return parts.length > 2 ? parts.slice(0, 2).join('/') : (parts.length === 2 ? parts[0] : '.')
}

/** The `n` largest units by unpacked size: [{ folder, bytes, files }]. */
export function largestFolders(entries, n = 15) {
  const m = new Map()
  for (const e of entries) {
    const u = sizeUnit(e.path)
    const cur = m.get(u) ?? { folder: u, bytes: 0, files: 0 }
    cur.bytes += e.size
    cur.files++
    m.set(u, cur)
  }
  return [...m.values()].sort((a, b) => b.bytes - a.bytes || a.folder.localeCompare(b.folder)).slice(0, n)
}

/**
 * The publish package.json. `workspaces` is [{ name, pkg }] (packages/<name>/package.json); `installed(ws, dep)`
 * returns the installed version of `dep` as the workspace resolves it; `bundled` is the set of top-level package
 * names shipped in node_modules. Throws on conflicts and on non-registry specifiers that are not bundled.
 */
export function publishManifest(rootPkg, workspaces, installed, { bundled = new Set(), optionalNative = OPTIONAL_NATIVE } = {}) {
  const deps = new Map()
  const add = (from, name, spec, version) => {
    if (!version) throw new Error(`${from}: dependency ${name} (${spec}) is not installed; run npm ci first`)
    if (EXACT.test(spec) && spec !== version) throw new Error(`${from}: ${name} pins ${spec} but ${version} is installed`)
    if (!REGISTRY_SPEC.test(spec) && !bundled.has(name)) throw new Error(`${from}: ${name} uses "${spec}" (not a registry version) and is not bundled`)
    const prev = deps.get(name)
    if (prev && prev.version !== version) throw new Error(`${name}: ${prev.from} uses ${prev.version}, ${from} uses ${version}`)
    if (!prev) deps.set(name, { version, from })
  }
  for (const [name, spec] of Object.entries(rootPkg.dependencies ?? {})) add('package.json', name, spec, installed(null, name))
  for (const ws of workspaces) for (const [name, spec] of Object.entries(ws.pkg.dependencies ?? {})) add(`packages/${ws.name}`, name, spec, installed(ws.name, name))
  const names = [...deps.keys()].sort()
  const dependencies = {}
  const optionalDependencies = {}
  for (const n of names) (optionalNative.includes(n) ? optionalDependencies : dependencies)[n] = deps.get(n).version
  for (const n of optionalNative) if (bundled.has(n)) throw new Error(`${n} is a native optional module and must not be bundled`)
  const bundleDependencies = names.filter((n) => bundled.has(n))
  const keep = ['name', 'version', 'description', 'license', 'type', 'homepage', 'repository', 'bugs', 'keywords', 'engines', 'bin']
  const out = {}
  for (const k of keep) if (rootPkg[k] !== undefined) out[k] = rootPkg[k]
  out.dependencies = dependencies
  if (Object.keys(optionalDependencies).length) out.optionalDependencies = optionalDependencies
  out.bundleDependencies = bundleDependencies
  return out
}

// ------------------------------------------------------------------------------------------------- tar reader

const cstr = (buf, start, len) => {
  const s = buf.subarray(start, start + len)
  const z = s.indexOf(0)
  return s.subarray(0, z < 0 ? s.length : z).toString('utf8')
}
const octal = (buf, start, len) => {
  const s = cstr(buf, start, len).trim()
  return s ? parseInt(s, 8) : 0
}

/** Entries of a (gzipped) tar buffer: [{ path, size, type, mode, offset }] where offset points at the data. */
export function readTar(input) {
  const buf = input[0] === 0x1f && input[1] === 0x8b ? zlib.gunzipSync(input) : input
  const out = []
  let pax = {}
  let gnuLong = null
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    const size = octal(h, 124, 12)
    const type = String.fromCharCode(h[156] || 48)
    const data = off + 512
    const next = data + Math.ceil(size / 512) * 512
    if (type === 'x' || type === 'g') {
      const text = buf.subarray(data, data + size).toString('utf8')
      const rec = {}
      for (let i = 0; i < text.length;) {
        const sp = text.indexOf(' ', i)
        const len = parseInt(text.slice(i, sp), 10)
        if (!len) break
        const kv = text.slice(sp + 1, i + len - 1)
        const eq = kv.indexOf('=')
        rec[kv.slice(0, eq)] = kv.slice(eq + 1)
        i += len
      }
      if (type === 'x') pax = rec
    } else if (type === 'L') {
      gnuLong = cstr(buf, data, size)
    } else {
      const prefix = cstr(h, 345, 155)
      const name = pax.path ?? gnuLong ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100))
      out.push({ path: name, size: pax.size !== undefined ? Number(pax.size) : size, type: type === '\0' ? '0' : type, mode: octal(h, 100, 8), offset: data })
      pax = {}
      gnuLong = null
    }
    off = next
  }
  return { entries: out, buffer: buf }
}

// ------------------------------------------------------------------------------------------------- npm

/** How to run npm without a shell: node + npm-cli.js when it can be found next to node, else the npm command. */
export function npmInvocation({ env = process.env, execPath = process.execPath, platform = process.platform, exists = fs.existsSync } = {}) {
  const dir = path.dirname(execPath)
  const candidates = [
    env.npm_execpath && /npm-cli\.[cm]?js$/.test(env.npm_execpath) ? env.npm_execpath : null,
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean)
  for (const c of candidates) if (exists(c)) return { file: execPath, pre: [c], shell: false }
  return platform === 'win32' ? { file: 'npm.cmd', pre: [], shell: true } : { file: 'npm', pre: [], shell: false }
}

const quoteWin = (a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)

export function runNpm(args, { cwd, env = process.env, maxBuffer = 512 * 1024 * 1024 } = {}) {
  const inv = npmInvocation({ env })
  const all = [...inv.pre, ...args]
  const opts = { cwd, env, encoding: 'utf8', maxBuffer, windowsHide: true }
  // The shell fallback (npm.cmd without npm-cli.js next to node) gets one quoted command line.
  const r = inv.shell ? spawnSync([inv.file, ...all].map(quoteWin).join(' '), { ...opts, shell: true }) : spawnSync(inv.file, all, opts)
  return { status: r.status ?? (r.error ? -1 : 0), stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? String(r.error.message) : '') }
}

/** npm prints lifecycle noise before the JSON with some settings: take the outermost JSON array. */
export function parseNpmJson(stdout) {
  const i = stdout.indexOf('[')
  const j = stdout.lastIndexOf(']')
  if (i < 0 || j < i) throw new Error(`npm printed no JSON: ${stdout.slice(0, 300)}`)
  return JSON.parse(stdout.slice(i, j + 1))
}

// ------------------------------------------------------------------------------------------------- file system

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
export const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')

/** Every file under `dir` (posix paths relative to dir), with sizes. */
export function walkFiles(dir, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) walkFiles(dir, r, out)
    else if (e.isFile()) out.push({ path: r, size: fs.statSync(path.join(dir, r)).size })
  }
  return out
}

/** Node-style lookup of `name` from `fromDir` up to (and including) `root`: the package folder, or null. */
export function findPackageDir(name, fromDir, root) {
  let dir = fromDir
  const stop = path.resolve(root)
  for (;;) {
    const cand = path.join(dir, 'node_modules', ...name.split('/'))
    if (fs.existsSync(path.join(cand, 'package.json'))) return cand
    if (path.resolve(dir) === stop) return null
    const up = path.dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

/**
 * Runtime dependency closure starting at the dependencies of `startDir` (package folders, real paths).
 * Peer dependencies are followed when installed; a missing optional or optional-peer dependency is skipped.
 */
export function dependencyClosure(startDir, root) {
  const seen = new Map() // real dir -> { dir, name, version }
  const queue = [{ dir: startDir, pkg: readJson(path.join(startDir, 'package.json')), start: true }]
  while (queue.length) {
    const { dir, pkg } = queue.shift()
    const optional = new Set([...Object.keys(pkg.optionalDependencies ?? {}), ...Object.entries(pkg.peerDependenciesMeta ?? {}).filter(([, m]) => m?.optional).map(([n]) => n)])
    const peers = Object.keys(pkg.peerDependencies ?? {})
    const names = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...peers])
    for (const name of names) {
      const found = findPackageDir(name, dir, root)
      if (!found) {
        if (optional.has(name) || peers.includes(name)) continue
        throw new Error(`${toPosix(path.relative(root, dir)) || '.'}: dependency ${name} is not installed`)
      }
      const real = fs.realpathSync(found)
      if (seen.has(real)) continue
      if (!toPosix(path.relative(root, real)).split('/').includes('node_modules')) throw new Error(`${name} resolves to a linked workspace (${toPosix(path.relative(root, real))}); it cannot be bundled`)
      const p = readJson(path.join(real, 'package.json'))
      seen.set(real, { dir: real, name, version: p.version })
      queue.push({ dir: real, pkg: p })
    }
  }
  return [...seen.values()]
}

/** Destination of a bundled package folder inside the publish folder (workspace-local copies move to the top). */
export function bundleDestination(relFromRoot) {
  const r = relFromRoot.replace(/^packages\/[^/]+\/node_modules\//, 'node_modules/')
  if (!r.startsWith('node_modules/')) throw new Error(`not inside node_modules: ${relFromRoot}`)
  return r
}

const dirBytes = (dir) => (fs.existsSync(dir) ? walkFiles(dir).reduce((s, f) => s + f.size, 0) : 0)

/** Removes Bedrock data (except `common`) from every minecraft-data copy under `pkgDir`. Returns per-copy sizes. */
export function pruneBedrock(pkgDir) {
  const out = []
  const visit = (nm) => {
    if (!fs.existsSync(nm)) return
    for (const e of fs.readdirSync(nm, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const p = path.join(nm, e.name)
      if (e.name.startsWith('@')) { visit(p); continue }
      if (e.name === 'minecraft-data') {
        const bedrock = path.join(p, 'minecraft-data', 'data', 'bedrock')
        if (fs.existsSync(bedrock)) {
          const before = dirBytes(path.join(p))
          const removed = []
          for (const v of fs.readdirSync(bedrock)) {
            if (v === 'common') continue
            fs.rmSync(path.join(bedrock, v), { recursive: true, force: true })
            removed.push(v)
          }
          if (!fs.existsSync(path.join(bedrock, 'common', 'protocolVersions.json'))) throw new Error('minecraft-data: data/bedrock/common is missing (index.js needs it)')
          out.push({ at: toPosix(path.relative(pkgDir, p)), before, after: dirBytes(p), removedVersions: removed.length })
        }
      }
      visit(path.join(p, 'node_modules'))
    }
  }
  visit(path.join(pkgDir, 'node_modules'))
  return out
}

// ------------------------------------------------------------------------------------------------- load test

/**
 * CommonJS source of the load test, run with `node -e` from a package folder (argv[1] = package folder). It loads
 * the bundled stack the way packages/mcp does, touches every field of minecraft-data 26.3, and creates a
 * minecraft-protocol client and a mineflayer bot for 26.3 with a connect function that opens no socket.
 */
export const LOAD_TEST_SOURCE = `
const path = require('path'), fs = require('fs'), { createRequire } = require('module')
const pkgDir = process.argv[1], V = ${JSON.stringify(MC_VERSION)}
const req = createRequire(path.join(pkgDir, 'packages', 'mcp', 'package.json'))
const out = { touched: 0 }
const mcd = req('minecraft-data')
const data = mcd(V)
if (!data) throw new Error('minecraft-data has no data for ' + V)
for (const k of Object.keys(data)) { const v = data[k]; if (v !== undefined) out.touched++ }
const raw = req(path.join(path.dirname(req.resolve('minecraft-data/package.json')), 'data.js')).pc[data.version.majorVersion]
if (!raw) throw new Error('data.js has no pc entry for ' + data.version.majorVersion)
for (const k of Object.keys(raw)) { const v = raw[k]; if (typeof v === 'string' && /\\.(yml|json)$/.test(v) && !fs.existsSync(v)) throw new Error('missing ' + k + ': ' + v); out.touched++ }
for (const f of ['blocksArray', 'itemsArray', 'entitiesArray', 'biomesArray', 'protocol', 'version']) if (!data[f]) throw new Error('minecraft-data ' + V + ': ' + f + ' is empty')
if (!mcd.versions.pc.length || !mcd.versions.bedrock.length || !mcd.versionsByMinecraftVersion.pc[V] || !mcd.supportedVersions.pc.length) throw new Error('minecraft-data version lists')
out.blocks = data.blocksArray.length
out.items = data.itemsArray.length
const mc = req('minecraft-protocol')
if (!mc.supportedVersions.includes(V)) throw new Error('minecraft-protocol does not list ' + V)
const client = mc.createClient({ username: 'SmokeBot', version: V, auth: 'offline', connect: () => {} })
client.state = 'play'
out.protocolClient = true
const mineflayer = req('mineflayer')
const bot = mineflayer.createBot({ username: 'SmokeBot', version: V, auth: 'offline', connect: () => {}, hideErrors: true })
if (!bot.registry || bot.registry.version.minecraftVersion !== V) throw new Error('mineflayer registry is not ' + V)
out.mineflayer = bot.registry.version.minecraftVersion
const mreq = createRequire(req.resolve('mineflayer/package.json'))
const Chunk = mreq('prismarine-chunk')(V)
new Chunk()
mreq('prismarine-physics')
req('mineflayer-pathfinder')
out.chunk = true
const top = path.dirname(req.resolve('minecraft-protocol/package.json'))
const fromBot = path.dirname(mreq.resolve('minecraft-protocol/package.json'))
if (fs.realpathSync(top) !== fs.realpathSync(fromBot)) throw new Error('mineflayer loads another minecraft-protocol: ' + fromBot)
try { bot.end() } catch {}
try { client.end() } catch {}
console.log(JSON.stringify(out))
process.exit(0)
`

/** Runs the load test in `pkgDir`; returns { ok, result?, error? }. */
export function runLoadTest(pkgDir, { env = process.env, timeoutMs = 120000 } = {}) {
  const r = spawnSync(process.execPath, ['-e', LOAD_TEST_SOURCE, pkgDir], { cwd: pkgDir, env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  const last = (r.stdout ?? '').trim().split(/\r?\n/).pop() ?? ''
  if (r.status === 0) { try { return { ok: true, result: JSON.parse(last) } } catch {} }
  return { ok: false, error: `${r.error?.message ?? ''}${(r.stderr ?? '').trim() || (r.stdout ?? '').trim() || `exit ${r.status}`}`.slice(0, 4000) }
}

/** sha256 check of the patched vendor files as the MCP server resolves them inside `pkgDir`. */
export function checkPatchedFiles(pkgDir) {
  const list = readJson(path.join(pkgDir, 'packages', 'mcp', 'vendor-patches.json')).yamalar
  const problems = []
  const results = []
  for (const y of list) {
    let file = null
    try {
      const base = path.join(pkgDir, 'packages', 'mcp')
      const fromDir = y.kimden ? findPackageDir(y.kimden, base, pkgDir) : base
      const dir = fromDir && findPackageDir(y.paket, fromDir, pkgDir)
      file = dir && path.join(dir, y.dosya)
    } catch {}
    if (!file || !fs.existsSync(file)) { problems.push(`${y.paket}/${y.dosya}: missing`); continue }
    const h = sha256File(file)
    const rel = toPosix(path.relative(pkgDir, file))
    results.push({ file: rel, sha256: h, ok: h === y.yamali })
    if (h !== y.yamali) problems.push(`${rel}: sha256 ${h.slice(0, 12)}… is not the patched ${y.yamali.slice(0, 12)}…`)
  }
  return { checked: list.length, problems, results }
}

// ------------------------------------------------------------------------------------------------- licences

export const LICENCES_FILE = 'THIRD_PARTY_LICENSES.md'

const MIT_TEXT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

/** Label of a licence text the packer had to generate because no original text could be found. */
export const GENERATED_LICENCE_LABEL = 'License file not found in the published package or its source; text generated from package.json license field'

/** Original licence texts of bundled packages that ship none (review D07), stored in the repository: packing is offline. */
export const LICENCE_STORE_DIR = path.join(SCRIPT_DIR, 'third-party-license-texts')

/** Stored texts of `dir`: Map 'name@version' -> { text, source, kind, sha256 }. Throws when a file does not match its sha256. */
export function loadStoredLicences(dir = LICENCE_STORE_DIR) {
  const out = new Map()
  const file = path.join(dir, 'index.json')
  if (!fs.existsSync(file)) return out
  for (const e of readJson(file).stored ?? []) {
    // The sha256 is of the LF text: a Windows checkout (core.autocrlf) may turn the file into CRLF.
    const text = fs.readFileSync(path.join(dir, `${e.name.replace('/', '_')}@${e.version}.txt`), 'utf8').replace(/\r\n/g, '\n')
    if (crypto.createHash('sha256').update(text).digest('hex') !== e.sha256) throw new Error(`${e.name}@${e.version}: stored licence text does not match its sha256 in ${file}`)
    out.set(`${e.name}@${e.version}`, { text, source: e.source, kind: e.kind, sha256: e.sha256 })
  }
  return out
}

let storedCache = null
/** The stored licence of `pkg` ({ name, version }) from the repository store, or null. */
export function storedLicenceFor(pkg, store = (storedCache ??= loadStoredLicences())) {
  return store.get(`${pkg.name}@${pkg.version}`) ?? null
}

const personName = (a) => (typeof a === 'string' ? a.replace(/\s*[<(].*$/, '').trim() : a?.name ?? '')

/** The `## name@version` section of THIRD_PARTY_LICENSES.md for `name` ('' when absent). */
export function licenceSection(text, name) {
  const i = text.indexOf(`\n## ${name}@`)
  if (i < 0) return ''
  // A licence text may hold its own `## ` headings: the next section is the next `## name@version` line.
  const rest = text.slice(i + 4)
  const m = /\n## \S+@\S+\n/.exec(rest)
  return text.slice(i, m ? i + 4 + m.index : undefined)
}

/**
 * THIRD_PARTY_LICENSES.md for the bundled packages: one section per package with its licence id, source and the
 * licence text (its own LICENSE / COPYING file; for an MIT package that ships none, the MIT text with the author
 * from package.json as the copyright holder). `entries` is [{ dest, pkg, licenceText }].
 */
export function renderLicences(entries, { patched = PATCHED_MODULES } = {}) {
  const out = [
    '# Third-party licences of the bundled packages',
    '',
    'The npm package mcmate ships the packages below in node_modules (bundleDependencies): the runtime dependency',
    'closure of the MCP server, with the patched Minecraft 26.3 PrismarineJS stack. Packages marked *patched* contain',
    'files modified by mcmate (see THIRD_PARTY_NOTICES.md and vendor-patches/). Every other dependency is installed by',
    'npm from the registry with its own licence.',
    '',
  ]
  for (const e of [...entries].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name) || a.dest.localeCompare(b.dest))) {
    const lic = typeof e.pkg.license === 'string' ? e.pkg.license : e.pkg.license?.type ?? (Array.isArray(e.pkg.licenses) ? e.pkg.licenses.map((l) => l.type).join(' OR ') : 'UNKNOWN')
    const repo = typeof e.pkg.repository === 'string' ? e.pkg.repository : e.pkg.repository?.url ?? ''
    out.push(`## ${e.pkg.name}@${e.pkg.version}`, '')
    out.push(`- Licence: ${lic}${patched.includes(e.pkg.name) && e.dest === `node_modules/${e.pkg.name}` ? ' (patched)' : ''}`)
    out.push(`- Location: ${e.dest}`)
    if (repo) out.push(`- Source: ${repo}`)
    let text = e.licenceText
    let note = ''
    if (text && e.licenceSource) {
      out.push(`- Licence text source: ${e.licenceSource}`)
      if (e.licenceNote) note = e.licenceNote
    }
    if (!text && /^MIT$/i.test(lic)) {
      const holder = personName(e.pkg.author) || `the ${e.pkg.name} authors`
      text = MIT_TEXT(holder)
      note = `${GENERATED_LICENCE_LABEL}. The MIT text below names the author from its package.json.`
    } else if (!text) {
      note = `${GENERATED_LICENCE_LABEL}: no original text was found, so none is reproduced here.`
    }
    if (note) out.push('', note)
    out.push('', text ? '```text\n' + text.replace(/```/g, "'''").trim() + '\n```' : `No licence text is shipped with this package; its package.json declares ${lic}.`, '')
  }
  return out.join('\n')
}

/** Reads the licence file of every bundled package folder under `pkgDir`. */
export function collectLicences(pkgDir, dests, store = undefined) {
  return dests.map((dest) => {
    const dir = path.join(pkgDir, dest)
    const pkg = readJson(path.join(dir, 'package.json'))
    const names = fs.readdirSync(dir)
    const f = names.filter((n) => /^(LICEN[CS]E|COPYING)(\.(md|txt|markdown))?$/i.test(n)).sort()[0]
      ?? names.filter((n) => /^(LICEN[CS]E|COPYING)[-._]/i.test(n)).sort()[0] // e.g. LICENSE-MIT.txt
    if (f) return { dest, pkg, licenceText: fs.readFileSync(path.join(dir, f), 'utf8') }
    const stored = storedLicenceFor(pkg, store)
    return stored ? { dest, pkg, licenceText: stored.text, licenceSource: stored.source } : { dest, pkg, licenceText: '' }
  })
}

// ------------------------------------------------------------------------------------------------- content checks

const SCRIPT_EXT = /\.(?:m?js|cjs)$/

/** Relative imports of our files that do not resolve, and bare imports that are not declared dependencies. */
export function importProblems(files, readText, manifest, { bundledNames = new Set() } = {}) {
  const set = new Set(files)
  const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {}), manifest.name])
  const problems = []
  const undeclared = []
  for (const f of files) {
    // vendor-patches/ holds the patch sources for scripts/apply-vendor-patches.cjs; their imports are relative to the
    // module they replace, and the bundled copies already contain them.
    if (f.split('/').includes('node_modules') || f.startsWith('vendor-patches/') || !SCRIPT_EXT.test(f)) continue
    for (const spec of importSpecifiers(readText(f))) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec))
        const ok = ['', '.js', '.json', '.cjs', '.mjs', '/index.js'].some((s) => set.has(target + s))
        if (!ok) problems.push(`${f}: import "${spec}" does not resolve in the package`)
      } else {
        const name = bareName(spec)
        if (!name || declared.has(name)) continue
        // A transitive package of the bundle resolves at run time (it is shipped at the top of node_modules), but the
        // workspace package.json should name it: a warning, not an error.
        if (bundledNames.has(name)) undeclared.push(`${f}: imports "${name}" (bundled, not declared by its workspace package)`)
        else problems.push(`${f}: imports "${name}", which is not a dependency`)
      }
    }
  }
  return { problems, undeclared }
}

/**
 * Public upstream lines in bundled packages that contain a token of the private denylist (a common first name):
 * `path:sha256(line)`. A changed line or another file is a finding again.
 */
export const THIRD_PARTY_LINE_ALLOW = new Set([
  'node_modules/express/Readme.md:b4736c5bbe1c9156bfc4710dbc91d0fad60c8a11d251a776682e9415f0db02c6', // contributor list
])

/** Leak gate on the unpacked package: our files with every rule, bundled files with the narrow rules (see below). */
export async function leakGate(extractDir, files, sourceRoot) {
  const mod = await import(pathToFileURL(path.join(sourceRoot, 'tools', 'leak-gate.mjs')).href)
  const base = mod.loadLists(sourceRoot)
  // allow.txt fingerprints name the TypeScript sources (the repository scan skips dist/); tsc keeps the lines, so the
  // same fingerprint is accepted for the compiled file.
  const allow = new Set(base.allow)
  for (const k of base.allow) {
    const m = /^(packages\/[^/]+)\/src\/(.+)\.ts:([0-9a-f]{64})$/.exec(k)
    if (m) allow.add(`${m[1]}/dist/${m[2]}.js:${m[3]}`)
  }
  const lists = { ...base, allow }
  // THIRD_PARTY_LICENSES.md is generated from the bundled packages (their licence texts and author lines).
  const isThird = (f) => f.split('/').includes('node_modules') || f === LICENCES_FILE
  const own = files.filter((f) => !isThird(f))
  const third = files.filter(isThird)
  const ownResult = mod.scan(extractDir, { lists, files: own })
  // Third-party code is full of author e-mails, example IPs, issue numbers, `token = ...` variable names, PEM markers
  // in key parsers and JWT test vectors. What must never be there is ours: a token in one of the provider formats,
  // one of our private names (denylist) or a path into our machines (dev-roots). Those rules run on every bundled
  // text file; a public upstream line that happens to contain a listed name is accepted by its exact fingerprint.
  const SECRET_KINDS = new Set(mod.SECRET_PATTERNS.map(([k]) => k).filter((k) => !['assignment', 'private-key', 'jwt'].includes(k)))
  const thirdFindings = []
  const TEXT = /\.(?:m?[jt]sx?|cjs|cts|mts|jsonl?|md|ya?ml|toml|txt|sh|py|html?|css|xml|svg|env|lock)$|(^|\/)(LICENSE|NOTICE|README)[^/]*$/i
  for (const f of third) {
    if (!TEXT.test(f)) continue
    const full = path.join(extractDir, f)
    if (fs.statSync(full).size > 8 * 1024 * 1024) continue
    const lines = fs.readFileSync(full, 'utf8')
    const lineAt = (at) => lines.split(/\r?\n/)[Number(at.slice(at.lastIndexOf(':') + 1)) - 1] ?? ''
    for (const x of mod.scanText(f, lines, { ...lists, allow: new Set(), legacyNames: new Set() }, { env: { MCMATE_LEAK_GATE_NO_COMPOUND: '1' } })) {
      if (x.category === 'personal' && THIRD_PARTY_LINE_ALLOW.has(`${f}:${mod.sha(lineAt(x.at))}`)) continue
      if ((x.category === 'secret' && SECRET_KINDS.has(x.kind)) || x.category === 'personal' || (x.category === 'local-path' && x.kind === 'dev-checkout-path')) thirdFindings.push(x)
    }
  }
  return { own: { files: own.length, findings: ownResult.findings, warnings: ownResult.warnings.length }, thirdParty: { files: third.length, findings: thirdFindings } }
}

/** Every check on the unpacked package. Returns { errors: [], warnings: [], ... }. */
export async function checkPackage({ extractDir, entries, manifest, closureDests, sourceRoot }) {
  const errors = []
  const warnings = []
  const files = entries.filter((e) => e.type === '0').map((e) => e.path)
  const set = new Set(files)
  for (const f of files) { const why = forbiddenReason(f); if (why) errors.push(`forbidden: ${f} (${why})`) }
  for (const f of EXPECTED_FILES) if (!set.has(f)) errors.push(`missing: ${f}`)
  const binTarget = typeof manifest.bin === 'string' ? manifest.bin : Object.values(manifest.bin ?? {})[0]
  if (!binTarget || !set.has(path.posix.normalize(binTarget))) errors.push(`missing: bin target ${binTarget}`)
  else if (!fs.readFileSync(path.join(extractDir, binTarget), 'utf8').startsWith('#!/usr/bin/env node')) errors.push(`bin ${binTarget} has no node shebang`)
  const licences = set.has(LICENCES_FILE) ? fs.readFileSync(path.join(extractDir, LICENCES_FILE), 'utf8') : ''
  if (!licences) errors.push(`missing: ${LICENCES_FILE}`)
  for (const m of PATCHED_MODULES) {
    const own = files.some((f) => new RegExp(`^node_modules/${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(LICENSE|LICENCE|COPYING)[^/]*$`, 'i').test(f))
    const sec = licenceSection(licences, m)
    if (!own && !/Permission is hereby granted|Redistribution and use/.test(sec)) errors.push(`missing: licence text of the bundled ${m}`)
  }
  for (const d of closureDests) if (!licences.includes(`\n## ${readJson(path.join(extractDir, d, 'package.json')).name}@`)) errors.push(`${LICENCES_FILE}: no entry for ${d}`)
  // Every bundled package folder made it into the tarball (npm-packlist follows bundleDependencies).
  for (const d of closureDests) if (!set.has(`${d}/package.json`)) errors.push(`bundle incomplete: ${d} is not in the tarball`)
  const noLicence = closureDests.filter((d) => !files.some((f) => f.startsWith(`${d}/`) && /^(LICEN[CS]E|COPYING)/i.test(f.slice(d.length + 1)) && !f.slice(d.length + 1).includes('/')))
  // Packages with no licence file of their own: a stored original text (third-party-license-texts) is used when one exists; the rest get a generated, labelled text.
  const generated = noLicence.filter((d) => !storedLicenceFor(readJson(path.join(extractDir, d, 'package.json'))))
  if (generated.length) warnings.push(`${generated.length} bundled packages have no licence file and no stored original text; ${LICENCES_FILE} labels the text generated from package.json ("${GENERATED_LICENCE_LABEL}"): ${generated.map((d) => d.replace(/^node_modules\//, '')).join(', ')}`)
  // Native code, platform-restricted packages and install scripts cannot be bundled (built for this machine; npm 11
  // does not run dependency install scripts anyway).
  for (const d of closureDests) {
    const p = readJson(path.join(extractDir, d, 'package.json'))
    const s = p.scripts ?? {}
    if (NEVER_BUNDLED.test(p.name ?? '')) errors.push(`bundled: ${p.name} must be installed by npm, not bundled`)
    if (p.os || p.cpu) errors.push(`bundled: ${d} is platform specific (os/cpu)`)
    if (s.install || s.preinstall || s.postinstall || set.has(`${d}/binding.gyp`)) errors.push(`bundled: ${d} has an install script`)
  }
  for (const f of files) if (/\.node$/.test(f)) errors.push(`bundled native binary: ${f}`)
  if (manifest.scripts) errors.push('publish package.json has scripts')
  for (const k of ['workspaces', 'devDependencies', 'overrides', 'private']) if (manifest[k] !== undefined) errors.push(`publish package.json has ${k}`)
  for (const [n, v] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })) if (!EXACT.test(v)) errors.push(`dependency ${n} is not pinned: ${v}`)
  const patched = checkPatchedFiles(extractDir)
  for (const p of patched.problems) errors.push(`patched file: ${p}`)
  const bundledNames = new Set(closureDests.filter((d) => d.split('/node_modules/').length === 1).map((d) => d.slice('node_modules/'.length)))
  const imports = importProblems(files, (f) => fs.readFileSync(path.join(extractDir, f), 'utf8'), manifest, { bundledNames })
  errors.push(...imports.problems)
  warnings.push(...imports.undeclared)
  const leak = await leakGate(extractDir, files, sourceRoot)
  for (const f of leak.own.findings) errors.push(`leak gate: ${f.at} ${f.category} ${f.kind}`)
  for (const f of leak.thirdParty.findings) errors.push(`leak gate (bundled): ${f.at} ${f.category} ${f.kind}`)
  return { errors, warnings, patched, leak }
}

// ------------------------------------------------------------------------------------------------- main

const mb = (b) => `${(b / 1024 / 1024).toFixed(1)} MB`

export async function buildPackage({ root = DEFAULT_ROOT, out = null, keepExtract = false, log = () => {} } = {}) {
  root = path.resolve(root)
  const outRoot = path.resolve(out ?? path.join(root, '.cache', 'npm-pack'))
  const rootPkg = readJson(path.join(root, 'package.json'))
  if (rootPkg.name !== 'mcmate') throw new Error(`${root} is not the mcmate open-source tree (package.json name ${rootPkg.name})`)
  for (const f of ['packages/mcp/dist/mcp-server.js', 'packages/supervisor/dist/index.js']) if (!fs.existsSync(path.join(root, f))) throw new Error(`${f} is missing: run npm run bootstrap (or npm run build) first`)
  if (!fs.existsSync(path.join(root, 'node_modules'))) throw new Error('node_modules is missing: run npm run bootstrap first')
  const pkgDir = path.join(outRoot, 'mcmate')
  fs.rmSync(pkgDir, { recursive: true, force: true })
  fs.mkdirSync(pkgDir, { recursive: true })

  // 1. Our files, as npm selects them from the source package.json.
  log('selecting files (npm pack --dry-run)')
  const dry = runNpm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root })
  if (dry.status !== 0) throw new Error(`npm pack --dry-run failed: ${dry.stderr.slice(0, 2000)}`)
  const ownFiles = parseNpmJson(dry.stdout)[0].files.map((f) => f.path)
  for (const f of ownFiles) {
    const dest = path.join(pkgDir, f)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(path.join(root, f), dest)
    fs.chmodSync(dest, fs.statSync(path.join(root, f)).mode)
  }

  // 2. Bundled closure of the MCP server, copied from the tested tree.
  log('copying the MCP dependency closure')
  const mcpDir = path.join(root, 'packages', BUNDLED_WORKSPACE)
  const closure = dependencyClosure(mcpDir, root)
  const dests = new Map()
  for (const c of closure) {
    const dest = bundleDestination(toPosix(path.relative(root, c.dir)))
    if (dests.has(dest) && dests.get(dest) !== c.dir) throw new Error(`two bundled packages map to ${dest}`)
    dests.set(dest, c.dir)
    if (NEVER_BUNDLED.test(c.name)) throw new Error(`${c.name} is in the MCP closure; it must not be bundled`)
  }
  const nmTop = path.join(root, 'node_modules')
  for (const [dest, src] of dests) {
    const skip = path.join(src, 'node_modules')
    fs.cpSync(src, path.join(pkgDir, dest), { recursive: true, filter: (s) => s !== skip, verbatimSymlinks: false, dereference: true })
  }
  const closureDests = [...dests.keys()].sort()
  const bundledTop = new Set(closureDests.filter((d) => d.split('/node_modules/').length === 1).map((d) => d.slice('node_modules/'.length)))

  // Publish manifest.
  const workspaces = WORKSPACES.map((name) => ({ name, pkg: readJson(path.join(root, 'packages', name, 'package.json')) }))
  const installed = (ws, dep) => {
    const from = ws ? path.join(root, 'packages', ws) : root
    const d = findPackageDir(dep, from, root)
    return d ? readJson(path.join(d, 'package.json')).version : null
  }
  for (const n of bundledTop) if (!fs.existsSync(path.join(nmTop, ...n.split('/'))) && !closure.some((c) => c.name === n)) throw new Error(`bundled ${n} not found`)
  const manifest = publishManifest(rootPkg, workspaces, installed, { bundled: bundledTop })
  fs.writeFileSync(path.join(pkgDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  fs.writeFileSync(path.join(pkgDir, LICENCES_FILE), renderLicences(collectLicences(pkgDir, closureDests)))

  // 3. Bedrock pruning + load test in the publish folder.
  log('removing Bedrock Edition data from minecraft-data')
  const bedrock = pruneBedrock(pkgDir)
  if (!bedrock.length) throw new Error('no bundled minecraft-data found')
  log('load test (minecraft-data, minecraft-protocol, mineflayer for 26.3)')
  const load = runLoadTest(pkgDir)
  if (!load.ok) throw new Error(`load test failed in the publish folder:\n${load.error}`)
  const patchedStaged = checkPatchedFiles(pkgDir)
  if (patchedStaged.problems.length) throw new Error(`patched files in the publish folder:\n${patchedStaged.problems.join('\n')}`)

  // 4. npm pack + read back.
  log('npm pack')
  const packed = runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', outRoot], { cwd: pkgDir })
  if (packed.status !== 0) throw new Error(`npm pack failed: ${packed.stderr.slice(0, 2000)}`)
  const info = parseNpmJson(packed.stdout)[0]
  const tgz = path.join(outRoot, info.filename)
  log(`reading ${info.filename}`)
  const { entries: raw, buffer } = readTar(fs.readFileSync(tgz))
  const entries = raw.filter((e) => e.path.startsWith('package/')).map((e) => ({ ...e, path: e.path.slice('package/'.length) }))
  const extractDir = path.join(outRoot, 'extract')
  fs.rmSync(extractDir, { recursive: true, force: true })
  for (const e of entries) {
    if (e.type !== '0') continue
    if (e.path.split('/').includes('..')) throw new Error(`unsafe path in tarball: ${e.path}`)
    const dest = path.join(extractDir, e.path)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, buffer.subarray(e.offset, e.offset + e.size))
  }
  const check = await checkPackage({ extractDir, entries, manifest, closureDests, sourceRoot: root })
  if (!keepExtract) fs.rmSync(extractDir, { recursive: true, force: true })

  // 5. Report.
  const fileEntries = entries.filter((e) => e.type === '0')
  const unpacked = fileEntries.reduce((s, e) => s + e.size, 0)
  const report = {
    ok: check.errors.length === 0,
    name: manifest.name,
    version: manifest.version,
    tarball: tgz,
    packedBytes: fs.statSync(tgz).size,
    unpackedBytes: unpacked,
    files: fileEntries.length,
    ownFiles: fileEntries.filter((e) => !e.path.startsWith('node_modules/')).length,
    bundledPackages: closureDests.length,
    bundleDependencies: manifest.bundleDependencies,
    dependencies: manifest.dependencies,
    optionalDependencies: manifest.optionalDependencies ?? {},
    largestFolders: largestFolders(fileEntries, 15),
    bedrock: bedrock.map((b) => ({ ...b, removedBytes: b.before - b.after })),
    loadTest: load.result,
    patchedFiles: check.patched.results,
    leakGate: { ownFiles: check.leak.own.files, ownFindings: check.leak.own.findings.length, ownWarnings: check.leak.own.warnings, bundledFiles: check.leak.thirdParty.files, bundledFindings: check.leak.thirdParty.findings.length },
    errors: check.errors,
    warnings: check.warnings,
  }
  fs.writeFileSync(path.join(outRoot, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  return report
}

export function formatReport(r) {
  const lines = [
    `${r.name}@${r.version}: ${r.tarball}`,
    `  packed ${mb(r.packedBytes)}, unpacked ${mb(r.unpackedBytes)}, ${r.files} files (${r.ownFiles} ours, ${r.bundledPackages} bundled packages)`,
    ...r.bedrock.map((b) => `  bedrock pruning (${b.at}): ${mb(b.before)} -> ${mb(b.after)} (${b.removedVersions} versions removed)`),
    `  load test: ${JSON.stringify(r.loadTest)}`,
    `  patched files: ${r.patchedFiles.filter((p) => p.ok).length}/${r.patchedFiles.length} match vendor-patches.json`,
    `  leak gate: ${r.leakGate.ownFindings} findings in ${r.leakGate.ownFiles} own files, ${r.leakGate.bundledFindings} in ${r.leakGate.bundledFiles} bundled files`,
    '  largest folders:',
    ...r.largestFolders.map((f) => `    ${mb(f.bytes).padStart(9)}  ${String(f.files).padStart(5)} files  ${f.folder}`),
    ...r.warnings.map((w) => `  warning: ${w}`),
    ...r.errors.map((e) => `  ERROR: ${e}`),
    r.ok ? 'npm-pack: OK' : `npm-pack: ${r.errors.length} error(s)`,
  ]
  return lines.join('\n')
}

const HELP = `Usage: node scripts/npm-pack.mjs [--root DIR] [--out DIR] [--json] [--keep-extract]

Builds the npm package mcmate from a built tree (run npm run bootstrap first) into <out>/mcmate-<version>.tgz
(default out: <root>/.cache/npm-pack) and checks its contents. Exit 0 when every check passes.`

async function main(argv) {
  let o
  try { o = parseArgs(argv) } catch (e) { console.error(`npm-pack: ${e.message}\n\n${HELP}`); return 2 }
  if (o.help) { console.log(HELP); return 0 }
  if (o.publishGuard) {
    let v = '<version>'
    try { v = readJson(path.join(DEFAULT_ROOT, 'package.json')).version } catch {}
    console.error([
      'mcmate: do not publish the source tree (it has no bundled protocol stack and no build).',
      'Build and check the package with:  node scripts/npm-pack.mjs',
      `then publish the prepared tarball:  npm publish .cache/npm-pack/mcmate-${v}.tgz --access public`,
    ].join('\n'))
    return 1
  }
  try {
    const report = await buildPackage({ root: o.root ?? DEFAULT_ROOT, out: o.out, keepExtract: o.keepExtract, log: o.json ? () => {} : (s) => console.error(`npm-pack: ${s}`) })
    console.log(o.json ? JSON.stringify(report, null, 2) : formatReport(report))
    if (process.env.GITHUB_ACTIONS === 'true') {
      const esc = (t) => String(t).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
      if (!report.ok) console.log(`::error title=npm-pack%3A ${report.errors.length} content error(s)::${esc(report.errors.slice(0, 25).join('\n'))}`)
      else console.log(`::notice title=npm-pack::${esc(`${report.name}@${report.version}: packed ${mb(report.packedBytes)}, unpacked ${mb(report.unpackedBytes)}, ${report.files} files`)}`)
    }
    return report.ok ? 0 : 1
  } catch (e) {
    console.error(`npm-pack: ${e.message}`)
    if (process.env.GITHUB_ACTIONS === 'true') console.log(`::error title=npm-pack failed::${String(e.message).replace(/%/g, '%25').split(/\r?\n/).slice(0, 15).join('%0A')}`)
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
