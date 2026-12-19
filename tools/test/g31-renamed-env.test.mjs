// Görev 31: environment names renamed to English (tools/env-compat.mjs RENAMED_ENV, old -> new). The new name is read
// first, the old name still works for one release, and start prints one warning line per old name that is set while
// its new name is not. A value mcmate wrote itself under both names (child process environments) stays silent. The
// CLI copy and the supervisor copy hold the same table.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RENAMED_ENV, REMOVED_ENV, DEPRECATED_ENV, renamedEnvWarnings, applyRenamedEnv, migrateLegacyEnv } from '../env-compat.mjs'
import { mcpLaunchPlan } from '../mcmate/mcp-launch.mjs'
import { ROOT, VOICE_SRC, MCP_DIST, SUP_DIST, importSup } from './layout.mjs'

const line = (o) => `WARNING: ${o} was renamed to ${RENAMED_ENV[o]}; the old name works until the next release`

test('renamed: one warning per old name set alone; none when the new name is set too, or alone', () => {
  assert.deepEqual(renamedEnvWarnings({}), [])
  const olds = Object.keys(RENAMED_ENV)
  const lines = renamedEnvWarnings(Object.fromEntries(olds.map((o) => [o, '0'])))
  assert.deepEqual(lines, olds.map(line))
  assert.deepEqual(renamedEnvWarnings(Object.fromEntries(olds.flatMap((o) => [[o, '1'], [RENAMED_ENV[o], '1']]))), [])
  assert.deepEqual(renamedEnvWarnings(Object.fromEntries(olds.map((o) => [RENAMED_ENV[o], '1']))), [])
  // An empty value counts as set (an explicit empty value is a choice, e.g. the supervisor blanking the permit).
  assert.deepEqual(renamedEnvWarnings({ MCAI_GERCEK_IZIN: '' }), [line('MCAI_GERCEK_IZIN')])
  assert.deepEqual(renamedEnvWarnings({ MCAI_GERCEK_IZIN: 'x', MCMATE_REAL_SERVER_PERMIT: '' }), [])
})

test('renamed: migrateLegacyEnv warns once per name and copies the value to the new name; the new value wins', () => {
  const warns = []
  const env = { MCAI_LOG_DIR: '/old/logs', MCAI_OLAY_ANAHTARI: 'k'.repeat(32), MCMATE_STATE_FILE: '/new/state.json', MCAI_STATE_FILE: '/old/state.json', MCMATE_TIMEZONE: 'UTC' }
  migrateLegacyEnv('/nonexistent-root', env, (m) => warns.push(m))
  assert.deepEqual(warns, [line('MCAI_OLAY_ANAHTARI'), line('MCAI_LOG_DIR')])
  assert.equal(env.MCMATE_LOG_DIR, '/old/logs')
  assert.equal(env.MCMATE_EVENT_KEY, 'k'.repeat(32))
  assert.equal(env.MCAI_LOG_DIR, '/old/logs', 'the old name stays for a reader one release older')
  assert.equal(env.MCMATE_STATE_FILE, '/new/state.json', 'an explicit new value is kept')
  // The same environment again (a child process inherits it): silent.
  const again = []
  migrateLegacyEnv('/nonexistent-root', env, (m) => again.push(m))
  assert.deepEqual(again, [])
  assert.deepEqual(applyRenamedEnv({ MCAI_YEMEK_ESKI: '1', MCMATE_SELF_QUIT: '0', MCAI_KENDI_CIKIS: '1' }), [['MCAI_YEMEK_ESKI', 'MCMATE_FOOD_LEGACY']])
})

test('renamed: the table is one-to-one, MCMATE_ names only, and no name is also removed or deprecated', () => {
  const olds = Object.keys(RENAMED_ENV)
  const news = Object.values(RENAMED_ENV)
  assert.equal(new Set(news).size, news.length, 'two old names point at the same new name')
  for (const o of olds) assert.match(o, /^MCAI_[A-Z0-9_]+$/, o)
  for (const n of news) assert.match(n, /^MCMATE_[A-Z0-9_]+$/, n)
  for (const n of [...olds, ...news]) assert.ok(!(n in REMOVED_ENV) && !(n in DEPRECATED_ENV), n)
  for (const n of news) assert.ok(!(n in RENAMED_ENV), `${n} is both a new and an old name`)
})

test('renamed: the supervisor copy has the same table and warns the same way', async (t) => {
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  assert.deepEqual(sup.RENAMED_ENV, RENAMED_ENV)
  const env = Object.fromEntries(Object.keys(RENAMED_ENV).map((o) => [o, '1']))
  assert.deepEqual(sup.renamedEnvWarnings(env), renamedEnvWarnings(env))
  const a = []
  const b = []
  const ea = { ...env }
  const eb = { ...env }
  migrateLegacyEnv('/nonexistent-root', ea, (m) => a.push(m))
  sup.migrateLegacyEnv('/nonexistent-root', eb, (m) => b.push(m))
  assert.deepEqual(b, a)
  assert.deepEqual(eb, ea)
})

test('renamed: both names are read by the code (the new one first, the old one as the fallback for this release)', () => {
  const roots = [path.join(ROOT, 'tools'), path.join(ROOT, 'plugin'), VOICE_SRC, path.join(path.dirname(MCP_DIST), 'src'), path.join(path.dirname(SUP_DIST), 'src')]
  const skip = /[\\/](?:test|tests|node_modules|dist|deney-g7|g\d+)[\\/]|\.test\.[a-z]+$|env-compat\.(?:mjs|ts)$/
  let code = ''
  const walk = (d) => {
    if (!fs.existsSync(d)) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (!['node_modules', 'dist', '.git'].includes(e.name)) walk(p) } else if (/\.(?:ts|js|mjs|cjs)$/.test(e.name) && !skip.test(p)) code += fs.readFileSync(p, 'utf8') + '\n'
    }
  }
  for (const r of roots) walk(r)
  assert.ok(code.length > 100_000, 'the sources were not found')
  for (const [o, n] of Object.entries(RENAMED_ENV)) {
    assert.match(code, new RegExp(`\\b${n}\\b`), `${n} is not read anywhere`)
    assert.match(code, new RegExp(`\\b${o}\\b`), `${o} (old name) is no longer read: remove it from RENAMED_ENV only in the release that drops the fallback`)
  }
})

test('renamed (plugin mode): the launcher lists one warning per old name in the harness environment', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g31-renamed-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const server = path.join(root, 'minecraft-agent-mcp', 'dist', 'mcp-server.js')
  fs.mkdirSync(path.dirname(server), { recursive: true })
  fs.writeFileSync(server, '// fake\n')
  fs.mkdirSync(path.join(root, 'bot'), { recursive: true })
  fs.writeFileSync(path.join(root, 'bot', 'mcp-profiles.json'), JSON.stringify({ varsayilan: 'yerel', argumanlar: ['minecraft-agent-mcp/dist/mcp-server.js'], profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', AGENT_DB: 'bot/veri/a.sqlite', MCAI_LOG_DIR: 'loglar/mcp-x' } } }))
  const env = { PATH: 'p', MCAI_SETBACK_BEKCI: '0', MCAI_LOG_DIR: '/x', MCMATE_SELF_QUIT: '0', MCAI_KENDI_CIKIS: '1' }
  const plan = mcpLaunchPlan({ root, config: null, env, execPath: 'node', noConnect: true })
  assert.deepEqual(plan.warnings, [line('MCAI_LOG_DIR'), line('MCAI_SETBACK_BEKCI')])
  // The old value still reaches the server (it reads the old name when the new one is missing).
  assert.equal(plan.env.MCAI_SETBACK_BEKCI, '0')
  // A profile path under the old name is resolved against the install root and handed over under both names, so the
  // profile still wins over the harness value (the server reads the new name first).
  assert.equal(plan.env.MCAI_LOG_DIR, path.join(root, 'loglar', 'mcp-x'))
  assert.equal(plan.env.MCMATE_LOG_DIR, path.join(root, 'loglar', 'mcp-x'))
  assert.equal(mcpLaunchPlan({ root, config: null, env: { PATH: 'p', MCMATE_LOG_DIR: '/harness' }, execPath: 'node', noConnect: true }).env.MCMATE_LOG_DIR, path.join(root, 'loglar', 'mcp-x'))
  assert.deepEqual(mcpLaunchPlan({ root, config: null, env, execPath: 'node', noConnect: true, envWarnings: false }).warnings, [])
})
