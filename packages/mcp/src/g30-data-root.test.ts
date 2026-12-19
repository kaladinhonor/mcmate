// Görev 30 (DATA): the MCP server's data root and default write places. A checkout is unchanged (file log beside the
// package, knowledge library in the checkout); a packaged install (npm / npx) writes only below its data root.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { dataRoot, defaultRoot, installKind, installRoot, isPackagedCode, knowledgeDir, mcpPackageDir, userDataRoot } from './knowledge/paths.js'
import { DEFAULT_LOG_DIR, defaultLogDir } from './mcp-log.js'
import { DEFAULT_PERMISSION_FILE, defaultPermissionFile } from './real-server-lock.js'

const under = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

test('g30: this checkout is not packaged; defaults are the old places', () => {
  assert.equal(isPackagedCode(), false)
  assert.equal(DEFAULT_LOG_DIR, path.resolve(mcpPackageDir(), '..', 'loglar', 'mcp'))
  assert.equal(DEFAULT_PERMISSION_FILE, path.resolve(mcpPackageDir(), '..', 'bot', 'GERCEK-IZIN.txt'))
  assert.equal(dataRoot({}), installRoot())
  assert.equal(knowledgeDir({}), path.join(installRoot(), 'data', 'knowledge'))
})

test('g30: MCMATE_ROOT is the data root (knowledge library); MCMATE_KNOWLEDGE_DIR still wins', () => {
  const r = path.resolve('/srv/mcmate-data')
  assert.equal(dataRoot({ MCMATE_ROOT: r }), r)
  assert.equal(knowledgeDir({ MCMATE_ROOT: r }), path.join(r, 'data', 'knowledge'))
  assert.equal(knowledgeDir({ MCMATE_ROOT: r, MCMATE_KNOWLEDGE_DIR: 'kb' }), path.join(r, 'kb'))
  assert.equal(knowledgeDir({ MCMATE_KNOWLEDGE_DIR: path.resolve('/abs/kb') }), path.resolve('/abs/kb'))
})

test('g30: packaged file log and permission file go below the data root, never into the package', () => {
  const pkg = path.resolve('/usr/lib/node_modules/mcmate/packages/mcp')
  const data = path.resolve('/home/user/.local/share/mcmate')
  const log = defaultLogDir({ MCMATE_ROOT: data }, true, pkg)
  assert.equal(log, path.join(data, 'data', 'logs', 'mcp'))
  assert.ok(under(log, data) && !under(log, path.dirname(path.dirname(pkg))))
  assert.equal(defaultPermissionFile({ MCMATE_ROOT: data }, true, pkg), path.join(data, 'bot', 'GERCEK-IZIN.txt'))
  // Not packaged: beside the package, also with MCMATE_ROOT (a checkout's log follows the package, as documented).
  assert.equal(defaultLogDir({ MCMATE_ROOT: data }, false, pkg), path.resolve(pkg, '..', 'loglar', 'mcp'))
  assert.equal(defaultPermissionFile({ MCMATE_ROOT: data }, false, pkg), path.resolve(pkg, '..', 'bot', 'GERCEK-IZIN.txt'))
})

test('g30: packaged data root without MCMATE_ROOT is the user data folder (fake npm and npx layouts)', () => {
  const real = (p: string) => p
  const none = () => false
  const code = '/usr/lib/node_modules/mcmate'
  assert.equal(installKind({ codeRoot: code, exists: none, realpath: real }), 'npm')
  assert.equal(installKind({ codeRoot: '/home/user/.npm/_npx/4f/node_modules/mcmate', exists: none, realpath: real }), 'npx')
  assert.equal(defaultRoot({ codeRoot: code, exists: none, realpath: real, platform: 'linux', env: { XDG_DATA_HOME: '/xdg' }, home: '/home/user' }), '/xdg/mcmate')
  assert.equal(dataRoot({}, '/ignored', { codeRoot: code, exists: none, realpath: real, platform: 'darwin', home: '/Users/Shared' }), '/Users/Shared/Library/Application Support/mcmate')
  assert.equal(userDataRoot({ platform: 'win32', env: { APPDATA: 'D:\\Roam' }, home: 'C:\\Users\\Public' }), 'D:\\Roam\\mcmate')
})
