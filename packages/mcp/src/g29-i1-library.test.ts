// Görev 29 I1 (integration of the Z06/Z07/Z08 fixes inside KnowledgeLibrary): addNote refuses player names and
// coordinates itself (defence in depth: not only the MCP tool), stores the source URL without ?query/#fragment, returns
// the file it really wrote when two titles share a plain file name, and a locked game index is never "repaired".
// All titles, names and numbers are invented test data; every test runs offline (or against FakeWiki).
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { GameData, gameIndexProblem, gameVersionDir, installGameData } from './knowledge/game-data.js'
import { KnowledgeLibrary, PACK_FILE } from './knowledge/library.js'
import { runKnowledgeCli } from './knowledge/cli.js'
import { readDoc, writeDoc } from './knowledge/vault.js'
import { userAgentFor } from './knowledge/wiki-client.js'
import { FakeWiki, GEM_HTML, ZOMBIE_HTML, tmpDir, writeFakeGameTree } from './knowledge-fixtures.js'

const V = '26.3'
const UA = userAgentFor('0.0.1')
const rm = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true })
const lib = (dir: string, wiki?: FakeWiki): KnowledgeLibrary => new KnowledgeLibrary({ dir, userAgent: UA, ...(wiki ? { fetch: wiki.fetch } : {}), online: Boolean(wiki) })
const notesIn = (dir: string): string[] => { try { return fs.readdirSync(path.join(dir, 'notes')).filter((n) => n.endsWith('.md')).sort() } catch { return [] } }
const note = (title: string, summary: string, url = 'https://example.invalid/page', extra: Record<string, unknown> = {}) => ({ title, summary, url, version: V, ...extra })

// ------------------------------------------------------------------------------------------------ Z06 in addNote

test('I1 Z06: addNote itself refuses coordinates (Codex repro without the tool) and writes nothing', async () => {
  const root = tmpDir('g29i1-z06')
  const l = lib(root)
  try {
    await assert.rejects(l.addNote(note('Base location', 'TestUser 55 66 77')), (e: Error) => /^LIBRARY_PERSONAL_DATA:/.test(e.message) && (e as { code?: unknown }).code === 'LIBRARY_PERSONAL_DATA' && (e as { found?: unknown }).found === 'coordinates')
    assert.deepEqual(notesIn(root), [])
  } finally { l.close(); rm(root) }
})

test('I1 Z06: addNote refuses the player names it is given (title, summary, license, URL path); the message never echoes them', async () => {
  const root = tmpDir('g29i1-z06')
  const l = lib(root)
  try {
    const names = ['PalOne', 'Ownerperson']
    for (const [input, field] of [
      [note('Piglin bartering', 'palone says piglins like gold', undefined, { names }), 'summary'],
      [note('Ownerperson trades', 'gold for pearls', undefined, { names }), 'title'],
      [note('Piglin bartering', 'gold for pearls', undefined, { names, license: 'by PalOne' }), 'license'],
      [note('Piglin bartering', 'gold for pearls', 'https://example.invalid/u/PalOne', { names }), 'url']
    ] as const) {
      await assert.rejects(l.addNote(input as Parameters<KnowledgeLibrary['addNote']>[0]), (e: Error) => {
        assert.match(e.message, /^LIBRARY_PERSONAL_DATA:/)
        assert.equal((e as { field?: unknown }).field, field)
        assert.doesNotMatch(e.message, /palone|ownerperson/i)
        return true
      })
    }
    assert.deepEqual(notesIn(root), [])
  } finally { l.close(); rm(root) }
})

test('I1 Z06: the stored source URL has no ?query, #fragment or user:pass@ (front matter and body)', async () => {
  const root = tmpDir('g29i1-z06')
  const l = lib(root)
  try {
    const r = await l.addNote(note('Piglin bartering', 'Piglins barter for gold ingots.', 'https://name:secret@example.invalid/page?ref=abc&x=1#frag'))
    assert.equal(r.stored, 'web-note')
    const text = fs.readFileSync(path.join(root, r.file), 'utf8')
    assert.equal(readDoc(path.join(root, r.file)).front.source, 'https://example.invalid/page')
    assert.doesNotMatch(text, /\?ref|#frag|secret|name:/)
  } finally { l.close(); rm(root) }
})

// ------------------------------------------------------------------------------------------------ Z07 file field

test('I1 Z07: web notes "A/B" and "A:B" return different, correct file fields; a second add of the same title updates its file', async () => {
  const root = tmpDir('g29i1-z07')
  const l = lib(root)
  try {
    const a = await l.addNote(note('A/B', 'slash body'))
    const b = await l.addNote(note('A:B', 'colon body'))
    assert.equal(a.file, path.join('notes', 'A-B.md'))
    assert.match(b.file, /^notes[\\/]A-B-[0-9a-f]{8}\.md$/)
    assert.equal(readDoc(path.join(root, a.file)).front.title, 'A/B')
    assert.equal(readDoc(path.join(root, b.file)).front.title, 'A:B')
    const again = await l.addNote(note('A:B', 'colon body, corrected'))
    assert.equal(again.file, b.file)
    assert.deepEqual(notesIn(root).length, 2)
    assert.match(readDoc(path.join(root, b.file)).body, /corrected/)
    assert.match(readDoc(path.join(root, a.file)).body, /slash body/)
  } finally { l.close(); rm(root) }
})

test('I1 Z07: wiki pages "Test A/B" and "Test A:B" added by URL return the files fetchPage really wrote', async () => {
  const root = tmpDir('g29i1-z07w')
  const wiki = new FakeWiki({ pages: { 'Test A/B': { html: ZOMBIE_HTML, revision: 7 }, 'Test A:B': { html: GEM_HTML, revision: 8 } } })
  const l = lib(root, wiki)
  try {
    const a = await l.addNote(note('ignored', 'ignored', 'https://minecraft.wiki/w/Test_A/B'))
    const b = await l.addNote(note('ignored', 'ignored', 'https://minecraft.wiki/w/Test_A:B#Uses'))
    assert.equal(a.stored, 'wiki-page')
    assert.notEqual(a.file, b.file)
    assert.equal(readDoc(path.join(root, a.file)).front.title, 'Test A/B')
    assert.equal(readDoc(path.join(root, b.file)).front.title, 'Test A:B')
    assert.ok(path.relative(root, path.join(root, b.file)).startsWith('wiki'))
  } finally { l.close(); rm(root) }
})

test('I1 Z07: updateWikiPack does not count "Test A:B" as unchanged because "Test A/B" holds the plain file name', async () => {
  const root = tmpDir('g29i1-z07p')
  const wiki = new FakeWiki({ pages: { 'Test A/B': { html: ZOMBIE_HTML, revision: 7 }, 'Test A:B': { html: GEM_HTML, revision: 8 } } })
  const l = lib(root, wiki)
  try {
    writeDoc(root, { title: 'Test A/B', kind: 'wiki', source: 'https://minecraft.wiki/w/Test_A/B', revision: 7, fetched: '2026-01-01T00:00:00.000Z', license: 'CC BY-NC-SA 3.0' }, '# Test A/B\n\nslash page\n')
    // The pack says both were fetched after the sitemap lastmod (2020), but only "Test A/B" has a file.
    fs.writeFileSync(path.join(root, PACK_FILE), JSON.stringify({ packVersion: 1, updatedAt: '2026-01-01T00:00:00.000Z', pages: { 'Test A/B': { revision: 7, fetched: '2026-01-01T00:00:00.000Z' }, 'Test A:B': { revision: 8, fetched: '2026-01-01T00:00:00.000Z' } } }))
    const r = await l.updateWikiPack(['Test A/B', 'Test A:B'], { version: V, packVersion: 1 })
    assert.equal(r.unchanged, 1, JSON.stringify(r))
    assert.equal(r.fetched, 1, JSON.stringify(r))
    assert.ok(l.readPage('Test A:B'), 'the missing page was fetched')
  } finally { l.close(); rm(root) }
})

// ------------------------------------------------------------------------------------------------ locked game index

function installGame (root: string): string {
  const staged = writeFakeGameTree(path.join(root, 'game', '.staging-i1'))
  installGameData(root, V, staged, { source: 'mcmeta', sourceDetail: 'i1' })
  return gameVersionDir(root, V)
}
const sha = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** Holds an exclusive SQLite lock on the game index (another process writing it); readers get "database is locked". */
function lockIndex (dir: string): () => void {
  const holder = new DatabaseSync(path.join(dir, 'index.sqlite'))
  holder.exec('BEGIN EXCLUSIVE')
  return () => { try { holder.exec('ROLLBACK') } finally { holder.close() } }
}

test('I1 class: a locked game index is GAME_INDEX_BUSY, not GAME_INDEX_BROKEN', () => {
  const root = tmpDir('g29i1-lock')
  try {
    const dir = installGame(root)
    const unlock = lockIndex(dir)
    try {
      assert.throws(() => new GameData(dir), (e: Error) => /^GAME_INDEX_BUSY/.test(e.message) && (e as { code?: unknown }).code === 'GAME_INDEX_BUSY')
      assert.match(String(gameIndexProblem(dir)), /^GAME_INDEX_BUSY/)
    } finally { unlock() }
    assert.equal(gameIndexProblem(dir), null)
  } finally { rm(root) }
})

test('I1 class: lookup with a locked game index keeps it (no rebuild), says it is locked and still answers from the wiki', async () => {
  const root = tmpDir('g29i1-lock')
  const l = lib(root)
  try {
    const dir = installGame(root)
    writeDoc(root, { title: 'Test Zombie', kind: 'wiki', source: 'https://minecraft.wiki/w/Test_Zombie', revision: 3, fetched: '2026-01-01T00:00:00.000Z', license: 'CC BY-NC-SA 3.0', minecraft_version: V }, '# Test Zombie\n\nThe test zombie shambles around and drops test gems.\n')
    const before = sha(path.join(dir, 'index.sqlite'))
    const unlock = lockIndex(dir)
    let r: Awaited<ReturnType<KnowledgeLibrary['lookup']>>
    try {
      r = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    } finally { unlock() }
    assert.ok(r.sections.some((s) => s.page === 'Test Zombie'), 'the wiki answer is still returned')
    assert.ok(!r.notes.some((n) => /damaged|been rebuilt/i.test(n)), r.notes.join(' | '))
    assert.ok(r.notes.some((n) => /locked|in use/i.test(n)), r.notes.join(' | '))
    assert.doesNotMatch(r.library.gameData, /damaged/)
    assert.equal(sha(path.join(dir, 'index.sqlite')), before, 'the index file was kept as it was')
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.rebuild-')), [])
    // Once the other program is done the running library uses the game data again.
    const again = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    assert.deepEqual(again.game.map((g) => g.id), ['test_zombie'])
  } finally { l.close(); rm(root) }
})

test('I1 class: cli update on a locked game index neither rebuilds nor downloads again; status says locked', async () => {
  const root = tmpDir('g29i1-lockcli')
  try {
    const dir = installGame(root)
    const before = sha(path.join(dir, 'index.sqlite'))
    const out: string[] = []
    const err: string[] = []
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { MCMATE_KNOWLEDGE_OFFLINE: '1' } as NodeJS.ProcessEnv }
    const unlock = lockIndex(dir)
    let code: number
    let status: number
    try {
      code = await runKnowledgeCli(['update', '--dir', root, '--version', V, '--skip-wiki'], io)
      status = await runKnowledgeCli(['status', '--dir', root], io)
    } finally { unlock() }
    assert.equal(code, 1, [...out, ...err].join('\n'))
    assert.ok(err.some((s) => /GAME_INDEX_BUSY|locked|in use/i.test(s)), err.join('\n'))
    assert.ok(!out.some((s) => /rebuilt/.test(s)), out.join('\n'))
    assert.ok(!err.some((s) => /downloading again/.test(s)), err.join('\n'))
    assert.equal(status, 1)
    assert.ok(err.some((s) => /locked|in use/i.test(s) && !/damaged/.test(s)), err.join('\n'))
    assert.equal(sha(path.join(dir, 'index.sqlite')), before)
  } finally { rm(root) }
})
