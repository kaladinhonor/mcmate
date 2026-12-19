// The local Minecraft knowledge library (Görev 28): version-matched game data (JSON) + a minecraft.wiki Markdown vault
// with an FTS5 index. lookup() answers from the local library first; only when that has nothing good does it fetch the
// best matching wiki page (one page, then stored for next time). Results are short, sectioned and carry their source.
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from '../atomic-write.js'
import { GameData, gameIndexProblem, gameVersionDir, installedGameVersions, readGameManifest, recoverGameInstalls, repairGameIndex, type GameId } from './game-data.js'
import { checkNoteText, cleanSourceUrl } from './note-guard.js'
import { safeVersion } from './paths.js'
import { readDoc, resolveDocFile, stripWikilinks, vaultBatch, writeDoc } from './vault.js'
import { VaultIndex, indexOpenFailure, queryTerms, type SectionHit } from './vault-index.js'
import { WikiClient, WikiError, pageUrl, type FetchLike, type SitemapEntry } from './wiki-client.js'

export const SITEMAP_FILE = 'sitemap.json'
export const PACK_FILE = 'wiki-pack.json'
const SITEMAP_MAX_AGE_MS = 7 * 24 * 3600_000
const NOTE_MAX_CHARS = 1200

export interface LookupInput {
  query?: string
  page?: string
  section?: string
  offset?: number
  version?: string
  online?: boolean
  maxChars?: number
}

export interface LookupSection {
  page: string
  section: string
  text: string
  source: string
  revision: number | null
  fetched: string
  license: string
  more?: { page: string, section: string, offset: number }
}

export interface LookupResult {
  query?: string
  version: string
  game: Array<{ id: string, type: string, facts: string[] }>
  sections: LookupSection[]
  outline?: Array<{ section: string, chars: number }>
  related?: string[]
  notes: string[]
  library: { gameData: string, wikiPages: number, webNotes: number }
}

export interface WikiPackResult { fetched: number, unchanged: number, failed: Array<{ title: string, error: string }>, requests: number, bytes: number, retries: number, waitedMs: number, seconds: number }

export interface LibraryOptions {
  dir: string
  userAgent: string
  fetch?: FetchLike
  client?: WikiClient
  /** false: never contact the wiki (MCMATE_KNOWLEDGE_OFFLINE=1). */
  online?: boolean
  harvestTools?: (block: string) => string[] | undefined
  now?: () => Date
}

interface SitemapFile { fetchedAt: string, entries: SitemapEntry[] }
interface PackFile { packVersion: number, updatedAt: string, pages: Record<string, { revision: number | null, fetched: string }> }

/** Cuts text at maxChars on a paragraph/line/sentence boundary; returns the kept text and the next offset (or null). */
export function cutText (text: string, offset: number, maxChars: number): { text: string, next: number | null } {
  const rest = text.slice(offset)
  if (rest.length <= maxChars) return { text: rest, next: null }
  let cut = rest.lastIndexOf('\n', maxChars)
  if (cut < maxChars / 2) cut = rest.lastIndexOf('. ', maxChars) + 1
  if (cut < maxChars / 2) cut = maxChars
  return { text: rest.slice(0, cut).trimEnd(), next: offset + cut }
}

export class KnowledgeLibrary {
  private vaultIndex: VaultIndex | undefined
  /** Per version: the open data (null: none usable), the manifest stamp it was opened for, a problem/notice to say. */
  private readonly games = new Map<string, { data: GameData | null, stamp: string | null, problem?: string, notice?: string }>()
  readonly client: WikiClient
  private readonly now: () => Date
  /** True while updateWikiPack runs (the index is synced once at its end). */
  private packing = false

  constructor (readonly o: LibraryOptions) {
    fs.mkdirSync(o.dir, { recursive: true })
    this.client = o.client ?? new WikiClient({ userAgent: o.userAgent, ...(o.fetch ? { fetch: o.fetch } : {}) })
    this.now = o.now ?? (() => new Date())
    try { for (const s of recoverGameInstalls(o.dir)) console.error(`[knowledge] ${s}`) } catch (error) { console.error(`[knowledge] recovery: ${(error as Error).message}`) }
  }

  close (): void {
    this.vaultIndex?.close()
    this.reloadGame()
  }

  index (): VaultIndex {
    if (!this.vaultIndex) {
      this.vaultIndex = new VaultIndex(this.o.dir)
      this.vaultIndex.sync()
    }
    return this.vaultIndex
  }

  /**
   * Game data of exactly this version, or undefined (never another version in its place). Opened again when its
   * manifest changed (an update while the MCP runs); a damaged index is rebuilt from the local JSON once.
   */
  game (version: string): GameData | undefined {
    const v = safeVersion(version)
    const dir = gameVersionDir(this.o.dir, v)
    let stamp: string | null
    try { stamp = readGameManifest(dir)?.generatedAt ?? null } catch (error) { stamp = `unreadable: ${(error as Error).message}` }
    const cur = this.games.get(v)
    // A version that was unusable is tried again once something else (`mcmate knowledge update`) has repaired it.
    if (cur && cur.stamp === stamp && !(cur.problem && gameIndexProblem(dir) === null)) return cur.data ?? undefined
    cur?.data?.close()
    const next: { data: GameData | null, stamp: string | null, problem?: string, notice?: string } = { data: null, stamp }
    if (stamp !== null) {
      try { next.data = new GameData(dir) } catch (error) {
        next.problem = (error as Error).message
        if (next.problem.startsWith('GAME_INDEX_BROKEN')) {
          try {
            repairGameIndex(dir)
            next.data = new GameData(dir)
            next.notice = `The game data index for ${v} was damaged and has been rebuilt from the local JSON files.`
            delete next.problem
          } catch (repairError) { next.problem += `; rebuilding it failed: ${(repairError as Error).message}` }
        }
      }
    }
    this.games.set(v, next)
    return next.data ?? undefined
  }

  /**
   * After a read of the game index failed with SQLITE_CORRUPT/NOTADB (damage deeper than the open check reads): the
   * index rebuilt from the local JSON and opened again; undefined for any other error. Throws when rebuilding fails.
   */
  rebuildAfterReadError (version: string, error: unknown): GameData | undefined {
    if (indexOpenFailure(error) !== 'corrupt') return undefined
    const v = safeVersion(version)
    this.games.get(v)?.data?.close()
    this.games.delete(v)
    repairGameIndex(gameVersionDir(this.o.dir, v))
    return this.game(v)
  }

  /** Why the last game(version) gave no data (GAME_INDEX_BROKEN ... / GAME_INDEX_BUSY ... / manifest), if it was not just missing. */
  gameProblem (version: string): string | undefined {
    return this.games.get(safeVersion(version))?.problem
  }

  /** Re-reads game data from disk on the next game() call. */
  reloadGame (): void {
    for (const g of this.games.values()) g.data?.close()
    this.games.clear()
  }

  private readJson<T> (name: string): T | undefined {
    try { return JSON.parse(fs.readFileSync(path.join(this.o.dir, name), 'utf8')) as T } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  sitemap (): SitemapFile | undefined { return this.readJson<SitemapFile>(SITEMAP_FILE) }
  pack (): PackFile | undefined { return this.readJson<PackFile>(PACK_FILE) }

  async refreshSitemap (force = false): Promise<SitemapFile> {
    const cur = this.sitemap()
    if (cur && !force && this.now().getTime() - Date.parse(cur.fetchedAt) < SITEMAP_MAX_AGE_MS) return cur
    const entries = await this.client.fetchSitemap()
    const file: SitemapFile = { fetchedAt: this.now().toISOString(), entries }
    atomicWriteFileSync(path.join(this.o.dir, SITEMAP_FILE), JSON.stringify(file))
    return file
  }

  /** Fetches one wiki page and stores it in the vault (atomic .md write), then updates the index. `file`: the file written. */
  async fetchPage (title: string, version: string | null): Promise<{ title: string, revision: number | null, file: string }> {
    const p = await this.client.fetchPage(title)
    const header = `# ${p.title}\n\n> Source: [${p.title}](${p.url}) on minecraft.wiki (revision ${p.meta.revisionId ?? '?'}), ${p.meta.licenseName ?? 'CC BY-NC-SA 3.0'}. Stored on this computer only.\n\n`
    const aliases = [p.meta.redirectedFrom?.replace(/_/g, ' '), title !== p.title ? title : undefined].filter((a): a is string => Boolean(a) && a !== p.title)
    const { file } = writeDoc(this.o.dir, {
      title: p.title,
      kind: 'wiki',
      source: p.url,
      revision: p.meta.revisionId,
      fetched: this.now().toISOString(),
      license: p.meta.licenseName ?? 'CC BY-NC-SA 3.0',
      license_url: p.meta.licenseUrl ?? 'https://creativecommons.org/licenses/by-nc-sa/3.0/',
      minecraft_version: version,
      aliases: [...new Set(aliases)]
    }, header + p.markdown)
    // A pack update syncs the index once at its end (a sync per page lists and stats the whole vault again).
    if (!this.packing) this.vaultIndex?.sync()
    return { title: p.title, revision: p.meta.revisionId, file }
  }

  /**
   * Downloads the core page list: one page per request, one request at a time, no fixed delay. Pages whose vault copy
   * is newer than the sitemap's lastmod are skipped (unless force), so an update only fetches changed pages.
   */
  async updateWikiPack (titles: readonly string[], o: { version: string | null, force?: boolean, packVersion: number, log?: (s: string) => void, progress?: (done: number, total: number) => void }): Promise<WikiPackResult> {
    const started = Date.now()
    const before = { ...this.client.stats }
    const sm = await this.refreshSitemap(Boolean(o.force))
    const lastmod = new Map(sm.entries.map((e) => [e.title.toLowerCase(), e.lastmod]))
    const pack: PackFile = this.pack() ?? { packVersion: o.packVersion, updatedAt: '', pages: {} }
    const res: WikiPackResult = { fetched: 0, unchanged: 0, failed: [], requests: 0, bytes: 0, retries: 0, waitedMs: 0, seconds: 0 }
    // One folder listing for the whole pack, kept up to date by the writes (Görev 29 F2; was one per page and link).
    this.packing = true
    try { await vaultBatch(async () => { for (const [i, title] of titles.entries()) {
      const prev = pack.pages[title]
      const changed = lastmod.get(title.toLowerCase())
      // The page's own file: a title whose plain name another title holds has a hashed name (Görev 29 Z07).
      const file = resolveDocFile(this.o.dir, 'wiki', title)
      if (!o.force && prev && fs.existsSync(file) && changed && Date.parse(changed) <= Date.parse(prev.fetched)) { res.unchanged++; o.progress?.(i + 1, titles.length); continue }
      try {
        const got = await this.fetchPage(title, o.version)
        pack.pages[title] = { revision: got.revision, fetched: this.now().toISOString() }
        res.fetched++
      } catch (error) {
        res.failed.push({ title, error: (error as Error).message })
        if ((error as WikiError).code === 'WIKI_OFFLINE' || (error as WikiError).code === 'WIKI_BLOCKED' || (error as WikiError).code === 'WIKI_RATE_LIMITED') {
          o.log?.(`stopping: ${(error as Error).message}`)
          for (const t of titles.slice(i + 1)) res.failed.push({ title: t, error: 'not tried (stopped after the error above)' })
          break
        }
      }
      if ((i + 1) % 25 === 0) o.log?.(`${i + 1}/${titles.length} pages`)
      o.progress?.(i + 1, titles.length)
    } }) } finally { this.packing = false }
    pack.packVersion = o.packVersion
    pack.updatedAt = this.now().toISOString()
    atomicWriteFileSync(path.join(this.o.dir, PACK_FILE), `${JSON.stringify(pack, null, 1)}\n`)
    this.index().sync()
    const s = this.client.stats
    Object.assign(res, { requests: s.requests - before.requests, bytes: s.bytes - before.bytes, retries: s.retries - before.retries, waitedMs: s.waitedMs - before.waitedMs, seconds: (Date.now() - started) / 1000 })
    return res
  }

  /** Wiki titles a question may be about, from the sitemap (exact, case-insensitive): word spans and game ids. */
  candidateTitles (query: string, ids: GameId[]): string[] {
    const sm = this.sitemap()
    if (!sm) return []
    const byLower = new Map(sm.entries.map((e) => [e.title.toLowerCase(), e.title]))
    const out: string[] = []
    const add = (t: string | undefined): void => { if (t && !out.includes(t)) out.push(t) }
    for (const g of ids) add(byLower.get(g.id.replace(/_/g, ' ')))
    const words = query.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []
    for (let len = Math.min(5, words.length); len >= 1; len--) {
      for (let i = 0; i + len <= words.length; i++) {
        const span = words.slice(i, i + len).join(' ')
        if (len === 1 && queryTerms(span).length === 0) continue
        add(byLower.get(span) ?? byLower.get(span.replace(/s$/, '')))
      }
    }
    return out.slice(0, 3)
  }

  private toSection (h: { title: string, heading: string, body: string, front: SectionHit['front'] }, offset: number, max: number): LookupSection {
    const plain = stripWikilinks(h.body)
    const cut = cutText(plain, offset, max)
    return {
      page: h.title,
      section: h.heading || '(intro)',
      text: cut.text,
      source: h.front.source,
      revision: h.front.revision ?? null,
      fetched: h.front.fetched,
      license: h.front.license,
      ...(cut.next !== null ? { more: { page: h.title, section: h.heading || '(intro)', offset: cut.next } } : {})
    }
  }

  async lookup (input: LookupInput & { version: string }): Promise<LookupResult> {
    try { return await this.lookupOnce(input) } finally { this.games.get(safeVersion(input.version))?.data?.release() }
  }

  private async lookupOnce (input: LookupInput & { version: string }): Promise<LookupResult> {
    const maxChars = Math.max(500, Math.min(12_000, input.maxChars ?? 3000))
    const online = input.online !== false && this.o.online !== false
    const idx = this.index()
    const counts = idx.counts()
    const game = this.game(input.version)
    const gameState = this.games.get(safeVersion(input.version))
    const installed = installedGameVersions(this.o.dir)
    const busy = Boolean(gameState?.problem?.startsWith('GAME_INDEX_BUSY'))
    const result: LookupResult = {
      ...(input.query ? { query: input.query } : {}),
      version: input.version,
      game: [],
      sections: [],
      notes: [],
      library: {
        gameData: game ? `${input.version} (${game.manifest.source}, ${game.manifest.generatedAt.slice(0, 10)})` : busy ? `locked for ${input.version} (${gameState!.problem}); retry when the other program is done` : gameState?.problem ? `damaged for ${input.version} (${gameState.problem}); run: mcmate knowledge update` : `not installed for ${input.version}${installed.length ? ` (installed: ${installed.join(', ')}; pass version to use one)` : ''}; run: mcmate knowledge update`,
        wikiPages: counts.pages,
        webNotes: counts.notes
      }
    }
    if (gameState?.notice) { result.notes.push(gameState.notice); delete gameState.notice }
    if (!game) {
      result.notes.push(busy
        ? `The game data for Minecraft ${input.version} is in use or locked by another program (${gameState!.problem}): recipes/drops/tags come from the wiki only this time. Retry when the other program (for example a running "mcmate knowledge update") is done.`
        : gameState?.problem
        ? `The game data for Minecraft ${input.version} is damaged (${gameState.problem}): recipes/drops/tags come from the wiki only. Run "mcmate knowledge update" to rebuild it.`
        : `No game data for Minecraft ${input.version}: recipes/drops/tags come from the wiki only. Run "mcmate knowledge update".`)
    }

    // Reading a page / section (progressive disclosure).
    if (input.page) {
      let page = idx.page(input.page)
      if (!page && online) {
        try {
          const got = await this.fetchPage(input.page, input.version)
          result.notes.push(`Fetched "${got.title}" from minecraft.wiki and added it to the library.`)
          page = idx.page(got.title)
        } catch (error) {
          result.notes.push(this.wikiProblem(error))
        }
      }
      if (!page) {
        result.notes.push(`Page "${input.page}" is not in the local library${online ? '' : ' (offline: not fetched)'}.`)
        return result
      }
      const secs = idx.sections(page.stem)
      const want = (input.section ?? '').trim().toLowerCase()
      const sec = want ? (secs.find((s) => s.heading.toLowerCase() === want || (want === '(intro)' && !s.heading)) ?? secs.find((s) => s.heading.toLowerCase().includes(want))) : secs[0]
      result.outline = secs.map((s) => ({ section: s.heading || '(intro)', chars: s.body.length }))
      if (sec) result.sections.push(this.toSection({ title: page.title, heading: sec.heading, body: sec.body, front: page.front }, Math.max(0, input.offset ?? 0), maxChars))
      else if (want) result.notes.push(`No section "${input.section}" on "${page.title}"; see outline.`)
      const rel = idx.related(page.stem)
      result.related = [...new Set([...rel.links, ...rel.backlinks])].slice(0, 8)
      return result
    }

    const query = String(input.query ?? '').trim()
    if (!query) { result.notes.push('Give query or page.'); return result }
    let ids: GameId[] = []
    const factList: Array<{ g: GameId, facts: string[] }> = []
    const readFacts = (data: GameData): void => {
      ids = data.resolveIds(query)
      // A block that is also an item is shown once (its block facts already include the item facts).
      const shown = ids.filter((g, i) => !(g.registry === 'item' && ids.some((o, j) => j !== i && o.id === g.id && o.registry === 'block')))
      for (const g of shown.slice(0, 3)) factList.push({ g, facts: data.facts(g, { harvestTools: this.o.harvestTools }) })
    }
    try {
      if (game) readFacts(game)
    } catch (error) {
      // Damage deeper than the open check reads (SQLITE_CORRUPT/NOTADB on a lookup): rebuilt once from the local JSON.
      let fixed = false
      try {
        const again = this.rebuildAfterReadError(input.version, error)
        if (again) {
          ids = []
          factList.length = 0
          readFacts(again)
          fixed = true
          result.notes.push(`The game data index for ${safeVersion(input.version)} was damaged and has been rebuilt from the local JSON files.`)
        }
      } catch (repairError) { error = repairError }
      // A damaged game file must not take the wiki answer down with it.
      if (!fixed) result.notes.push(`Reading the game data failed (${(error as Error).message}); answered from the wiki. Run "mcmate knowledge update" if this repeats.`)
    }
    const terms = queryTerms(query)
    const good = (hits: SectionHit[]): boolean => Boolean(hits[0] && hits[0].matched >= Math.min(2, terms.length))
    let hits = idx.search(query, 3)
    // The question names wiki pages (game ids, title spans) and none of them is stored: scattered word hits on
    // other pages are no answer, so the first of them is fetched (or named when offline).
    const subjectMissing = (): string | undefined => {
      const c = this.candidateTitles(query, ids)
      return c.length && !c.some((t) => idx.page(t)) ? c[0] : undefined
    }
    const missing = subjectMissing()
    if (!good(hits) || missing) {
      if (!online) {
        result.notes.push(missing ? `The wiki page "${missing}" is not in the local library and online fetch is off; this answer may be incomplete.`
          : hits.length ? 'Weak local match; online fetch is off.' : 'Nothing in the local wiki library; online fetch is off.')
      } else {
        try {
          await this.refreshSitemap()
          const subject = subjectMissing()
          const cands = subject ? [subject] : good(hits) ? [] : this.candidateTitles(query, ids).filter((t) => !idx.page(t))
          if (cands[0]) {
            const got = await this.fetchPage(cands[0], input.version)
            result.notes.push(`Fetched "${got.title}" from minecraft.wiki (not in the local library before) and added it.`)
            hits = idx.search(query, 3)
          } else if (!hits.length) {
            result.notes.push('No wiki page title matches this question. Pass page:"Exact Title" if you know it, or use your web tool.')
          }
        } catch (error) {
          result.notes.push(this.wikiProblem(error))
        }
      }
    }
    // One budget for the whole answer text: game facts first (at most 60% when wiki text follows), sections share the rest.
    const MIN_SECTION = 150
    let budget = maxChars
    const factCap = hits.length ? Math.floor(maxChars * 0.6) : maxChars
    for (const { g, facts } of factList) {
      const room = Math.min(budget, factCap - (maxChars - budget))
      const kept: string[] = []
      for (const line of facts) if ([...kept, line].join('\n').length <= room) kept.push(line); else break
      if (!kept.length) break
      result.game.push({ id: g.id, type: g.registry, facts: kept })
      budget -= kept.join('\n').length
      if (kept.length < facts.length) break
    }
    const top = hits.slice(0, Math.min(3, Math.floor(budget / MIN_SECTION)))
    const per = Math.floor(budget / Math.max(1, top.length))
    // Parts of one page read in page order (the best page stays first).
    const pageRank = new Map<string, number>()
    top.forEach((h, i) => { if (!pageRank.has(h.stem)) pageRank.set(h.stem, i) })
    top.sort((a, b) => pageRank.get(a.stem)! - pageRank.get(b.stem)! || a.ord - b.ord)
    for (const h of top) result.sections.push(this.toSection(h, 0, per))
    if (hits[0]) {
      const rel = idx.related(hits[0].stem, 5)
      result.related = [...new Set([...rel.links, ...rel.backlinks])].slice(0, 6)
    }
    if (!result.game.length && !result.sections.length) result.notes.push('Nothing found. Do not guess: say you do not know or look it up with your web tool.')
    return result
  }

  private wikiProblem (error: unknown): string {
    const code = (error as WikiError).code
    if (code === 'WIKI_OFFLINE') return `minecraft.wiki is unreachable (${(error as Error).message}); answered from the local library only.`
    if (code === 'WIKI_NOT_FOUND') return 'That page does not exist on minecraft.wiki.'
    return `Wiki fetch failed: ${(error as Error).message}`
  }

  /**
   * Adds verified web knowledge. A minecraft.wiki URL fetches that page itself (full text, CC BY-NC-SA, revision).
   * Any other source keeps only a short summary + the link (its license is usually unknown).
   */
  async addNote (input: { title: string, summary: string, url: string, license?: string, version: string, names?: Iterable<string> }): Promise<{ stored: 'wiki-page' | 'web-note', title: string, file: string }> {
    // Görev 29 Z06, defence in depth: the library itself never stores player names or coordinates (the MCP tool checks
    // the same names first); the stored source keeps no ?query, #fragment or user:pass@.
    const refused = checkNoteText({ title: input.title, text: input.summary, url: input.url, ...(input.license ? { license: input.license } : {}), names: input.names ?? [] })
    if (refused) throw Object.assign(new Error(refused.message), { code: refused.code, found: refused.found, field: refused.field })
    let u: URL
    try { u = new URL(cleanSourceUrl(input.url)) } catch { throw new Error('LIBRARY_BAD_URL: url must be an absolute https URL') }
    if (u.protocol !== 'https:') throw new Error('LIBRARY_BAD_URL: only https sources are stored')
    if (u.hostname === 'minecraft.wiki' && u.pathname.startsWith('/w/')) {
      const title = decodeURIComponent(u.pathname.slice(3)).replace(/_/g, ' ')
      const got = await this.fetchPage(title, input.version)
      return { stored: 'wiki-page', title: got.title, file: path.relative(this.o.dir, got.file) }
    }
    const title = input.title.trim().slice(0, 120)
    if (!title) throw new Error('LIBRARY_BAD_TITLE: title is empty')
    const summary = input.summary.trim().slice(0, NOTE_MAX_CHARS)
    const license = (input.license ?? '').trim() || 'unknown (summary and link only)'
    const { file } = writeDoc(this.o.dir, {
      title, kind: 'web-note', source: u.toString(), fetched: this.now().toISOString(), license, minecraft_version: input.version
    }, `# ${title}\n\n${summary}\n\nSource: ${u.toString()} (summary only; read the source for details)\n`)
    this.index().sync()
    return { stored: 'web-note', title, file: path.relative(this.o.dir, file) }
  }

  /** What is installed; `index` is 'ok' or why that version's game data cannot be read (damaged index, bad manifest). */
  status (): { dir: string, game: Array<{ version: string, source: string, generatedAt: string, files: number, bytes: number, index: string }>, wiki: { pages: number, notes: number, sections: number, links: number, packUpdatedAt: string | null, sitemapAt: string | null } } {
    const counts = this.index().counts()
    return {
      dir: this.o.dir,
      game: installedGameVersions(this.o.dir).map((v) => {
        const dir = gameVersionDir(this.o.dir, v)
        let m: ReturnType<typeof readGameManifest>
        try { m = readGameManifest(dir) } catch { m = undefined }
        return { version: v, source: m?.source ?? '?', generatedAt: m?.generatedAt ?? '?', files: m?.files ?? 0, bytes: m?.bytes ?? 0, index: gameIndexProblem(dir) ?? 'ok' }
      }),
      wiki: { ...counts, packUpdatedAt: this.pack()?.updatedAt ?? null, sitemapAt: this.sitemap()?.fetchedAt ?? null }
    }
  }

  /** The page's source URL (for reports). */
  static url (title: string): string { return pageUrl(title) }

  /** Reads a vault page as stored (front matter + Markdown). */
  readPage (title: string): ReturnType<typeof readDoc> | undefined {
    const p = this.index().page(title)
    return p ? readDoc(path.join(this.o.dir, p.path)) : undefined
  }
}
