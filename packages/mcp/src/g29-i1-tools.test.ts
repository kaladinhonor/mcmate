// Görev 29 I1: the knowledge MCP tools over an in-memory transport (no Minecraft server, MCMATE_KNOWLEDGE_OFFLINE=1).
// minecraft_library_add hands the same player names to addNote (both layers check the same names) and maps its
// refusal; knowledge_obtain closes the game index after use, survives a damaged JSON file and says "damaged" (not
// "no local game data") for a damaged install; the maxChars description says what the budget covers (Z10).
// All names and numbers are invented test data.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { GameData, gameVersionDir, installGameData } from './knowledge/game-data.js'
import { KnowledgeLibrary } from './knowledge/library.js'
import { tmpDir, writeFakeGameTree } from './knowledge-fixtures.js'

const V = '26.3'
const KEYS = ['MCMATE_KNOWLEDGE_DIR', 'MCMATE_KNOWLEDGE_OFFLINE', 'MCMATE_MCP_NO_CONNECT', 'MCMATE_PLUGIN_MODE', 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS', 'FRIENDS', 'MCMATE_OWNER_NAME']

async function start (knowledgeDir: string, extra: Record<string, string> = {}) {
  const dir = tmpDir('g29i1-mcp')
  for (const k of KEYS) delete process.env[k]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'KnowledgeProbe', MINECRAFT_VERSION: V,
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1', MCMATE_KNOWLEDGE_DIR: knowledgeDir, MCMATE_KNOWLEDGE_OFFLINE: '1', ...extra
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'g29-i1-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}'), raw: JSON.stringify(r) }
  }
  return {
    client, call,
    close: async () => {
      await client.close().catch(() => undefined)
      await running.shutdown()
      for (const k of KEYS) delete process.env[k]
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(knowledgeDir, { recursive: true, force: true })
    }
  }
}

function installGame (root: string, extra?: (staged: string) => void): string {
  const staged = writeFakeGameTree(path.join(root, 'game', '.staging-i1'))
  fs.writeFileSync(path.join(staged, 'reports', 'registries.json'), JSON.stringify({
    'minecraft:item': { entries: { 'minecraft:stick': {}, 'minecraft:rotten_flesh': {} } },
    'minecraft:entity_type': { entries: { 'minecraft:zombie': {} } }
  }))
  fs.mkdirSync(path.join(staged, 'data', 'minecraft', 'loot_table', 'entities'), { recursive: true })
  fs.writeFileSync(path.join(staged, 'data', 'minecraft', 'loot_table', 'entities', 'zombie.json'), JSON.stringify({ pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: 'minecraft:rotten_flesh' }] }] }))
  extra?.(staged)
  installGameData(root, V, staged, { source: 'mcmeta', sourceDetail: 'i1 test tree' })
  return gameVersionDir(root, V)
}

// ------------------------------------------------------------------------------------------------ Z06 tool -> addNote

test('I1 Z06 tool: minecraft_library_add passes the known player names (friends, owner, bot) and a clean URL to addNote', async (t) => {
  const seen: Array<Parameters<KnowledgeLibrary['addNote']>[0]> = []
  t.mock.method(KnowledgeLibrary.prototype, 'addNote', async function (input: Parameters<KnowledgeLibrary['addNote']>[0]) {
    seen.push(input)
    return { stored: 'web-note' as const, title: input.title, file: path.join('notes', 'x.md') }
  })
  const dir = tmpDir('g29i1-kdir')
  const mcp = await start(dir, { FRIENDS: 'PalOne,PalTwo', MCMATE_OWNER_NAME: 'Ownerperson' })
  try {
    const r = await mcp.call('minecraft_library_add', { title: 'Piglin bartering', summary: 'Piglins barter for gold ingots.', url: 'https://example.invalid/page?ref=abc#x' })
    assert.equal(r.isError, false, r.raw)
    assert.equal(seen.length, 1)
    const names = [...(seen[0]!.names ?? [])].map((n) => n.toLowerCase()) // FRIENDS are stored lower-case
    for (const n of ['palone', 'paltwo', 'ownerperson', 'knowledgeprobe']) assert.ok(names.includes(n), `${n} in ${JSON.stringify(names)}`)
    assert.equal(seen[0]!.url, 'https://example.invalid/page')
  } finally { await mcp.close() }
})

test('I1 Z06 tool: a LIBRARY_PERSONAL_DATA refusal from addNote keeps its code, found and field', async (t) => {
  t.mock.method(KnowledgeLibrary.prototype, 'addNote', async function () {
    throw Object.assign(new Error('LIBRARY_PERSONAL_DATA: the summary contains coordinates (a position in a world); nothing was stored.'), { code: 'LIBRARY_PERSONAL_DATA', found: 'coordinates', field: 'summary' })
  })
  const dir = tmpDir('g29i1-kdir')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('minecraft_library_add', { title: 'Piglin bartering', summary: 'Piglins barter for gold ingots.', url: 'https://example.invalid/page' })
    assert.equal(r.isError, true, r.raw)
    assert.equal(r.body.code, 'LIBRARY_PERSONAL_DATA')
    assert.equal(r.body.found, 'coordinates')
    assert.equal(r.body.field, 'summary')
    assert.match(r.body.message, /^LIBRARY_PERSONAL_DATA:/)
  } finally { await mcp.close() }
})

test('I1 Z06/Z07 tool: two titles sharing a plain name return their own files through the tool', async () => {
  const dir = tmpDir('g29i1-kdir')
  const mcp = await start(dir)
  try {
    const a = await mcp.call('minecraft_library_add', { title: 'A/B', summary: 'slash body about piglins', url: 'https://example.invalid/a' })
    const b = await mcp.call('minecraft_library_add', { title: 'A:B', summary: 'colon body about piglins', url: 'https://example.invalid/b' })
    assert.equal(a.isError, false, a.raw)
    assert.equal(b.isError, false, b.raw)
    assert.notEqual(a.body.file, b.body.file)
    assert.match(fs.readFileSync(path.join(dir, b.body.file), 'utf8'), /colon body/)
    assert.match(fs.readFileSync(path.join(dir, a.body.file), 'utf8'), /slash body/)
  } finally { await mcp.close() }
})

// ------------------------------------------------------------------------------------------------ knowledge_obtain

test('I1 knowledge_obtain: the game index is released after the call (the install folder can be swapped)', async (t) => {
  const dir = tmpDir('g29i1-kdir')
  const vdir = installGame(dir)
  const release = t.mock.method(GameData.prototype, 'release')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('knowledge_obtain', { item: 'zombie' })
    assert.equal(r.isError, false, r.raw)
    assert.equal(r.body.loot.available, true, r.raw)
    assert.ok(release.mock.callCount() >= 1, 'GameData.release() called')
    // On Windows a folder with an open file in it cannot be renamed: this is what `mcmate knowledge update` does.
    fs.renameSync(vdir, `${vdir}.moved`)
    fs.renameSync(`${vdir}.moved`, vdir)
  } finally { await mcp.close() }
})

test('I1 knowledge_obtain: a damaged loot JSON does not take the tool down (plan still returned, loot says why)', async () => {
  const dir = tmpDir('g29i1-kdir')
  const vdir = installGame(dir)
  fs.writeFileSync(path.join(vdir, 'data', 'minecraft', 'loot_table', 'entities', 'zombie.json'), '{ not json')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('knowledge_obtain', { item: 'zombie' })
    assert.equal(r.isError, false, r.raw)
    assert.ok(r.body.plan !== undefined, r.raw)
    assert.equal(r.body.loot.available, false, r.raw)
    assert.match(r.body.loot.note, /damaged|failed/i)
    assert.match(r.body.loot.note, /mcmate knowledge update/)
  } finally { await mcp.close() }
})

test('I1 knowledge_obtain: damaged game data that cannot be rebuilt says "damaged", not "No local game data"', async () => {
  const dir = tmpDir('g29i1-kdir')
  const vdir = installGame(dir)
  fs.writeFileSync(path.join(vdir, 'index.sqlite'), 'this is not a database, only text that is long enough to fill a header page. '.repeat(20))
  fs.writeFileSync(path.join(vdir, 'data', 'minecraft', 'recipe', 'test_wand.json'), '{ not json')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('knowledge_obtain', { item: 'zombie' })
    assert.equal(r.isError, false, r.raw)
    assert.equal(r.body.loot.available, false)
    assert.doesNotMatch(r.body.loot.note, /No local game data/)
    assert.match(r.body.loot.note, /damaged/)
    assert.match(r.body.loot.note, /mcmate knowledge update/)
  } finally { await mcp.close() }
})

test('F2 knowledge_obtain: damage deeper than the open check (a zeroed index page) is rebuilt once and loot is answered', async () => {
  const dir = tmpDir('g29i1-kdir')
  const vdir = installGame(dir)
  const file = path.join(vdir, 'index.sqlite')
  const db = new DatabaseSync(file)
  const page = (db.prepare("SELECT rootpage FROM sqlite_master WHERE name='sqlite_autoindex_names_1'").get() as { rootpage: number }).rootpage
  db.close()
  const buf = fs.readFileSync(file)
  buf.fill(0, (page - 1) * 4096, page * 4096)
  fs.writeFileSync(file, buf)
  const mcp = await start(dir)
  try {
    const r = await mcp.call('knowledge_obtain', { item: 'zombie' })
    assert.equal(r.isError, false, r.raw)
    assert.equal(r.body.loot.available, true, r.raw)
    assert.match(String(r.body.loot.rebuilt), /rebuilt/)
    assert.ok(r.body.loot.facts.some((f: string) => /rotten_flesh/.test(f)), r.raw)
  } finally { await mcp.close() }
})

// ------------------------------------------------------------------------------------------------ Z10 description

test('I1 Z10: the maxChars description says the budget covers game facts and wiki sections, not source/notes/outline', async () => {
  const mcp = await start(tmpDir('g29i1-kdir'))
  try {
    const lookup = (await mcp.client.listTools()).tools.find((t) => t.name === 'minecraft_lookup')
    const d = String((lookup?.inputSchema as any)?.properties?.maxChars?.description ?? '')
    assert.equal(d, 'Budget in characters for the answer text (game facts and wiki sections together); source, notes and outline come on top.')
  } finally { await mcp.close() }
})

