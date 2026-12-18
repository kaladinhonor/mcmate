// Shared hand-written fakes for the knowledge-library tests (no real Mojang / minecraft.wiki / mcmeta content).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import type { FetchLike, FetchResponseLike } from './knowledge/wiki-client.js'

export const tmpDir = (label = 'k'): string => fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-${label}-`))

export function response (status: number, body: Buffer | string = '', headers: Record<string, string> = {}): FetchResponseLike {
  const buf = typeof body === 'string' ? Buffer.from(body) : body
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    status,
    headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
  }
}

/** Minimal rendered wiki page: RLCONF metadata, license link, content region, printfooter. */
export function fakePageHtml (title: string, revisionId: number, contentHtml: string): string {
  const name = title.replace(/ /g, '_')
  return `<!DOCTYPE html><html><head><title>${title} - Fake Wiki</title>
<script>RLCONF={"wgPageName":"${name}","wgTitle":"${title}","wgRevisionId":${revisionId},"wgArticleId":1,"wgIsRedirect":false};RLSTATE={};</script>
<link rel="license" href="https://creativecommons.org/licenses/by-nc-sa/3.0/">
</head><body><h1 id="firstHeading">${title}</h1>
<div id="mw-content-text"><div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">${contentHtml}</div><div class="printfooter">Retrieved from nowhere</div></div>
</body></html>`
}

export const ZOMBIE_HTML = '<p>The <b>Test Zombie</b> is an invented creature that shambles around and drops <a href="/w/Test_Gem" title="Test Gem">gems</a> of rotten flesh.</p><h2>Behavior</h2><p>The test zombie wanders at night.</p>'
export const GEM_HTML = '<p>A <b>Test Gem</b> is an invented shiny thing.</p><h2>Uses</h2><p>Gems are used for amber wands.</p>'

export interface FakeWikiOptions {
  pages?: Record<string, { html: string, revision?: number }>
  lastmod?: string
  /** Every request throws a TypeError (network down). */
  down?: boolean
  /** Only page requests fail (sitemap still works). */
  pagesDown?: boolean
}

/** A fake minecraft.wiki: sitemap index + gz sitemap + /w/<Title> pages. Records every requested URL. */
export class FakeWiki {
  readonly urls: string[] = []
  inflight = 0
  maxInflight = 0
  down: boolean
  pagesDown: boolean
  constructor (readonly o: FakeWikiOptions = {}) { this.down = Boolean(o.down); this.pagesDown = Boolean(o.pagesDown) }

  get pageRequests (): string[] { return this.urls.filter((u) => u.includes('/w/')) }

  sitemapXml (): string {
    const entries = Object.keys(this.o.pages ?? {}).map((t) => `<url><loc>https://minecraft.wiki/w/${encodeURIComponent(t.replace(/ /g, '_'))}</loc><lastmod>${this.o.lastmod ?? '2020-01-01T00:00:00Z'}</lastmod></url>`)
    return `<?xml version="1.0"?><urlset>${entries.join('')}</urlset>`
  }

  readonly fetch: FetchLike = async (url) => {
    this.urls.push(url)
    this.inflight++
    this.maxInflight = Math.max(this.maxInflight, this.inflight)
    try {
      await new Promise((resolve) => setTimeout(resolve, 2))
      if (this.down || (this.pagesDown && url.includes('/w/'))) throw new TypeError('fetch failed')
      if (url.endsWith('/images/sitemaps/index.xml')) {
        return response(200, '<sitemapindex><sitemap><loc>https://minecraft.wiki/images/sitemaps/NS_0-0.xml.gz</loc></sitemap><sitemap><loc>https://minecraft.wiki/images/sitemaps/NS_6-0.xml.gz</loc></sitemap></sitemapindex>')
      }
      if (url.endsWith('/NS_0-0.xml.gz')) return response(200, zlib.gzipSync(this.sitemapXml()))
      const m = /\/w\/(.+)$/.exec(url)
      if (m) {
        const title = decodeURIComponent(m[1]!).replace(/_/g, ' ')
        const page = this.o.pages?.[title]
        if (!page) return response(404)
        return response(200, fakePageHtml(title, page.revision ?? 100, page.html))
      }
      return response(404)
    } finally {
      this.inflight--
    }
  }
}

// ---------------------------------------------------------------------------- tar writer (ustar, hand-rolled)

function tarHeader (name: string, size: number, type = '0'): Buffer {
  const h = Buffer.alloc(512)
  h.write(name, 0, 100, 'utf8')
  h.write('0000644\0', 100, 'ascii')
  h.write('0000000\0', 108, 'ascii')
  h.write('0000000\0', 116, 'ascii')
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  h.write('00000000000\0', 136, 'ascii')
  h.fill(0x20, 148, 156)
  h.write(type, 156, 'ascii')
  h.write('ustar\0', 257, 'ascii')
  h.write('00', 263, 'ascii')
  let sum = 0
  for (const b of h) sum += b
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  return h
}

/** files: path -> content; returns a .tar.gz buffer. */
export function makeTarGz (files: Record<string, string>): Buffer {
  const parts: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const rem = data.length % 512
    parts.push(tarHeader(name, data.length), rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem)]))
  }
  parts.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(parts))
}

/** A tiny handwritten game-data tree (invented ids) under `root`; returns the root. */
export function writeFakeGameTree (root: string): string {
  const w = (rel: string, value: unknown): void => {
    const f = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const entries = (...ids: string[]): Record<string, unknown> => Object.fromEntries(ids.map((id) => [`minecraft:${id}`, { protocol_id: 1 }]))
  w('reports/registries.json', {
    'minecraft:item': { entries: entries('test_wand', 'test_gem', 'test_stone', 'stick', 'rotten_flesh') },
    'minecraft:block': { entries: entries('test_stone') },
    'minecraft:entity_type': { entries: entries('test_zombie') }
  })
  w('data/minecraft/recipe/test_wand.json', { type: 'minecraft:crafting_shaped', pattern: ['AA', 'B '], key: { A: 'minecraft:test_gem', B: 'minecraft:stick' }, result: { id: 'minecraft:test_wand', count: 1 } })
  w('data/minecraft/loot_table/blocks/test_stone.json', { type: 'minecraft:block', pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: 'minecraft:test_gem' }] }] })
  w('data/minecraft/loot_table/entities/test_zombie.json', { type: 'minecraft:entity', pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: 'minecraft:rotten_flesh' }] }] })
  w('data/minecraft/tags/block/mineable/pickaxe.json', { values: ['minecraft:test_stone', '#minecraft:test_group'] })
  w('data/minecraft/tags/block/test_group.json', { values: ['minecraft:test_nested_block'] })
  w('data/minecraft/tags/block/needs_iron_tool.json', { values: ['minecraft:test_stone'] })
  return root
}
