// Codex 11 E10: the bundled modules of an installed mcmate package as one unit for the Colab VM.
//
// The installed npm package carries private copies of the Minecraft 26.3 PrismarineJS stack (scripts/vendor-stack.mjs
// builds them; their version numbers are the registry's, so only their content tells them apart). A Colab start packs
// the installed package and runs `npm install` on the VM. Anything the upload leaves out is fetched from the registry
// there: an unpatched copy that does not know 26.3 (prismarine-chunk: "chunkImplementations[...] is not a function").
//
//   bundleClosure(codeRoot)   every package folder npm shipped inside the installed package: the bundleDependencies and
//                             all their dependencies that live in the install's node_modules (nested ones included)
//   pinSpecs(...)             in the archive copy, a dependency spec that is not a version range (the vendored
//                             mineflayer asks for `github:PrismarineJS/node-minecraft-protocol#pc26_3`) becomes the exact
//                             version of the carried package it resolves to: else the VM's npm fetches that branch again
//                             and replaces the carried copy
//   bundleManifest(...)       per carried package: folder, name, version, content digest, pinned (written into code.tgz)
//   checkBundle(root, ...)    on the VM after `npm install`: every pinned package (vendor stack + pinned specs)
//                             unchanged, no other copy of a stack package anywhere, and 26.3 loads (mineflayer,
//                             minecraft-data, prismarine-chunk); other carried packages npm rearranged are only listed
//
// No network, no install; the same functions run on the device (pack), on the VM (agent) and in tools/g42.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

/** The packages of scripts/vendor-stack.lock.json (a test keeps the two equal; the lock is not in the npm package). */
export const VENDOR_STACK = Object.freeze(['minecraft-data', 'minecraft-protocol', 'mineflayer', 'prismarine-chunk', 'prismarine-physics'])
/** The Minecraft version the vendor stack exists for. */
export const STACK_VERSION = '26.3'
/** The manifest file at the top of code.tgz. */
export const BUNDLE_MANIFEST = '.mcmate-bundle.json'

const posix = (p) => p.split(path.sep).join('/')
const readPkg = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^﻿/, '')) } catch { return null } }

/** Node's lookup of `name` from `fromDir`, kept inside `codeRoot` (no exports maps involved). null = not installed. */
export function findPackageDir(fromDir, name, codeRoot) {
  const top = path.resolve(codeRoot)
  let d = path.resolve(fromDir)
  for (;;) {
    if (path.basename(d) !== 'node_modules') {
      const cand = path.join(d, 'node_modules', ...name.split('/'))
      if (fs.existsSync(path.join(cand, 'package.json'))) return cand
    }
    if (d === top) return null
    const up = path.dirname(d)
    if (up === d || !(up === top || up.startsWith(top + path.sep))) return null
    d = up
  }
}

/**
 * The package folders an installed package carries in its node_modules: bundleDependencies (and extra names, e.g.
 * the folders of patched files) and, transitively, every dependency, optional dependency and peer that resolves to a
 * folder inside `codeRoot/node_modules`. → sorted posix paths relative to codeRoot ('node_modules/...').
 */
export function bundleClosure(codeRoot, { extraDirs = [] } = {}) {
  const root = path.resolve(codeRoot)
  const pkg = readPkg(root) ?? {}
  const seen = new Set()
  const queue = []
  const add = (dir) => {
    if (!dir) return
    const rel = posix(path.relative(root, dir))
    if (!rel.startsWith('node_modules/') || seen.has(rel)) return
    seen.add(rel)
    queue.push(dir)
  }
  for (const n of Array.isArray(pkg.bundleDependencies) ? pkg.bundleDependencies : []) add(findPackageDir(root, String(n), root))
  for (const rel of extraDirs) if (fs.existsSync(path.join(root, rel, 'package.json'))) add(path.join(root, rel))
  while (queue.length) {
    const dir = queue.shift()
    const p = readPkg(dir) ?? {}
    const names = new Set([...Object.keys(p.dependencies ?? {}), ...Object.keys(p.optionalDependencies ?? {}), ...Object.keys(p.peerDependencies ?? {})])
    for (const n of names) add(findPackageDir(dir, n, root))
  }
  return [...seen].sort()
}

/** The carried folder a path belongs to (the deepest one; a nested node_modules belongs to none). null = none. */
export function ownerDir(dirs, rel) {
  let best = null
  for (const d of dirs) if ((rel === d || rel.startsWith(`${d}/`)) && (!best || d.length > best.length)) best = d
  if (!best) return null
  const rest = rel.slice(best.length + 1)
  return rest === 'node_modules' || rest.startsWith('node_modules/') ? null : best
}

/** Content digest of one package folder: its files (posix path + sha256), nested node_modules left out. */
export function digestFiles(files) {
  const h = crypto.createHash('sha256')
  for (const f of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) h.update(`${f.rel}\0${f.sha256}\n`)
  return h.digest('hex')
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

/** The same digest from disk (VM side): every regular file below `dir`, nested node_modules left out. */
export function digestDir(dir) {
  const files = []
  const walk = (abs, rel) => {
    let list
    try { list = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const d of list) {
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) { if (!(rel === '' && d.name === 'node_modules')) walk(path.join(abs, d.name), r) } else if (d.isFile()) files.push({ rel: r, sha256: sha(fs.readFileSync(path.join(abs, d.name))) })
    }
  }
  walk(dir, '')
  return { digest: digestFiles(files), files: files.length }
}

/** A dependency spec npm does not satisfy with an installed copy of the same version (git, github, URL, file, alias). */
export const notARange = (spec) => /[:/#]/.test(String(spec))

/**
 * Rewrites (in `entries`, the archive) the package.json of carried packages whose dependency spec is not a version
 * range and resolves to a carried package: the spec becomes that package's exact version.
 * → { pinned: Set of carried dirs that are the target of such a spec, rewritten: ['<dir>: <dep> <from> → <to>'] }
 */
export function pinSpecs(codeRoot, dirs, entries) {
  const carried = new Set(dirs)
  const pinned = new Set()
  const rewritten = []
  for (const e of entries) {
    const dir = e.path.endsWith('/package.json') ? e.path.slice(0, -'/package.json'.length) : null
    if (!dir || !carried.has(dir)) continue
    let p
    try { p = JSON.parse(e.data.toString('utf8').replace(/^\uFEFF/, '')) } catch { continue }
    let changed = false
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(p[field] ?? {})) {
        if (!notARange(spec)) continue
        const target = findPackageDir(path.join(codeRoot, ...dir.split('/')), name, codeRoot)
        const rel = target && posix(path.relative(codeRoot, target))
        if (!rel || !carried.has(rel)) continue
        const version = readPkg(target)?.version
        if (!version) continue
        p[field][name] = String(version)
        pinned.add(rel)
        rewritten.push(`${dir}: ${name} ${spec} -> ${version}`)
        changed = true
      }
    }
    if (changed) e.data = Buffer.from(`${JSON.stringify(p, null, 2)}\n`)
  }
  return { pinned, rewritten }
}

/** Manifest of the carried packages from the packed entries ({ path, data }) → { version, stack, packages: [...] }. */
export function bundleManifest(codeRoot, dirs, entries, { pinned = new Set() } = {}) {
  const per = new Map(dirs.map((d) => [d, []]))
  for (const e of entries) {
    const o = ownerDir(dirs, e.path)
    if (o) per.get(o).push({ rel: e.path.slice(o.length + 1), sha256: sha(e.data) })
  }
  const packages = dirs.map((d) => {
    const p = readPkg(path.join(codeRoot, d)) ?? {}
    const files = per.get(d)
    const name = String(p.name ?? '')
    return { dir: d, name, version: String(p.version ?? ''), digest: digestFiles(files), files: files.length, pinned: VENDOR_STACK.includes(name) || pinned.has(d) }
  })
  return { version: 1, stack: STACK_VERSION, packages }
}

/** Vendor stack packages the manifest does not carry (device check before a machine opens). */
export function missingStack(manifest) {
  const have = new Set((manifest?.packages ?? []).map((p) => p.name))
  return VENDOR_STACK.filter((n) => !have.has(n))
}

/** Every package folder below root/node_modules (nested ones too) → [{ dir: posix rel, name }]. */
function installedPackages(root) {
  const out = []
  const scan = (nm) => {
    let list
    try { list = fs.readdirSync(nm, { withFileTypes: true }) } catch { return }
    for (const d of list) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue
      const abs = path.join(nm, d.name)
      if (d.name.startsWith('@')) { scan(abs); continue }
      const p = readPkg(abs)
      if (p) out.push({ dir: posix(path.relative(root, abs)), name: String(p.name ?? '') })
      scan(path.join(abs, 'node_modules'))
    }
  }
  scan(path.join(root, 'node_modules'))
  return out
}

/**
 * Smoke test of the stack as the bot loads it: from packages/mcp to mineflayer (it loads and lists `version`), from
 * mineflayer to minecraft-data and prismarine-chunk; minecraft-data knows `version` and prismarine-chunk returns a
 * chunk class for it (the registry copy throws "chunkImplementations[...][...] is not a function").
 * → { ok, problems: [...] }
 */
export function smokeStack(root, { version = STACK_VERSION } = {}) {
  const problems = []
  const mcp = path.join(root, 'packages', 'mcp')
  const mf = findPackageDir(fs.existsSync(mcp) ? mcp : root, 'mineflayer', root)
  if (!mf) return { ok: false, problems: ['mineflayer: not installed'] }
  const req = createRequire(path.join(mf, 'package.json'))
  try {
    const tested = req(mf).testedVersions
    if (Array.isArray(tested) && !tested.includes(version)) problems.push(`mineflayer: ${version} not among its versions`)
  } catch (e) { problems.push(`mineflayer: ${String(e?.message ?? e).slice(0, 200)}`) }
  try {
    const data = req('minecraft-data')(version)
    if (!data?.version?.majorVersion) problems.push(`minecraft-data: no data for ${version}`)
  } catch (e) { problems.push(`minecraft-data(${version}): ${String(e?.message ?? e).slice(0, 200)}`) }
  try {
    const Chunk = req('prismarine-chunk')(version)
    if (typeof Chunk !== 'function') problems.push(`prismarine-chunk(${version}): no chunk class`)
  } catch (e) { problems.push(`prismarine-chunk(${version}): ${String(e?.message ?? e).slice(0, 200)}`) }
  return { ok: problems.length === 0, problems }
}

/**
 * VM check after `npm install` (agent op `stack`): every pinned package of the manifest (the vendor stack and the
 * targets of pinned specs) still at its folder with the same content, every copy of a vendor stack package in the
 * install is a carried one, and the smoke test passes. Other carried packages that npm moved or replaced by the same
 * registry release are listed in `rearranged` (not a failure: their version ranges are the registry's).
 * → { ok, checked, problems: ['<dir or name>: <why>'], rearranged: [...] }
 */
export function checkBundle(root, { smoke = true } = {}) {
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, BUNDLE_MANIFEST), 'utf8')) } catch { return { ok: false, checked: 0, problems: [`${BUNDLE_MANIFEST}: unreadable`] } }
  const pkgs = Array.isArray(manifest?.packages) ? manifest.packages : []
  const problems = []
  const rearranged = []
  for (const n of missingStack(manifest)) problems.push(`${n}: not carried`)
  const carried = new Map(pkgs.map((p) => [p.dir, p]))
  for (const p of pkgs) {
    const list = p.pinned || VENDOR_STACK.includes(p.name) ? problems : rearranged
    const abs = path.join(root, ...String(p.dir).split('/'))
    const cur = readPkg(abs)
    if (!cur) { list.push(`${p.dir}: missing`); continue }
    if (String(cur.name ?? '') !== p.name || String(cur.version ?? '') !== p.version) { list.push(`${p.dir}: ${cur.name}@${cur.version} instead of ${p.name}@${p.version}`); continue }
    const d = digestDir(abs)
    if (d.digest !== p.digest) list.push(`${p.dir}: content differs (${d.files} files, expected ${p.files})`)
  }
  for (const ip of installedPackages(root)) {
    if (VENDOR_STACK.includes(ip.name) && !carried.has(ip.dir)) problems.push(`${ip.dir}: ${ip.name} not from the package (registry copy)`)
  }
  if (smoke && !problems.length) problems.push(...smokeStack(root, { version: manifest.stack ?? STACK_VERSION }).problems)
  return { ok: problems.length === 0, checked: pkgs.length, problems, rearranged }
}
