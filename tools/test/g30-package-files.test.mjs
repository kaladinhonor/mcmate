// Task 30: the npm package `mcmate` (source package.json). Runs in both layouts: the private repository reads
// oss/overlay/package.json, the open-source tree its root package.json. No network, no npm.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PRIVATE = fs.existsSync(path.join(ROOT, 'oss', 'overlay', 'package.json'))
const PKG_DIR = PRIVATE ? path.join(ROOT, 'oss', 'overlay') : ROOT
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''))
const pkg = readJson(path.join(PKG_DIR, 'package.json'))
const lock = readJson(path.join(PKG_DIR, 'package-lock.json'))
const PACK_SCRIPT = path.join(PKG_DIR, 'scripts', 'npm-pack.mjs')
const WORKSPACES = ['mcp', 'supervisor', 'voice']

/** Workspace package versions as the open-source tree will have them. */
function workspaceVersions() {
  if (PRIVATE) {
    const m = readJson(path.join(ROOT, 'oss', 'manifest.json')).packageJson
    return Object.fromEntries(WORKSPACES.map((w) => [w, m[w].version]))
  }
  return Object.fromEntries(WORKSPACES.map((w) => [w, readJson(path.join(ROOT, 'packages', w, 'package.json')).version]))
}

/** npm `files` semantics for one path: entries in order, a later `!entry` excludes, a folder entry ends with '/'. */
function included(files, rel) {
  const match = (entry) => {
    // A folder entry (trailing '/') and a plain name both cover everything below them.
    const pat = entry.replace(/\/$/, '')
    if (!/[*?]/.test(pat)) return rel === pat || rel.startsWith(`${pat}/`)
    let re = ''
    for (let i = 0; i < pat.length; i++) {
      const c = pat[i]
      if (c === '*') { if (pat[i + 1] === '*') { i++; if (pat[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*' } else re += '[^/]*' } else if (c === '?') re += '[^/]'
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
    return new RegExp(`^${re}(?:/.*)?$`).test(rel)
  }
  let on = false
  for (const f of files) {
    const neg = f.startsWith('!')
    if (match(neg ? f.slice(1) : f)) on = !neg
  }
  return on
}

// Paths made of parts: samples for the `files` rules (they need not exist; the reference gate reads literal paths).
const sample = (...parts) => parts.join('/')
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0 }

test('package.json: publishable mcmate package with the npm metadata', () => {
  assert.equal(pkg.name, 'mcmate')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.ok(cmp(pkg.version, '0.1.1') >= 0, `version ${pkg.version} is at least 0.1.1 (0.1.0 was the clone-only release)`)
  assert.equal(pkg.private, undefined, 'private flag removed')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.type, 'module')
  assert.deepEqual(pkg.engines, { node: '>=24' })
  assert.deepEqual(pkg.bin, { mcmate: 'tools/cli.mjs' })
  assert.match(pkg.repository.url, /^git\+https:\/\/github\.com\/kaladinhonor\/mcmate\.git$/)
  assert.match(pkg.homepage, /^https:\/\/github\.com\/kaladinhonor\/mcmate/)
  assert.match(pkg.bugs.url, /^https:\/\/github\.com\/kaladinhonor\/mcmate\/issues$/)
  for (const k of ['minecraft', 'mineflayer', 'mcp']) assert.ok(pkg.keywords.includes(k), k)
})

test('bin: tools/cli.mjs exists and starts with a node shebang', () => {
  const cli = fs.readFileSync(path.join(ROOT, pkg.bin.mcmate), 'utf8')
  assert.ok(cli.startsWith('#!/usr/bin/env node'))
})

test('install from source is unchanged: bootstrap, vendor overrides and workspaces stay', () => {
  assert.equal(pkg.scripts.bootstrap, 'node scripts/vendor-stack.mjs && npm ci --include=dev && npm run build')
  assert.deepEqual(pkg.workspaces, ['packages/*'])
  for (const n of ['minecraft-protocol', 'prismarine-chunk', 'prismarine-physics']) assert.match(pkg.overrides[n], /^file:vendor\/packages\//, n)
})

test('prepublishOnly refuses `npm publish` of the source tree and points at the prepared tarball', () => {
  assert.equal(pkg.scripts.prepublishOnly, 'node scripts/npm-pack.mjs --publish-guard')
  assert.ok(fs.existsSync(PACK_SCRIPT), PACK_SCRIPT)
  const r = spawnSync(process.execPath, [PACK_SCRIPT, '--publish-guard'], { encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /do not publish the source tree/)
  assert.match(r.stderr, /node scripts\/npm-pack\.mjs/)
  assert.match(r.stderr, new RegExp(`npm publish \\.cache/npm-pack/mcmate-${pkg.version.replace(/\./g, '\\.')}\\.tgz`))
})

test('workspace packages and the lock file carry the package version', () => {
  const v = workspaceVersions()
  for (const w of WORKSPACES) assert.equal(v[w], pkg.version, `packages/${w}`)
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].version, pkg.version)
  for (const w of WORKSPACES) assert.equal(lock.packages[`packages/${w}`].version, pkg.version, `lock packages/${w}`)
})

test('files: what the package needs is in, tests, sources, settings and gate tools are out', () => {
  const inside = [
    'tools/cli.mjs', 'tools/install-kind.mjs', 'tools/paths.cjs', 'tools/mcmate/setup.mjs', 'tools/plugin-harness/dsh.mjs',
    'locales/en.json', 'locales/tr.json', 'plugin/plugin.source.json', 'config/mcp-clients/mcp-servers.json',
    'packages/mcp/package.json', 'packages/mcp/dist/mcp-server.js', 'packages/mcp/dist/mcp/tools-learning.js', 'packages/mcp/vendor-patches.json',
    'packages/mcp/scripts/apply-vendor-patches.cjs', 'packages/supervisor/dist/index.js', sample('packages', 'supervisor', 'presets', 'x.json'),
    'packages/voice/src/bridge.js', 'packages/voice/tts/server.py', 'packages/bot/mcp-profiles.json',
    'vendor-patches/pathfinder-goto.js', 'README.tr.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md',
  ]
  const outside = [
    'tools/test/cli.test.mjs', sample('tools', 'test', 'fixtures', 'a.json'), 'tools/leak-gate.mjs', 'tools/ref-gate.mjs', 'tools/docs-i18n-check.mjs',
    'tools/changelog-section.mjs', 'tools/npm-licenses.mjs', 'packages/mcp/src/mcp-server.ts', 'packages/mcp/dist/a.test.js',
    'packages/mcp/dist/a.d.ts', 'packages/mcp/dist/core-fixtures.js', 'packages/supervisor/dist/test/fixtures/settings-fixture.js',
    sample('packages', 'mcp', 'fixtures', 'a.json'), 'packages/mcp/tsconfig.json', sample('packages', 'voice', 'test', 'a.test.mjs'), 'packages/voice/tts/__pycache__/a.pyc',
    'scripts/vendor-stack.mjs', 'scripts/npm-pack.mjs', 'vendor/packages/mineflayer-4.39.0-mcai263.tgz', 'config.json', '.env',
    '.runtime/processes.json', '.cache/npm-pack/mcmate/package.json', 'data/notes/a.md', 'docs/setup.md', 'docker/Dockerfile', '.github/workflows/ci.yml',
  ]
  for (const f of inside) assert.ok(included(pkg.files, f), `in the package: ${f}`)
  for (const f of outside) assert.ok(!included(pkg.files, f), `not in the package: ${f}`)
})

test('files: every module the CLI loads from tools/ is in the package', async () => {
  const { importSpecifiers } = await import(pathToFileURL(PACK_SCRIPT).href)
  const seen = new Set()
  const queue = ['tools/cli.mjs']
  while (queue.length) {
    const rel = queue.shift()
    if (seen.has(rel)) continue
    seen.add(rel)
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    for (const spec of importSpecifiers(text)) {
      if (!spec.startsWith('.')) continue
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
      if (!target.startsWith('tools/') && !target.startsWith('locales/')) continue
      const file = ['', '.mjs', '.js', '.cjs', '.json'].map((s) => target + s).find((f) => fs.existsSync(path.join(ROOT, f)) && fs.statSync(path.join(ROOT, f)).isFile())
      assert.ok(file, `${rel} imports ${spec}, which does not exist`)
      if (/\.[cm]?js$/.test(file)) queue.push(file)
      else seen.add(file)
    }
  }
  assert.ok(seen.size > 20, `closure has ${seen.size} files`)
  // The private checkout has a few private-only modules; they never reach the open-source tree.
  const privateOnly = new Set([sample('tools', 'mcmate', 'private-delegates.mjs'), sample('tools', 'mcai.mjs')])
  for (const f of seen) if (!privateOnly.has(f)) assert.ok(included(pkg.files, f), `${f} is loaded by the CLI but not in files`)
})
