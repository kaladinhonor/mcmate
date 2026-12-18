// Görev 29 Z07: different titles must not share one vault file (A/B and A:B both became notes/A-B.md and the second
// overwrote the first). Ordinary names stay as they were; Windows device names, letter case and trailing dots/spaces
// get one stable file each; links/backlinks point at the page that was meant. All titles and pages are invented.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { vaultFileName } from './knowledge/paths.js'
import { readDoc, resolveDocFile, writeDoc, type VaultFrontMatter, type VaultKind } from './knowledge/vault.js'
import { VaultIndex } from './knowledge/vault-index.js'
import { KnowledgeLibrary } from './knowledge/library.js'
import { tmpDir } from './knowledge-fixtures.js'

const front = (title: string, kind: VaultKind = 'web-note'): VaultFrontMatter => ({
  title, kind, source: 'https://example.invalid/src', fetched: '2026-01-02T03:04:05.000Z', license: 'unknown', minecraft_version: '26.3'
})
const files = (root: string, dir = 'notes'): string[] => fs.readdirSync(path.join(root, dir)).filter((n) => n.endsWith('.md')).sort()
const titles = (root: string, dir = 'notes'): string[] => files(root, dir).map((n) => readDoc(path.join(root, dir, n)).front.title).sort()
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i

test('Z07: "A/B" then "A:B" keep two files; the first is not overwritten', () => {
  const root = tmpDir('g29kb-names')
  try {
    const a = writeDoc(root, front('A/B'), '# A/B\n\nslash body\n')
    const b = writeDoc(root, front('A:B'), '# A:B\n\ncolon body\n')
    assert.notEqual(path.basename(a.file).toLowerCase(), path.basename(b.file).toLowerCase())
    assert.equal(path.basename(a.file), 'A-B.md') // the first keeps the ordinary name
    assert.match(path.basename(b.file), /^A-B-[0-9a-f]{8}\.md$/)
    assert.deepEqual(titles(root), ['A/B', 'A:B'])
    assert.match(readDoc(a.file).body, /slash body/)
    assert.match(readDoc(b.file).body, /colon body/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: writing the same title again reuses its file (no growing pile of hashed copies)', () => {
  const root = tmpDir('g29kb-names')
  try {
    writeDoc(root, front('A/B'), 'one')
    const first = writeDoc(root, front('A:B'), 'two')
    const again = writeDoc(root, front('A:B'), 'three')
    const slash = writeDoc(root, front('A/B'), 'four')
    assert.equal(again.file, first.file)
    assert.equal(path.basename(slash.file), 'A-B.md')
    assert.equal(files(root).length, 2)
    assert.match(readDoc(first.file).body, /three/)
    assert.equal(resolveDocFile(root, 'web-note', 'A:B'), first.file)
    assert.equal(resolveDocFile(root, 'web-note', 'A/B'), slash.file)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: ordinary names do not change (installed vaults need no rename)', () => {
  for (const [title, name] of [['Piglin bartering', 'Piglin bartering.md'], ["Tutorial:Beginner's guide", "Tutorial-Beginner's guide.md"], ['Java Edition 1.21.4', 'Java Edition 1.21.4.md'], ['Console', 'Console.md'], ['Contraption', 'Contraption.md'], ['Nullifier', 'Nullifier.md'], ['Com1x', 'Com1x.md']] as const) {
    assert.equal(vaultFileName(title), name)
  }
  const root = tmpDir('g29kb-names')
  try {
    assert.equal(path.basename(writeDoc(root, front("Tutorial:Beginner's guide", 'wiki'), 'x').file), "Tutorial-Beginner's guide.md")
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: Windows device names (CON, NUL, AUX, PRN, COM1, LPT1, con.txt ...) become real files', () => {
  const root = tmpDir('g29kb-names')
  try {
    const names = ['CON', 'NUL', 'AUX', 'PRN', 'COM1', 'LPT1', 'com9', 'lpt9', 'con.txt', 'Nul.md', 'AUX .x', 'CONIN$', 'COM¹']
    for (const t of names) {
      const fileName = vaultFileName(t)
      assert.doesNotMatch(fileName, DEVICE, `${t} -> ${fileName}`)
      const { file } = writeDoc(root, front(t), `# ${t}\n\nbody of ${t}\n`)
      assert.ok(fs.statSync(file).isFile(), `${t} is a real file`)
      assert.equal(readDoc(file).front.title, t)
    }
    assert.deepEqual(titles(root), [...names].sort())
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: letter case is one title on every OS ("Stone" then "stone": one file, no twin on Linux)', () => {
  const root = tmpDir('g29kb-names')
  try {
    const a = writeDoc(root, front('Stone'), 'upper')
    const b = writeDoc(root, front('stone'), 'lower')
    assert.equal(files(root).length, 1)
    assert.equal(b.file, a.file)
    assert.equal(readDoc(b.file).front.title, 'stone')
    assert.match(readDoc(b.file).body, /lower/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: trailing dot and space ("Foo.", "Foo ", "Foo"): "Foo." and "Foo" are two files, "Foo " is "Foo"', () => {
  const root = tmpDir('g29kb-names')
  try {
    const dot = writeDoc(root, front('Foo.'), 'dot')
    const plain = writeDoc(root, front('Foo'), 'plain')
    const space = writeDoc(root, front('Foo '), 'space')
    assert.equal(path.basename(dot.file), 'Foo.md')
    assert.notEqual(plain.file, dot.file)
    assert.equal(space.file, plain.file)
    assert.equal(files(root).length, 2)
    assert.match(readDoc(dot.file).body, /dot/)
    for (const n of files(root)) assert.doesNotMatch(n, /[. ]\.md$/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: links and backlinks go to the page that was meant, not to its file-name twin', () => {
  const root = tmpDir('g29kb-names')
  const idx = new VaultIndex(root)
  try {
    writeDoc(root, front('A/B', 'wiki'), '# A/B\n\nslash page\n')
    const colon = writeDoc(root, front('A:B', 'wiki'), '# A:B\n\ncolon page\n')
    const linker = writeDoc(root, front('Linker', 'wiki'), '# Linker\n\nSee [[A:B|the colon page]] and [[A:B]].\n')
    assert.deepEqual(linker.targets, [path.basename(colon.file, '.md')])
    idx.sync()
    assert.equal(idx.page('A:B')?.title, 'A:B')
    assert.equal(idx.page('A/B')?.title, 'A/B')
    assert.deepEqual(idx.related('Linker').links, ['A:B'])
    assert.deepEqual(idx.related(idx.page('A:B')!.stem).backlinks, ['Linker'])
    assert.deepEqual(idx.related(idx.page('A/B')!.stem).backlinks, [])
    assert.equal(idx.search('colon page')[0]?.title, 'A:B')
  } finally { idx.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07: KnowledgeLibrary.addNote with "A/B" then "A:B" keeps both notes searchable', async () => {
  const root = tmpDir('g29kb-names')
  const lib = new KnowledgeLibrary({ dir: root, userAgent: 'g29-kb-test', online: false })
  try {
    await lib.addNote({ title: 'A/B', summary: 'zebrafoo slash fact', url: 'https://example.invalid/1', version: '26.3' })
    await lib.addNote({ title: 'A:B', summary: 'yakbar colon fact', url: 'https://example.invalid/2', version: '26.3' })
    assert.deepEqual(titles(root), ['A/B', 'A:B'])
    const slash = await lib.lookup({ query: 'zebrafoo slash fact', version: '26.3', online: false })
    assert.equal(slash.sections[0]?.page, 'A/B')
    const colon = await lib.lookup({ query: 'yakbar colon fact', version: '26.3', online: false })
    assert.equal(colon.sections[0]?.page, 'A:B')
  } finally { lib.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z07 (class): version folder names cannot alias on Windows (trailing dot, device names); real ids pass', async () => {
  const { safeVersion } = await import('./knowledge/paths.js')
  for (const ok of ['26.3', '1.21.4', '1.21.11-pre1', '24w14a', 'console1']) assert.equal(safeVersion(ok), ok)
  for (const bad of ['26.3.', 'con', 'NUL', 'com1', 'lpt9.1', 'aux.26']) assert.throws(() => safeVersion(bad), /KNOWLEDGE_BAD_VERSION/, bad)
})
