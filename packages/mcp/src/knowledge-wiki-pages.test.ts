import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CORE_WIKI_PACK_VERSION, CORE_WIKI_PAGES } from './knowledge/wiki-pages.js'

test('core wiki page list has a sane size', () => {
  assert.ok(CORE_WIKI_PAGES.length >= 180, `too few pages: ${CORE_WIKI_PAGES.length}`)
  assert.ok(CORE_WIKI_PAGES.length <= 220, `too many pages: ${CORE_WIKI_PAGES.length}`)
  assert.ok(Number.isInteger(CORE_WIKI_PACK_VERSION) && CORE_WIKI_PACK_VERSION >= 1)
})

test('core wiki page titles are unique (case-insensitive)', () => {
  const seen = new Set<string>()
  for (const title of CORE_WIKI_PAGES) {
    const key = title.toLowerCase()
    assert.ok(!seen.has(key), `duplicate title: ${title}`)
    seen.add(key)
  }
})

test('core wiki page titles are well formed', () => {
  for (const title of CORE_WIKI_PAGES) {
    assert.equal(typeof title, 'string')
    assert.ok(title.length > 0, 'empty title')
    assert.equal(title, title.trim(), `untrimmed title: "${title}"`)
    assert.ok(!title.includes('_'), `underscore in title: ${title}`)
    assert.ok(!title.includes('#'), `fragment in title: ${title}`)
    const colon = title.indexOf(':')
    if (colon !== -1) {
      assert.equal(title.slice(0, colon), 'Tutorial', `unexpected namespace: ${title}`)
      assert.ok(title.length > 'Tutorial:'.length, `empty tutorial title: ${title}`)
    }
  }
})

test('core wiki page list is frozen', () => {
  assert.ok(Object.isFrozen(CORE_WIKI_PAGES))
})
