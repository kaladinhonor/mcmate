// Vault (Markdown + front matter), paths helpers and the FTS index. All pages are invented test text.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { safeVersion, vaultFileName } from './knowledge/paths.js'
import { normalizeWikilinks, parseDoc, readDoc, renderDoc, stripWikilinks, writeDoc, type VaultFrontMatter } from './knowledge/vault.js'
import { INDEX_FILE, VaultIndex, splitSections } from './knowledge/vault-index.js'
import { tmpDir } from './knowledge-fixtures.js'

const front = (title: string, extra: Partial<VaultFrontMatter> = {}): VaultFrontMatter => ({
  title, kind: 'wiki', source: `https://example.invalid/w/${title.replace(/ /g, '_')}`, revision: 7, fetched: '2026-01-02T03:04:05.000Z', license: 'CC BY-NC-SA 3.0', minecraft_version: '26.3', aliases: ['Alias One'], ...extra
})

test('renderDoc/parseDoc round trip keeps every front matter field', () => {
  const f = front('Test Zombie "Quoted"')
  const text = renderDoc(f, '# Test Zombie\n\nBody line.\n\n\n')
  assert.ok(text.startsWith('---\n'))
  const { front: back, body } = parseDoc(text)
  assert.equal(back.title, f.title)
  assert.equal(back.source, f.source)
  assert.equal(back.revision, 7)
  assert.equal(back.fetched, f.fetched)
  assert.equal(back.license, f.license)
  assert.equal(back.minecraft_version, '26.3')
  assert.deepEqual(back.aliases, ['Alias One'])
  assert.equal(body, '# Test Zombie\n\nBody line.\n')
})

test('parseDoc tolerates a BOM and CRLF line endings', () => {
  const text = `\uFEFF${renderDoc(front('Bom Page'), 'Hello\n').replace(/\n/g, '\r\n')}`
  const { front: back, body } = parseDoc(text)
  assert.equal(back.title, 'Bom Page')
  assert.equal(back.revision, 7)
  assert.equal(body.trim(), 'Hello')
})

test('parseDoc: text without front matter is all body; unterminated front matter throws', () => {
  assert.deepEqual(parseDoc('just text'), { front: {}, body: 'just text' })
  assert.throws(() => parseDoc('---\ntitle: "x"\nno end'), /VAULT_BAD_FRONT_MATTER/)
})

test('renderDoc omits empty aliases and null values', () => {
  const text = renderDoc(front('Plain', { aliases: [], revision: null, minecraft_version: null }), 'x')
  assert.doesNotMatch(text, /aliases|revision|minecraft_version/)
})

test('normalizeWikilinks rewrites targets to vault file stems and reports them', () => {
  const r = normalizeWikilinks("See [[Tutorial:Beginner's guide]], [[Test Gem|gems]] and [[Test Gem#Uses|uses]] and [[A/B]].")
  assert.deepEqual(r.targets, ["Tutorial-Beginner's guide", 'Test Gem', 'A-B'])
  assert.ok(r.markdown.includes("[[Tutorial-Beginner's guide|Tutorial:Beginner's guide]]"))
  assert.ok(r.markdown.includes('[[Test Gem|gems]]'))
  assert.ok(r.markdown.includes('[[Test Gem#Uses|uses]]'))
  assert.ok(r.markdown.includes('[[A-B|A/B]]'))
})

test('stripWikilinks leaves plain text', () => {
  assert.equal(stripWikilinks('a [[A|b]] c [[Plain]] d [[Page#Sec|label]] e [[Page#Frag]]'), 'a b c Plain d label e Page')
})

test('writeDoc is atomic: only the final .md exists, readDoc gives the page back', () => {
  const root = tmpDir('vault')
  const { file, targets } = writeDoc(root, front('Test Zombie'), '# Test Zombie\n\nSee [[Test Gem]].\n')
  assert.deepEqual(targets, ['Test Gem'])
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['Test Zombie.md'])
  const doc = readDoc(file)
  assert.equal(doc.front.title, 'Test Zombie')
  assert.equal(doc.front.revision, 7)
  assert.deepEqual(doc.front.aliases, ['Alias One'])
  // Rewriting replaces the file, again without leftovers.
  writeDoc(root, front('Test Zombie', { revision: 8 }), 'new body')
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['Test Zombie.md'])
  assert.equal(readDoc(file).front.revision, 8)
})

test('vaultFileName replaces illegal characters, trailing dots and empty names', () => {
  assert.equal(vaultFileName('Tutorial:A/B*C?"<>|#^[x]'), 'Tutorial-A-B-C--------x-.md')
  assert.equal(vaultFileName('Ends with dot. '), 'Ends with dot.md')
  assert.equal(vaultFileName('  '), 'untitled.md')
  assert.ok(!/[\\/:*?"<>|]/.test(vaultFileName('a\\b/c:d')))
})

test('safeVersion accepts release ids and rejects path tricks', () => {
  assert.equal(safeVersion('26.3'), '26.3')
  assert.equal(safeVersion('1.21.11-pre1'), '1.21.11-pre1')
  for (const bad of ['../x', '..', 'a/b', 'a\\b', '', '.hidden', 'x..y']) assert.throws(() => safeVersion(bad), /KNOWLEDGE_BAD_VERSION/, bad)
})

// ------------------------------------------------------------------------------------------------ vault index

test('splitSections builds heading paths and skips noise sections', () => {
  const md = '# T\n\nintro words\n\n## Obtaining\n\n### Breaking\n\nbreak text\n\n## History\n\nold stuff\n\n## Gallery\n\n### Sub\n\npictures\n\n## Uses\n\nuse text\n'
  const s = splitSections(md)
  assert.deepEqual(s.map((x) => x.heading), ['', 'Obtaining > Breaking', 'Uses'])
  assert.ok(!s.some((x) => /old stuff|pictures/.test(x.body)))
})

test('splitSections: a deeper heading with no parent (### before any ##) does not crash', () => {
  const s = splitSections('# T\n\n### Orphan\n\norphan text\n\n#### Deeper\n\ndeep text\n\n## Next\n\nnext text\n')
  assert.deepEqual(s.map((x) => x.heading), ['Orphan', 'Orphan > Deeper', 'Next'])
})

test('splitSections: a long lead section is labelled "(part 2)", not " (part 2)"', () => {
  const s = splitSections(`# T\n\n${'word '.repeat(300)}\n\n${'more '.repeat(300)}\n`)
  assert.ok(s.length >= 2)
  assert.equal(s[1]!.heading, '(part 2)')
})

function buildVault (): string {
  const root = tmpDir('vidx')
  writeDoc(root, front('Amber Crystal', { aliases: [] }), '# Amber Crystal\n\nThe amber crystal glows softly and links to [[Plain Rock]].\n\n## Making\n\n### Polishing\n\nPolishing an amber crystal needs patience.\n\n## History\n\nA zorblax secret that must never be indexed.\n')
  writeDoc(root, front('Plain Rock', { aliases: [] }), '# Plain Rock\n\nA plain rock with a tiny amber stain.\n')
  writeDoc(root, front('Lonely Page', { aliases: [] }), '# Lonely Page\n\nNothing links here.\n')
  return root
}

test('VaultIndex.sync indexes sections with heading paths and skips History', () => {
  const root = buildVault()
  const idx = new VaultIndex(root)
  try {
    const r = idx.sync()
    assert.equal(r.files, 3)
    assert.equal(r.indexed, 3)
    assert.equal(idx.counts().pages, 3)
    const heads = idx.sections('Amber Crystal').map((s) => s.heading)
    assert.deepEqual(heads, ['', 'Making > Polishing'])
    assert.deepEqual(idx.search('zorblax'), [])
    const hits = idx.search('polishing patience')
    assert.equal(hits[0]?.heading, 'Making > Polishing')
    assert.equal(hits[0]?.front.license, 'CC BY-NC-SA 3.0')
    assert.equal(hits[0]?.front.revision, 7)
    assert.equal(idx.sync().indexed, 0) // unchanged files are not re-read
  } finally { idx.close() }
})

test('VaultIndex.search ranks the page matching more query terms first', () => {
  const root = buildVault()
  const idx = new VaultIndex(root)
  try {
    idx.sync()
    const hits = idx.search('amber crystal glows')
    assert.equal(hits[0]?.title, 'Amber Crystal')
    assert.ok(hits[0]!.matched >= 3)
    const rock = hits.find((h) => h.title === 'Plain Rock')
    assert.ok(rock && rock.matched < hits[0]!.matched)
    assert.deepEqual(idx.search('the of and'), []) // only stop words
  } finally { idx.close() }
})

test('VaultIndex.related returns links and backlinks that exist in the vault', () => {
  const root = buildVault()
  const idx = new VaultIndex(root)
  try {
    idx.sync()
    assert.deepEqual(idx.related('Amber Crystal').links, ['Plain Rock'])
    assert.deepEqual(idx.related('Plain Rock').backlinks, ['Amber Crystal'])
    assert.deepEqual(idx.related('Lonely Page'), { links: [], backlinks: [] })
  } finally { idx.close() }
})

test('VaultIndex re-sync picks up changed, new and removed files', () => {
  const root = buildVault()
  const idx = new VaultIndex(root)
  try {
    idx.sync()
    assert.deepEqual(idx.search('quuxfrob'), [])
    writeDoc(root, front('Lonely Page', { aliases: [] }), '# Lonely Page\n\nNow it mentions quuxfrob and a much longer body to change the size.\n')
    writeDoc(root, front('Fresh Page', { aliases: [] }), '# Fresh Page\n\nfreshword text\n')
    fs.rmSync(path.join(root, 'wiki', 'Plain Rock.md'))
    const r = idx.sync()
    assert.deepEqual({ indexed: r.indexed, removed: r.removed }, { indexed: 2, removed: 1 })
    assert.equal(idx.search('quuxfrob')[0]?.title, 'Lonely Page')
    assert.equal(idx.search('freshword')[0]?.title, 'Fresh Page')
    assert.equal(idx.page('Plain Rock'), undefined)
    assert.deepEqual(idx.related('Amber Crystal').links, []) // link target is gone
  } finally { idx.close() }
})

test('a corrupt index.sqlite is rebuilt on open instead of throwing', () => {
  const root = buildVault()
  const first = new VaultIndex(root)
  first.sync()
  first.close()
  fs.writeFileSync(path.join(root, INDEX_FILE), Buffer.from('this is definitely not a sqlite database '.repeat(200)))
  const log = console.error
  console.error = () => undefined
  let idx: VaultIndex | undefined
  try {
    idx = new VaultIndex(root)
    assert.equal(idx.rebuilt, true)
    assert.equal(idx.sync().indexed, 3)
    assert.equal(idx.search('amber crystal')[0]?.title, 'Amber Crystal')
  } finally {
    console.error = log
    idx?.close()
  }
})
