// KnowledgeLibrary (lookup, on-demand fetch, wiki pack update, notes, paging) with fake fetch and temp dirs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KnowledgeLibrary, cutText } from './knowledge/library.js'
import { writeDoc, type VaultFrontMatter } from './knowledge/vault.js'
import { userAgentFor } from './knowledge/wiki-client.js'
import { FakeWiki, GEM_HTML, ZOMBIE_HTML, tmpDir } from './knowledge-fixtures.js'

const UA = userAgentFor('0.0.1')
const V = '26.3'

function lib (wiki: FakeWiki, dir = tmpDir('lib'), online = true): KnowledgeLibrary {
  return new KnowledgeLibrary({ dir, userAgent: UA, fetch: wiki.fetch, online })
}
const pages = { 'Test Zombie': { html: ZOMBIE_HTML, revision: 11 }, 'Test Gem': { html: GEM_HTML, revision: 12 } }

function store (dir: string, title: string, body: string, extra: Partial<VaultFrontMatter> = {}): void {
  writeDoc(dir, { title, kind: 'wiki', source: `https://example.invalid/w/${title.replace(/ /g, '_')}`, revision: 5, fetched: '2026-02-03T00:00:00.000Z', license: 'CC BY-NC-SA 3.0', minecraft_version: V, ...extra }, body)
}

test('offline lookup on an empty library says nothing is installed and never fetches', async () => {
  const w = new FakeWiki({ pages })
  const l = lib(w)
  try {
    const r = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    assert.equal(w.urls.length, 0)
    assert.deepEqual(r.sections, [])
    assert.match(r.library.gameData, /not installed/)
    assert.match(r.library.gameData, /mcmate knowledge update/)
    assert.ok(r.notes.some((n) => /No game data/.test(n)))
    assert.ok(r.notes.some((n) => /Nothing in the local wiki library/.test(n)))
    assert.ok(r.notes.some((n) => /Nothing found/.test(n)))
  } finally { l.close() }
})

test('lookup answers from a stored page with source URL, revision and license', async () => {
  const w = new FakeWiki({ pages })
  const dir = tmpDir('lib')
  store(dir, 'Test Zombie', '# Test Zombie\n\nThe test zombie drops invented rotten flesh and see [[Test Gem|gems]].\n\n## Behavior\n\nIt wanders.\n')
  store(dir, 'Test Gem', '# Test Gem\n\nA gem. Mentioned by [[Test Zombie]].\n')
  const l = lib(w, dir)
  try {
    const r = await l.lookup({ query: 'test zombie drops flesh', version: V, online: false })
    assert.equal(w.urls.length, 0)
    const s = r.sections[0]!
    assert.equal(s.page, 'Test Zombie')
    assert.equal(s.source, 'https://example.invalid/w/Test_Zombie')
    assert.equal(s.revision, 5)
    assert.equal(s.license, 'CC BY-NC-SA 3.0')
    assert.equal(s.fetched, '2026-02-03T00:00:00.000Z')
    assert.match(s.text, /rotten flesh/)
    assert.doesNotMatch(s.text, /\[\[/) // wikilinks are flattened for the model
    assert.deepEqual(r.related, ['Test Gem'])
    assert.equal(r.library.wikiPages, 2)
  } finally { l.close() }
})

test('wiki unreachable: the note says so and the local answer is still returned', async () => {
  const w = new FakeWiki({ pages, down: true })
  const dir = tmpDir('lib')
  store(dir, 'Amber Notes', '# Amber Notes\n\nAmber lamps are invented here.\n')
  const l = lib(w, dir)
  try {
    const r = await l.lookup({ query: 'amber crystal', version: V }) // only one of two terms is local: goes online
    assert.ok(w.urls.length >= 1)
    assert.ok(r.notes.some((n) => /unreachable/.test(n)), r.notes.join(' | '))
    assert.equal(r.sections[0]?.page, 'Amber Notes')
  } finally { l.close() }
})

test('a page missing locally is fetched on demand when the query matches a sitemap title', async () => {
  const w = new FakeWiki({ pages })
  const dir = tmpDir('lib')
  const l = lib(w, dir)
  try {
    const r = await l.lookup({ query: 'test zombie drops', version: V })
    assert.ok(r.notes.some((n) => /Fetched "Test Zombie"/.test(n)), r.notes.join(' | '))
    assert.equal(r.sections[0]?.page, 'Test Zombie')
    assert.equal(r.sections[0]?.revision, 11)
    assert.deepEqual(w.pageRequests, ['https://minecraft.wiki/w/Test_Zombie'])
    // stored: the second ask is answered locally
    const before = w.urls.length
    const again = await l.lookup({ query: 'test zombie drops', version: V })
    assert.equal(w.urls.length, before)
    assert.equal(again.sections[0]?.page, 'Test Zombie')
    assert.equal(l.status().wiki.pages, 1)
  } finally { l.close() }
})

test('a question naming a page that is not stored fetches it even when other pages match its words', async () => {
  const w = new FakeWiki({ pages })
  const dir = tmpDir('lib')
  // Another stored page contains every word of the question: a "good" word match, but not the page asked about.
  store(dir, 'Test Notes', '# Test Notes\n\nA test zombie drops nothing special here; this page is about something else.\n')
  fs.writeFileSync(path.join(dir, 'sitemap.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), entries: [{ title: 'Test Zombie', lastmod: '2026-01-01T00:00:00Z' }, { title: 'Test Gem', lastmod: '2026-01-01T00:00:00Z' }] }))
  const l = lib(w, dir)
  try {
    const off = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    assert.ok(off.notes.some((n) => /The wiki page "Test Zombie" is not in the local library and online fetch is off/.test(n)), off.notes.join(' | '))
    assert.equal(w.urls.length, 0)
    const on = await l.lookup({ query: 'test zombie drops', version: V })
    assert.ok(on.notes.some((n) => /Fetched "Test Zombie"/.test(n)), on.notes.join(' | '))
    assert.deepEqual(w.pageRequests, ['https://minecraft.wiki/w/Test_Zombie'])
    // One of the named pages is stored: no fetch for the other.
    const before = w.urls.length
    await l.lookup({ query: 'test zombie and test gem', version: V })
    assert.equal(w.urls.length, before)
  } finally { l.close() }
})

test('a query that matches no sitemap title says so instead of guessing', async () => {
  const w = new FakeWiki({ pages })
  const l = lib(w)
  try {
    const r = await l.lookup({ query: 'completely unrelated thing', version: V })
    assert.ok(r.notes.some((n) => /No wiki page title matches/.test(n)))
    assert.equal(w.pageRequests.length, 0)
  } finally { l.close() }
})

test('lookup with page returns the outline; an absent page offline is reported', async () => {
  const w = new FakeWiki({ pages })
  const dir = tmpDir('lib')
  store(dir, 'Test Zombie', '# Test Zombie\n\nIntro text.\n\n## Behavior\n\nIt wanders.\n')
  const l = lib(w, dir)
  try {
    const r = await l.lookup({ page: 'Test Zombie', version: V, online: false })
    assert.deepEqual(r.outline?.map((o) => o.section), ['(intro)', 'Behavior'])
    assert.equal(r.sections[0]?.section, '(intro)')
    const sec = await l.lookup({ page: 'Test Zombie', section: 'behavior', version: V, online: false })
    assert.match(sec.sections[0]!.text, /wanders/)
    const missing = await l.lookup({ page: 'Nothing Here', version: V, online: false })
    assert.equal(w.urls.length, 0)
    assert.ok(missing.notes.some((n) => /not in the local library/.test(n)))
  } finally { l.close() }
})

test('paging: a long section is cut with more.offset and continues from there', async () => {
  const w = new FakeWiki({ pages })
  const dir = tmpDir('lib')
  const lines = Array.from({ length: 12 }, (_, i) => `Line ${String(i).padStart(2, '0')} ${'word '.repeat(15)}`.trim())
  store(dir, 'Long Page', `# Long Page\n\n${lines.join('\n')}\n`)
  const l = lib(w, dir)
  try {
    const first = (await l.lookup({ page: 'Long Page', version: V, online: false, maxChars: 500 })).sections[0]!
    assert.ok(first.text.length <= 500)
    assert.ok(first.more && first.more.offset > 0)
    const second = (await l.lookup({ page: 'Long Page', version: V, online: false, maxChars: 500, offset: first.more.offset })).sections[0]!
    const lastLineOfFirst = Number(/Line (\d\d)/g.exec(first.text.split('\n').at(-1)!)![1])
    const firstLineOfSecond = Number(/Line (\d\d)/.exec(second.text)![1])
    assert.equal(firstLineOfSecond, lastLineOfFirst + 1)
    let cur = second
    for (let i = 0; cur.more && i < 10; i++) cur = (await l.lookup({ page: 'Long Page', version: V, online: false, maxChars: 500, offset: cur.more.offset })).sections[0]!
    assert.equal(cur.more, undefined)
    assert.match(cur.text, /Line 11/)
  } finally { l.close() }
})

test('cutText cuts on a line boundary and reports the next offset', () => {
  const text = 'aaaa\nbbbb\ncccc\ndddd'
  const a = cutText(text, 0, 10)
  assert.equal(a.text, 'aaaa\nbbbb')
  assert.equal(a.next, 9)
  assert.deepEqual(cutText(text, 10, 100), { text: 'cccc\ndddd', next: null })
})

test('updateWikiPack skips pages not changed since the last fetch (no page requests on the 2nd run)', async () => {
  const w = new FakeWiki({ pages, lastmod: '2020-01-01T00:00:00Z' })
  const dir = tmpDir('lib')
  const l = lib(w, dir)
  try {
    const titles = ['Test Zombie', 'Test Gem']
    const first = await l.updateWikiPack(titles, { version: V, packVersion: 1 })
    assert.equal(first.fetched, 2)
    assert.equal(first.failed.length, 0)
    assert.equal(l.status().wiki.pages, 2)
    const pageReqs = w.pageRequests.length
    const second = await l.updateWikiPack(titles, { version: V, packVersion: 1 })
    assert.equal(second.unchanged, 2)
    assert.equal(second.fetched, 0)
    assert.equal(w.pageRequests.length, pageReqs)
    assert.equal(second.requests, 0)
    // force refetches everything (and refreshes the sitemap)
    const forced = await l.updateWikiPack(titles, { version: V, packVersion: 1, force: true })
    assert.equal(forced.fetched, 2)
  } finally { l.close() }
})

test('updateWikiPack refetches a page whose sitemap lastmod is newer than the stored copy', async () => {
  const w = new FakeWiki({ pages, lastmod: '2020-01-01T00:00:00Z' })
  let now = new Date('2026-01-01T00:00:00Z')
  const l = new KnowledgeLibrary({ dir: tmpDir('lib'), userAgent: UA, fetch: w.fetch, now: () => now })
  try {
    await l.updateWikiPack(['Test Gem'], { version: V, packVersion: 1 })
    const reqs = w.pageRequests.length
    now = new Date('2026-01-10T00:00:00Z') // the cached sitemap is older than 7 days: refreshed
    w.o.lastmod = '2026-01-05T00:00:00Z' // changed after our copy (fetched 2026-01-01)
    const r = await l.updateWikiPack(['Test Gem'], { version: V, packVersion: 1 })
    assert.equal(r.fetched, 1)
    assert.equal(r.unchanged, 0)
    assert.equal(w.pageRequests.length, reqs + 1)
  } finally { l.close() }
})

test('updateWikiPack stops on WIKI_OFFLINE and marks the rest as not tried', async () => {
  const w = new FakeWiki({ pages, pagesDown: true })
  const l = lib(w)
  try {
    const r = await l.updateWikiPack(['Test Zombie', 'Test Gem', 'Third Page'], { version: V, packVersion: 1 })
    assert.equal(r.fetched, 0)
    assert.equal(r.failed.length, 3)
    assert.match(r.failed[0]!.error, /WIKI_OFFLINE/)
    assert.match(r.failed[1]!.error, /not tried/)
    assert.match(r.failed[2]!.error, /not tried/)
    assert.equal(w.pageRequests.length, 1)
  } finally { l.close() }
})

test('addNote rejects non-https and bad urls', async () => {
  const l = lib(new FakeWiki())
  try {
    await assert.rejects(l.addNote({ title: 't', summary: 's', url: 'http://example.invalid/x', version: V }), /LIBRARY_BAD_URL/)
    await assert.rejects(l.addNote({ title: 't', summary: 's', url: 'not a url', version: V }), /LIBRARY_BAD_URL/)
    await assert.rejects(l.addNote({ title: ' ', summary: 's', url: 'https://example.invalid/x', version: V }), /LIBRARY_BAD_TITLE/)
  } finally { l.close() }
})

test('addNote stores a web-note: summary cut to 1200 chars, license unknown, findable by lookup', async () => {
  const w = new FakeWiki()
  const dir = tmpDir('lib')
  const l = lib(w, dir)
  try {
    const r = await l.addNote({ title: 'Quuxle rates', summary: `quuxle ${'x'.repeat(3000)}`, url: 'https://example.invalid/quuxle', version: V })
    assert.equal(r.stored, 'web-note')
    assert.equal(r.file, path.join('notes', 'Quuxle rates.md'))
    const doc = l.readPage('Quuxle rates')!
    assert.equal(doc.front.kind, 'web-note')
    assert.equal(doc.front.license, 'unknown (summary and link only)')
    assert.equal(doc.front.source, 'https://example.invalid/quuxle')
    const longest = Math.max(...(doc.body.match(/x+/g) ?? []).map((m) => m.length))
    assert.equal(longest, 1200 - 'quuxle '.length)
    assert.equal(w.urls.length, 0)
    const found = await l.lookup({ query: 'quuxle', version: V, online: false })
    assert.equal(found.sections[0]?.license, 'unknown (summary and link only)')
    assert.equal(l.status().wiki.notes, 1)
    // an explicit license is kept
    await l.addNote({ title: 'Second', summary: 'short', url: 'https://example.invalid/2', license: 'CC0', version: V })
    assert.equal(l.readPage('Second')!.front.license, 'CC0')
  } finally { l.close() }
})

test('addNote with a minecraft.wiki URL fetches that page instead of keeping a summary', async () => {
  const w = new FakeWiki({ pages })
  const l = lib(w)
  try {
    const r = await l.addNote({ title: 'ignored', summary: 'ignored', url: 'https://minecraft.wiki/w/Test_Gem', version: V })
    assert.equal(r.stored, 'wiki-page')
    assert.equal(r.title, 'Test Gem')
    assert.equal(l.readPage('Test Gem')!.front.revision, 12)
  } finally { l.close() }
})
