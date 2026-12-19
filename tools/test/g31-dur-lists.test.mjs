// Görev 31 M6: the supervisor's stop gate (supervisor/src/stop-gate.ts STOP_GATE_FREE_TOOLS) and the MCP plugin
// guard (minecraft-agent-mcp/src/plugin-mode-config.ts PASSIVE_TOOLS) must agree on what may still run after a verified
// "stop". The two packages do not import each other, so each keeps its list; this test is the contract between the
// compiled copies.
// Known, intended difference (checked here, not just written down): the gate lists only tools the supervisor offers
// its model at all (permissions.ts MINECRAFT_TOOL_NAMES; g26-stop-gate.test.ts checks "no stale names"). Eight
// passive MCP tools (registry_snapshot, list_skills, learning_status, capability_status, last_death, list_projects,
// redstone_synthesize, coordination_list_tasks) are not offered there, so they are refused in standalone mode with or
// without a stop. Plugin-only tools (PLUGIN_TOOL_NAMES and the guard name social_chat) have no supervisor counterpart.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MCP_DIST, importSup } from './layout.mjs'

const MINECRAFT_PREFIX = 'mcp__minecraft__'

async function importMcp(rel) {
  const f = path.join(MCP_DIST, rel)
  if (fs.existsSync(f)) return import(pathToFileURL(f).href)
  if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${f} (run npm run build)`)
  return null
}

async function lists(t) {
  const gate = await importSup('stop-gate.js')
  const perms = await importSup('permissions.js')
  const mcp = await importMcp('plugin-mode.js')
  if (!gate || !perms || !mcp) { t.skip('supervisor or MCP build missing'); return null }
  const pluginOnly = new Set([...mcp.PLUGIN_TOOL_NAMES, 'social_chat'])
  const offered = new Set(perms.MINECRAFT_TOOL_NAMES)
  const passive = [...mcp.PASSIVE_TOOLS].filter((name) => !pluginOnly.has(name))
  const free = [...gate.STOP_GATE_FREE_TOOLS].filter((name) => name.startsWith(MINECRAFT_PREFIX)).map((name) => name.slice(MINECRAFT_PREFIX.length))
  return { gate, mcp, pluginOnly, offered, passive, free }
}

test('G31 stop lists: the stop gate frees exactly the MCP passive tools the supervisor offers', async (t) => {
  const l = await lists(t)
  if (!l) return
  assert.deepEqual([...l.free].sort(), l.passive.filter((name) => l.offered.has(name)).sort(), 'STOP_GATE_FREE_TOOLS (minecraft) and PASSIVE_TOOLS differ on an offered tool')
  // Same decision tool by tool for every minecraft tool the supervisor offers: free in the gate <=> passive in the MCP.
  for (const name of l.offered) assert.equal(l.free.includes(name), !l.mcp.isActionTool(name), name)
})

test('G31 stop lists: every passive MCP tool missing from the gate is one the supervisor never offers', async (t) => {
  const l = await lists(t)
  if (!l) return
  const missing = l.passive.filter((name) => !l.free.includes(name)).sort()
  for (const name of missing) assert.equal(l.offered.has(name), false, `${name} is offered by the supervisor but refused by the stop gate`)
  // The eight tools the Görev 31 review listed; a new one shows up here and needs a decision.
  assert.deepEqual(missing, ['capability_status', 'coordination_list_tasks', 'last_death', 'learning_status', 'list_projects', 'list_skills', 'redstone_synthesize', 'registry_snapshot'])
  for (const name of l.pluginOnly) assert.equal(l.gate.STOP_GATE_FREE_TOOLS.has(`${MINECRAFT_PREFIX}${name}`), false, name)
})
