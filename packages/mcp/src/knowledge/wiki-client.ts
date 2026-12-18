// Polite minecraft.wiki client (Görev 28).
// minecraft.wiki's robots.txt (the global file of its host Weird Gloop) disallows /*api.php and /*?action= for every
// user agent, so this client uses only what it allows: the normal page view /w/<Title> (served from the CDN cache) and
// the sitemap (/images/sitemaps/*.xml.gz: every article title with its last change, one request for all pages).
// Requests go one at a time (never in parallel) with no fixed delay; 429/503 wait for Retry-After; a meaningful
// User-Agent; gzip. A network failure is reported as WIKI_OFFLINE, never swallowed.
import zlib from 'node:zlib'
import { extractWikiPage, wikiHtmlToMarkdown, type WikiPageMeta } from './wiki-html.js'

export const WIKI_BASE = 'https://minecraft.wiki'
export const WIKI_USER_AGENT_URL = 'https://github.com/kaladinhonor/mcmate'
export const userAgentFor = (version: string): string => `mcmate/${version} (+${WIKI_USER_AGENT_URL})`
/** Sitemap files with articles: main namespace (NS_0) and Tutorial: (NS_10010). */
const SITEMAP_NAMESPACES = /\/NS_(0|10010)-\d+\.xml\.gz$/

export type WikiErrorCode = 'WIKI_OFFLINE' | 'WIKI_NOT_FOUND' | 'WIKI_RATE_LIMITED' | 'WIKI_BLOCKED' | 'WIKI_HTTP' | 'WIKI_BAD_PAGE'
export class WikiError extends Error {
  constructor (readonly code: WikiErrorCode, message: string, readonly status?: number) { super(`${code}: ${message}`) }
}

export interface FetchResponseLike {
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  /** Final URL after redirects (fetch sets it); checked against the wiki's origin. */
  url?: string
  /** Body stream (fetch sets it): read with a size cap instead of arrayBuffer(). */
  body?: { getReader(): { read(): Promise<{ done: boolean, value?: Uint8Array }>, cancel(): Promise<void> } } | null
}
export type FetchLike = (url: string, init: { headers: Record<string, string>, signal: AbortSignal }) => Promise<FetchResponseLike>

export interface WikiClientOptions {
  userAgent: string
  fetch?: FetchLike
  base?: string
  timeoutMs?: number
  /** Retries after a 429/503/5xx answer (default 3). */
  maxRetries?: number
  /** Longest Retry-After honoured; a longer one ends the request with WIKI_RATE_LIMITED (default 60 s). */
  maxRetryAfterMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Largest answer body accepted (default 32 MiB); a larger one ends the request with WIKI_BAD_PAGE. */
  maxBodyBytes?: number
}

export interface FetchedPage {
  title: string
  url: string
  meta: WikiPageMeta
  markdown: string
  links: string[]
  bytes: number
}

export interface SitemapEntry { title: string, lastmod: string | null }

export interface WikiStats { requests: number, bytes: number, retries: number, waitedMs: number }

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** /w/ path of a title: spaces -> _, percent-encoded except '/' and ':' (as the wiki itself links). */
export function pageUrl (title: string, base = WIKI_BASE): string {
  const enc = encodeURIComponent(title.trim().replace(/ /g, '_')).replace(/%2F/gi, '/').replace(/%3A/gi, ':')
  return `${base}/w/${enc}`
}

/** Retry-After as milliseconds: seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs (value: string | null, now = Date.now()): number | null {
  if (!value) return null
  const s = value.trim()
  if (/^\d+$/.test(s)) return Number(s) * 1000
  const at = Date.parse(s)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

function networkCode (error: unknown): string {
  const e = error as { name?: string, code?: string, cause?: { code?: string } }
  return String(e?.cause?.code ?? e?.code ?? e?.name ?? 'error')
}

export class WikiClient {
  readonly stats: WikiStats = { requests: 0, bytes: 0, retries: 0, waitedMs: 0 }
  private chain: Promise<unknown> = Promise.resolve()
  private readonly o: Required<Omit<WikiClientOptions, 'fetch'>> & { fetch: FetchLike }

  constructor (options: WikiClientOptions) {
    this.o = {
      base: WIKI_BASE,
      timeoutMs: 20_000,
      maxRetries: 3,
      maxRetryAfterMs: 60_000,
      maxBodyBytes: 32 * 1024 * 1024,
      sleep: defaultSleep,
      now: Date.now,
      fetch: (options.fetch ?? (globalThis.fetch as unknown as FetchLike)),
      ...options
    } as Required<Omit<WikiClientOptions, 'fetch'>> & { fetch: FetchLike }
  }

  /** Runs requests strictly one after another (in this process). */
  private serial<T> (task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  private sameOrigin (url: string): boolean {
    try { return new URL(url).origin === new URL(this.o.base).origin } catch { return false }
  }

  /** The body of a 200 answer, never more than maxBodyBytes (declared length checked first, stream cut off). */
  private async readBody (res: FetchResponseLike, url: string): Promise<Buffer> {
    const max = this.o.maxBodyBytes
    const tooBig = (): WikiError => new WikiError('WIKI_BAD_PAGE', `the answer for ${url} is larger than ${max} bytes; not read`)
    if (Number(res.headers.get('content-length') ?? 0) > max) throw tooBig()
    if (!res.body?.getReader) {
      const b = Buffer.from(await res.arrayBuffer())
      if (b.length > max) throw tooBig()
      return b
    }
    const reader = res.body.getReader()
    const parts: Buffer[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > max) { await reader.cancel().catch(() => undefined); throw tooBig() }
      parts.push(Buffer.from(value))
    }
    return Buffer.concat(parts, total)
  }

  /** GET with the retry rules; returns the body bytes of a 200 answer. Only URLs on the wiki's own origin. */
  get (url: string): Promise<Buffer> {
    return this.serial(async () => {
      if (!this.sameOrigin(url)) throw new WikiError('WIKI_BAD_PAGE', `not a ${this.o.base} URL: ${url}`)
      for (let attempt = 0; ; attempt++) {
        let res: FetchResponseLike
        this.stats.requests++
        try {
          res = await this.o.fetch(url, {
            headers: { 'User-Agent': this.o.userAgent, 'Accept-Encoding': 'gzip', Accept: 'text/html,application/xml;q=0.9,*/*;q=0.8' },
            signal: AbortSignal.timeout(this.o.timeoutMs)
          })
        } catch (error) {
          throw new WikiError('WIKI_OFFLINE', `minecraft.wiki unreachable (${networkCode(error)})`)
        }
        if (res.url && !this.sameOrigin(res.url)) {
          throw new WikiError('WIKI_BLOCKED', `the request for ${url} was redirected to another site (${res.url}); not used`, res.status)
        }
        if (res.status === 200) {
          let body: Buffer
          try { body = await this.readBody(res, url) } catch (error) {
            if (error instanceof WikiError) throw error
            throw new WikiError('WIKI_OFFLINE', `reading the answer failed (${networkCode(error)})`)
          }
          this.stats.bytes += body.length
          return body
        }
        if (res.status === 404) throw new WikiError('WIKI_NOT_FOUND', `no such page: ${url}`, 404)
        if (res.status === 403 || res.headers.get('cf-mitigated')) {
          throw new WikiError('WIKI_BLOCKED', `the wiki refused the request (HTTP ${res.status}${res.headers.get('cf-mitigated') ? ', challenge' : ''}); not retried`, res.status)
        }
        const retryable = res.status === 429 || res.status >= 500
        if (!retryable) throw new WikiError('WIKI_HTTP', `HTTP ${res.status} for ${url}`, res.status)
        if (attempt >= this.o.maxRetries) {
          throw new WikiError(res.status === 429 ? 'WIKI_RATE_LIMITED' : 'WIKI_HTTP', `HTTP ${res.status} after ${attempt + 1} tries`, res.status)
        }
        const asked = retryAfterMs(res.headers.get('retry-after'), this.o.now())
        const wait = asked ?? Math.min(30_000, 2_000 * 2 ** attempt)
        if (wait > this.o.maxRetryAfterMs) throw new WikiError('WIKI_RATE_LIMITED', `the wiki asked to wait ${Math.round(wait / 1000)} s (HTTP ${res.status})`, res.status)
        this.stats.retries++
        this.stats.waitedMs += wait
        await this.o.sleep(wait)
      }
    })
  }

  async fetchPage (title: string): Promise<FetchedPage> {
    const url = pageUrl(title, this.o.base)
    const body = await this.get(url)
    let extracted: ReturnType<typeof extractWikiPage>
    try { extracted = extractWikiPage(body.toString('utf8')) } catch (error) {
      throw new WikiError('WIKI_BAD_PAGE', `${title}: ${(error as Error).message}`)
    }
    const { markdown, links } = wikiHtmlToMarkdown(extracted.contentHtml)
    // wgPageName keeps the namespace ("Tutorial:Mining"); wgTitle drops it and would collide with the article "Mining".
    const canonical = extracted.meta.pageName?.replace(/_/g, ' ') || extracted.meta.title || title
    return { title: canonical, url: pageUrl(canonical, this.o.base), meta: extracted.meta, markdown, links, bytes: body.length }
  }

  /** Every article title (main + Tutorial namespaces) with its last change. Two or three requests. */
  async fetchSitemap (): Promise<SitemapEntry[]> {
    const index = (await this.get(`${this.o.base}/images/sitemaps/index.xml`)).toString('utf8')
    const files = [...index.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]!)
      .filter((u) => SITEMAP_NAMESPACES.test(u) && (!u.startsWith('http') || this.sameOrigin(u)))
    if (!files.length) throw new WikiError('WIKI_BAD_PAGE', 'sitemap index lists no article files')
    const out: SitemapEntry[] = []
    for (const file of files) {
      const gz = await this.get(file.startsWith('http') ? file : `${this.o.base}${file}`)
      let xml: string
      try { xml = zlib.gunzipSync(gz, { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8') } catch (error) {
        throw new WikiError('WIKI_BAD_PAGE', `sitemap ${file} is not gzip (${(error as Error).message})`)
      }
      out.push(...parseSitemap(xml))
    }
    return out
  }
}

/** <url><loc>https://minecraft.wiki/w/X</loc><lastmod>..</lastmod></url> -> entries (titles decoded, _ -> space). */
export function parseSitemap (xml: string): SitemapEntry[] {
  const out: SitemapEntry[] = []
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const block = m[1]!
    const loc = /<loc>\s*([^<\s]+)\s*<\/loc>/.exec(block)?.[1]
    if (!loc) continue
    const at = loc.indexOf('/w/')
    if (at < 0) continue
    let title: string
    try { title = decodeURIComponent(loc.slice(at + 3).replace(/&amp;/g, '&')) } catch { title = loc.slice(at + 3) /* undecodable %: keep the raw path */ }
    out.push({ title: title.replace(/_/g, ' '), lastmod: /<lastmod>\s*([^<\s]+)\s*<\/lastmod>/.exec(block)?.[1] ?? null })
  }
  return out
}
