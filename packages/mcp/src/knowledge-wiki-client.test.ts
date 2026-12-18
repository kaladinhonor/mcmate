// WikiClient with a fake fetch: sequential requests, politeness headers, retry rules, error codes, sitemap, robots-safe URLs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { WikiClient, WikiError, pageUrl, parseSitemap, retryAfterMs, userAgentFor, type FetchLike } from './knowledge/wiki-client.js'
import { FakeWiki, GEM_HTML, ZOMBIE_HTML, fakePageHtml, response } from './knowledge-fixtures.js'

const UA = userAgentFor('1.2.3')

function client (fetch: FetchLike, extra: Partial<ConstructorParameters<typeof WikiClient>[0]> = {}): WikiClient {
  return new WikiClient({ userAgent: UA, fetch, sleep: async () => undefined, ...extra })
}

const wiki = (): FakeWiki => new FakeWiki({ pages: { 'Test Zombie': { html: ZOMBIE_HTML, revision: 11 }, 'Test Gem': { html: GEM_HTML } } })

test('user agent format names mcmate, its version and the project URL', () => {
  assert.equal(UA, 'mcmate/1.2.3 (+https://github.com/kaladinhonor/mcmate)')
})

test('requests are strictly sequential even when fetchPage is not awaited between calls', async () => {
  const w = wiki()
  const c = client(w.fetch)
  const [a, b, d] = await Promise.all([c.fetchPage('Test Zombie'), c.fetchPage('Test Gem'), c.fetchPage('Test Zombie')])
  assert.equal(w.maxInflight, 1)
  assert.equal(w.urls.length, 3)
  assert.equal(a.title, 'Test Zombie')
  assert.equal(b.meta.revisionId, 100)
  assert.equal(d.meta.revisionId, 11)
})

test('sends the User-Agent and Accept-Encoding gzip headers', async () => {
  const seen: Array<Record<string, string>> = []
  const c = client(async (_url, init) => { seen.push(init.headers); return response(200, 'ok') })
  await c.get('https://minecraft.wiki/w/X')
  assert.equal(seen[0]!['User-Agent'], UA)
  assert.equal(seen[0]!['Accept-Encoding'], 'gzip')
})

test('no fixed delay between successful requests', async () => {
  const w = wiki()
  const c = new WikiClient({ userAgent: UA, fetch: w.fetch }) // real sleep
  const t0 = Date.now()
  await c.fetchPage('Test Zombie')
  await c.fetchPage('Test Gem')
  assert.ok(Date.now() - t0 < 900, `took ${Date.now() - t0} ms`)
  assert.equal(c.stats.requests, 2)
  assert.equal(c.stats.waitedMs, 0)
})

test('fetchPage keeps the namespace of a Tutorial: page (does not collide with the article of the same name)', async () => {
  const html = fakePageHtml('Test Digging', 5, '<p>Dig carefully.</p>').replace('"wgPageName":"Test_Digging"', '"wgPageName":"Tutorial:Test_Digging"')
  assert.match(html, /"wgPageName":"Tutorial:Test_Digging"/)
  const p = await client(async () => response(200, html)).fetchPage('Tutorial:Test Digging')
  assert.equal(p.title, 'Tutorial:Test Digging')
  assert.equal(p.url, pageUrl('Tutorial:Test Digging'))
})

test('fetchPage converts the page and reports meta, links and canonical url', async () => {
  const p = await client(wiki().fetch).fetchPage('Test Zombie')
  assert.equal(p.url, 'https://minecraft.wiki/w/Test_Zombie')
  assert.equal(p.meta.revisionId, 11)
  assert.equal(p.meta.licenseUrl, 'https://creativecommons.org/licenses/by-nc-sa/3.0/')
  assert.match(p.markdown, /invented creature/)
  assert.match(p.markdown, /## Behavior/)
  assert.ok(p.links.length > 0)
})

for (const [label, header, expectMs] of [['Retry-After: 0', '0', 0], ['Retry-After: 1', '1', 1000]] as const) {
  test(`429 with ${label} is retried and counted`, async () => {
    const sleeps: number[] = []
    let n = 0
    const c = client(async () => (n++ === 0 ? response(429, '', { 'Retry-After': header }) : response(200, 'fine')), { sleep: async (ms) => { sleeps.push(ms) } })
    assert.equal((await c.get('https://minecraft.wiki/w/X')).toString(), 'fine')
    assert.equal(c.stats.retries, 1)
    assert.equal(c.stats.requests, 2)
    assert.deepEqual(sleeps, [expectMs])
  })
}

test('503 without Retry-After is retried with a backoff', async () => {
  const sleeps: number[] = []
  let n = 0
  const c = client(async () => (n++ < 2 ? response(503) : response(200, 'up')), { sleep: async (ms) => { sleeps.push(ms) } })
  assert.equal((await c.get('https://minecraft.wiki/w/X')).toString(), 'up')
  assert.equal(c.stats.retries, 2)
  assert.deepEqual(sleeps, [2000, 4000])
})

test('retries are bounded: a permanent 429 ends in WIKI_RATE_LIMITED', async () => {
  const c = client(async () => response(429, '', { 'Retry-After': '1' }), { maxRetries: 2 })
  await assert.rejects(c.get('https://minecraft.wiki/w/X'), (e: WikiError) => e.code === 'WIKI_RATE_LIMITED')
  assert.equal(c.stats.requests, 3)
})

test('Retry-After above the maximum is WIKI_RATE_LIMITED without waiting', async () => {
  let slept = false
  const c = client(async () => response(429, '', { 'Retry-After': '120' }), { sleep: async () => { slept = true } })
  await assert.rejects(c.get('https://minecraft.wiki/w/X'), (e: WikiError) => e.code === 'WIKI_RATE_LIMITED' && e.status === 429)
  assert.equal(slept, false)
  assert.equal(c.stats.requests, 1)
})

test('404 is WIKI_NOT_FOUND', async () => {
  await assert.rejects(client(async () => response(404)).fetchPage('Nope'), (e: WikiError) => e.code === 'WIKI_NOT_FOUND')
})

test('403 is WIKI_BLOCKED and not retried; a cf-mitigated challenge too', async () => {
  let calls = 0
  const c = client(async () => { calls++; return response(403) })
  await assert.rejects(c.get('https://minecraft.wiki/w/X'), (e: WikiError) => e.code === 'WIKI_BLOCKED')
  assert.equal(calls, 1)
  const c2 = client(async () => response(503, '', { 'cf-mitigated': 'challenge' }))
  await assert.rejects(c2.get('https://minecraft.wiki/w/X'), (e: WikiError) => e.code === 'WIKI_BLOCKED')
  assert.equal(c2.stats.retries, 0)
})

test('a fetch that throws TypeError is WIKI_OFFLINE', async () => {
  const c = client(async () => { throw new TypeError('fetch failed') })
  await assert.rejects(c.fetchPage('Test Zombie'), (e: WikiError) => e instanceof WikiError && e.code === 'WIKI_OFFLINE')
})

test('other 4xx is WIKI_HTTP; an unreadable page is WIKI_BAD_PAGE', async () => {
  await assert.rejects(client(async () => response(418)).get('https://minecraft.wiki/w/X'), (e: WikiError) => e.code === 'WIKI_HTTP')
  await assert.rejects(client(async () => response(200, '<html>no content here</html>')).fetchPage('X'), (e: WikiError) => e.code === 'WIKI_BAD_PAGE')
})

test('a failed request does not block the queue behind it', async () => {
  const w = wiki()
  const c = client(w.fetch)
  const results = await Promise.allSettled([c.fetchPage('Missing Page'), c.fetchPage('Test Gem')])
  assert.equal(results[0]!.status, 'rejected')
  assert.equal(results[1]!.status, 'fulfilled')
})

test('retryAfterMs reads seconds and HTTP dates', () => {
  assert.equal(retryAfterMs('7'), 7000)
  assert.equal(retryAfterMs(null), null)
  assert.equal(retryAfterMs('garbage'), null)
  const now = Date.parse('2026-01-01T00:00:00Z')
  assert.equal(retryAfterMs('Thu, 01 Jan 2026 00:00:30 GMT', now), 30_000)
})

test('parseSitemap reads titles (decoded, _ -> space) and lastmod', () => {
  const xml = `<?xml version="1.0"?><urlset>
<url><loc>https://minecraft.wiki/w/Test_Zombie</loc><lastmod>2026-03-04T05:06:07Z</lastmod></url>
<url><loc>https://minecraft.wiki/w/Tutorial:Test_guide</loc></url>
<url><loc>https://minecraft.wiki/w/Fish_%26_Chips_%28food%29</loc><lastmod>2025-01-01</lastmod></url>
<url><loc>https://minecraft.wiki/w/Rock_&amp;_Roll</loc></url>
<url><loc>https://minecraft.wiki/not-a-page</loc></url>
</urlset>`
  assert.deepEqual(parseSitemap(xml), [
    { title: 'Test Zombie', lastmod: '2026-03-04T05:06:07Z' },
    { title: 'Tutorial:Test guide', lastmod: null },
    { title: 'Fish & Chips (food)', lastmod: '2025-01-01' },
    { title: 'Rock & Roll', lastmod: null }
  ])
})

test('fetchSitemap reads the index and only the article namespace files', async () => {
  const w = wiki()
  const entries = await client(w.fetch).fetchSitemap()
  assert.deepEqual(entries.map((e) => e.title).sort(), ['Test Gem', 'Test Zombie'])
  assert.equal(w.urls.length, 2) // index + NS_0 (NS_6 is skipped)
  assert.ok(w.urls[1]!.endsWith('/NS_0-0.xml.gz'))
  // a non-gzip sitemap file is a bad page, not a crash
  const bad = client(async (url) => response(200, url.endsWith('index.xml') ? '<loc>https://minecraft.wiki/images/sitemaps/NS_0-0.xml.gz</loc>' : 'not gzip'))
  await assert.rejects(bad.fetchSitemap(), (e: WikiError) => e.code === 'WIKI_BAD_PAGE')
})

test('only page views and the sitemap are requested: never api.php or ?action= (robots.txt)', async () => {
  const w = wiki()
  const c = client(w.fetch)
  await c.fetchSitemap()
  await c.fetchPage('Test Zombie')
  await c.fetchPage('Tutorial:Test guide').catch(() => undefined)
  assert.ok(w.urls.length >= 4)
  for (const u of w.urls) {
    assert.doesNotMatch(u, /api\.php|[?&]action=|index\.php/, u)
    assert.match(u, /^https:\/\/minecraft\.wiki\/(w\/|images\/sitemaps\/)/, u)
  }
  assert.equal(pageUrl('Tutorial:Beginner\'s guide/Part 2'), 'https://minecraft.wiki/w/Tutorial:Beginner\'s_guide/Part_2')
})
