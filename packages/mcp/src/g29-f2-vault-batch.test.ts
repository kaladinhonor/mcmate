// Görev 29 F2 (Z07 after the adversarial check): rewriting a wiki pack must not list the wiki folder and stat every link
// target again for each page (O(n²): 2000 pages x 60 links went from 2.9 s to 32.6 s). During one updateWikiPack the
// folder listing and the stored titles are kept and updated as pages are written. Fake wiki, temp folders, no network.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KnowledgeLibrary } from './knowledge/library.js'
import { resolveDocFile } from './knowledge/vault.js'
import { userAgentFor } from './knowledge/wiki-client.js'
import { FakeWiki, tmpDir } from './knowledge-fixtures.js'

const N = 30

test('F2 Z07: a forced pack update lists the wiki folder and stats each page a bounded number of times (not per link)', async (t) => {
  const titles = Array.from({ length: N }, (_, i) => `Test Page ${i}`)
  const html = (i: number): string => `<p>Page ${i} links ${titles.filter((_, k) => k !== i).map((x) => `<a href="/w/${x.replace(/ /g, '_')}" title="${x}">${x}</a>`).join(', ')}.</p>`
  const wiki = new FakeWiki({ pages: Object.fromEntries(titles.map((x, i) => [x, { html: html(i), revision: 1 }])) })
  // Two titles with the same plain name: the second one must still get (and link to) its hashed file.
  wiki.o.pages!['Test A/B'] = { html: '<p>See <a href="/w/Test_A:B" title="Test A:B">the other</a>.</p>', revision: 1 }
  wiki.o.pages!['Test A:B'] = { html: '<p>See <a href="/w/Test_A/B" title="Test A/B">the other</a>.</p>', revision: 1 }
  const all = [...titles, 'Test A/B', 'Test A:B']
  const root = tmpDir('g29f2-batch')
  const l = new KnowledgeLibrary({ dir: root, userAgent: userAgentFor('0.0.1'), fetch: wiki.fetch, online: true })
  try {
    await l.updateWikiPack(all, { version: '26.3', packVersion: 1, force: true })
    const wikiDir = path.join(root, 'wiki')
    const inWiki = (p: unknown): boolean => String(p).startsWith(wikiDir)
    const realStat = fs.statSync
    const realList = fs.readdirSync
    const stat = t.mock.method(fs, 'statSync', ((p: fs.PathLike, ...rest: unknown[]) => (realStat as (...a: unknown[]) => unknown)(p, ...rest)) as typeof fs.statSync)
    const list = t.mock.method(fs, 'readdirSync', ((p: fs.PathLike, ...rest: unknown[]) => (realList as (...a: unknown[]) => unknown)(p, ...rest)) as typeof fs.readdirSync)
    const r = await l.updateWikiPack(all, { version: '26.3', packVersion: 1, force: true })
    const stats = stat.mock.calls.filter((c) => inWiki(c.arguments[0])).length
    const lists = list.mock.calls.filter((c) => String(c.arguments[0]) === wikiDir).length
    mock.restoreAll()
    assert.equal(r.fetched, all.length)
    // Before F2: ~2 listings per page and one stat per link (N x N); now one listing (+ the index sync) and ~1 stat per page.
    assert.ok(lists <= 3, `wiki folder listed ${lists} times`)
    assert.ok(stats <= 3 * all.length, `wiki files stat'ed ${stats} times`)
    const ab = resolveDocFile(root, 'wiki', 'Test A/B')
    const ac = resolveDocFile(root, 'wiki', 'Test A:B')
    assert.notEqual(ab, ac)
    assert.match(fs.readFileSync(ab, 'utf8'), new RegExp(`\\[\\[${path.basename(ac, '.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  } finally { mock.restoreAll(); l.close(); fs.rmSync(root, { recursive: true, force: true }) }
})
