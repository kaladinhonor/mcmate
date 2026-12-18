// Converts a rendered minecraft.wiki page (MediaWiki HTML) into Obsidian-flavoured Markdown.
// A small tolerant tokenizer builds a lightweight element tree; a renderer walks it into
// Markdown blocks. No DOM library, never throws on malformed markup.

export interface WikiPageMeta {
  title: string
  pageName: string
  revisionId: number | null
  articleId: number | null
  redirectedFrom: string | null
  isRedirect: boolean
  licenseName: string | null
  licenseUrl: string | null
}

export interface WikiMarkdown { markdown: string; links: string[] }

// ---------------------------------------------------------------------------
// Entities

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  times: '×', hellip: '…', rarr: '→', larr: '←', uarr: '↑', darr: '↓',
  harr: '↔', deg: '°', frac12: '½', frac14: '¼', frac34: '¾', le: '≤',
  ge: '≥', minus: '−', middot: '·', bull: '•', copy: '©', reg: '®',
  trade: '™', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“',
  rdquo: '”', sect: '§', para: '¶', plusmn: '±', divide: '÷', thinsp: ' ',
  ensp: ' ', emsp: ' ', shy: '', zwj: '', zwnj: '', lrm: '', rlm: '',
}

const ENTITY_RE = /&(#[0-9]{1,8}|#[xX][0-9a-fA-F]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g

function decodeEntities(s: string): string {
  if (s.indexOf('&') === -1) return s
  return s.replace(ENTITY_RE, (whole: string, body: string) => {
    if (body.charCodeAt(0) === 35 /* # */) {
      const hex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (code === 160) return ' '
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�'
      return String.fromCodePoint(code)
    }
    const named = NAMED_ENTITIES[body]
    return named === undefined ? whole : named
  })
}

// ---------------------------------------------------------------------------
// Page metadata + content extraction

const JSON_STRING = '"(?:[^"\\\\\\u0000-\\u001f]|\\\\(?:["\\\\/bfnrt]|u[0-9a-fA-F]{4}))*"'

function rlString(conf: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*(${JSON_STRING})`).exec(conf)
  // The pattern only admits valid JSON string syntax, so JSON.parse cannot fail here.
  return m && m[1] !== undefined ? JSON.parse(m[1]) as string : null
}

function rlNumber(conf: string, key: string): number | null {
  const m = new RegExp(`"${key}"\\s*:\\s*(\\d+)`).exec(conf)
  return m && m[1] !== undefined ? Number(m[1]) : null
}

function rlBool(conf: string, key: string): boolean | null {
  const m = new RegExp(`"${key}"\\s*:\\s*(true|false)`).exec(conf)
  return m && m[1] !== undefined ? m[1] === 'true' : null
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

export function extractWikiPage(fullHtml: string): { meta: WikiPageMeta; contentHtml: string } {
  const open = /<div\b[^>]*\bclass\s*=\s*(?:"[^"]*\bmw-parser-output\b[^"]*"|'[^']*\bmw-parser-output\b[^']*')[^>]*>/i.exec(fullHtml)
  if (!open) throw new Error('WIKI_PAGE_NO_CONTENT')

  const confStart = fullHtml.indexOf('RLCONF=')
  let conf = ''
  if (confStart !== -1) {
    const confEnd = fullHtml.indexOf('</script>', confStart)
    conf = fullHtml.slice(confStart, confEnd === -1 ? fullHtml.length : confEnd)
  }
  let pageName = rlString(conf, 'wgPageName')
  let title = rlString(conf, 'wgTitle')
  if (title === null && pageName !== null) title = pageName.replace(/_/g, ' ')
  if (title === null) {
    const h1 = /<h1\b[^>]*\bid="firstHeading"[^>]*>([\s\S]*?)<\/h1>/i.exec(fullHtml)
    title = h1 && h1[1] !== undefined ? stripTags(h1[1]) : ''
  }
  if (pageName === null) pageName = title.replace(/ /g, '_')

  const licenseLink = /<link\b[^>]*\brel\s*=\s*["']license["'][^>]*>/i.exec(fullHtml)
  let licenseUrl: string | null = null
  if (licenseLink) {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(licenseLink[0])
    const raw = href ? (href[1] ?? href[2]) : undefined
    if (raw !== undefined) licenseUrl = decodeEntities(raw)
  }
  let licenseName: string | null = null
  const footer = /<li\b[^>]*\bid\s*=\s*["']footer-info-copyright["'][^>]*>([\s\S]*?)<\/li>/i.exec(fullHtml)
  if (footer && footer[1] !== undefined) {
    const anchor = /<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(footer[1])
    if (anchor && anchor[1] !== undefined) licenseName = stripTags(anchor[1]) || null
  }

  const start = open.index + open[0].length
  let end = fullHtml.indexOf('<div class="printfooter"', start)
  if (end === -1) end = fullHtml.indexOf('<div id="catlinks"', start)
  if (end === -1) end = fullHtml.length
  // Drop the closing tag of the parser-output div itself.
  const contentHtml = fullHtml.slice(start, end).replace(/\s*<\/div>\s*$/i, '').trim()

  return {
    meta: {
      title,
      pageName,
      revisionId: rlNumber(conf, 'wgRevisionId'),
      articleId: rlNumber(conf, 'wgArticleId'),
      redirectedFrom: rlString(conf, 'wgRedirectedFrom'),
      isRedirect: rlBool(conf, 'wgIsRedirect') ?? false,
      licenseName,
      licenseUrl,
    },
    contentHtml,
  }
}

// ---------------------------------------------------------------------------
// Link targets

const EXCLUDED_NAMESPACES = new Set([
  'file', 'image', 'media', 'category', 'special', 'template', 'help', 'minecraft wiki', 'user', 'talk',
  'module', 'mediawiki', 'bucket', 'gadget', 'gadget definition', 'widget',
])

const WIKI_HOST_PREFIXES = ['https://minecraft.wiki/', 'http://minecraft.wiki/', '//minecraft.wiki/']

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s)
  } catch (err) {
    // Malformed percent-encoding: the href cannot name a page, report "no title".
    if (err instanceof URIError) return null
    throw err
  }
}

function parseWikiHref(href: string): { title: string; fragment: string | null } | null {
  let path: string | null = null
  const h = href.trim()
  for (const prefix of WIKI_HOST_PREFIXES) {
    if (h.toLowerCase().startsWith(prefix)) { path = '/' + h.slice(prefix.length); break }
  }
  if (path === null) {
    if (!h.startsWith('/') || h.startsWith('//')) return null
    path = h
  }
  if (path.includes('?')) return null
  if (!path.startsWith('/w/')) return null
  const rest = path.slice(3)
  const hash = rest.indexOf('#')
  const pagePart = hash === -1 ? rest : rest.slice(0, hash)
  const decoded = safeDecode(pagePart)
  if (decoded === null) return null
  const name = decoded.replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
  if (!name) return null
  const colon = name.indexOf(':')
  if (colon > 0) {
    const ns = name.slice(0, colon).trim().toLowerCase()
    if (EXCLUDED_NAMESPACES.has(ns) || ns.endsWith(' talk')) return null
  }
  const title = name.charAt(0).toUpperCase() + name.slice(1)
  let fragment: string | null = null
  if (hash !== -1) {
    const fragDecoded = safeDecode(rest.slice(hash + 1))
    const frag = (fragDecoded ?? rest.slice(hash + 1)).replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
    fragment = frag || null
  }
  return { title, fragment }
}

export function titleFromHref(href: string): string | null {
  const parsed = parseWikiHref(href)
  return parsed ? parsed.title : null
}

// ---------------------------------------------------------------------------
// Tokenizer + tolerant tree builder

interface TextNode { kind: 0; text: string }
interface ElNode {
  kind: 1
  tag: string
  cls: string
  id: string
  href: string
  hidden: boolean // inline style display:none (sort keys, gadget-only rows)
  children: Node[]
  dropped?: boolean
  hasBlock?: boolean
}
type Node = TextNode | ElNode

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript'])
const P_CLOSERS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'div', 'dl', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section',
  'table', 'ul',
])
const BLOCK_TAGS = new Set([
  ...P_CLOSERS, 'li', 'dd', 'dt', 'tr', 'td', 'th', 'tbody', 'thead', 'tfoot', 'caption',
])
const NEVER_BLOCK = new Set(['a', 'b', 'strong', 'i', 'em', 'code', 'kbd', 'samp', 'tt', 'br', 'img'])
const SCOPE_BOUNDARY = new Set(['td', 'th', 'table', 'caption'])

function isNameChar(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 45 || c === 58 || c === 95
}
function isLetter(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90)
}
function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12
}

class TreeBuilder {
  readonly root: ElNode = { kind: 1, tag: '#root', cls: '', id: '', href: '', hidden: false, children: [] }
  private readonly stack: ElNode[] = [this.root]

  private top(): ElNode {
    return this.stack[this.stack.length - 1] ?? this.root
  }

  text(raw: string): void {
    if (raw) this.top().children.push({ kind: 0, text: decodeEntities(raw) })
  }

  /** Index of the nearest open element named in `names`, not crossing `boundary`; -1 if none. */
  private find(names: ReadonlySet<string> | string, boundary: ReadonlySet<string> | null): number {
    for (let k = this.stack.length - 1; k > 0; k--) {
      const tag = (this.stack[k] as ElNode).tag
      if (typeof names === 'string' ? tag === names : names.has(tag)) return k
      if (boundary && boundary.has(tag)) return -1
    }
    return -1
  }

  private popTo(index: number): void {
    if (index > 0) this.stack.length = index
  }

  open(tag: string, attrs: Record<string, string>, selfClosing: boolean): void {
    if (P_CLOSERS.has(tag)) this.popTo(this.find('p', P_SCOPE))
    if (tag === 'li') this.popTo(this.find('li', LIST_SCOPE))
    else if (tag === 'dt' || tag === 'dd') this.popTo(this.find(DT_DD, DL_SCOPE))
    else if (tag === 'tr') this.popTo(this.find('tr', TABLE_SCOPE))
    else if (tag === 'td' || tag === 'th') this.popTo(this.find(CELL_TAGS, ROW_SCOPE))
    else if (tag === 'tbody' || tag === 'thead' || tag === 'tfoot') this.popTo(this.find(SECTION_TAGS, TABLE_ONLY))
    const el: ElNode = {
      kind: 1,
      tag,
      cls: attrs['class'] ?? '',
      id: attrs['id'] ?? '',
      href: attrs['href'] ?? '',
      hidden: attrs['style'] !== undefined && /display\s*:\s*none/i.test(attrs['style']),
      children: [],
    }
    this.top().children.push(el)
    if (!selfClosing && !VOID_TAGS.has(tag)) this.stack.push(el)
  }

  close(tag: string): void {
    if (tag === 'br') { this.open('br', {}, true); return }
    // Table structure closes only within the current table; other tags never escape a cell.
    const boundary = tag === 'table' ? null : TABLE_PARTS.has(tag) ? TABLE_ONLY : SCOPE_BOUNDARY
    this.popTo(this.find(tag, boundary))
  }
}

const P_SCOPE = new Set(['div', 'table', 'td', 'th', 'li', 'dd', 'dt', 'blockquote', 'section', 'caption'])
const LIST_SCOPE = new Set(['ul', 'ol', 'table', 'td', 'th'])
const DT_DD = new Set(['dt', 'dd'])
const DL_SCOPE = new Set(['dl', 'table', 'td', 'th'])
const TABLE_SCOPE = new Set(['table', 'tbody', 'thead', 'tfoot'])
const CELL_TAGS = new Set(['td', 'th'])
const ROW_SCOPE = new Set(['tr', 'table'])
const SECTION_TAGS = new Set(['tbody', 'thead', 'tfoot'])
const TABLE_ONLY = new Set(['table'])
const TABLE_PARTS = new Set(['tr', 'td', 'th', 'tbody', 'thead', 'tfoot', 'caption'])

function parseHtml(html: string): ElNode {
  const b = new TreeBuilder()
  const n = html.length
  let i = 0
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt === -1) { b.text(html.slice(i)); break }
    if (lt > i) b.text(html.slice(i, lt))
    const c = html.charCodeAt(lt + 1)
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end === -1 ? n : end + 3
      continue
    }
    if (c === 33 /* ! */ || c === 63 /* ? */) {
      const end = html.indexOf('>', lt + 2)
      i = end === -1 ? n : end + 1
      continue
    }
    if (c === 47 /* / */) {
      let j = lt + 2
      while (j < n && isNameChar(html.charCodeAt(j))) j++
      const name = html.slice(lt + 2, j).toLowerCase()
      const end = html.indexOf('>', j)
      i = end === -1 ? n : end + 1
      if (name) b.close(name)
      continue
    }
    if (!isLetter(c)) { b.text('<'); i = lt + 1; continue }

    let j = lt + 1
    while (j < n && isNameChar(html.charCodeAt(j))) j++
    const tag = html.slice(lt + 1, j).toLowerCase()
    const attrs: Record<string, string> = {}
    let selfClosing = false
    // Attribute scan, honouring quotes.
    while (j < n) {
      let ch = html.charCodeAt(j)
      while (j < n && (isSpace(ch) || ch === 47)) {
        if (ch === 47) selfClosing = true
        j++
        ch = html.charCodeAt(j)
      }
      if (j >= n) break
      if (ch === 62 /* > */) { j++; break }
      selfClosing = false
      const nameStart = j
      while (j < n) {
        const k = html.charCodeAt(j)
        if (isSpace(k) || k === 61 || k === 62 || k === 47) break
        j++
      }
      if (j === nameStart) { j++; continue }
      const attrName = html.slice(nameStart, j).toLowerCase()
      while (j < n && isSpace(html.charCodeAt(j))) j++
      let value = ''
      if (html.charCodeAt(j) === 61 /* = */) {
        j++
        while (j < n && isSpace(html.charCodeAt(j))) j++
        const q = html.charCodeAt(j)
        if (q === 34 || q === 39) {
          const close = html.indexOf(q === 34 ? '"' : "'", j + 1)
          const stop = close === -1 ? n : close
          value = html.slice(j + 1, stop)
          j = close === -1 ? n : close + 1
        } else {
          const vs = j
          while (j < n) {
            const k = html.charCodeAt(j)
            if (isSpace(k) || k === 62) break
            j++
          }
          value = html.slice(vs, j)
        }
      }
      if (attrs[attrName] === undefined) attrs[attrName] = decodeEntities(value)
    }
    i = j
    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      // Raw-text content runs until the matching close tag; it is never rendered.
      const re = new RegExp(`</${tag}\\b[^>]*>`, 'ig')
      re.lastIndex = i
      const m = re.exec(html)
      b.open(tag, attrs, true)
      i = m ? m.index + m[0].length : n
      continue
    }
    b.open(tag, attrs, selfClosing)
  }
  return b.root
}

// ---------------------------------------------------------------------------
// Rendering

interface Ctx {
  flat: boolean // single line: block boundaries and <br> become spaces
  pipe: boolean // inside a pipe-table cell: escape `|`
  plain: boolean // text only: no wikilinks, emphasis or code markers
  noEmph: boolean // no bold/italic markers
  infobox: boolean // inside div.infobox
}

const BLOCK_CTX: Ctx = { flat: false, pipe: false, plain: false, noEmph: false, infobox: false }

class LinkSink {
  readonly links: string[] = []
  private readonly seen = new Set<string>()
  add(title: string): void {
    if (this.seen.has(title)) return
    this.seen.add(title)
    this.links.push(title)
  }
}

function hasClass(el: ElNode, token: string): boolean {
  if (!el.cls) return false
  return (' ' + el.cls.replace(/\s+/g, ' ') + ' ').includes(' ' + token + ' ')
}

const DROP_TAGS = new Set(['script', 'style', 'noscript', 'figure', 'img', 'audio', 'video', 'input', 'button', 'textarea', 'select', 'svg', 'iframe', 'object', 'template', 'link', 'meta', 'title', 'xmp'])
const DROP_CLASSES = [
  'mw-editsection', 'toc', 'noprint', 'mw-references-wrap', 'mw-empty-elt', 'mw-collapsible-toggle',
  'navigation-not-searchable', 'sprite', 'sprite-file', 'invslot',
  // Image tabs, galleries and thumbnails (captions only, no information without the picture); Bedrock-only drop
  // tables (the bot plays Java Edition).
  'infobox-imagearea', 'infobox-imagecaption', 'gallery', 'gallerybox', 'thumb', 'video-note', 'droptable-bedrock',
]

function isDropped(el: ElNode): boolean {
  if (el.dropped !== undefined) return el.dropped
  let drop = el.hidden || DROP_TAGS.has(el.tag) || el.id === 'toc'
  if (!drop && el.cls) {
    if (el.cls.includes('navbox')) drop = true
    else if (el.tag === 'sup' && hasClass(el, 'reference')) drop = true
    else if (el.tag === 'ol' && hasClass(el, 'references')) drop = true
    else drop = DROP_CLASSES.some((t) => hasClass(el, t))
  }
  el.dropped = drop
  return drop
}

function containsBlock(el: ElNode): boolean {
  if (el.hasBlock !== undefined) return el.hasBlock
  let found = false
  for (const c of el.children) {
    if (c.kind === 1 && !isDropped(c) && (BLOCK_TAGS.has(c.tag) || containsBlock(c))) { found = true; break }
  }
  el.hasBlock = found
  return found
}

function isBlockish(el: ElNode): boolean {
  if (BLOCK_TAGS.has(el.tag)) return true
  if (NEVER_BLOCK.has(el.tag)) return false
  return containsBlock(el)
}

const INVISIBLE_RE = /[\u200b\u200e\u200f\u2060\ufeff]/g

function renderText(text: string, ctx: Ctx): string {
  const t = text.replace(INVISIBLE_RE, '').replace(/\s+/g, ' ')
  return ctx.pipe ? t.replace(/\|/g, '\\|') : t
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function wrap(inner: string, marker: string): string {
  const core = inner.trim()
  if (!core) return inner ? ' ' : ''
  const lead = /^\s/.test(inner) ? ' ' : ''
  const trail = /\s$/.test(inner) ? ' ' : ''
  return lead + marker + core + marker + trail
}

function textContent(nodes: Node[], out: string[]): void {
  for (const node of nodes) {
    if (node.kind === 0) { out.push(node.text); continue }
    if (isDropped(node)) continue
    if (node.tag === 'br') { out.push('\n'); continue }
    textContent(node.children, out)
  }
}

function renderInline(nodes: Node[], ctx: Ctx, sink: LinkSink): string {
  const parts: string[] = []
  for (const node of nodes) {
    if (node.kind === 0) parts.push(renderText(node.text, ctx))
    else parts.push(renderInlineEl(node, ctx, sink))
  }
  return parts.join('')
}

function renderInlineEl(el: ElNode, ctx: Ctx, sink: LinkSink): string {
  if (isDropped(el)) return ''
  switch (el.tag) {
    case 'br':
      return ctx.flat ? ' ' : '\n'
    case 'b':
    case 'strong': {
      const inner = renderInline(el.children, ctx, sink)
      return ctx.plain || ctx.noEmph ? inner : wrap(inner, '**')
    }
    case 'i':
    case 'em': {
      const inner = renderInline(el.children, ctx, sink)
      return ctx.plain || ctx.noEmph ? inner : wrap(inner, '*')
    }
    case 'code':
    case 'kbd':
    case 'samp':
    case 'tt': {
      const inner = renderInline(el.children, { ...ctx, plain: true, flat: true }, sink)
      if (ctx.plain) return inner
      const core = oneLine(inner)
      if (!core) return inner ? ' ' : ''
      const fence = core.includes('`') ? '``' : '`'
      const pad = fence.length > 1 ? ' ' : ''
      return (/^\s/.test(inner) ? ' ' : '') + fence + pad + core + pad + fence + (/\s$/.test(inner) ? ' ' : '')
    }
    case 'a':
      return renderLink(el, ctx, sink)
    default:
      if (BLOCK_TAGS.has(el.tag)) return ' ' + renderInline(el.children, ctx, sink) + ' '
      return renderInline(el.children, ctx, sink)
  }
}

function renderLink(el: ElNode, ctx: Ctx, sink: LinkSink): string {
  const target = ctx.plain || !el.href || hasClass(el, 'new') ? null : parseWikiHref(el.href)
  if (!target) return renderInline(el.children, ctx, sink)
  const raw = renderInline(el.children, { ...ctx, plain: true, flat: true, pipe: false }, sink)
  const text = oneLine(raw).replace(/[|[\]]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return raw ? ' ' : ''
  sink.add(target.title)
  const bar = ctx.pipe ? '\\|' : '|'
  let link: string
  if (target.fragment) link = `[[${target.title}#${target.fragment}${bar}${text}]]`
  else if (text.toLowerCase() === target.title.toLowerCase()) link = `[[${target.title}]]`
  else link = `[[${target.title}${bar}${text}]]`
  return (/^\s/.test(raw) ? ' ' : '') + link + (/\s$/.test(raw) ? ' ' : '')
}

function normalizeParagraph(s: string): string {
  return s.replace(/[ \t\r\f]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function renderBlocks(nodes: Node[], ctx: Ctx, sink: LinkSink, blocks: string[]): void {
  let inline: string[] = []
  const flush = (): void => {
    if (inline.length === 0) return
    const p = normalizeParagraph(inline.join(''))
    if (p) blocks.push(p)
    inline = []
  }
  for (const node of nodes) {
    if (node.kind === 0) { inline.push(renderText(node.text, ctx)); continue }
    if (isDropped(node)) continue
    if (!isBlockish(node)) { inline.push(renderInlineEl(node, ctx, sink)); continue }
    flush()
    renderBlockEl(node, ctx, sink, blocks)
  }
  flush()
}

function flatText(nodes: Node[], ctx: Ctx, sink: LinkSink, extra: Partial<Ctx> = {}): string {
  return oneLine(renderInline(nodes, { ...ctx, flat: true, ...extra }, sink))
}

function renderBlockEl(el: ElNode, ctx: Ctx, sink: LinkSink, blocks: string[]): void {
  const tag = el.tag
  if (tag.length === 2 && tag.charCodeAt(0) === 104 /* h */ && tag.charCodeAt(1) >= 49 && tag.charCodeAt(1) <= 54) {
    const text = flatText(el.children, ctx, sink, { plain: true })
    if (text) blocks.push('#'.repeat(tag.charCodeAt(1) - 48) + ' ' + text)
    return
  }
  switch (tag) {
    case 'ul':
    case 'ol': {
      const lines: string[] = []
      renderList(el, 0, ctx, sink, lines)
      if (lines.length) blocks.push(lines.join('\n'))
      return
    }
    case 'dl': {
      const lines: string[] = []
      renderDl(el, ctx, sink, lines)
      if (lines.length) blocks.push(lines.join('\n'))
      return
    }
    case 'table':
      renderTable(el, ctx, sink, blocks)
      return
    case 'pre': {
      const parts: string[] = []
      textContent(el.children, parts)
      const body = parts.join('').replace(/^\r?\n/, '').replace(/\s+$/, '')
      if (!body.trim()) return
      const fence = body.includes('```') ? '````' : '```'
      blocks.push(fence + '\n' + body + '\n' + fence)
      return
    }
    case 'blockquote': {
      const sub: string[] = []
      renderBlocks(el.children, ctx, sink, sub)
      if (sub.length) blocks.push(sub.map((b) => b.split('\n').map((l) => '> ' + l).join('\n')).join('\n>\n'))
      return
    }
    case 'hr':
      return
    default:
      break
  }
  if (hasClass(el, 'hatnote')) {
    const text = flatText(el.children, ctx, sink, { noEmph: true })
    if (text) blocks.push('*' + text + '*')
    return
  }
  if (hasClass(el, 'msgbox')) {
    const text = flatText(el.children, ctx, sink)
    if (text) blocks.push('> ' + text)
    return
  }
  const inner = hasClass(el, 'infobox') ? { ...ctx, infobox: true } : ctx
  renderBlocks(el.children, inner, sink, blocks)
}

function renderList(el: ElNode, depth: number, ctx: Ctx, sink: LinkSink, lines: string[]): void {
  const ordered = el.tag === 'ol'
  const indent = '  '.repeat(depth)
  let n = 0
  const item = (text: string): void => {
    n++
    lines.push(indent + (ordered ? `${n}. ` : '- ') + text)
  }
  for (const child of el.children) {
    if (child.kind === 0) {
      const t = oneLine(renderText(child.text, ctx))
      if (t) item(t)
      continue
    }
    if (isDropped(child)) continue
    if (child.tag === 'ul' || child.tag === 'ol') { renderList(child, depth + 1, ctx, sink, lines); continue }
    if (child.tag !== 'li') {
      const t = flatText([child], ctx, sink)
      if (t) item(t)
      continue
    }
    const own: Node[] = []
    const nested: ElNode[] = []
    for (const c of child.children) {
      if (c.kind === 1 && (c.tag === 'ul' || c.tag === 'ol') && !isDropped(c)) nested.push(c)
      else own.push(c)
    }
    const text = flatText(own, ctx, sink)
    if (text) item(text)
    for (const sub of nested) renderList(sub, depth + 1, ctx, sink, lines)
  }
}

function renderDl(el: ElNode, ctx: Ctx, sink: LinkSink, lines: string[]): void {
  for (const child of el.children) {
    if (child.kind === 0) {
      const t = oneLine(renderText(child.text, ctx))
      if (t) lines.push(t)
      continue
    }
    if (isDropped(child)) continue
    if (child.tag === 'dl') { renderDl(child, ctx, sink, lines); continue }
    if (child.tag === 'dt') {
      const t = flatText(child.children, ctx, sink, { noEmph: true })
      if (t) lines.push('**' + t + '**')
      continue
    }
    const t = flatText(child.tag === 'dd' ? child.children : [child], ctx, sink)
    if (t) lines.push(child.tag === 'dd' ? ': ' + t : t)
  }
}

function tableRows(table: ElNode): { caption: ElNode | null; rows: ElNode[][] } {
  let caption: ElNode | null = null
  const rows: ElNode[][] = []
  const addRow = (tr: ElNode): void => {
    if (isDropped(tr)) return
    const cells: ElNode[] = []
    for (const c of tr.children) {
      if (c.kind === 1 && (c.tag === 'td' || c.tag === 'th') && !isDropped(c)) cells.push(c)
    }
    if (cells.length) rows.push(cells)
  }
  for (const child of table.children) {
    if (child.kind === 0 || isDropped(child)) continue
    if (child.tag === 'tr') addRow(child)
    else if (child.tag === 'caption') caption = caption ?? child
    else if (child.tag === 'tbody' || child.tag === 'thead' || child.tag === 'tfoot') {
      for (const tr of child.children) if (tr.kind === 1 && tr.tag === 'tr') addRow(tr)
    }
  }
  return { caption, rows }
}

function renderTable(el: ElNode, ctx: Ctx, sink: LinkSink, blocks: string[]): void {
  const { caption, rows } = tableRows(el)
  if (caption) {
    const t = flatText(caption.children, ctx, sink)
    if (t) blocks.push(t)
  }
  if (rows.length === 0) return
  if (ctx.infobox || el.cls.includes('infobox')) {
    const lines: string[] = []
    for (const cells of rows) {
      const texts = cells.map((c) => flatText(c.children, ctx, sink))
      if (texts.length === 1) {
        if (texts[0]) lines.push(texts[0])
        continue
      }
      const key = texts[0] ?? ''
      const value = texts.slice(1).filter(Boolean).join(' ')
      if (key && value) lines.push(`- ${key}: ${value}`)
      else if (key || value) lines.push(key || value)
    }
    if (lines.length) blocks.push(lines.join('\n'))
    return
  }
  const cellCtx: Ctx = { ...ctx, flat: true, pipe: true }
  const grid = rows.map((cells) => cells.map((c) => oneLine(renderInline(c.children, cellCtx, sink))))
  let width = 0
  for (const r of grid) if (r.length > width) width = r.length
  const line = (r: string[]): string => {
    const cells: string[] = []
    for (let k = 0; k < width; k++) cells.push(r[k] ?? '')
    return '| ' + cells.join(' | ') + ' |'
  }
  const out: string[] = [line(grid[0] ?? [])]
  const sep: string[] = []
  for (let k = 0; k < width; k++) sep.push('---')
  out.push('| ' + sep.join(' | ') + ' |')
  for (let r = 1; r < grid.length; r++) out.push(line(grid[r] ?? []))
  blocks.push(out.join('\n'))
}

export function wikiHtmlToMarkdown(contentHtml: string): WikiMarkdown {
  const root = parseHtml(contentHtml)
  const sink = new LinkSink()
  const blocks: string[] = []
  renderBlocks(root.children, BLOCK_CTX, sink, blocks)
  const markdown = blocks
    .join('\n\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { markdown, links: sink.links }
}
