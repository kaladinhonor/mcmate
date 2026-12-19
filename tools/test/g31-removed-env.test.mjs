// Görev 31: removed switches are ignored with one warning line per name that is still set (an upgrade from 0.1.0 does
// not fail and does not go unnoticed); the CLI copy and the supervisor copy hold the same list. Deprecated switches
// (second slice) keep working and warn once per name; MCMATE_CHILD_ENV_LEGACY=1 stays and warns too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  REMOVED_ENV, DEPRECATED_ENV, removedEnvWarnings, deprecatedEnvWarnings, childEnvLegacyWarnings, migrateLegacyEnv,
} from '../env-compat.mjs'
import { importSup } from './layout.mjs'

test('removed switches: one warning per name that is set, none otherwise', () => {
  assert.deepEqual(removedEnvWarnings({}), [])
  const env = Object.fromEntries(Object.keys(REMOVED_ENV).map((n) => [n, '1']))
  const lines = removedEnvWarnings(env)
  assert.equal(lines.length, Object.keys(REMOVED_ENV).length)
  for (const n of Object.keys(REMOVED_ENV)) assert.equal(lines.filter((l) => l.includes(` ${n} `)).length, 1, n)
  const warns = []
  migrateLegacyEnv('/nonexistent-root', { MCMATE_STOP_GATE: '0', MCMATE_TIMEZONE: 'UTC' }, (m) => warns.push(m))
  assert.deepEqual(warns, [`WARNING: MCMATE_STOP_GATE was removed and is ignored: ${REMOVED_ENV.MCMATE_STOP_GATE}`])
})

test('removed switches: the supervisor copy has the same list and warns the same way', async (t) => {
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  assert.deepEqual(sup.REMOVED_ENV, REMOVED_ENV)
  assert.deepEqual(sup.DEPRECATED_ENV, DEPRECATED_ENV)
  const env = { MCMATE_STOP_QUEUE: '0', MCMATE_BRIDGE_LEGACY_ORDER: '1', MCMATE_BUDGET_MIDTURN: '0', MCMATE_CHILD_ENV_LEGACY: '1' }
  assert.deepEqual(sup.removedEnvWarnings(env), removedEnvWarnings(env))
  assert.deepEqual(sup.deprecatedEnvWarnings(env), deprecatedEnvWarnings(env))
  assert.deepEqual(sup.childEnvLegacyWarnings(env), childEnvLegacyWarnings(env))
  const a = []
  const b = []
  migrateLegacyEnv('/nonexistent-root', { ...env }, (m) => a.push(m))
  sup.migrateLegacyEnv('/nonexistent-root', { ...env }, (m) => b.push(m))
  assert.deepEqual(b, a)
  assert.equal(a.length, 4)
})

test('removed switches (A-YETKI): the permission, lock and role switches are in the registry', () => {
  for (const n of ['MCAI_PERMISSION_WINDOW_LEGACY', 'MCMATE_PERMISSION_WINDOW_LEGACY', 'MCMATE_GAME_GRANT_WINDOW', 'MCMATE_LOCKS_LEGACY_SHAPES',
    'MCMATE_COMPOSITE_LOCKED_STEPS', 'MCMATE_GUEST_TOOLS_LEGACY', 'MCMATE_ROLE_GATE_ADVISOR', 'MCMATE_APPROVAL_PLAN_BIND'])
    assert.equal(typeof REMOVED_ENV[n], 'string', n)
})

test('removed switches (B-BAYRAK): the key and child-process environment switches are in the registry', () => {
  for (const n of ['MCMATE_EVENT_NO_KEY', 'MCMATE_SAY_REQUIRE_KEY', 'MCMATE_START_FULL_ENV', 'MCMATE_BRIDGE_FULL_ENV', 'MCMATE_HUB_FULL_ENV',
    'MCMATE_MCP_ENV_LEGACY', 'MCMATE_TTS_FULL_ENV', 'MCMATE_SERVICE_HOOK_FULL_ENV', 'MCMATE_CHILD_HOST_ENV'])
    assert.equal(typeof REMOVED_ENV[n], 'string', n)
})

test('deprecated switches: one warning per name that is set; the registry is disjoint from the removed one and from the kept switches', () => {
  assert.deepEqual(deprecatedEnvWarnings({}), [])
  const names = Object.keys(DEPRECATED_ENV)
  assert.equal(names.length, 29)
  const lines = deprecatedEnvWarnings(Object.fromEntries(names.map((n) => [n, '0'])))
  assert.equal(lines.length, names.length)
  for (const n of names) {
    const own = lines.filter((l) => l.includes(` ${n} `))
    assert.equal(own.length, 1, n)
    assert.equal(own[0], `WARNING: ${n} is deprecated and will be removed in the next release: ${DEPRECATED_ENV[n]}`)
    assert.ok(!(n in REMOVED_ENV), `${n} is both removed and deprecated`)
  }
  // Kept on purpose (the plan): the child-process escape, the ledger escape, the http escapes, fair play, and three
  // operating options (emergency quit, run-time policy, the .env access list).
  const options = ['MCMATE_EMERGENCY_QUIT', 'MCMATE_RUNTIME_POLICY', 'MCMATE_ENV_ACL']
  const kept = (n) => n === 'MCMATE_CHILD_ENV_LEGACY' || n === 'MCMATE_LEDGER_FAIL_OPEN' || /_ALLOW_HTTP$/.test(n) || n.startsWith('MCAI_FAIRPLAY') || options.includes(n)
  for (const n of [...names, ...Object.keys(REMOVED_ENV)]) assert.ok(!kept(n), `${n} stays and must not be announced for removal`)
  // The behaviour of a deprecated switch does not change: the warning goes through migrateLegacyEnv and nothing else.
  const env = { MCMATE_BUDGET_MIDTURN: '0' }
  const warns = []
  migrateLegacyEnv('/nonexistent-root', env, (m) => warns.push(m))
  assert.deepEqual(env, { MCMATE_BUDGET_MIDTURN: '0' })
  assert.equal(warns.length, 1)
})

test('MCMATE_CHILD_ENV_LEGACY=1 stays and says so at start; other values and unset are silent', () => {
  assert.equal(childEnvLegacyWarnings({ MCMATE_CHILD_ENV_LEGACY: '1' }).length, 1)
  assert.match(childEnvLegacyWarnings({ MCMATE_CHILD_ENV_LEGACY: '1' })[0], /MCMATE_CHILD_ENV_LEGACY=1 is set: every child process inherits the whole environment/)
  assert.deepEqual(childEnvLegacyWarnings({ MCMATE_CHILD_ENV_LEGACY: '0' }), [])
  assert.deepEqual(childEnvLegacyWarnings({}), [])
  const warns = []
  migrateLegacyEnv('/nonexistent-root', { MCMATE_CHILD_ENV_LEGACY: '1' }, (m) => warns.push(m))
  assert.equal(warns.length, 1)
  assert.ok(!(('MCMATE_CHILD_ENV_LEGACY') in REMOVED_ENV) && !(('MCMATE_CHILD_ENV_LEGACY') in DEPRECATED_ENV))
})

// ---- plugin mode: the launcher's warning list ----------------------------------------------------------------------
import { mcpLaunchPlan, planView } from '../mcmate/mcp-launch.mjs'

function fakeInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g31-launch-'))
  const server = path.join(root, 'minecraft-agent-mcp', 'dist', 'mcp-server.js')
  fs.mkdirSync(path.dirname(server), { recursive: true })
  fs.writeFileSync(server, '// fake\n')
  fs.mkdirSync(path.join(root, 'bot'), { recursive: true })
  fs.writeFileSync(path.join(root, 'bot', 'mcp-profiles.json'), JSON.stringify({
    varsayilan: 'yerel',
    argumanlar: ['minecraft-agent-mcp/dist/mcp-server.js', '--fast'],
    profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', AGENT_DB: 'bot/veri/a.sqlite', EVENT_PUSH_URL: 'http://127.0.0.1:47811/event' }, gercek: { MINECRAFT_HOST: 'example.invalid' } },
  }))
  return root
}

test('plugin mode: the launcher plan lists one warning per removed or deprecated name in the harness environment', (t) => {
  const root = fakeInstall()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const clean = mcpLaunchPlan({ root, config: null, env: { PATH: 'p' }, execPath: 'node', noConnect: true })
  assert.deepEqual(clean.warnings, [])
  const names = [...Object.keys(REMOVED_ENV), ...Object.keys(DEPRECATED_ENV)]
  const env = { PATH: 'p', MCMATE_CHILD_ENV_LEGACY: '1', ...Object.fromEntries(names.map((n) => [n, '1'])) }
  const plan = mcpLaunchPlan({ root, config: null, env, execPath: 'node', noConnect: true })
  for (const n of names) assert.equal(plan.warnings.filter((w) => w.includes(` ${n} `)).length, 1, n)
  assert.equal(plan.warnings.filter((w) => w.includes('MCMATE_CHILD_ENV_LEGACY=1 is set')).length, 1)
  assert.equal(plan.warnings.length, names.length + 1)
  assert.equal(planView(plan).warnings.length, names.length + 1)
  // `mcmate mcp` runs behind the CLI, which has printed the same lines: it asks for none a second time.
  const behindCli = mcpLaunchPlan({ root, config: null, env, execPath: 'node', noConnect: true, envWarnings: false })
  assert.deepEqual(behindCli.warnings, [])
})
