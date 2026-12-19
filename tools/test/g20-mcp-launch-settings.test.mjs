// Görev 20 (W4): plugin-mode MCP launcher applies the same settings as the standalone supervisor
// (safeZones → PROTECTED_CENTERS, budgets.player → plugin tool-call limit, setup's server target in the
// open-source layout, remote target refused). Temp folders only; nothing is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { McpLaunchError, friendNames, mcpLaunchPlan, planView } from '../mcmate/mcp-launch.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g20w4-'))

function fakeInstall({ oss = false } = {}) {
  const root = tmp()
  const base = oss ? path.join(root, 'packages') : root
  const server = oss ? path.join(base, 'mcp', 'dist', 'mcp-server.js') : path.join(root, 'minecraft-agent-mcp', 'dist', 'mcp-server.js')
  fs.mkdirSync(path.dirname(server), { recursive: true })
  fs.writeFileSync(server, '// fake\n')
  fs.mkdirSync(path.join(base, 'bot'), { recursive: true })
  fs.writeFileSync(path.join(base, 'bot', 'mcp-profiles.json'), JSON.stringify({
    varsayilan: 'yerel',
    argumanlar: [oss ? 'mcp/dist/mcp-server.js' : 'minecraft-agent-mcp/dist/mcp-server.js', '--fast'],
    profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_USERNAME: 'McmateBot', SERVER_PROFILE: 'local' } },
  }))
  return { root }
}

const code = (fn) => { try { fn(); return 'none' } catch (e) { assert.ok(e instanceof McpLaunchError, String(e)); return e.code } }

test('plugin launch: safeZones → PROTECTED_CENTERS (profile value extended)', () => {
  const { root } = fakeInstall()
  const plan = mcpLaunchPlan({ root, config: { version: 1, safeZones: [{ x: 1, y: 70, z: 2, radius: 5 }] }, env: {}, execPath: 'node' })
  assert.equal(plan.pluginEnv.PROTECTED_CENTERS, '1,70,2,5')
})

test('plugin launch: budgets.player.maxCallsPerHour → plugin tool-call limit unless the harness env sets it', () => {
  const { root } = fakeInstall()
  const config = { version: 1, budgets: { player: { maxCallsPerHour: 120 } } }
  assert.equal(mcpLaunchPlan({ root, config, env: {}, execPath: 'node' }).pluginEnv.MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR, '120')
  const own = mcpLaunchPlan({ root, config, env: { MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR: '30' }, execPath: 'node' })
  assert.equal(own.pluginEnv.MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR, '30', 'harness manifest env wins')
})

test('C01 plugin launch: open-source layout uses the server/bot name saved by setup; remote host refused', () => {
  const { root } = fakeInstall({ oss: true })
  const config = { version: 1, server: { host: 'localhost', port: 25571, auth: 'offline', username: 'BlueBot' } }
  const e = mcpLaunchPlan({ root, config, env: {}, execPath: 'node' }).pluginEnv
  assert.equal(e.MINECRAFT_HOST, 'localhost')
  assert.equal(e.MINECRAFT_PORT, '25571')
  assert.equal(e.MINECRAFT_USERNAME, 'BlueBot')
  const remote = { version: 1, server: { host: 'play.example.invalid', auth: 'offline', username: 'BlueBot', ownerPermission: { confirmed: true, confirmedAt: 'x', host: 'play.example.invalid' } } }
  assert.equal(code(() => mcpLaunchPlan({ root, config: remote, env: {}, execPath: 'node' })), 'mcp.realProfile')
})

test('plugin launch without a compiled supervisor: safe zones refuse to start, other settings only warn', () => {
  const { root } = fakeInstall()
  const zones = { version: 1, safeZones: [{ x: 1, y: 70, z: 2, radius: 5 }] }
  assert.equal(code(() => mcpLaunchPlan({ root, config: zones, env: {}, execPath: 'node', runtime: null })), 'mcp.notBuilt')
  const plan = mcpLaunchPlan({ root, config: { version: 1, budgets: { player: { maxCallsPerHour: 120 } } }, env: {}, execPath: 'node', runtime: null })
  assert.equal(plan.pluginEnv.MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR, undefined)
  assert.match(plan.warnings.join('\n'), /compiled supervisor is missing/)
  // No config at all: nothing to apply, no warning.
  assert.deepEqual(mcpLaunchPlan({ root, config: null, env: {}, execPath: 'node', runtime: null }).warnings, [])
})

test('plugin launch: MCMATE_SAFE_ZONES=0 keeps the old behaviour (zones not passed)', () => {
  const { root } = fakeInstall()
  const plan = mcpLaunchPlan({ root, config: { version: 1, safeZones: [{ x: 1, y: 70, z: 2, radius: 5 }] }, env: { MCMATE_SAFE_ZONES: '0' }, execPath: 'node' })
  assert.equal(plan.pluginEnv.PROTECTED_CENTERS, undefined)
})

test('plugin launch: a configured but unapplied field is reported as a warning (planView too)', () => {
  const { root } = fakeInstall()
  const plan = mcpLaunchPlan({ root, config: { version: 1, budgets: { onLimit: 'stop' } }, env: {}, execPath: 'node' })
  assert.ok(plan.warnings.some((w) => w.includes('budgets.onLimit')), plan.warnings.join('\n'))
})

// Görev 31 (revision 2): the variable is always written now, with the "granters" field appended (who may grant in
// plugin mode); the narrowing fields keep their order and form. Nothing set → only the (here empty) granters list.
test('W10 permissions.grant → MCMATE_GRANT_LIMITS (narrowing JSON, owners from owner/people, granters); nothing set → granters only', () => {
  const { root } = fakeInstall()
  const config = { version: 1, owner: { minecraftName: 'Boss' }, people: [{ minecraftName: 'Co_Owner', role: 'owner' }, { minecraftName: 'Pal', role: 'friend' }], permissions: { grant: { defaultMinutes: 60, maxMinutes: 120, maxRadius: 4 } } }
  const e = mcpLaunchPlan({ root, config, env: {}, execPath: 'node' }).pluginEnv
  assert.equal(e.MCMATE_GRANT_LIMITS, JSON.stringify({ defaultMinutes: 60, maxMinutes: 120, maxRadius: 4, owners: ['Boss', 'Co_Owner'], granters: ['Boss', 'Co_Owner'] }))
  assert.deepEqual(JSON.parse(mcpLaunchPlan({ root, config: { version: 1 }, env: {}, execPath: 'node' }).pluginEnv.MCMATE_GRANT_LIMITS), { granters: [] })
})

test('G31 yetki launch: granters = the grantAccess holders of the real role table (owner, people permissions, custom rows)', () => {
  const { root } = fakeInstall()
  const config = {
    version: 1,
    owner: { minecraftName: 'Boss' },
    people: [
      { minecraftName: 'Pal', role: 'friend' }, { minecraftName: 'Tru', role: 'trusted' },
      { minecraftName: 'Keeper', role: 'friend', permissions: ['grantAccess'] },
      { minecraftName: 'Typo', role: 'Guest', permissions: ['grantAccess'] }, { minecraftName: 'Admin', role: 'admin' },
    ],
  }
  const plan = mcpLaunchPlan({ root, config, env: {}, execPath: 'node' })
  assert.deepEqual(JSON.parse(plan.pluginEnv.MCMATE_GRANT_LIMITS), { granters: ['Boss', 'Keeper'] })
  assert.equal(plan.env.MCMATE_GRANT_LIMITS, plan.pluginEnv.MCMATE_GRANT_LIMITS, 'reaches the server')
  const custom = mcpLaunchPlan({ root, config: { ...config, permissions: { roles: { trusted: ['command', 'grantAccess'] } } }, env: {}, execPath: 'node' })
  assert.deepEqual(JSON.parse(custom.pluginEnv.MCMATE_GRANT_LIMITS).granters, ['Boss', 'Tru', 'Keeper'])
})

test('G31 yetki launch: a granters list from the harness or the profile is replaced; their narrowing fields are kept', () => {
  const { root } = fakeInstall()
  const config = { version: 1, owner: { minecraftName: 'Boss' } }
  const harness = mcpLaunchPlan({ root, config, env: { MCMATE_GRANT_LIMITS: JSON.stringify({ maxMinutes: 30, granters: ['Mallory'] }) }, execPath: 'node' })
  assert.deepEqual(JSON.parse(harness.env.MCMATE_GRANT_LIMITS), { maxMinutes: 30, granters: ['Boss'] })
  const profiles = path.join(root, 'bot', 'mcp-profiles.json')
  const f = JSON.parse(fs.readFileSync(profiles, 'utf8'))
  f.profiller.yerel.MCMATE_GRANT_LIMITS = JSON.stringify({ maxRadius: 2, granters: ['Mallory'] })
  fs.writeFileSync(profiles, JSON.stringify(f))
  const profile = mcpLaunchPlan({ root, config, env: {}, execPath: 'node' })
  assert.deepEqual(JSON.parse(profile.env.MCMATE_GRANT_LIMITS), { maxRadius: 2, granters: ['Boss'] })
})

test('G31 yetki launch: nobody may grant → a start-up warning names the fix; the dry run hides the names', () => {
  const { root } = fakeInstall()
  const plan = mcpLaunchPlan({ root, config: { version: 1, people: [{ minecraftName: 'Pal', role: 'friend' }] }, env: {}, execPath: 'node' })
  assert.deepEqual(JSON.parse(plan.pluginEnv.MCMATE_GRANT_LIMITS), { granters: [] })
  assert.ok(plan.warnings.some((w) => /grant_permission/.test(w) && /owner\.minecraftName/.test(w)), plan.warnings.join('\n'))
  const named = mcpLaunchPlan({ root, config: { version: 1, owner: { minecraftName: 'Boss' }, permissions: { grant: { maxMinutes: 60 } } }, env: {}, execPath: 'node' })
  assert.equal(named.warnings.some((w) => /grant_permission/.test(w)), false)
  const view = planView(named)
  assert.doesNotMatch(JSON.stringify(view), /Boss/)
  assert.deepEqual(JSON.parse(view.env.MCMATE_GRANT_LIMITS), { maxMinutes: 60, owners: '<1 names>', granters: '<1 names>' })
})

test('G31 2c launch: FRIENDS holds only real members (owner, trusted, friend, no role); a wrong role is a guest', () => {
  assert.deepEqual(friendNames({ owner: { minecraftName: 'Boss' }, people: [{ minecraftName: 'NoRole' }, { minecraftName: 'Tru', role: 'trusted' }, { minecraftName: 'Typo', role: 'Guest' }, { minecraftName: 'Admin', role: 'admin' }, { minecraftName: 'Gst', role: 'guest' }, { minecraftName: 'Pal', role: 'friend' }] }), ['Boss', 'NoRole', 'Tru', 'Pal'])
})

test('W10 A39(2): a non-loopback MINECRAFT_HOST in the profile fails early with a readable error', () => {
  const { root } = fakeInstall()
  const profiles = path.join(root, 'bot', 'mcp-profiles.json')
  const f = JSON.parse(fs.readFileSync(profiles, 'utf8'))
  f.profiller.yerel.MINECRAFT_HOST = 'play.example.invalid'
  fs.writeFileSync(profiles, JSON.stringify(f))
  let err
  try { mcpLaunchPlan({ root, config: null, env: {}, execPath: 'node' }) } catch (e) { err = e }
  assert.ok(err instanceof McpLaunchError)
  assert.equal(err.code, 'mcp.realProfile')
  assert.match(err.vars.profile, /play\.example\.invalid/)
})
