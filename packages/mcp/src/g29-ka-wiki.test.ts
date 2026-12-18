// Görev 29 (Z12): the wiki client keeps to the wiki's origin (after redirects too) and caps the answer body size.
import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { WikiClient, type FetchLike, type FetchResponseLike } from './knowledge/wiki-client.js'
import { fakePageHtml, response } from './knowledge-fixtures.js'

const UA = 'mcmate-test/0.0.0'
const client = (fetch: FetchLike, extra: Record<string, unknown> = {}): WikiClient => new WikiClient({ userAgent: UA, fetch, sleep: async () => {}, ...extra })

test('Z12: an answer that was redirected to another origin is refused', async () => {
  const fetch: FetchLike = async (url) => ({ ...response(200, fakePageHtml('Stone', 1, '<p>Stone.</p>')), url: url.replace('https://minecraft.wiki', 'https://evil.example') })
  await assert.rejects(client(fetch).fetchPage('Stone'), /WIKI_BLOCKED: .*evil\.example/)
})

test('Z12: a same-origin redirect (e.g. an alias page) is accepted', async () => {
  const fetch: FetchLike = async () => ({ ...response(200, fakePageHtml('Stone', 1, '<p>Stone.</p>')), url: 'https://minecraft.wiki/w/Stone' })
  const p = await client(fetch).fetchPage('Rock')
  assert.equal(p.title, 'Stone')
})

test('Z12: sitemap files on another origin are never requested', async () => {
  const urls: string[] = []
  const fetch: FetchLike = async (url) => {
    urls.push(url)
    if (url.endsWith('/index.xml')) return response(200, '<sitemapindex><sitemap><loc>https://evil.example/images/sitemaps/NS_0-0.xml.gz</loc></sitemap><sitemap><loc>https://minecraft.wiki/images/sitemaps/NS_0-1.xml.gz</loc></sitemap></sitemapindex>')
    return response(200, zlib.gzipSync('<urlset><url><loc>https://minecraft.wiki/w/Stone</loc></url></urlset>'))
  }
  const entries = await client(fetch).fetchSitemap()
  assert.deepEqual(entries.map((e) => e.title), ['Stone'])
  assert.ok(!urls.some((u) => u.includes('evil.example')), urls.join(' '))
})

test('Z12: a body larger than maxBodyBytes is refused (declared length and actual bytes)', async () => {
  const big = Buffer.alloc(4096, 0x61)
  await assert.rejects(client(async () => response(200, big), { maxBodyBytes: 1024 }).get('https://minecraft.wiki/w/Big'), /WIKI_BAD_PAGE: .*larger than/)
  await assert.rejects(client(async () => response(200, 'x', { 'content-length': '999999' }), { maxBodyBytes: 1024 }).get('https://minecraft.wiki/w/Big'), /WIKI_BAD_PAGE: .*larger than/)
})

test('Z12: a streamed body stops being read once it passes the cap', async () => {
  let reads = 0
  let cancelled = false
  const chunk = new Uint8Array(512)
  const res: FetchResponseLike & { body: unknown } = {
    ...response(200, ''),
    arrayBuffer: async () => { throw new Error('arrayBuffer must not be used when a stream is there') },
    body: { getReader: () => ({ read: async () => { reads++; return { done: false, value: chunk } }, cancel: async () => { cancelled = true } }) }
  }
  await assert.rejects(client(async () => res, { maxBodyBytes: 2048 }).get('https://minecraft.wiki/w/Endless'), /larger than/)
  assert.ok(reads <= 6, `read ${reads} chunks`)
  assert.equal(cancelled, true)
})

test('Z12: a normal streamed body is read whole', async () => {
  const parts = [Buffer.from('<p>he'), Buffer.from('llo</p>')]
  const res: FetchResponseLike & { body: unknown } = {
    ...response(200, ''),
    body: { getReader: () => ({ read: async () => (parts.length ? { done: false, value: new Uint8Array(parts.shift()!) } : { done: true }), cancel: async () => {} }) }
  }
  const b = await client(async () => res).get('https://minecraft.wiki/w/Hello')
  assert.equal(b.toString('utf8'), '<p>hello</p>')
})
