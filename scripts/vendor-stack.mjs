#!/usr/bin/env node
// Rebuilds the patched Minecraft Java 26.3 PrismarineJS stack (vendor/packages/*.tgz)
// from pinned upstream pull-request commits. No dependencies; needs git >= 2.38 and npm.
//
//   node scripts/vendor-stack.mjs                 build every package into vendor/packages
//   node scripts/vendor-stack.mjs --check         only verify the SHA256 of existing tarballs
//   node scripts/vendor-stack.mjs --package mineflayer,prismarine-chunk
//   node scripts/vendor-stack.mjs --offline       use only what is already in the cache
//
// Per package, in a cache directory: git init, fetch the pinned commits (blob:none, sparse for
// minecraft-data), recreate the branch with deterministic merge commits, verify the tree hash
// (authoritative), run the packaging recipe, `npm pack --ignore-scripts`, and compare the tarball
// SHA256 with the lock (advisory: npm pack bytes can depend on the npm/zlib version).

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
export const DEFAULT_LOCK = path.join(SCRIPT_DIR, 'vendor-stack.lock.json')
export const DEFAULT_OUT = path.join(REPO_ROOT, 'vendor', 'packages')
export const DEFAULT_CACHE = path.join(REPO_ROOT, '.cache', 'vendor-stack')
const MIN_GIT = [2, 38, 0] // git merge-tree --write-tree

const HELP = `Usage: node scripts/vendor-stack.mjs [options]

Rebuild the patched Minecraft 26.3 PrismarineJS tarballs from pinned upstream commits.

Options:
  --check              Only verify the SHA256 of existing tarballs in --out (no git, no network)
  --package <names>    Comma-separated package names (repeatable); default: all
  --offline            Do not touch the network; everything must already be in the cache
  --out <dir>          Output directory (default: vendor/packages)
  --cache <dir>        Cache directory (default: .cache/vendor-stack, or $VENDOR_STACK_CACHE)
  --mcdata-base <tgz>  Local copy of the npm minecraft-data base tarball (integrity-checked)
  --force              Rebuild even if the output tarball already matches the lock
  --strict             Treat a tarball SHA256 mismatch as an error (exit 2)
  --lock <file>        Lock file (default: scripts/vendor-stack.lock.json)
  -h, --help           Show this help

Exit codes: 0 ok, 1 error (tree mismatch, fetch failure, --check mismatch), 2 tarball mismatch with --strict.`

// ---------------------------------------------------------------- pure helpers

export function parseArgs (argv) {
  const o = { check: false, offline: false, force: false, strict: false, help: false, packages: [], out: null, cache: null, lock: null, mcdataBase: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const key = eq > 0 ? a.slice(0, eq) : a
    const inline = eq > 0 ? a.slice(eq + 1) : undefined
    const value = () => {
      if (inline !== undefined) return inline
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${key} needs a value`)
      return v
    }
    const flag = () => { if (inline !== undefined) throw new Error(`${key} takes no value`); return true }
    switch (key) {
      case '--check': o.check = flag(); break
      case '--offline': o.offline = flag(); break
      case '--force': o.force = flag(); break
      case '--strict': o.strict = flag(); break
      case '-h': case '--help': o.help = flag(); break
      case '--package': case '--packages':
        o.packages.push(...value().split(',').map((s) => s.trim()).filter(Boolean)); break
      case '--out': o.out = value(); break
      case '--cache': o.cache = value(); break
      case '--lock': o.lock = value(); break
      case '--mcdata-base': o.mcdataBase = value(); break
      default: throw new Error(`unknown argument: ${a}`)
    }
  }
  return o
}

const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const GIT_DATE = /^\d+ [+-]\d{4}$/
const RECIPES = new Set(['npm-pack', 'minecraft-data-overlay'])

export function validateLock (lock) {
  const fail = (msg) => { throw new Error(`invalid lock: ${msg}`) }
  if (!lock || lock.lockVersion !== 1) fail('lockVersion must be 1')
  if (!Array.isArray(lock.packages) || !lock.packages.length) fail('packages must be a non-empty array')
  const names = new Set()
  for (const p of lock.packages) {
    const at = `package ${p && p.name}`
    if (!p || typeof p.name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(p.name)) fail(`${at}: bad name`)
    if (names.has(p.name)) fail(`${at}: duplicate`)
    names.add(p.name)
    if (!/^https:\/\/[^\s]+\.git$/.test(p.repo || '')) fail(`${at}: repo must be an https .git URL`)
    if (!/^[A-Za-z0-9._/-]+$/.test(p.branch || '')) fail(`${at}: bad branch`)
    if (!p.base || !HEX40.test(p.base.commit || '')) fail(`${at}: base.commit must be a full SHA`)
    if (!Array.isArray(p.steps)) fail(`${at}: steps must be an array`)
    for (const s of [p.base, ...p.steps]) {
      if (!Number.isInteger(s.pr) || s.ref !== `refs/pull/${s.pr}/head`) fail(`${at}: ref must be refs/pull/<pr>/head`)
      if (!HEX40.test(s.commit || '')) fail(`${at}: PR #${s.pr} commit must be a full SHA`)
    }
    for (const s of p.steps) {
      if (s.op === 'merge') {
        if (typeof s.message !== 'string' || !s.message.trim()) fail(`${at}: merge #${s.pr} needs a message`)
        if (!GIT_DATE.test(s.date || '')) fail(`${at}: merge #${s.pr} date must look like "1797263152 +0300"`)
        for (const k of ['expectCommit', 'expectTree']) if (s[k] !== undefined && !HEX40.test(s[k])) fail(`${at}: merge #${s.pr} ${k}`)
      } else if (s.op !== 'fast-forward') fail(`${at}: unknown step op ${s.op}`)
    }
    if (!p.expect || !HEX40.test(p.expect.tree || '') || !HEX40.test(p.expect.head || '')) fail(`${at}: expect.head/tree must be full SHAs`)
    if (!p.recipe || !RECIPES.has(p.recipe.type)) fail(`${at}: unknown recipe ${p.recipe && p.recipe.type}`)
    if (p.recipe.type === 'minecraft-data-overlay') {
      const r = p.recipe
      if (!r.base || !r.base.package || !r.base.version || !/^https:\/\//.test(r.base.url || '') || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(r.base.integrity || '')) fail(`${at}: recipe.base url/integrity`)
      if (!r.dataDir || !r.edition || !r.version || !Array.isArray(r.addedFeatures) || typeof r.mcaiPatch !== 'string') fail(`${at}: recipe fields`)
    }
    if (p.fetch && p.fetch.sparse && !(Array.isArray(p.fetch.sparse) && p.fetch.sparse.every((s) => typeof s === 'string' && s.startsWith('/')))) fail(`${at}: sparse patterns must start with /`)
    const out = p.output || {}
    if (!/^[A-Za-z0-9._-]+\.tgz$/.test(out.file || '')) fail(`${at}: output.file must be a plain .tgz file name`)
    if (!HEX64.test(out.sha256 || '')) fail(`${at}: output.sha256`)
  }
  if (lock.mergeIdentity && (!lock.mergeIdentity.name || !/^[^<>\s]+@[^<>\s]+$/.test(lock.mergeIdentity.email || ''))) fail('mergeIdentity')
  return lock
}

export function selectPackages (lock, names) {
  if (!names || !names.length) return lock.packages
  const known = new Map(lock.packages.map((p) => [p.name, p]))
  const unknown = names.filter((n) => !known.has(n))
  if (unknown.length) throw new Error(`unknown package(s): ${unknown.join(', ')} (known: ${[...known.keys()].join(', ')})`)
  return lock.packages.filter((p) => names.includes(p.name))
}

/** Raw git commit object body for a merge (or any commit) with a fixed identity and date. */
export function buildCommitObject ({ tree, parents, name, email, date, message }) {
  if (!HEX40.test(tree)) throw new Error('bad tree id')
  const who = `${name} <${email}> ${date}`
  return `tree ${tree}\n` + parents.map((p) => `parent ${p}\n`).join('') +
    `author ${who}\ncommitter ${who}\n\n${message.replace(/\n*$/, '')}\n`
}

/** Git object id (SHA-1) of a loose object body. */
export function gitObjectId (type, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  return crypto.createHash('sha1').update(`${type} ${buf.length}\0`).update(buf).digest('hex')
}

export function sriSha512 (buf) {
  return 'sha512-' + crypto.createHash('sha512').update(buf).digest('base64')
}

export function parseGitVersion (text) {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text || '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null
}

export function versionAtLeast (v, min) {
  for (let i = 0; i < min.length; i++) {
    if ((v[i] || 0) > min[i]) return true
    if ((v[i] || 0) < min[i]) return false
  }
  return true
}

export function sparsePatternsText (patterns) {
  return patterns.map((p) => p.trim()).filter(Boolean).join('\n') + '\n'
}

/** Appends entries of `branch` whose name is missing from `base` (order kept). */
export function mergeFeatures (base, branch) {
  const have = new Set(base.map((x) => x.name))
  const list = base.slice()
  const added = []
  for (const x of branch) {
    if (!have.has(x.name)) { list.push(x); added.push(x.name); have.add(x.name) }
  }
  return { list, added }
}

/**
 * Port of node-minecraft-data bin/generate_data.js. `probe(loc, key)` returns
 * { json: true } when <loc><key>.json loads as JSON, { file } for another file
 * starting with "<key>.", or null.
 */
export function generateDataJs (dataPaths, probe) {
  return 'module.exports =\n{\n' + Object.keys(dataPaths).map((k1) =>
    "  '" + k1 + "': {\n" + Object.keys(dataPaths[k1]).map((k2) =>
      "    '" + k2 + "': {" + '\n' + Object.keys(dataPaths[k1][k2]).map((k3) => {
        const loc = `minecraft-data/data/${dataPaths[k1][k2][k3]}/`
        const r = probe(loc, k3)
        if (r && r.json) return `      get ${k3} () { return require("./${loc}${k3}.json") }`
        if (r && r.file) return `      ${k3}: __dirname + '/${loc}${r.file}'`
        throw new Error('file not found: ' + loc + k3)
      }).join(',\n') + '\n    }'
    ).join(',\n') + '\n  }'
  ).join(',\n') + '\n}\n'
}

export function stripBom (s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

// ---------------------------------------------------------------- tar (read-only, no deps)

function tarString (block, off, len) {
  const s = block.subarray(off, off + len)
  const z = s.indexOf(0)
  return s.subarray(0, z < 0 ? len : z).toString('utf8')
}

function tarNumber (block, off, len) {
  if (block[off] & 0x80) { // base-256
    let n = block[off] & 0x7f
    for (let i = 1; i < len; i++) n = n * 256 + block[off + i]
    return n
  }
  const s = block.subarray(off, off + len).toString('latin1').replace(/[\0 ]+/g, ' ').trim()
  return s ? parseInt(s, 8) : 0
}

/** Parses one 512-byte tar header; returns null for an all-zero (end) block. */
export function parseTarHeader (block) {
  if (block.length !== 512) throw new Error('tar: header must be 512 bytes')
  let zero = true
  for (let i = 0; i < 512; i++) if (block[i] !== 0) { zero = false; break }
  if (zero) return null
  let sum = 0
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : block[i]
  if (tarNumber(block, 148, 8) !== sum) throw new Error('tar: bad header checksum')
  const name = tarString(block, 0, 100)
  const ustar = block.subarray(257, 263).toString('latin1') === 'ustar\0' // POSIX ustar/pax; GNU uses that area differently
  const prefix = ustar ? tarString(block, 345, 155) : ''
  const type = block[156] === 0 ? '0' : String.fromCharCode(block[156])
  return { path: prefix ? `${prefix}/${name}` : name, mode: tarNumber(block, 100, 8), size: tarNumber(block, 124, 12), type }
}

/** Parses a pax extended header body ("<len> key=value\n" records). */
export function parsePax (buf) {
  const out = {}
  let pos = 0
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos)
    if (sp < 0) break
    const len = parseInt(buf.subarray(pos, sp).toString('latin1'), 10)
    if (!(len > 0)) break
    const rec = buf.subarray(sp + 1, pos + len).toString('utf8').replace(/\n$/, '')
    const eq = rec.indexOf('=')
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1)
    pos += len
  }
  return out
}

/** Strips `strip` leading components and rejects anything that could escape the target dir. */
export function safeTarPath (p, strip = 1) {
  if (/^[A-Za-z]:/.test(p) || p.startsWith('/') || p.startsWith('\\')) throw new Error(`tar: absolute path ${p}`)
  const parts = p.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.')
  if (parts.some((s) => s === '..' || s.includes(':'))) throw new Error(`tar: unsafe path ${p}`)
  const rest = parts.slice(strip)
  return rest.length ? rest.join('/') : null
}

class TarExtractor extends Writable {
  constructor (dest, strip) {
    super()
    this.dest = dest
    this.strip = strip
    this.hdr = Buffer.alloc(512)
    this.hdrLen = 0
    this.state = 'header'
    this.remaining = 0
    this.pad = 0
    this.entry = null
    this.pax = null
    this.longName = null
    this.files = 0
  }

  _write (chunk, _enc, cb) {
    try { this.feed(chunk); cb() } catch (err) { this.closeFd(); cb(err) }
  }

  _final (cb) {
    if (this.state !== 'header' || this.hdrLen !== 0) { this.closeFd(); return cb(new Error('tar: truncated archive')) }
    cb()
  }

  closeFd () { if (this.entry && this.entry.fd !== undefined) { fs.closeSync(this.entry.fd); this.entry.fd = undefined } }

  feed (chunk) {
    let off = 0
    while (off < chunk.length) {
      if (this.state === 'data') {
        const n = Math.min(this.remaining, chunk.length - off)
        this.sink(chunk.subarray(off, off + n))
        this.remaining -= n
        off += n
        if (this.remaining === 0) this.endEntry()
      } else if (this.state === 'pad') {
        const n = Math.min(this.pad, chunk.length - off)
        this.pad -= n
        off += n
        if (this.pad === 0) this.state = 'header'
      } else {
        const n = Math.min(512 - this.hdrLen, chunk.length - off)
        chunk.copy(this.hdr, this.hdrLen, off, off + n)
        this.hdrLen += n
        off += n
        if (this.hdrLen === 512) { this.hdrLen = 0; this.onHeader(parseTarHeader(this.hdr)) }
      }
    }
  }

  onHeader (h) {
    if (!h) return // end-of-archive padding
    const e = { type: h.type, size: h.size, chunks: null, fd: undefined }
    if (h.type === 'x' || h.type === 'g' || h.type === 'L') {
      e.chunks = []
    } else {
      const full = (this.pax && this.pax.path) || this.longName || h.path
      this.pax = null
      this.longName = null
      const rel = safeTarPath(full, this.strip)
      if (rel && (h.type === '0' || h.type === '7')) {
        const target = path.join(this.dest, ...rel.split('/'))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        e.fd = fs.openSync(target, 'w')
        this.files++
      } else if (rel && h.type === '5') {
        fs.mkdirSync(path.join(this.dest, ...rel.split('/')), { recursive: true })
      } else if (rel && h.type !== '5') {
        throw new Error(`tar: unsupported entry type ${h.type} for ${full}`)
      }
    }
    this.entry = e
    this.remaining = h.size
    this.pad = (512 - (h.size % 512)) % 512
    this.state = 'data'
    if (this.remaining === 0) this.endEntry()
  }

  sink (buf) {
    const e = this.entry
    if (e.chunks) e.chunks.push(Buffer.from(buf))
    else if (e.fd !== undefined) fs.writeSync(e.fd, buf)
  }

  endEntry () {
    const e = this.entry
    if (e.type === 'x') this.pax = parsePax(Buffer.concat(e.chunks))
    else if (e.type === 'L') this.longName = Buffer.concat(e.chunks).toString('utf8').replace(/\0+$/, '')
    this.closeFd()
    this.entry = null
    this.state = this.pad ? 'pad' : 'header'
  }
}

/** Extracts a .tgz (npm style: strips the first path component). Returns the number of files. */
export async function extractTarGz (file, dest, { strip = 1 } = {}) {
  fs.mkdirSync(dest, { recursive: true })
  const x = new TarExtractor(dest, strip)
  await pipeline(fs.createReadStream(file), zlib.createGunzip(), x)
  return x.files
}

export function sha256File (file) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(1 << 20)
    let n
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  } finally { fs.closeSync(fd) }
  return h.digest('hex')
}

// ---------------------------------------------------------------- minecraft-data overlay

/**
 * Port of the private mcdata packaging step: overlays one pc version from the branch checkout
 * onto the extracted npm minecraft-data package. `gitBlob(rel)` returns a raw blob from the
 * branch head (used for files outside the sparse checkout).
 */
export function applyMcdataOverlay ({ pkgDir, checkoutDir, gitBlob, recipe, head, log = () => {} }) {
  const { edition, version } = recipe
  const dst = path.join(pkgDir, ...recipe.dataDir.split('/'))
  const src = path.join(checkoutDir, 'data')
  fs.cpSync(path.join(src, edition, version), path.join(dst, edition, version), { recursive: true })

  const dpPath = path.join(dst, 'dataPaths.json')
  const dp = JSON.parse(fs.readFileSync(dpPath, 'utf8'))
  const branchDp = JSON.parse(fs.readFileSync(path.join(src, 'dataPaths.json'), 'utf8'))
  if (!branchDp[edition] || !branchDp[edition][version]) throw new Error(`branch dataPaths.json has no ${edition}["${version}"]`)
  dp[edition][version] = branchDp[edition][version]
  const fromBranch = []
  for (const [k, loc] of Object.entries(dp[edition][version])) {
    const dir = path.join(dst, ...loc.split('/'))
    if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.startsWith(k + '.'))) continue
    const rel = `data/${loc}/${k}.json`
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, k + '.json'), gitBlob(rel))
    fromBranch.push(rel)
    log(`  added from branch: ${rel}`)
  }
  fs.writeFileSync(dpPath, JSON.stringify(dp, null, 2))

  const fPath = path.join(dst, edition, 'common', 'features.json')
  const { list, added } = mergeFeatures(
    JSON.parse(fs.readFileSync(fPath, 'utf8')),
    JSON.parse(fs.readFileSync(path.join(src, edition, 'common', 'features.json'), 'utf8'))
  )
  if (JSON.stringify(added) !== JSON.stringify(recipe.addedFeatures)) {
    throw new Error(`added features differ from the lock: got [${added.join(', ')}]`)
  }
  fs.writeFileSync(fPath, JSON.stringify(list, null, 2))

  const jsonOk = new Map()
  const probe = (loc, key) => {
    const file = path.join(pkgDir, ...loc.split('/'), key + '.json')
    if (!jsonOk.has(file)) {
      let ok = false
      try { JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))); ok = true } catch {}
      jsonOk.set(file, ok)
    }
    if (jsonOk.get(file)) return { json: true }
    const hit = fs.readdirSync(path.join(pkgDir, ...loc.split('/'))).sort().find((f) => f.startsWith(key + '.'))
    return hit ? { file: hit } : null
  }
  const dataJs = generateDataJs(JSON.parse(fs.readFileSync(dpPath, 'utf8')), probe)
  fs.writeFileSync(path.join(pkgDir, 'data.js'), dataJs)

  const pjPath = path.join(pkgDir, 'package.json')
  const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'))
  pj.mcaiPatch = recipe.mcaiPatch.replace('{head}', head)
  fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2))
  return { fromBranch, added }
}

// ---------------------------------------------------------------- process helpers

function run (cmd, args, { cwd, input, env, buffer = false, allowFail = false, inheritStderr = false, shell = false } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    input,
    env: { ...process.env, ...env },
    encoding: buffer ? null : 'utf8',
    maxBuffer: 1 << 30,
    windowsHide: true,
    shell,
    stdio: ['pipe', 'pipe', inheritStderr ? 'inherit' : 'pipe']
  })
  if (r.error) throw r.error
  if (r.status !== 0 && !allowFail) {
    const err = r.stderr ? String(r.stderr).trim() : ''
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status})${err ? ': ' + err : ''}`)
  }
  return r
}

class Git {
  constructor (dir, { autocrlf, offline, attributesFile }) {
    this.dir = dir
    this.pre = ['-c', `core.autocrlf=${autocrlf}`, '-c', 'core.safecrlf=false', '-c', `core.attributesFile=${attributesFile}`,
      '-c', 'core.longpaths=true', '-c', 'advice.detachedHead=false', '-c', 'gc.auto=0']
    this.env = { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(offline ? { GIT_NO_LAZY_FETCH: '1' } : {}) }
  }

  run (args, opts = {}) { return run('git', [...this.pre, ...args], { cwd: this.dir, env: this.env, ...opts }) }
  out (args, opts) { return this.run(args, opts).stdout.trim() }
  ok (args) { return this.run(args, { allowFail: true }).status === 0 }
  // never lazy-fetch here: a promisor remote would otherwise fetch the commit one object at a time
  has (sha) { return this.run(['cat-file', '-e', `${sha}^{commit}`], { allowFail: true, env: { ...this.env, GIT_NO_LAZY_FETCH: '1' } }).status === 0 }
}

function resolveNpm () {
  const ep = process.env.npm_execpath
  if (ep && /^npm-cli\.c?js$/.test(path.basename(ep)) && fs.existsSync(ep)) return { cmd: process.execPath, pre: [ep] }
  const nodeDir = path.dirname(process.execPath)
  for (const c of [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ]) if (fs.existsSync(c)) return { cmd: process.execPath, pre: [c] }
  return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', pre: [], shell: process.platform === 'win32' }
}

function npmPack (packDir, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(destDir, { recursive: true })
  const npm = resolveNpm()
  const args = [...npm.pre, 'pack', packDir, '--ignore-scripts', '--pack-destination', destDir, '--json', '--loglevel=error']
  const env = { npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' }
  const r = npm.shell
    ? run(`${npm.cmd} ${args.map((a) => `"${a}"`).join(' ')}`, [], { cwd: destDir, env, shell: true })
    : run(npm.cmd, args, { cwd: destDir, env })
  const files = fs.readdirSync(destDir).filter((f) => f.endsWith('.tgz'))
  if (files.length !== 1) throw new Error(`npm pack produced ${files.length} tarballs: ${r.stdout}`)
  return path.join(destDir, files[0])
}

function npmVersion () {
  try {
    const npm = resolveNpm()
    const r = npm.shell
      ? run(`${npm.cmd} --version`, [], { shell: true, allowFail: true })
      : run(npm.cmd, [...npm.pre, '--version'], { allowFail: true })
    return r.stdout.trim() || 'unknown'
  } catch { return 'unknown' }
}

/** POSIX checkouts keep the executable bit; the reference was packed with 0644 files. */
function normalizeModes (dir) {
  if (process.platform === 'win32') return
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) { fs.chmodSync(p, 0o755); normalizeModes(p) } else if (ent.isFile()) fs.chmodSync(p, 0o644)
  }
}

// ---------------------------------------------------------------- build steps

function prepareRepo (pkg, cache, lock, opts) {
  const dir = path.join(cache, 'repos', pkg.name)
  const attributesFile = path.join(cache, 'empty-gitattributes')
  fs.mkdirSync(cache, { recursive: true })
  if (!fs.existsSync(attributesFile)) fs.writeFileSync(attributesFile, '')
  const autocrlf = (lock.reference && lock.reference.git && lock.reference.git['core.autocrlf']) || 'false'
  const git = new Git(dir, { autocrlf, offline: opts.offline, attributesFile })
  if (!fs.existsSync(path.join(dir, '.git'))) {
    if (opts.offline) throw new Error(`${pkg.name}: not in cache (${dir}); run once without --offline`)
    fs.mkdirSync(dir, { recursive: true })
    run('git', ['init', '-q', '--template=', dir], { env: { GIT_TERMINAL_PROMPT: '0' } })
  }
  const set = (k, v) => git.run(['config', '--local', k, v])
  set('core.autocrlf', autocrlf)
  set('core.safecrlf', 'false')
  set('gc.auto', '0')
  if (!git.ok(['remote', 'get-url', 'origin'])) git.run(['remote', 'add', 'origin', pkg.repo])
  else set('remote.origin.url', pkg.repo)
  const filter = pkg.fetch && pkg.fetch.filter
  if (filter) {
    set('core.repositoryformatversion', '1')
    set('extensions.partialClone', 'origin')
    set('remote.origin.promisor', 'true')
    set('remote.origin.partialclonefilter', filter)
  }
  const sparseFile = path.join(dir, '.git', 'info', 'sparse-checkout')
  if (pkg.fetch && pkg.fetch.sparse) {
    fs.mkdirSync(path.dirname(sparseFile), { recursive: true })
    fs.writeFileSync(sparseFile, sparsePatternsText(pkg.fetch.sparse))
    set('core.sparseCheckout', 'true')
    set('core.sparseCheckoutCone', 'false')
  } else {
    set('core.sparseCheckout', 'false')
    fs.rmSync(sparseFile, { force: true })
  }
  return git
}

function fetchCommits (pkg, git, opts, log) {
  const wanted = [pkg.base, ...pkg.steps]
  let missing = wanted.filter((s) => !git.has(s.commit))
  if (missing.length && opts.offline) {
    throw new Error(`${pkg.name}: missing commits in cache (${missing.map((s) => s.commit.slice(0, 10)).join(', ')}); run without --offline`)
  }
  const filterArgs = pkg.fetch && pkg.fetch.filter ? [`--filter=${pkg.fetch.filter}`] : []
  if (missing.length) {
    log(`  fetching ${missing.length} commit(s) from ${pkg.repo}`)
    git.run(['fetch', '--no-tags', '--quiet', ...filterArgs, 'origin', ...missing.map((s) => s.commit)], { allowFail: true, inheritStderr: true })
    missing = missing.filter((s) => !git.has(s.commit))
  }
  for (const s of missing) { // fallback: the PR ref itself
    log(`  fetching ${s.ref}`)
    git.run(['fetch', '--no-tags', '--quiet', ...filterArgs, 'origin', `+${s.ref}:refs/vendor-stack/pull/${s.pr}`], { inheritStderr: true })
    if (!git.has(s.commit)) throw new Error(`${pkg.name}: ${s.commit} not found (PR #${s.pr} head may have been force-pushed)`)
  }
  for (const s of wanted) git.run(['update-ref', `refs/vendor-stack/pr-${s.pr}`, s.commit])
}

function recreateBranch (pkg, git, lock, log) {
  const id = lock.mergeIdentity || { name: 'vendor-stack', email: 'vendor-stack@localhost' }
  let head = pkg.base.commit
  for (const s of pkg.steps) {
    if (s.op === 'fast-forward') {
      if (!git.ok(['merge-base', '--is-ancestor', head, s.commit])) throw new Error(`${pkg.name}: PR #${s.pr} is not a fast-forward of ${head.slice(0, 10)}`)
      head = s.commit
      log(`  fast-forward #${s.pr} -> ${head.slice(0, 10)}`)
      continue
    }
    const r = git.run(['merge-tree', '--write-tree', '--no-messages', head, s.commit], { allowFail: true })
    const tree = r.stdout.split('\n')[0].trim()
    if (r.status !== 0 || !HEX40.test(tree)) throw new Error(`${pkg.name}: merge of PR #${s.pr} has conflicts or failed: ${String(r.stderr || r.stdout).trim()}`)
    if (s.expectTree && tree !== s.expectTree) throw new Error(`${pkg.name}: merge #${s.pr} tree ${tree} != lock ${s.expectTree}`)
    const body = buildCommitObject({ tree, parents: [head, s.commit], name: id.name, email: id.email, date: s.date, message: s.message })
    head = git.out(['hash-object', '-t', 'commit', '-w', '--stdin'], { input: body })
    const same = s.expectCommit ? (head === s.expectCommit ? 'same commit as reference' : `differs from reference ${s.expectCommit.slice(0, 10)}`) : ''
    log(`  merge #${s.pr} -> ${head.slice(0, 10)} ${same}`)
  }
  git.run(['update-ref', `refs/heads/${pkg.branch}`, head])
  const tree = git.out(['rev-parse', `${head}^{tree}`])
  return { head, tree }
}

function checkout (pkg, git) {
  git.run(['symbolic-ref', 'HEAD', `refs/heads/${pkg.branch}`])
  fs.rmSync(path.join(git.dir, '.git', 'index'), { force: true })
  git.run(['checkout', '-f', '-q'])
  git.run(['clean', '-ffdxq'])
}

/** Why a fetch() failed, in one line: Node only says "fetch failed" and keeps the reason in `cause`. */
export function describeFetchError (err) {
  const c = err && err.cause
  const parts = [c && c.code, c && c.message && c.message !== err.message ? c.message : null].filter(Boolean)
  return parts.length ? parts.join(' ') : String((err && err.message) || err)
}

/**
 * Downloads one archive. A failed attempt is retried (network errors, HTTP 408 / 429 / 5xx) with 1 s, 3 s, ... pauses;
 * the final error names the URL, the reason and what to do next (C40: the bare "fetch failed" said none of it).
 * MCMATE_VENDOR_FETCH_ATTEMPTS=1 turns the retries off.
 */
export async function downloadArchive (url, { fetchImpl = fetch, attempts, delayMs = 1000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => {}, env = process.env } = {}) {
  const max = Math.max(1, Math.min(10, Number(attempts ?? env.MCMATE_VENDOR_FETCH_ATTEMPTS) || 3))
  let reason = ''
  for (let i = 1; i <= max; i++) {
    let retry = true
    try {
      const res = await fetchImpl(url)
      if (res.ok) return Buffer.from(await res.arrayBuffer())
      reason = `HTTP ${res.status}`
      retry = res.status === 408 || res.status === 429 || res.status >= 500
    } catch (err) { reason = describeFetchError(err) }
    if (!retry || i === max) break
    log(`  download failed (${reason}); retrying (${i}/${max - 1})`)
    await sleep(delayMs * 3 ** (i - 1))
  }
  throw new Error(`download ${url}: ${reason}. Check the network connection or proxy settings, or download that file yourself and pass --mcdata-base <file>`)
}

async function obtainMcdataBase (pkg, cache, opts, log) {
  const b = pkg.recipe.base
  const file = path.join(cache, 'downloads', path.basename(new URL(b.url).pathname))
  const valid = (f) => fs.existsSync(f) && sriSha512(fs.readFileSync(f)) === b.integrity
  if (valid(file)) return file
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (opts.mcdataBase) {
    if (!valid(opts.mcdataBase)) throw new Error(`--mcdata-base ${opts.mcdataBase} does not match ${b.integrity}`)
    fs.copyFileSync(opts.mcdataBase, file)
    return file
  }
  if (opts.offline) throw new Error(`${b.package} ${b.version} is not in the cache; run without --offline or pass --mcdata-base`)
  log(`  downloading ${b.url}`)
  const buf = await downloadArchive(b.url, { log })
  if (sriSha512(buf) !== b.integrity) throw new Error(`${b.package} ${b.version}: integrity mismatch`)
  fs.writeFileSync(file, buf)
  return file
}

async function buildPackage (pkg, lock, opts, log) {
  const res = { name: pkg.name, tree: '-', head: '-', tgz: '-', note: '' }
  const outFile = path.join(opts.out, pkg.output.file)
  if (!opts.force && fs.existsSync(outFile) && sha256File(outFile) === pkg.output.sha256) {
    res.tgz = 'match'
    res.note = 'already up to date (use --force to rebuild)'
    return res
  }
  log(`[${pkg.name}]`)
  const git = prepareRepo(pkg, opts.cache, lock, opts)
  fetchCommits(pkg, git, opts, log)
  const { head, tree } = recreateBranch(pkg, git, lock, log)
  res.head = head === pkg.expect.head ? 'match' : `differs (${head.slice(0, 10)})`
  if (tree !== pkg.expect.tree) {
    res.tree = 'MISMATCH'
    res.note = `tree ${tree} != lock ${pkg.expect.tree}`
    res.error = true
    return res
  }
  res.tree = 'match'
  checkout(pkg, git)

  let packDir = git.dir
  if (pkg.recipe.type === 'minecraft-data-overlay') {
    const base = await obtainMcdataBase(pkg, opts.cache, opts, log)
    packDir = path.join(opts.cache, 'work', pkg.name)
    fs.rmSync(packDir, { recursive: true, force: true })
    const n = await extractTarGz(base, packDir)
    log(`  extracted ${n} files from ${pkg.recipe.base.package} ${pkg.recipe.base.version}`)
    const gitBlob = (rel) => git.run(['cat-file', 'blob', `${head}:${rel}`], { buffer: true }).stdout
    const r = applyMcdataOverlay({ pkgDir: packDir, checkoutDir: git.dir, gitBlob, recipe: pkg.recipe, head, log })
    log(`  overlay: ${r.added.length} features added, ${r.fromBranch.length} file(s) taken from branch blobs`)
  }
  normalizeModes(packDir)
  const packed = npmPack(packDir, path.join(opts.cache, 'pack', pkg.name))
  const sha = sha256File(packed)
  fs.mkdirSync(opts.out, { recursive: true })
  const tmp = outFile + '.tmp'
  fs.copyFileSync(packed, tmp)
  fs.renameSync(tmp, outFile)
  res.tgz = sha === pkg.output.sha256 ? 'match' : 'differs'
  if (res.tgz !== 'match') res.note = `sha256 ${sha} (lock ${pkg.output.sha256.slice(0, 12)}...); content is verified by the tree hash`
  log(`  wrote ${outFile}`)
  return res
}

function checkPackage (pkg, opts) {
  const file = path.join(opts.out, pkg.output.file)
  if (!fs.existsSync(file)) return { name: pkg.name, tree: '-', head: '-', tgz: 'MISSING', note: file, error: true }
  const sha = sha256File(file)
  const ok = sha === pkg.output.sha256
  return { name: pkg.name, tree: '-', head: '-', tgz: ok ? 'match' : 'MISMATCH', note: ok ? '' : `sha256 ${sha}`, error: !ok }
}

export function formatTable (rows) {
  const cols = ['name', 'tree', 'head', 'tgz', 'note']
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)))
  const line = (r) => cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  ').trimEnd()
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join('\n')
}

export async function main (argv = process.argv.slice(2)) {
  let opts
  try { opts = parseArgs(argv) } catch (err) { console.error(err.message + '\n\n' + HELP); return 1 }
  if (opts.help) { console.log(HELP); return 0 }
  const lock = validateLock(JSON.parse(fs.readFileSync(path.resolve(opts.lock || DEFAULT_LOCK), 'utf8')))
  const pkgs = selectPackages(lock, opts.packages)
  opts.out = path.resolve(opts.out || DEFAULT_OUT)
  opts.cache = path.resolve(opts.cache || process.env.VENDOR_STACK_CACHE || DEFAULT_CACHE)
  const log = (m) => console.log(m)

  if (opts.check) {
    const rows = pkgs.map((p) => checkPackage(p, opts))
    console.log(formatTable(rows))
    return rows.some((r) => r.error) ? 1 : 0
  }

  const gv = parseGitVersion(run('git', ['--version']).stdout)
  if (!gv || !versionAtLeast(gv, MIN_GIT)) throw new Error(`git >= ${MIN_GIT.join('.')} is required`)
  const npmV = npmVersion()
  if (lock.reference && lock.reference.npm && npmV !== lock.reference.npm) {
    log(`note: npm ${npmV} differs from the reference npm ${lock.reference.npm}; tarball SHA256 may differ (advisory)`)
  }
  const rows = []
  for (const p of pkgs) {
    try { rows.push(await buildPackage(p, lock, opts, log)) } catch (err) {
      rows.push({ name: p.name, tree: '?', head: '?', tgz: '-', note: err.message.split('\n')[0], error: true })
    }
  }
  console.log('\n' + formatTable(rows))
  if (rows.some((r) => r.error)) return 1
  if (rows.some((r) => r.tgz === 'differs')) {
    console.log('\nwarning: some tarballs differ from the reference bytes. Their content is verified by the tree hash;\n' +
      'run `npm install` (not `npm ci`) once to refresh package-lock integrity, or use the reference npm version.')
    if (opts.strict) return 2
  }
  return 0
}

const invoked = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (invoked) {
  main().then((code) => { process.exitCode = code }, (err) => { console.error(`error: ${err.message}`); process.exitCode = 1 })
}
