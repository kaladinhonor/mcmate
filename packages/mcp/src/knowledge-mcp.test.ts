// The knowledge tools over an in-memory MCP transport without a Minecraft server (MCMATE_MCP_NO_CONNECT=1).
// MCMATE_KNOWLEDGE_DIR points at a temp folder, MCMATE_KNOWLEDGE_OFFLINE=1 keeps every test off the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { installGameData } from './knowledge/game-data.js'
import { tmpDir, writeFakeGameTree } from './knowledge-fixtures.js'

const KEYS = ['MCMATE_KNOWLEDGE_DIR', 'MCMATE_KNOWLEDGE_OFFLINE', 'MCMATE_MCP_NO_CONNECT', 'MCMATE_PLUGIN_MODE', 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS']

async function start (knowledgeDir: string) {
  const dir = tmpDir('kmcp')
  for (const k of KEYS) delete process.env[k]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'KnowledgeProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1', MCMATE_KNOWLEDGE_DIR: knowledgeDir, MCMATE_KNOWLEDGE_OFFLINE: '1'
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'knowledge-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}') }
  }
  return {
    client, call,
    close: async () => {
      await client.close().catch(() => undefined)
      await running.shutdown()
      for (const k of KEYS) delete process.env[k]
    }
  }
}

test('tools/list has minecraft_lookup (read-only, open world) and minecraft_library_add', async () => {
  const mcp = await start(tmpDir('kdir'))
  try {
    const tools = (await mcp.client.listTools()).tools
    const lookup = tools.find((t) => t.name === 'minecraft_lookup')
    assert.ok(lookup, 'minecraft_lookup listed')
    assert.equal(lookup.annotations?.readOnlyHint, true)
    assert.equal(lookup.annotations?.openWorldHint, true)
    const add = tools.find((t) => t.name === 'minecraft_library_add')
    assert.ok(add, 'minecraft_library_add listed')
    assert.equal(add.annotations?.readOnlyHint, false)
    assert.ok(tools.some((t) => t.name === 'knowledge_obtain'))
  } finally { await mcp.close() }
})

test('minecraft_lookup with neither query nor page is BAD_INPUT', async () => {
  const mcp = await start(tmpDir('kdir'))
  try {
    const r = await mcp.call('minecraft_lookup', {})
    assert.equal(r.isError, true)
    assert.equal(r.body.code, 'BAD_INPUT')
  } finally { await mcp.close() }
})

test('minecraft_lookup online:false on an empty library says nothing is installed (no crash)', async () => {
  const dir = tmpDir('kdir')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('minecraft_lookup', { query: 'zombie drops', online: false })
    assert.equal(r.isError, false)
    assert.match(r.body.library.gameData, /not installed/)
    assert.deepEqual(r.body.sections, [])
    assert.ok(r.body.notes.some((n: string) => /No game data|Nothing in the local wiki library/.test(n)), JSON.stringify(r.body.notes))
    assert.equal(r.body.version, '26.3')
  } finally { await mcp.close() }
})

test('minecraft_library_add stores a note that minecraft_lookup then finds; non-https is an error', async () => {
  const dir = tmpDir('kdir')
  const mcp = await start(dir)
  try {
    const bad = await mcp.call('minecraft_library_add', { title: 'Quuxle', summary: 'quuxle fact', url: 'http://example.invalid/q' })
    assert.equal(bad.isError, true)
    assert.equal(bad.body.code, 'LIBRARY_BAD_URL')
    const ok = await mcp.call('minecraft_library_add', { title: 'Quuxle rates', summary: 'the quuxle rate is invented', url: 'https://example.invalid/q' })
    assert.equal(ok.isError, false)
    assert.equal(ok.body.stored, 'web-note')
    assert.ok(fs.existsSync(path.join(dir, 'notes', 'Quuxle rates.md')))
    const found = await mcp.call('minecraft_lookup', { query: 'quuxle rate', online: false })
    assert.equal(found.body.sections[0].license, 'unknown (summary and link only)')
  } finally { await mcp.close() }
})

test('knowledge_obtain works while not connected and points to "mcmate knowledge update" without game data', async () => {
  const mcp = await start(tmpDir('kdir'))
  try {
    const r = await mcp.call('knowledge_obtain', { item: 'stick' })
    assert.equal(r.isError, false, JSON.stringify(r.body))
    assert.match(r.body.inventoryNote, /not connected/)
    assert.equal(r.body.loot.available, false)
    assert.match(r.body.loot.note, /mcmate knowledge update/)
  } finally { await mcp.close() }
})

test('knowledge_obtain returns loot facts when game data is installed', async () => {
  const dir = tmpDir('kdir')
  const staged = writeFakeGameTree(path.join(dir, 'game', '.staging'))
  fs.writeFileSync(path.join(staged, 'reports', 'registries.json'), JSON.stringify({
    'minecraft:item': { entries: { 'minecraft:stick': {}, 'minecraft:rotten_flesh': {}, 'minecraft:test_pearl': {} } },
    'minecraft:entity_type': { entries: { 'minecraft:zombie': {}, 'minecraft:test_pearl': {} } }
  }))
  fs.mkdirSync(path.join(staged, 'data', 'minecraft', 'loot_table', 'entities'), { recursive: true })
  fs.writeFileSync(path.join(staged, 'data', 'minecraft', 'loot_table', 'entities', 'zombie.json'), JSON.stringify({ pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: 'minecraft:rotten_flesh' }] }] }))
  installGameData(dir, '26.3', staged, { source: 'mcmeta', sourceDetail: 'handwritten test tree' })
  const mcp = await start(dir)
  try {
    const r = await mcp.call('knowledge_obtain', { item: 'zombie' })
    assert.equal(r.isError, false, JSON.stringify(r.body))
    assert.equal(r.body.loot.available, true)
    assert.equal(r.body.loot.source, 'mcmeta 26.3')
    assert.ok(r.body.loot.facts.some((f: string) => /rotten_flesh/.test(f)), JSON.stringify(r.body.loot))
    const unknown = await mcp.call('knowledge_obtain', { item: 'stick' })
    assert.equal(unknown.body.loot.available, true)
    // An id that is both an item and an entity (a thrown pearl) answers for the item: where it drops from.
    const pearl = await mcp.call('knowledge_obtain', { item: 'test_pearl' })
    assert.ok(!pearl.body.loot.facts.some((f: string) => /no loot table/.test(f)), JSON.stringify(pearl.body.loot))
  } finally { await mcp.close() }
})
