// Görev 30 (DATA): the install root of a packaged install (npm / npx) and the CLI's write places.
// A checkout (git clone, unpacked source) is unchanged; a packaged install writes only below its data root (the user's
// data folder, or --root / MCMATE_ROOT) and reads program files from its code folder. Fake layouts only: nothing here
// touches the real user data folder, starts a process or writes outside a temp folder.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { main } from '../cli.mjs'
import { CODE_ROOT as KIND_CODE_ROOT, defaultRoot, userDataRoot } from '../install-kind.mjs'
import { CODE_ROOT, DEFAULT_ROOT, PACKAGED, codeFile, codeRootFor, resolveRoot } from '../mcmate/config-store.mjs'
import { servicePlan } from '../mcmate/service.mjs'
import { mcpLaunchPlan, mcpLayout } from '../mcmate/mcp-launch.mjs'
import { servicePlan as pluginServicePlan, voiceBridgeScript } from '../mcmate/plugin-service.mjs'
import { knowledgeCliFor } from '../mcmate/knowledge.mjs'
import { launchSpec } from '../plugin-build.mjs'
import { ROOT } from './layout.mjs'

const require = createRequire(import.meta.url)
const PATHS = require('../paths.cjs')
const SEND = require('../send-event.cjs')
const FIX = path.join(ROOT, 'tools', 'test', 'fixtures', 'mcmate')

const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '')
const fakeFs = (files) => {
  const set = new Set(files.map(norm))
  return (p) => set.has(norm(p)) || [...set].some((f) => f.startsWith(`${norm(p)}/`))
}
const under = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g30-data-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}

// A packaged install: code in a global node_modules folder, data in the user's data folder.
const CODE = path.resolve('/opt/npm/lib/node_modules/mcmate')
const DATA = path.resolve('/home/user/.local/share/mcmate')
const PKG = { packaged: true, codeRoot: CODE }
const PROFILES = {
  varsayilan: 'yerel', komut: 'node', argumanlar: ['mcp/dist/mcp-server.js', '--fast'],
  profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'McmateBot', AGENT_DB: 'bot/data/agent-local.sqlite' } },
}
const CODE_FILES = [
  path.join(CODE, 'packages', 'mcp', 'dist', 'mcp-server.js'),
  path.join(CODE, 'packages', 'bot', 'mcp-profiles.json'),
  path.join(CODE, 'packages', 'supervisor', 'package.json'),
  path.join(CODE, 'packages', 'voice', 'src', 'bridge.js'),
  path.join(CODE, 'node_modules', 'discord.js', 'package.json'),
]

test('g30 resolveRoot: --root > MCMATE_ROOT > defaultRoot; a checkout without them is the checkout (unchanged)', () => {
  assert.equal(PACKAGED, false)
  assert.equal(CODE_ROOT, DEFAULT_ROOT)
  assert.equal(CODE_ROOT, KIND_CODE_ROOT)
  assert.equal(resolveRoot(undefined, {}), DEFAULT_ROOT)
  assert.equal(resolveRoot(undefined, { MCMATE_ROOT: '' }), DEFAULT_ROOT)
  assert.equal(resolveRoot(undefined, { MCMATE_ROOT: '/y' }), path.resolve('/y'))
  assert.equal(resolveRoot('/x', { MCMATE_ROOT: '/y' }), path.resolve('/x'))
  assert.equal(resolveRoot(undefined, {}, () => DATA), DATA)
  assert.equal(resolveRoot(undefined, { MCMATE_ROOT: '/y' }, () => DATA), path.resolve('/y'))
})

test('g30 defaultRoot / userDataRoot on win32, darwin and linux (APPDATA / XDG_DATA_HOME set, missing, relative)', () => {
  const none = () => false
  const real = (p) => p
  const npm = { exists: none, realpath: real }
  const cases = [
    [{ platform: 'win32', env: { APPDATA: 'D:\\Roaming' }, home: 'C:\\Users\\Public' }, 'D:\\Roaming\\mcmate'],
    [{ platform: 'win32', env: {}, home: 'C:\\Users\\Public' }, 'C:\\Users\\Public\\AppData\\Roaming\\mcmate'],
    [{ platform: 'win32', env: { APPDATA: 'Roaming' }, home: 'C:\\Users\\Public' }, 'C:\\Users\\Public\\AppData\\Roaming\\mcmate'],
    [{ platform: 'darwin', env: { XDG_DATA_HOME: '/xdg' }, home: '/Users/Shared' }, '/Users/Shared/Library/Application Support/mcmate'],
    [{ platform: 'linux', env: { XDG_DATA_HOME: '/xdg' }, home: '/home/user' }, '/xdg/mcmate'],
    [{ platform: 'linux', env: {}, home: '/home/user' }, '/home/user/.local/share/mcmate'],
    [{ platform: 'linux', env: { XDG_DATA_HOME: 'rel' }, home: '/home/user' }, '/home/user/.local/share/mcmate'],
  ]
  for (const [probe, want] of cases) {
    assert.equal(userDataRoot(probe), want, JSON.stringify(probe))
    assert.equal(defaultRoot({ ...probe, ...npm, codeRoot: '/usr/lib/node_modules/mcmate' }), want, `npm ${JSON.stringify(probe)}`)
    assert.equal(defaultRoot({ ...probe, ...npm, codeRoot: '/home/user/.npm/_npx/ab12/node_modules/mcmate' }), want, `npx ${JSON.stringify(probe)}`)
    assert.equal(defaultRoot({ ...probe, ...npm, codeRoot: '/home/user/src/mcmate' }), '/home/user/src/mcmate', 'source tree')
  }
})

test('g30 service: a checkout writes the same definition as before (no MCMATE_ROOT; CLI below the root)', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const P = platform === 'win32' ? path.win32 : path.posix
    const root = platform === 'win32' ? 'C:\\src\\mcmate' : '/home/user/src/mcmate'
    const plan = servicePlan({ action: 'install', platform, root, node: platform === 'win32' ? 'C:\\node\\node.exe' : '/usr/bin/node', home: platform === 'win32' ? 'C:\\Users\\Public' : '/home/user', packaged: false })
    const text = plan.files.map((f) => f.content).join('\n')
    assert.doesNotMatch(text, /MCMATE_ROOT/, platform)
    assert.ok(text.includes(P.join(root, 'tools', 'cli.mjs')), platform)
    if (platform === 'linux') assert.deepEqual(plan.dirs, [])
  }
})

test('g30 service: a packaged install names MCMATE_ROOT in the definition and runs the CLI from the code folder', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const P = platform === 'win32' ? path.win32 : path.posix
    const root = platform === 'win32' ? 'C:\\Users\\Public\\AppData\\Roaming\\mcmate' : platform === 'darwin' ? '/Users/Shared/Library/Application Support/mcmate' : '/home/user/.local/share/mcmate'
    const codeRoot = platform === 'win32' ? 'C:\\Users\\Public\\AppData\\Roaming\\npm\\node_modules\\mcmate' : '/usr/local/lib/node_modules/mcmate'
    const plan = servicePlan({ action: 'install', platform, root, codeRoot, node: platform === 'win32' ? 'C:\\node\\node.exe' : '/usr/bin/node', home: platform === 'win32' ? 'C:\\Users\\Public' : platform === 'darwin' ? '/Users/Shared' : '/home/user', packaged: true })
    const text = plan.files.map((f) => f.content).join('\n')
    const cli = P.join(codeRoot, 'tools', 'cli.mjs')
    assert.ok(text.includes(cli), `${platform}: CLI from the code folder`)
    assert.ok(!text.includes(P.join(root, 'tools', 'cli.mjs')), `${platform}: no CLI below the data root`)
    if (platform === 'win32') assert.ok(text.includes(`set "MCMATE_ROOT=${root}"`))
    if (platform === 'linux') {
      assert.ok(text.includes(`Environment=MCMATE_ROOT=${root}`))
      assert.ok(plan.dirs.includes(root), 'systemd needs the working folder')
    }
    if (platform === 'darwin') assert.match(text, /<key>MCMATE_ROOT<\/key><string>\/Users\/Shared\/Library\/Application Support\/mcmate<\/string>/)
    // Files the service writes: the Windows launcher and the macOS logs below the data root, never in the code folder.
    for (const f of [...plan.files.map((x) => x.path), ...plan.dirs]) assert.ok(!under(f, codeRoot), `${platform}: ${f}`)
  }
  // % in a folder name is doubled for cmd.exe and systemd.
  const win = servicePlan({ action: 'install', platform: 'win32', root: 'C:\\Data\\a%b\\mcmate', codeRoot: 'C:\\npm\\node_modules\\mcmate', node: 'C:\\n.exe', home: 'C:\\Data\\a%b', packaged: true })
  assert.ok(win.files[0].content.includes('set "MCMATE_ROOT=C:\\Data\\a%%b\\mcmate"'))
})

test('g30 mcpLayout: a checkout is unchanged; a packaged root takes server and profiles from the code folder', () => {
  const checkout = path.resolve('/src/mcmate')
  const oss = mcpLayout(checkout, fakeFs([path.join(checkout, 'packages', 'mcp', 'package.json')]), { packaged: false })
  assert.equal(oss.installRoot, path.join(checkout, 'packages'))
  assert.equal(oss.server, path.join(checkout, 'packages', 'mcp', 'dist', 'mcp-server.js'))
  assert.equal(oss.profiles, path.join(checkout, 'packages', 'bot', 'mcp-profiles.json'))
  const exists = fakeFs(CODE_FILES)
  const p = mcpLayout(DATA, exists, PKG)
  assert.equal(p.oss, true)
  assert.equal(p.installRoot, DATA)
  assert.equal(p.server, path.join(CODE, 'packages', 'mcp', 'dist', 'mcp-server.js'))
  assert.equal(p.profiles, path.join(CODE, 'packages', 'bot', 'mcp-profiles.json'))
  // A user copy of the profiles in the data root wins.
  const own = mcpLayout(DATA, fakeFs([...CODE_FILES, path.join(DATA, 'bot', 'mcp-profiles.json')]), PKG)
  assert.equal(own.profiles, path.join(DATA, 'bot', 'mcp-profiles.json'))
})

test('g30 mcp launch (packaged): every path the server writes is below the data root, none in the code folder', () => {
  const exists = fakeFs(CODE_FILES)
  const plan = mcpLaunchPlan({ root: DATA, config: null, env: {}, execPath: 'node', exists, readFile: () => JSON.stringify(PROFILES), runtime: null, connection: null, code: PKG })
  assert.equal(plan.args[0], path.join(CODE, 'packages', 'mcp', 'dist', 'mcp-server.js'))
  assert.equal(plan.pluginEnv.MCMATE_ROOT, DATA)
  for (const k of ['AGENT_DB', 'MCMATE_NOTES_DIR', 'MCMATE_EVENT_HUB_KEY_FILE']) {
    assert.ok(under(plan.pluginEnv[k], DATA), `${k}=${plan.pluginEnv[k]}`)
    assert.ok(!under(plan.pluginEnv[k], CODE), `${k} not in the code folder`)
  }
  // Checkout: no MCMATE_ROOT is added (the old plan).
  const checkout = path.resolve('/src/mcmate')
  const cfiles = [path.join(checkout, 'packages', 'mcp', 'dist', 'mcp-server.js'), path.join(checkout, 'packages', 'bot', 'mcp-profiles.json')]
  const old = mcpLaunchPlan({ root: checkout, config: null, env: {}, execPath: 'node', exists: fakeFs(cfiles), readFile: () => JSON.stringify(PROFILES), runtime: null, connection: null, code: { packaged: false } })
  assert.equal(old.pluginEnv.MCMATE_ROOT, undefined)
  assert.equal(old.pluginEnv.AGENT_DB, path.join(checkout, 'packages', 'bot', 'data', 'agent-local.sqlite'))
})

test('g30 plugin service (packaged): hub key, bridge state and owner file below the data root; bridge script from the code', () => {
  const exists = fakeFs(CODE_FILES)
  const plan = pluginServicePlan({ root: DATA, configFile: path.join(DATA, 'config.json'), config: { channels: { web: { enabled: true } } }, execPath: 'node', env: {}, exists, code: PKG })
  for (const f of [plan.keyFile, plan.bridgeStateFile, plan.bridgeOwnerFile]) {
    assert.ok(under(f, DATA), f)
    assert.ok(!under(f, CODE), f)
  }
  assert.equal(plan.hub.args[plan.hub.args.indexOf('--root') + 1], DATA)
  assert.ok(plan.voice && !plan.voice.missing, JSON.stringify(plan.bridge))
  assert.equal(plan.voice.args[0], path.join(CODE, 'packages', 'voice', 'src', 'bridge.js'))
  assert.equal(plan.voice.env.MCMATE_ROOT, DATA)
  // Checkout: the code fallback is not used (a root without the bridge has none).
  assert.equal(voiceBridgeScript(DATA, exists, { packaged: false }), null)
})

test('g30 knowledge CLI and plugin launch (packaged): program files from the code, MCMATE_ROOT and key file in the data root', () => {
  const cli = knowledgeCliFor(DATA, { ...PKG, exists: fakeFs(CODE_FILES) })
  assert.ok(under(cli, CODE) && !under(cli, DATA), cli)
  assert.equal(knowledgeCliFor(path.resolve('/src/x'), { packaged: false }).startsWith(path.resolve('/src/x')), true)
  const spec = launchSpec({ server: { args: ['mcp'], env: {}, npmPackage: 'mcmate' }, serviceHook: { args: ['plugin', 'service', 'start', '--quiet'] } }, { launcher: 'local', root: DATA, codeRoot: CODE, execPath: 'node' })
  assert.equal(spec.mcp.args[0], path.join(CODE, 'tools', 'cli.mjs'))
  assert.equal(spec.mcp.env.MCMATE_ROOT, DATA)
  assert.ok(under(spec.keyFile, DATA) && !under(spec.keyFile, CODE))
})

test('g30 codeFile / codeRootFor: a checkout keeps its own files; packaged falls back to the code folder only for missing ones', () => {
  const rel = 'packages/supervisor/dist/index.js'
  assert.equal(codeFile(DATA, rel, { packaged: false, exists: () => false, codeRoot: CODE }), path.join(DATA, 'packages', 'supervisor', 'dist', 'index.js'))
  assert.equal(codeFile(DATA, rel, { packaged: true, exists: () => false, codeRoot: CODE }), path.join(CODE, 'packages', 'supervisor', 'dist', 'index.js'))
  assert.equal(codeFile(DATA, rel, { packaged: true, exists: () => true, codeRoot: CODE }), path.join(DATA, 'packages', 'supervisor', 'dist', 'index.js'))
  assert.equal(codeRootFor(DATA, { packaged: true, exists: () => false, codeRoot: CODE }), CODE)
  assert.equal(codeRootFor(DATA, { packaged: true, exists: fakeFs([path.join(DATA, 'packages', 'x')]), codeRoot: CODE }), DATA)
  assert.equal(codeRootFor(DATA, { packaged: false, exists: () => false, codeRoot: CODE }), DATA)
})

test('g30 paths.cjs: helper log folders and session summaries go below the data root when packaged; a checkout is unchanged', () => {
  assert.equal(PATHS.PAKETLI, false)
  const L = PATHS.layout(PATHS.KOK)
  assert.deepEqual(PATHS.logYollari({ paketli: false }), { SUP_LOG: L.SUP_LOG, MCP_LOG: L.MCP_LOG })
  assert.equal(PATHS.SUP_LOG, L.SUP_LOG)
  assert.equal(PATHS.MCP_LOG, L.MCP_LOG)
  assert.equal(PATHS.oturumLog({ env: {}, oss: false, paketli: false }), path.join(PATHS.KOK, 'loglar', 'oturumlar'))
  const env = { MCMATE_ROOT: DATA }
  const logs = PATHS.logYollari({ env, paketli: true })
  assert.equal(logs.SUP_LOG, path.join(DATA, 'data', 'logs', 'supervisor'))
  assert.equal(logs.MCP_LOG, path.join(DATA, 'data', 'logs', 'mcp'))
  assert.equal(PATHS.oturumLog({ env, paketli: true }), path.join(DATA, 'data', 'logs', 'sessions'))
  assert.equal(PATHS.oturumLog({ env: { ...env, MCMATE_SUPERVISOR_LOG: 'data/logs/supervisor' }, paketli: true }), path.join(DATA, 'data', 'logs', 'sessions'))
  assert.equal(PATHS.oturumLog({ env: { ...env, MCMATE_SESSION_SUMMARY_DIR: 'ozet' }, paketli: true }), path.join(DATA, 'ozet'))
  for (const p of [logs.SUP_LOG, logs.MCP_LOG]) assert.ok(!under(p, PATHS.KOD_KOKU))
  // Without MCMATE_ROOT a packaged install uses the user's data folder.
  assert.equal(PATHS.veriKoku({}, { paketli: true }), PATHS.userDataRoot({ env: {} }))
  assert.equal(PATHS.veriKoku({}, { paketli: false }), PATHS.KOK)
})

test('g30 send-event: key file root MCMATE_ROOT > MCAI_KOK > checkout (unchanged in a checkout)', () => {
  assert.equal(SEND.kokBul({ MCMATE_ROOT: '/a', MCAI_KOK: '/b' }), path.resolve('/a'))
  assert.equal(SEND.kokBul({ MCAI_KOK: '/b' }), path.resolve('/b'))
  assert.equal(SEND.kokBul({}), PATHS.KOK)
})

test('g30 setup creates a missing install root (first writer)', async (t) => {
  const root = path.join(tmp(t), 'deep', 'mcmate')
  assert.equal(fs.existsSync(root), false)
  const out = []
  const err = []
  const code = await main(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json')], {
    env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => err.push(s), interactive: false,
    spawnSync: () => ({ status: 0 }), runCommand: () => { throw new Error('no service manager in tests') },
    knowledgeRun: async () => ({ code: 0 }),
  })
  assert.equal(code, 0, err.join('\n'))
  assert.ok(fs.existsSync(path.join(root, 'config.json')))
})
