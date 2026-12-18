// SQLite FTS5 index of the Markdown vault (Görev 28): pages split into sections (BM25 ranking), plus a `links`
// table (forward links; backlinks by the reverse lookup, as Obsidian shows them). The index is derived data: it is
// brought up to date from the .md files on open (changed/new/removed files by mtime+size) and rebuilt from scratch
// when it cannot be opened. Separate file from the agent memory database: game knowledge never mixes with memory.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { linkStem, listDocs, readDoc, type VaultFrontMatter } from './vault.js'

export const INDEX_FILE = 'index.sqlite'
// 2: section labels and skipped headings changed (Görev 28 E2E); an older index is rebuilt on open.
const SCHEMA_VERSION = '2'
/** Top-level sections that are noise for gameplay questions (kept in the .md file, not indexed). */
const SKIP_HEADINGS = new Set(['history', 'data history', 'gallery', 'screenshots', 'mojang screenshots', 'in other media', 'references', 'external links', 'navigation', 'issues', 'videos', 'sounds', 'see also', 'notes', 'concept artwork', 'renders', 'achievements'])
const PART_CHARS = 1600

export interface Section { heading: string, ord: number, body: string }
export interface SectionHit {
  title: string
  stem: string
  heading: string
  ord: number
  body: string
  score: number
  matched: number
  front: Pick<VaultFrontMatter, 'kind' | 'source' | 'revision' | 'fetched' | 'license'>
}

const STOP = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'to', 'for', 'and', 'or', 'is', 'are', 'do', 'does', 'what', 'how', 'which', 'where', 'when', 'with', 'can', 'i', 'you', 'it', 'its', 'my', 'from', 'by', 'at', 'be', 'get', 'make', 'minecraft', 'java', 'edition', 'there', 'this', 'that', 'into', 'about', 'best', 'way'])

export function queryTerms (query: string): string[] {
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}_']+/gu) ?? []).map((t) => t.replace(/'s$/, '').replace(/'/g, '')).filter((t) => t.length >= 2 && !STOP.has(t))
  return [...new Set(terms)].slice(0, 12)
}

/** Splits page Markdown into indexable sections: heading path ("Obtaining > Breaking"), long bodies in parts. */
export function splitSections (markdown: string): Section[] {
  const out: Section[] = []
  const stack: string[] = []
  let heading = ''
  let buf: string[] = []
  let skipping = false
  const flush = (): void => {
    const body = buf.join('\n').trim()
    buf = []
    if (!body || skipping) return
    let rest = body
    let part = 0
    while (rest.length) {
      let cut = rest.length <= PART_CHARS ? rest.length : rest.lastIndexOf('\n\n', PART_CHARS)
      if (cut < PART_CHARS / 3) cut = rest.lastIndexOf('\n', PART_CHARS)
      if (cut < PART_CHARS / 3) cut = Math.min(rest.length, PART_CHARS)
      out.push({ heading: part ? `${heading ? `${heading} ` : ''}(part ${part + 1})` : heading, ord: out.length, body: rest.slice(0, cut).trim() })
      rest = rest.slice(cut).trim()
      part++
    }
  }
  for (const line of markdown.split('\n')) {
    const m = /^(#{1,5})\s+(.+?)\s*$/.exec(line)
    if (m) {
      flush()
      const level = m[1]!.length
      if (level === 1) { stack.length = 0; heading = ''; skipping = false; continue }
      // A deeper heading with no parent (### before any ##) must not leave holes in the path.
      stack.length = Math.min(stack.length, Math.max(0, level - 2))
      stack.push(m[2]!.replace(/\*+/g, ''))
      heading = stack.join(' > ')
      skipping = SKIP_HEADINGS.has(stack[0]!.toLowerCase())
      continue
    }
    buf.push(line)
  }
  flush()
  return out
}

function linkTargets (body: string): string[] {
  const out = new Set<string>()
  for (const m of body.matchAll(/\[\[([^\]|#\n]+)/g)) out.add(linkStem(m[1]!.replace(/\\$/, '').trim()))
  return [...out]
}

/** Rebuild-worthy problems found after opening (failed quick_check, older schema): treated like SQLITE_CORRUPT. */
const REBUILD = 'KNOWLEDGE_INDEX_REBUILD'

/**
 * Why the index could not be opened (Görev 29 Z08). 'corrupt': SQLITE_CORRUPT / SQLITE_NOTADB / failed quick_check /
 * older schema, so it is rebuilt from the .md files. Anything else (EBUSY, EPERM, EACCES, SQLITE_BUSY, SQLITE_LOCKED,
 * read-only, cannot open, I/O error, unknown) is 'busy': the file is kept, because another process may be using it.
 */
export function indexOpenFailure (error: unknown): 'corrupt' | 'busy' {
  const e = error as { code?: unknown, errcode?: unknown } | null
  if (e?.code === REBUILD) return 'corrupt'
  if (typeof e?.errcode === 'number' && [11, 26].includes(e.errcode & 0xff)) return 'corrupt'
  return 'busy'
}

function busyError (file: string, error: unknown): Error {
  // The reason without the path (it goes back to the model): "database is locked", "EBUSY", ...
  const e = error as { errstr?: unknown, code?: unknown, message?: unknown } | null
  const why = typeof e?.errstr === 'string' ? e.errstr : typeof e?.code === 'string' && e.code !== 'ERR_SQLITE_ERROR' ? e.code : String(e?.message ?? error).split(',')[0]
  return Object.assign(new Error(`KNOWLEDGE_INDEX_BUSY: the wiki index (${path.basename(file)} in the knowledge folder) is in use or locked by another program, or cannot be read/written (${why}). It was kept, not rebuilt. Close the other mcmate process (for example a running "mcmate knowledge update") or fix the folder permissions, then retry.`), { code: 'KNOWLEDGE_INDEX_BUSY', cause: error })
}

export interface VaultIndexOptions {
  /** SQLite busy timeout (default 5000 ms). */
  timeoutMs?: number
  /** Opens the database file (tests inject errors here). */
  connect?: (file: string, timeoutMs: number) => DatabaseSync
}

export class VaultIndex {
  private db: DatabaseSync
  readonly rebuilt: boolean
  private readonly timeoutMs: number
  private readonly connect: (file: string, timeoutMs: number) => DatabaseSync

  constructor (readonly root: string, opts: VaultIndexOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 5_000
    this.connect = opts.connect ?? ((f, timeout) => new DatabaseSync(f, { timeout }))
    fs.mkdirSync(root, { recursive: true })
    const file = path.join(root, INDEX_FILE)
    let rebuilt = false
    let db: DatabaseSync
    try {
      db = this.openDb(file)
    } catch (error) {
      // Locked or not permitted (another mcmate process, antivirus, read-only folder): keep the file, say so.
      if (indexOpenFailure(error) === 'busy') throw busyError(file, error)
      // A torn copy (snapshot restored mid-write, disk error): the index is derived data, rebuild it from the files.
      console.error(`[knowledge] index unusable, rebuilding: ${(error as Error).message}`)
      try {
        for (const f of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true })
        db = this.openDb(file)
      } catch (again) {
        throw indexOpenFailure(again) === 'busy' ? busyError(file, again) : again
      }
      rebuilt = true
    }
    this.db = db
    this.rebuilt = rebuilt
  }

  private openDb (file: string): DatabaseSync {
    const db = this.connect(file, this.timeoutMs)
    try {
      this.initDb(db)
    } catch (error) {
      db.close()
      throw error
    }
    return db
  }

  private initDb (db: DatabaseSync): void {
    db.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA busy_timeout=${Math.max(0, Math.trunc(this.timeoutMs))};
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, stem TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL, front_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_files_stem ON files(stem);
      CREATE VIRTUAL TABLE IF NOT EXISTS sections USING fts5(title, heading, body, path UNINDEXED, ord UNINDEXED, tokenize='porter unicode61');
      CREATE TABLE IF NOT EXISTS links (src TEXT NOT NULL, dst TEXT NOT NULL, PRIMARY KEY(src, dst));
      CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst);
    `)
    const row = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
    if (row && Object.values(row)[0] !== 'ok') throw Object.assign(new Error(`quick_check: ${String(Object.values(row)[0])}`), { code: REBUILD })
    const v = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value?: string } | undefined
    if (!v) db.prepare("INSERT INTO meta(key, value) VALUES ('schema', ?)").run(SCHEMA_VERSION)
    else if (v.value !== SCHEMA_VERSION) throw Object.assign(new Error(`schema ${v.value} != ${SCHEMA_VERSION}`), { code: REBUILD })
  }

  close (): void { this.db.close() }

  /** Brings the index up to date with the files. Returns counts of (re)indexed and removed files. */
  sync (): { indexed: number, removed: number, files: number } {
    const files = listDocs(this.root)
    const known = new Map<string, { mtime: number, size: number }>()
    for (const r of this.db.prepare('SELECT path, mtime, size FROM files').all() as Array<{ path: string, mtime: number, size: number }>) known.set(r.path, { mtime: Number(r.mtime), size: Number(r.size) })
    let indexed = 0
    let removed = 0
    this.db.exec('BEGIN')
    try {
      const present = new Set<string>()
      for (const abs of files) {
        const rel = path.relative(this.root, abs).replace(/\\/g, '/')
        present.add(rel)
        const st = fs.statSync(abs)
        const k = known.get(rel)
        if (k && k.mtime === Math.trunc(st.mtimeMs) && k.size === st.size) continue
        this.indexFile(abs, rel, st)
        indexed++
      }
      for (const rel of known.keys()) {
        if (present.has(rel)) continue
        this.dropFile(rel)
        removed++
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return { indexed, removed, files: files.length }
  }

  private dropFile (rel: string): void {
    const row = this.db.prepare('SELECT stem FROM files WHERE path=?').get(rel) as { stem?: string } | undefined
    this.db.prepare('DELETE FROM sections WHERE path=?').run(rel)
    if (row?.stem) this.db.prepare('DELETE FROM links WHERE src=?').run(row.stem)
    this.db.prepare('DELETE FROM files WHERE path=?').run(rel)
  }

  private indexFile (abs: string, rel: string, st: fs.Stats): void {
    this.dropFile(rel)
    const doc = readDoc(abs)
    const stem = path.basename(abs, '.md')
    const title = doc.front.title
    this.db.prepare('INSERT INTO files(path, stem, title, kind, mtime, size, front_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(rel, stem, title, doc.front.kind, Math.trunc(st.mtimeMs), st.size, JSON.stringify(doc.front))
    const insert = this.db.prepare('INSERT INTO sections(title, heading, body, path, ord) VALUES (?, ?, ?, ?, ?)')
    const aliases = (doc.front.aliases ?? []).join(' ')
    for (const s of splitSections(doc.body)) insert.run(`${title} ${aliases}`.trim(), s.heading, s.body, rel, s.ord)
    const link = this.db.prepare('INSERT OR IGNORE INTO links(src, dst) VALUES (?, ?)')
    for (const dst of linkTargets(doc.body)) if (dst !== stem) link.run(stem, dst)
  }

  /** BM25 search over sections; `matched` = how many distinct query terms the hit contains. */
  search (query: string, limit = 5, opts: { stem?: string } = {}): SectionHit[] {
    const terms = queryTerms(query)
    if (!terms.length) return []
    const fts = terms.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ')
    const rows = this.db.prepare(`
      SELECT s.title AS stitle, s.heading AS heading, s.body AS body, s.path AS path, s.ord AS ord, bm25(sections, 10.0, 4.0, 1.0) AS score,
             f.stem AS stem, f.title AS title, f.front_json AS front
      FROM sections s JOIN files f ON f.path = s.path
      WHERE sections MATCH ? ${opts.stem ? 'AND f.stem = ?' : ''}
      ORDER BY score LIMIT ?`).all(...(opts.stem ? [fts, opts.stem, limit * 4] : [fts, limit * 4])) as Array<Record<string, unknown>>
    const hits = rows.map((r) => {
      const hay = `${String(r.stitle)} ${String(r.heading)} ${String(r.body)}`.toLowerCase()
      const matched = terms.filter((t) => hay.includes(t.length > 5 ? t.slice(0, t.length - 2) : t)).length
      const front = JSON.parse(String(r.front)) as VaultFrontMatter
      return {
        title: String(r.title), stem: String(r.stem), heading: String(r.heading), ord: Number(r.ord), body: String(r.body),
        score: Number(r.score), matched,
        front: { kind: front.kind, source: front.source, revision: front.revision ?? null, fetched: front.fetched, license: front.license }
      }
    })
    // More query terms covered first, then BM25 (lower is better).
    hits.sort((a, b) => b.matched - a.matched || a.score - b.score)
    return hits.slice(0, limit)
  }

  /** Every section of one page (by stem), in order. */
  sections (stem: string): Array<{ heading: string, ord: number, body: string }> {
    return (this.db.prepare('SELECT s.heading AS heading, s.ord AS ord, s.body AS body FROM sections s JOIN files f ON f.path = s.path WHERE f.stem = ? ORDER BY CAST(s.ord AS INTEGER)').all(stem) as Array<Record<string, unknown>>)
      .map((r) => ({ heading: String(r.heading), ord: Number(r.ord), body: String(r.body) }))
  }

  page (stemOrTitle: string): { stem: string, title: string, front: VaultFrontMatter, path: string } | undefined {
    const stem = linkStem(stemOrTitle)
    // The title first: "A:B" and "A/B" share the plain stem "A-B" and one of them has a hashed file (Görev 29 Z07).
    const r = (this.db.prepare('SELECT stem, title, front_json, path FROM files WHERE title = ? COLLATE NOCASE').get(stemOrTitle.trim())
      ?? this.db.prepare('SELECT stem, title, front_json, path FROM files WHERE stem = ? COLLATE NOCASE').get(stem)
      ?? this.byAlias(stemOrTitle)) as Record<string, unknown> | undefined
    if (!r) return undefined
    return { stem: String(r.stem), title: String(r.title), front: JSON.parse(String(r.front_json)) as VaultFrontMatter, path: String(r.path) }
  }

  /** A page stored under its target title, asked for by a redirect title it was fetched as (front matter aliases). */
  private byAlias (title: string): Record<string, unknown> | undefined {
    const want = title.trim().toLowerCase()
    const rows = this.db.prepare("SELECT stem, title, front_json, path FROM files WHERE front_json LIKE '%\"aliases\":[\"%'").all() as Array<Record<string, unknown>>
    return rows.find((r) => ((JSON.parse(String(r.front_json)) as VaultFrontMatter).aliases ?? []).some((a) => a.toLowerCase() === want))
  }

  /** Related pages: forward links and backlinks that exist in the vault (titles). */
  related (stem: string, limit = 6): { links: string[], backlinks: string[] } {
    const fwd = this.db.prepare('SELECT f.title AS t FROM links l JOIN files f ON f.stem = l.dst WHERE l.src = ? LIMIT ?').all(stem, limit) as Array<{ t: string }>
    const back = this.db.prepare('SELECT f.title AS t FROM links l JOIN files f ON f.stem = l.src WHERE l.dst = ? LIMIT ?').all(stem, limit) as Array<{ t: string }>
    return { links: fwd.map((r) => String(r.t)), backlinks: back.map((r) => String(r.t)) }
  }

  counts (): { pages: number, notes: number, sections: number, links: number } {
    const one = (sql: string): number => Number((this.db.prepare(sql).get() as { n: number }).n)
    return {
      pages: one("SELECT COUNT(*) AS n FROM files WHERE kind='wiki'"),
      notes: one("SELECT COUNT(*) AS n FROM files WHERE kind='web-note'"),
      sections: one('SELECT COUNT(*) AS n FROM sections'),
      links: one('SELECT COUNT(*) AS n FROM links')
    }
  }
}
