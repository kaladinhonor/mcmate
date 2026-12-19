// Görev 29 Z06: minecraft_library_add must not store player names or coordinates, and keeps only the plain source URL
// (no ?query / #fragment / user:pass@). Unit tests of the pure guard + the tool over an in-memory MCP transport.
// All names and numbers are invented test data; MCMATE_KNOWLEDGE_OFFLINE=1 keeps every test off the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { checkNoteText, cleanSourceUrl } from './knowledge/note-guard.js'
import { tmpDir } from './knowledge-fixtures.js'

const coords = (text: string) => checkNoteText({ title: 'Topic', text })

test('Z06 guard: obvious coordinate forms are refused', () => {
  for (const text of [
    'TestUser 55 66 77',
    'the base is at 55 66 77',
    'portal at 55, 66, 77.', // F2: a colon alone is no context ("Stack sizes: 1, 16, 64" is a list)
    'go to -1200 64 340',
    'x=55 y=66 z=77',
    'X: 55 Y: 66 Z: 77',
    'x 120, z -340 is the farm',
    'XYZ: 55.500 / 66.00000 / 77.500',
    'run /tp @s 1 2 3 to get there',
    '/teleport Someone 10 20 30'
  ]) {
    const r = coords(text)
    assert.ok(r, `should refuse: ${text}`)
    assert.equal(r.code, 'LIBRARY_PERSONAL_DATA')
    assert.equal(r.found, 'coordinates')
  }
})

test('Z06 guard: game facts with numbers are not coordinates (no false positives)', () => {
  for (const text of [
    'Diamonds generate between Y=-64 ile 320 arası in the overworld.',
    'Changed in 1.21.4 and again in 26.3.',
    'A 3x3 crafting grid; a 3 x 3 x 3 cube.',
    'Enchanting needs level 30 and 3 lapis.',
    'Deepslate starts at Y 0 and ends at -64.',
    'Costs 1, 2 or 3 levels.',
    'Groups of 2 3 4 spawn.',
    'Versions 1.20, 1.21, 26.3 changed it.',
    'Drop chances 10, 20, 30% with looting.',
    'Relative: /tp @s ~ ~10 ~ moves you up.',
    'Only x=5 matters here.',
    'Y=12 is best for diamonds.'
  ]) {
    assert.equal(coords(text), null, `should allow: ${text}`)
  }
})

test('Z06 guard: known player names, whole word and case-insensitive; very short names are ignored', () => {
  const names = ['TestUser', 'Al', 'friend_2']
  assert.equal(checkNoteText({ title: 'Piglin trades', text: 'testuser found that piglins trade gold.', names })?.found, 'player_name')
  assert.equal(checkNoteText({ title: 'Trading with Friend_2', text: 'gold for pearls', names })?.field, 'title')
  assert.equal(checkNoteText({ title: 'Piglins', text: "TestUser'ın üssü", names })?.found, 'player_name')
  assert.equal(checkNoteText({ title: 'Piglins', text: 'gold', url: 'https://example.invalid/u/TestUser', names })?.field, 'url')
  // Inside a longer word it is not that name; a 2-letter name would match ordinary words, so it is skipped.
  assert.equal(checkNoteText({ title: 'Piglins', text: 'TestUsers and xTestUser are words here; also all, Al.', names }), null)
})

test('Z06 guard: the refusal says what to do and never echoes the name or the numbers', () => {
  const r = checkNoteText({ title: 'Base', text: 'TestUser lives at 55 66 77', names: ['TestUser'] })
  assert.ok(r)
  assert.doesNotMatch(r.message, /TestUser|55|66|77/i)
  assert.match(r.message, /player name|coordinate/i)
  assert.match(r.message, /general/i)
  const c = checkNoteText({ title: 'Base', text: 'lives at 55 66 77', names: [] })
  assert.ok(c)
  assert.doesNotMatch(c.message, /55|66|77/)
})

test('Z06 cleanSourceUrl drops query, fragment and credentials; keeps a bad URL as is', () => {
  assert.equal(cleanSourceUrl('https://example.invalid/a/b?user=TestUser&x=55#pos'), 'https://example.invalid/a/b')
  assert.equal(cleanSourceUrl('https://name:secret@example.invalid/p'), 'https://example.invalid/p')
  assert.equal(cleanSourceUrl('https://minecraft.wiki/w/Piglin#Bartering'), 'https://minecraft.wiki/w/Piglin')
  assert.equal(cleanSourceUrl('not a url'), 'not a url')
})

// ---- the tool ----

const KEYS = ['MCMATE_KNOWLEDGE_DIR', 'MCMATE_KNOWLEDGE_OFFLINE', 'MCMATE_MCP_NO_CONNECT', 'MCMATE_PLUGIN_MODE', 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS', 'FRIENDS', 'MCMATE_OWNER_NAME']

async function start (knowledgeDir: string, extra: Record<string, string> = {}) {
  const dir = tmpDir('g29kb-mcp')
  for (const k of KEYS) delete process.env[k]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'KnowledgeProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1', MCMATE_KNOWLEDGE_DIR: knowledgeDir, MCMATE_KNOWLEDGE_OFFLINE: '1', ...extra
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'g29-kb-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}'), raw: JSON.stringify(r) }
  }
  return {
    call,
    close: async () => {
      await client.close().catch(() => undefined)
      await running.shutdown()
      for (const k of KEYS) delete process.env[k]
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(knowledgeDir, { recursive: true, force: true })
    }
  }
}

const notesIn = (dir: string): string[] => { try { return fs.readdirSync(path.join(dir, 'notes')) } catch { return [] } }

test('Z06 tool: Codex repro (https URL + "TestUser 55 66 77") is refused and nothing is written', async () => {
  const dir = tmpDir('g29kb-kdir')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('minecraft_library_add', { title: 'Base location', summary: 'TestUser 55 66 77', url: 'https://example.invalid/page' })
    assert.equal(r.isError, true, r.raw)
    assert.equal(r.body.code, 'LIBRARY_PERSONAL_DATA')
    assert.doesNotMatch(r.raw, /TestUser|55 66 77/)
    assert.deepEqual(notesIn(dir), [])
  } finally { await mcp.close() }
})

test('Z06 tool: friend, owner and bot names from the environment are refused; a clean note is stored without ?query/#fragment', async () => {
  const dir = tmpDir('g29kb-kdir')
  const mcp = await start(dir, { FRIENDS: 'PalOne,PalTwo', MCMATE_OWNER_NAME: 'Ownerperson' })
  try {
    for (const summary of ['paltwo says piglins like gold', 'Ownerperson tested bartering', 'KnowledgeProbe saw this']) {
      const r = await mcp.call('minecraft_library_add', { title: 'Piglin bartering', summary, url: 'https://example.invalid/page' })
      assert.equal(r.isError, true, `${summary}: ${r.raw}`)
      assert.equal(r.body.code, 'LIBRARY_PERSONAL_DATA')
      assert.equal(r.body.found, 'player_name')
      assert.doesNotMatch(r.raw, /paltwo|Ownerperson|KnowledgeProbe/i)
    }
    assert.deepEqual(notesIn(dir), [])
    const ok = await mcp.call('minecraft_library_add', { title: 'Piglin bartering', summary: 'Piglins barter for gold ingots; Y=-64 ile 320 arası has nothing to do with it.', url: 'https://example.invalid/page?ref=TestUser&pos=55,66,77#x' })
    assert.equal(ok.isError, false, ok.raw)
    const text = fs.readFileSync(path.join(dir, 'notes', 'Piglin bartering.md'), 'utf8')
    assert.match(text, /https:\/\/example\.invalid\/page/)
    assert.doesNotMatch(text, /\?ref|TestUser|#x|55,66,77/)
  } finally { await mcp.close() }
})

test('Z06 guard (class): the free-text license is checked too (it is stored in the front matter)', () => {
  assert.equal(checkNoteText({ title: 'Piglins', text: 'gold', license: 'by TestUser', names: ['TestUser'] })?.field, 'license')
  assert.equal(checkNoteText({ title: 'Piglins', text: 'gold', license: 'at 55 66 77', names: [] })?.field, 'license')
  assert.equal(checkNoteText({ title: 'Piglins', text: 'gold', license: 'CC BY-SA 4.0', names: ['TestUser'] }), null)
})

test('Z08-3 tool: minecraft_lookup on a locked wiki index answers KNOWLEDGE_INDEX_BUSY and keeps the index', async () => {
  const dir = tmpDir('g29kb-kdir')
  const { VaultIndex, INDEX_FILE } = await import('./knowledge/vault-index.js')
  const { DatabaseSync } = await import('node:sqlite')
  new VaultIndex(dir).close()
  const file = path.join(dir, INDEX_FILE)
  const holder = new DatabaseSync(file)
  holder.exec('BEGIN EXCLUSIVE')
  const mcp = await start(dir)
  try {
    const r = await mcp.call('minecraft_lookup', { query: 'zombie drops', online: false })
    assert.equal(r.isError, true, r.raw)
    assert.equal(r.body.code, 'KNOWLEDGE_INDEX_BUSY')
    assert.match(r.body.message, /retry/)
    assert.ok(fs.existsSync(file))
  } finally {
    holder.exec('ROLLBACK')
    holder.close()
    await mcp.close()
  }
})
