// Görev 30 (DATA): install (data) root of a packaged install (npm / npx) and the supervisor's write places.
// A checkout keeps everything as before; a packaged install writes only below its data root and reads the shipped
// files (bot rules, MCP profiles, MCP build) from the code folder. Pure path functions with fake file systems only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { defaultRoot, installKind, isPackagedCode, rootDir, userDataRoot } from '../settings/paths.js'
import { BOT_CODE_DIR, BOT_DIR, CODE_PACKAGE_ROOT, CODE_ROOT, INSTALL_ROOT, LOG_DIR, MC_AI_ROOT, PACKAGED, botDosyasi, kurulumKokuBul, ossDuzeni, profilYollariniCoz, supervisorLogDir } from '../config.js'

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
const fakeFs = (files: string[]) => {
  const set = new Set(files.map(norm))
  return (p: string) => set.has(norm(p))
}
const under = (child: string, parent: string) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

test('g30: this checkout is not a packaged install; the roots are the checkout (source install unchanged)', () => {
  assert.equal(PACKAGED, false)
  assert.equal(INSTALL_ROOT, kurulumKokuBul(process.env))
  if (!process.env.MCMATE_ROOT && !process.env.MCAI_KOK) {
    assert.equal(INSTALL_ROOT, CODE_ROOT)
    assert.equal(MC_AI_ROOT, CODE_PACKAGE_ROOT)
    assert.equal(BOT_DIR, BOT_CODE_DIR)
    assert.equal(LOG_DIR, path.join(MC_AI_ROOT, 'supervisor', 'loglar'))
  }
  assert.equal(rootDir({}), CODE_ROOT)
  assert.equal(rootDir({ MCMATE_ROOT: '  ' }), CODE_ROOT)
})

test('g30: MCMATE_ROOT wins over the default root; MCAI_KOK is the older name (kurulumKokuBul)', () => {
  const r = path.resolve('/data/mcmate-x')
  assert.equal(rootDir({ MCMATE_ROOT: r }), r)
  assert.equal(kurulumKokuBul({ MCMATE_ROOT: r, MCAI_KOK: path.resolve('/other') }), r)
  assert.equal(kurulumKokuBul({ MCAI_KOK: r }), r)
})

test('g30: installKind and defaultRoot for checkout, global npm, npx and npm link (fake layouts)', () => {
  const env = { APPDATA: 'C:\\Users\\Public\\AppData\\Roaming', XDG_DATA_HOME: '' }
  const git = '/home/user/src/mcmate'
  const exists = fakeFs([`${git}/.git`])
  const realpath = (p: string) => (norm(p) === '/usr/lib/node_modules/mcmate' ? git : p)
  assert.equal(installKind({ codeRoot: git, exists, realpath: (p) => p }), 'git')
  assert.equal(installKind({ codeRoot: '/opt/mcmate', exists, realpath: (p) => p }), 'source')
  assert.equal(installKind({ codeRoot: '/usr/local/lib/node_modules/mcmate', exists, realpath: (p) => p }), 'npm')
  assert.equal(installKind({ codeRoot: '/home/user/.npm/_npx/1a2b/node_modules/mcmate', exists, realpath: (p) => p }), 'npx')
  assert.equal(installKind({ codeRoot: '/usr/lib/node_modules/mcmate', exists, realpath }), 'git', 'npm link of a clone is the clone')
  assert.equal(defaultRoot({ codeRoot: git, exists, realpath: (p) => p, platform: 'linux', env: {}, home: '/home/user' }), git)
  assert.equal(defaultRoot({ codeRoot: '/usr/local/lib/node_modules/mcmate', exists, realpath: (p) => p, platform: 'linux', env: {}, home: '/home/user' }), '/home/user/.local/share/mcmate')
  assert.equal(defaultRoot({ codeRoot: 'C:\\npm\\node_modules\\mcmate', exists, realpath: (p) => p, platform: 'win32', env, home: 'C:\\Users\\Public' }), 'C:\\Users\\Public\\AppData\\Roaming\\mcmate')
  assert.equal(isPackagedCode({ codeRoot: '/x/_npx/9/node_modules/mcmate', exists, realpath: (p) => p }), true)
  assert.equal(userDataRoot({ platform: 'darwin', env: {}, home: '/Users/Shared' }), '/Users/Shared/Library/Application Support/mcmate')
  assert.equal(userDataRoot({ platform: 'linux', env: { XDG_DATA_HOME: 'rel/x' }, home: '/home/user' }), '/home/user/.local/share/mcmate')
  assert.equal(userDataRoot({ platform: 'win32', env: { APPDATA: '' }, home: 'C:\\Users\\Public' }), 'C:\\Users\\Public\\AppData\\Roaming\\mcmate')
})

test('g30: packaged supervisor log folder is <root>/data/logs/supervisor; a checkout keeps <package root>/supervisor/loglar', () => {
  const root = path.resolve('/home/user/.local/share/mcmate')
  const code = path.resolve('/usr/lib/node_modules/mcmate')
  const log = supervisorLogDir(true, root, root)
  assert.equal(log, path.join(root, 'data', 'logs', 'supervisor'))
  assert.ok(under(log, root) && !under(log, code))
  assert.equal(supervisorLogDir(false, '/c', path.join('/c', 'packages')), path.join('/c', 'packages', 'supervisor', 'loglar'))
})

test('g30: shipped bot files come from the code folder when packaged and missing in the data root; a user copy wins', () => {
  const code = path.join(path.resolve('/code'), 'bot')
  const exists = fakeFs([path.join(code, 'CLAUDE.md'), path.join(code, 'mcp-profiles.json'), path.join(BOT_DIR, 'mcp-profiles.json')])
  assert.equal(botDosyasi('CLAUDE.md', BOT_DIR, exists, code, true), path.join(code, 'CLAUDE.md'))
  assert.equal(botDosyasi('mcp-profiles.json', BOT_DIR, exists, code, true), path.join(BOT_DIR, 'mcp-profiles.json'))
  // Neither has it: the install's own path (the error names the folder the user can fill).
  assert.equal(botDosyasi('notifications.json', BOT_DIR, exists, code, true), path.join(BOT_DIR, 'notifications.json'))
  // A checkout (packaged = false) reads only the folder asked for, also when another folder has the file.
  assert.equal(botDosyasi('CLAUDE.md', BOT_DIR, exists, code, false), path.join(BOT_DIR, 'CLAUDE.md'))
  // Another folder passed by a caller (tests, legacy tools) is never redirected.
  assert.equal(botDosyasi('CLAUDE.md', '/elsewhere', exists, code, true), path.join('/elsewhere', 'CLAUDE.md'))
})

test('g30: packaged profile: script arguments from the code, data paths (AGENT_DB, MCMATE_LOG_DIR) under the data root', () => {
  const data = path.resolve('/home/user/.local/share/mcmate')
  const codePkg = path.resolve('/usr/lib/node_modules/mcmate/packages')
  const exists = fakeFs([path.join(codePkg, 'mcp', 'dist', 'mcp-server.js')])
  const r = profilYollariniCoz(['mcp/dist/mcp-server.js', '--fast'], { AGENT_DB: 'bot/data/agent-local.sqlite', MCMATE_LOG_DIR: 'data/logs/mcp', MINECRAFT_HOST: '127.0.0.1' }, data, codePkg, exists)
  assert.deepEqual(r.argumanlar, [path.join(codePkg, 'mcp', 'dist', 'mcp-server.js'), '--fast'])
  for (const k of ['AGENT_DB', 'MCMATE_LOG_DIR']) assert.ok(under(r.env[k]!, data) && !under(r.env[k]!, codePkg), k)
  // G31: a profile file that still uses the old name gets the same path treatment.
  const eski = profilYollariniCoz(['mcp/dist/mcp-server.js'], { MCAI_LOG_DIR: 'data/logs/mcp' }, data, codePkg, exists)
  assert.ok(under(eski.env.MCAI_LOG_DIR!, data), 'MCAI_LOG_DIR')
  assert.equal(r.env.MINECRAFT_HOST, '127.0.0.1')
  // A user copy of the script below the data root still wins; a checkout (kodKok null) is the old rule.
  const own = fakeFs([path.join(data, 'mcp', 'dist', 'mcp-server.js')])
  assert.equal(profilYollariniCoz(['mcp/dist/mcp-server.js'], {}, data, codePkg, own).argumanlar[0], path.join(data, 'mcp', 'dist', 'mcp-server.js'))
  assert.equal(profilYollariniCoz(['mcp/dist/mcp-server.js'], {}, data, null, exists).argumanlar[0], path.join(data, 'mcp', 'dist', 'mcp-server.js'))
})

test('g30: a packaged data root counts as the open-source layout (name file, settings server)', () => {
  const data = path.resolve('/data/mcmate')
  const code = path.resolve('/npm/node_modules/mcmate')
  const exists = fakeFs([path.join(code, 'packages', 'supervisor', 'package.json')])
  assert.equal(ossDuzeni(data, exists, true, code), true)
  assert.equal(ossDuzeni(data, exists, false, code), false)
})
