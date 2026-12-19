// Görev 30 (DATA) contract: every copy of the install-root rule gives the same answer.
// The rule (tools/install-kind.mjs) is repeated where a process may start without the CLI and without MCMATE_ROOT
// (packages cannot import tools/): tools/paths.cjs (CommonJS helpers), the supervisor (settings/paths.ts), the MCP
// server (knowledge/paths.ts) and the voice bridge (settings.js). The TypeScript copies are loaded from their sources
// (Node strips the types; they have no local imports), else from the build; a copy that cannot be loaded fails the
// test with MCMATE_TEST_REQUIRE_BUILD=1 and is skipped otherwise.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import * as tools from '../install-kind.mjs'
import { resolveRoot } from '../mcmate/config-store.mjs'
import { ROOT } from './layout.mjs'

const require = createRequire(import.meta.url)
const cjs = require('../paths.cjs')
const sendEvent = require('../send-event.cjs')

/** First loadable module among the candidates (relative to the checkout), or null with the reasons. */
async function load(candidates) {
  const reasons = []
  for (const rel of candidates) {
    const file = path.join(ROOT, ...rel.split('/'))
    if (!fs.existsSync(file)) { reasons.push(`${rel}: missing`); continue }
    try { return { mod: await import(pathToFileURL(file).href), file } } catch (e) { reasons.push(`${rel}: ${e?.code ?? e?.message ?? e}`) }
  }
  return { mod: null, reasons }
}

const COPIES = {
  supervisor: await load(['packages/supervisor/src/settings/paths.ts', 'supervisor/src/settings/paths.ts', 'packages/supervisor/dist/settings/paths.js', 'supervisor/dist/settings/paths.js']),
  mcp: await load(['packages/mcp/src/knowledge/paths.ts', 'minecraft-agent-mcp/src/knowledge/paths.ts', 'packages/mcp/dist/knowledge/paths.js', 'minecraft-agent-mcp/dist/knowledge/paths.js']),
  voice: await load(['packages/voice/src/settings.js', 'ses/src/settings.js']),
}

function copies(t) {
  const out = { tools, cjs }
  for (const [name, c] of Object.entries(COPIES)) {
    if (c.mod) { out[name] = c.mod; continue }
    const why = `${name} copy not loadable: ${c.reasons.join('; ')}`
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') assert.fail(why)
    t.diagnostic(why)
  }
  return out
}

const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '')
/** Fake file system: `.git` folders that exist and symlinks (realpath map); everything else is absent. */
function layout({ git = [], links = {}, missing = [] } = {}) {
  const gits = new Set(git.map((g) => `${norm(g)}/.git`))
  const linkMap = new Map(Object.entries(links).map(([k, v]) => [norm(k), v]))
  const gone = new Set(missing.map(norm))
  return {
    exists: (p) => gits.has(norm(p)),
    realpath: (p) => {
      if (gone.has(norm(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return linkMap.get(norm(p)) ?? p
    },
  }
}

const CLONE = '/home/user/src/mcmate'
const LAYOUTS = [
  { name: 'source checkout (git clone)', codeRoot: CLONE, fs: layout({ git: [CLONE] }), kind: 'git' },
  { name: 'source tree without .git (archive)', codeRoot: '/home/user/src/mcmate-0.1.1', fs: layout(), kind: 'source' },
  { name: 'Windows checkout', codeRoot: 'C:\\src\\mcmate', fs: layout({ git: ['C:\\src\\mcmate'] }), kind: 'git' },
  { name: 'global npm (linux)', codeRoot: '/usr/lib/node_modules/mcmate', fs: layout(), kind: 'npm' },
  { name: 'global npm (Windows)', codeRoot: 'C:\\Users\\Public\\AppData\\Roaming\\npm\\node_modules\\mcmate', fs: layout(), kind: 'npm' },
  { name: 'global npm (Homebrew node)', codeRoot: '/opt/homebrew/lib/node_modules/mcmate', fs: layout(), kind: 'npm' },
  { name: 'npm install inside a project', codeRoot: '/home/user/proj/node_modules/mcmate', fs: layout(), kind: 'npm' },
  { name: 'npx cache (POSIX)', codeRoot: '/home/user/.npm/_npx/0a1b2c3d/node_modules/mcmate', fs: layout(), kind: 'npx' },
  { name: 'npx cache (Windows)', codeRoot: 'C:\\Users\\Public\\AppData\\Local\\npm-cache\\_npx\\9f8e\\node_modules\\mcmate', fs: layout(), kind: 'npx' },
  { name: 'npm link to a clone', codeRoot: '/usr/lib/node_modules/mcmate', fs: layout({ git: [CLONE], links: { '/usr/lib/node_modules/mcmate': CLONE } }), kind: 'git' },
  { name: 'npm link to a tree without .git', codeRoot: '/usr/lib/node_modules/mcmate', fs: layout({ links: { '/usr/lib/node_modules/mcmate': '/home/user/src/plain' } }), kind: 'source' },
  { name: 'packaged folder that cannot be resolved', codeRoot: '/gone/node_modules/mcmate', fs: layout({ missing: ['/gone/node_modules/mcmate'] }), kind: 'npm' },
]
const ENVS = [
  { platform: 'win32', home: 'C:\\Users\\Public', env: { APPDATA: 'C:\\Users\\Public\\AppData\\Roaming' }, want: 'C:\\Users\\Public\\AppData\\Roaming\\mcmate' },
  { platform: 'win32', home: 'C:\\Users\\Public', env: { APPDATA: 'E:\\Profiles\\u' }, want: 'E:\\Profiles\\u\\mcmate' },
  { platform: 'win32', home: 'C:\\Users\\Public', env: {}, want: 'C:\\Users\\Public\\AppData\\Roaming\\mcmate' },
  { platform: 'win32', home: 'C:\\Users\\Public', env: { APPDATA: 'AppData\\Roaming' }, want: 'C:\\Users\\Public\\AppData\\Roaming\\mcmate' },
  { platform: 'win32', home: 'C:\\Users\\Public', env: { APPDATA: '   ' }, want: 'C:\\Users\\Public\\AppData\\Roaming\\mcmate' },
  { platform: 'darwin', home: '/Users/Shared', env: { XDG_DATA_HOME: '/Users/Shared/xdg' }, want: '/Users/Shared/Library/Application Support/mcmate' },
  { platform: 'darwin', home: '/Users/Shared', env: {}, want: '/Users/Shared/Library/Application Support/mcmate' },
  { platform: 'linux', home: '/home/user', env: { XDG_DATA_HOME: '/data/xdg' }, want: '/data/xdg/mcmate' },
  { platform: 'linux', home: '/home/user', env: {}, want: '/home/user/.local/share/mcmate' },
  { platform: 'linux', home: '/home/user', env: { XDG_DATA_HOME: 'relative/xdg' }, want: '/home/user/.local/share/mcmate' },
  { platform: 'freebsd', home: '/home/user', env: { XDG_DATA_HOME: '/x' }, want: '/x/mcmate' },
]

test('g30 contract: userDataRoot is the same in every copy (win32 / darwin / linux, variables set, missing, relative)', (t) => {
  const all = copies(t)
  for (const e of ENVS) {
    const probe = { platform: e.platform, env: e.env, home: e.home }
    for (const [name, m] of Object.entries(all)) assert.equal(m.userDataRoot(probe), e.want, `${name} ${JSON.stringify(probe)}`)
  }
})

test('g30 contract: installKind and defaultRoot agree for checkout, npm, npx and npm link layouts', (t) => {
  const all = copies(t)
  for (const l of LAYOUTS) {
    for (const [name, m] of Object.entries(all)) {
      assert.equal(m.installKind({ codeRoot: l.codeRoot, ...l.fs }), l.kind, `${name}: ${l.name}`)
      assert.equal(m.isPackagedKind(l.kind), l.kind === 'npm' || l.kind === 'npx', `${name}: isPackagedKind(${l.kind})`)
    }
    for (const e of ENVS) {
      const want = l.kind === 'npm' || l.kind === 'npx' ? e.want : l.codeRoot
      const probe = { codeRoot: l.codeRoot, ...l.fs, platform: e.platform, env: e.env, home: e.home }
      for (const [name, m] of Object.entries(all)) assert.equal(m.defaultRoot(probe), want, `${name}: ${l.name} on ${e.platform} ${JSON.stringify(e.env)}`)
    }
  }
})

test('g30 contract: MCMATE_ROOT wins in every root finder; without it this checkout is the root (source install unchanged)', (t) => {
  copies(t)
  const sup = COPIES.supervisor.mod
  const mcp = COPIES.mcp.mod
  const voice = COPIES.voice.mod
  const finders = {
    'config-store resolveRoot': (env) => resolveRoot(undefined, env),
    'paths.cjs veriKoku': (env) => cjs.veriKoku(env),
    'send-event kokBul': (env) => sendEvent.kokBul(env),
    ...(sup ? { 'supervisor rootDir': (env) => sup.rootDir(env) } : {}),
    ...(mcp ? { 'mcp dataRoot': (env) => mcp.dataRoot(env) } : {}),
    ...(voice ? { 'voice rootDir': (env) => voice.rootDir(env) } : {}),
  }
  const given = path.resolve('/srv/mcmate-root')
  for (const [name, f] of Object.entries(finders)) {
    assert.equal(f({ MCMATE_ROOT: given, MCAI_KOK: path.resolve('/older') }), given, `${name}: MCMATE_ROOT`)
    assert.equal(f({ MCMATE_ROOT: '/srv/x/../mcmate-root' }), given, `${name}: resolved`)
    assert.equal(path.resolve(f({})), path.resolve(ROOT), `${name}: default is this checkout`)
    assert.equal(path.resolve(f({ MCMATE_ROOT: '' })), path.resolve(ROOT), `${name}: empty MCMATE_ROOT is not set`)
  }
})
