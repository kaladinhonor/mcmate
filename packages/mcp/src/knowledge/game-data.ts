// Version-matched vanilla game data (Görev 28): recipes, loot tables, tags, advancements, biomes/structures and the
// block/registry reports, kept as the JSON the official data generator (or misode/mcmeta, its published copy) wrote.
// JSON stays the source of truth; game/<version>/index.sqlite is a derived lookup index; answers for the model are
// short text lines built from the JSON on demand (exact for the version, nothing copied into the repository).
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { atomicWriteFileSync } from '../atomic-write.js'
import { lootTableItems, summarizeLootTable, type LootSummary } from './loot-summary.js'
import { safeVersion } from './paths.js'
import { indexOpenFailure } from './vault-index.js'

export const GAME_DIR = 'game'
/** Data-pack folders that are kept (everything else the generator writes is dropped). */
export const KEPT_DATA_DIRS = ['recipe', 'loot_table', 'tags', 'advancement', 'worldgen/biome', 'worldgen/structure'] as const
export const REPORT_FILES = ['blocks.json', 'registries.json', 'blocks.summary.json', 'registries.summary.json'] as const
const NAME_REGISTRIES = ['item', 'block', 'entity_type', 'mob_effect'] as const

export interface GameManifest {
  version: string
  source: 'jar' | 'mcmeta'
  sourceDetail: string
  generatedAt: string
  files: number
  bytes: number
  counts: Record<string, number>
}

export type GameRegistry = 'item' | 'block' | 'entity_type' | 'mob_effect' | 'biome' | 'structure'
export interface GameId { registry: GameRegistry, id: string }

const strip = (id: string): string => id.replace(/^#/, '').replace(/^minecraft:/, '')

export function gameVersionDir (root: string, version: string): string {
  return path.join(root, GAME_DIR, safeVersion(version))
}

/** Work folders of an install (x.old-<pid>, x.tmp, x.new-3, x.part, x.bak, .staging-*): never an installed version. */
export const TEMP_GAME_DIR = /^\.|\.(?:old|new|tmp|bak|part)(?:[-._]\w*)?$/i
const OLD_GAME_DIR = /^(.+)\.old-(\d+)$/

function gameDirNames (root: string): string[] {
  try { return fs.readdirSync(path.join(root, GAME_DIR)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function installedGameVersions (root: string): string[] {
  return gameDirNames(root).filter((n) => !TEMP_GAME_DIR.test(n) && fs.existsSync(path.join(root, GAME_DIR, n, 'manifest.json'))).sort()
}

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** An .old-<pid> folder older than this is a leftover even if a process with that pid runs (pids are reused). */
const OLD_DIR_MAX_AGE_MS = 3600_000

/** Cheap "does it open" check of an install folder (no SQLite): manifest.json is JSON and index.sqlite has the header. */
function installOpens (dir: string): boolean {
  try {
    JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    const fd = fs.openSync(path.join(dir, 'index.sqlite'), 'r')
    try { const head = Buffer.alloc(16); return fs.readSync(fd, head, 0, 16, 0) === 16 && head.toString('latin1') === 'SQLite format 3\0' } finally { fs.closeSync(fd) }
  } catch { return false }
}

/**
 * Finishes an install swap that was cut off (crash or I/O error between the two renames of installGameData): a sound
 * <version>.old-<pid> whose <version> is missing or does not open is put back; one beside a <version> that opens is
 * removed. Folders of a live installer process (pid alive, younger than an hour) are left alone. Returns what was done.
 */
export function recoverGameInstalls (root: string): string[] {
  const done: string[] = []
  for (const name of gameDirNames(root)) {
    const m = OLD_GAME_DIR.exec(name)
    if (!m || TEMP_GAME_DIR.test(m[1]!)) continue
    const old = path.join(root, GAME_DIR, name)
    const base = path.join(root, GAME_DIR, m[1]!)
    try {
      if (Number(m[2]) !== process.pid && pidAlive(Number(m[2])) && Date.now() - fs.statSync(old).mtimeMs < OLD_DIR_MAX_AGE_MS) continue
      if (installOpens(base)) { fs.rmSync(old, { recursive: true, force: true }); done.push(`removed leftover ${name}`) } else if (installOpens(old)) {
        const aside = `${base}.bak-${process.pid}`
        if (fs.existsSync(base)) fs.renameSync(base, aside)
        fs.renameSync(old, base)
        fs.rmSync(aside, { recursive: true, force: true })
        done.push(`restored ${m[1]} from ${name}`)
      }
    } catch (error) { done.push(`could not recover ${name}: ${(error as Error).message}`) }
  }
  return done
}

export function readGameManifest (dir: string): GameManifest | undefined {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as GameManifest } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function walk (dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw error
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile() && e.name.endsWith('.json')) out.push(p)
  }
  return out
}

/** Is this data-pack relative path ("data/minecraft/recipe/x.json") one we keep? */
export function keptDataPath (rel: string): boolean {
  const m = /^data\/minecraft\/(.+)\.json$/.exec(rel.replace(/\\/g, '/'))
  return Boolean(m && KEPT_DATA_DIRS.some((d) => m[1]!.startsWith(`${d}/`)))
}

function readJson (file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** Ids of a registry from either report format (generator registries.json or mcmeta summary). */
function registryIds (reports: string, registry: string): string[] {
  const full = path.join(reports, 'registries.json')
  if (fs.existsSync(full)) {
    const r = readJson(full) as Record<string, { entries?: Record<string, unknown> }>
    return Object.keys(r[`minecraft:${registry}`]?.entries ?? {}).map(strip)
  }
  const sum = path.join(reports, 'registries.summary.json')
  if (fs.existsSync(sum)) {
    const r = readJson(sum) as Record<string, unknown>
    const v = r[registry] ?? r[`minecraft:${registry}`]
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(strip) : []
  }
  return []
}

function ingredientIds (v: unknown): string[] {
  if (typeof v === 'string') return [v]
  if (Array.isArray(v)) return v.flatMap(ingredientIds)
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (typeof o.item === 'string') return [o.item]
    if (typeof o.tag === 'string') return [`#${o.tag}`]
  }
  return []
}

function recipeOutput (r: Record<string, unknown>): { id: string, count: number } | undefined {
  const res = r.result
  if (typeof res === 'string') return { id: strip(res), count: Number(r.count ?? 1) || 1 }
  if (res && typeof res === 'object') {
    const o = res as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id : typeof o.item === 'string' ? o.item : undefined
    if (id) return { id: strip(id), count: Number(o.count ?? 1) || 1 }
  }
  return undefined
}

/**
 * Builds <dir>/index.sqlite from the JSON under <dir> (data/minecraft/..., reports/...). Derived data only.
 * Returns the counts that go into the manifest.
 */
export function buildGameIndex (dir: string, file = path.join(dir, 'index.sqlite')): Record<string, number> {
  fs.rmSync(file, { force: true })
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      PRAGMA journal_mode=DELETE;
      CREATE TABLE names (registry TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(registry, id));
      CREATE TABLE recipes (path TEXT NOT NULL, output TEXT NOT NULL, type TEXT NOT NULL);
      CREATE INDEX idx_recipes_output ON recipes(output);
      CREATE TABLE loot_items (item TEXT NOT NULL, tbl TEXT NOT NULL, PRIMARY KEY(item, tbl));
      CREATE TABLE tags (registry TEXT NOT NULL, tag TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY(registry, tag, member));
      CREATE INDEX idx_tags_member ON tags(registry, member);
    `)
    db.exec('BEGIN')
    const counts: Record<string, number> = {}
    const name = db.prepare('INSERT OR IGNORE INTO names(registry, id) VALUES (?, ?)')
    const reports = path.join(dir, 'reports')
    for (const reg of NAME_REGISTRIES) {
      const ids = registryIds(reports, reg)
      counts[reg] = ids.length
      for (const id of ids) name.run(reg, id)
    }
    const data = path.join(dir, 'data', 'minecraft')
    for (const [reg, sub] of [['biome', 'worldgen/biome'], ['structure', 'worldgen/structure']] as const) {
      const files = walk(path.join(data, ...sub.split('/')))
      counts[reg] = files.length
      for (const f of files) name.run(reg, path.relative(path.join(data, ...sub.split('/')), f).replace(/\\/g, '/').replace(/\.json$/, ''))
    }
    // Recipes: output index.
    const rec = db.prepare('INSERT INTO recipes(path, output, type) VALUES (?, ?, ?)')
    const recipeFiles = walk(path.join(data, 'recipe'))
    counts.recipe = recipeFiles.length
    for (const f of recipeFiles) {
      const r = readJson(f) as Record<string, unknown>
      const out = recipeOutput(r)
      if (out) rec.run(path.relative(dir, f).replace(/\\/g, '/'), out.id, strip(String(r.type ?? '')))
    }
    // Loot tables: reverse item index.
    const li = db.prepare('INSERT OR IGNORE INTO loot_items(item, tbl) VALUES (?, ?)')
    const lootRoot = path.join(data, 'loot_table')
    const lootFiles = walk(lootRoot)
    counts.loot_table = lootFiles.length
    for (const f of lootFiles) {
      const tbl = path.relative(lootRoot, f).replace(/\\/g, '/').replace(/\.json$/, '')
      for (const item of lootTableItems(readJson(f))) li.run(strip(item), tbl)
    }
    // Tags: members resolved through nested tags.
    const tagRoot = path.join(data, 'tags')
    const raw = new Map<string, string[]>() // "registry|tag" -> values
    const tagFiles = walk(tagRoot)
    counts.tags = tagFiles.length
    for (const f of tagFiles) {
      const rel = path.relative(tagRoot, f).replace(/\\/g, '/').replace(/\.json$/, '')
      const slash = rel.indexOf('/')
      if (slash < 0) continue
      const values = (readJson(f) as { values?: unknown }).values
      const list = Array.isArray(values) ? values.map((v) => typeof v === 'string' ? v : (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? String((v as { id: string }).id) : '')).filter(Boolean) : []
      raw.set(`${rel.slice(0, slash)}|${rel.slice(slash + 1)}`, list)
    }
    const resolve = (reg: string, tag: string, seen: Set<string>): string[] => {
      const key = `${reg}|${tag}`
      if (seen.has(key)) return []
      seen.add(key)
      return (raw.get(key) ?? []).flatMap((v) => v.startsWith('#') ? resolve(reg, strip(v), seen) : [strip(v)])
    }
    const tg = db.prepare('INSERT OR IGNORE INTO tags(registry, tag, member) VALUES (?, ?, ?)')
    for (const key of raw.keys()) {
      const [reg, tag] = key.split('|') as [string, string]
      for (const m of resolve(reg, tag, new Set())) tg.run(reg, tag, m)
    }
    counts.advancement = walk(path.join(data, 'advancement')).length
    db.exec('COMMIT')
    return counts
  } catch (error) {
    try { db.exec('ROLLBACK') } catch (rollbackError) { console.error(`[knowledge] rollback: ${(rollbackError as Error).message}`) }
    throw error
  } finally {
    db.close()
  }
}

/**
 * Installs a staged version folder (same layout, already filtered) as game/<version>: builds the index, writes the
 * manifest, then swaps it into place (old copy removed after the swap). A crash leaves either the old or the new one.
 */
export function installGameData (root: string, version: string, staged: string, meta: Pick<GameManifest, 'source' | 'sourceDetail'>): GameManifest {
  const counts = buildGameIndex(staged)
  let files = 0
  let bytes = 0
  for (const f of walk(staged)) { files++; bytes += fs.statSync(f).size }
  const manifest: GameManifest = { version: safeVersion(version), ...meta, generatedAt: new Date().toISOString(), files, bytes, counts }
  atomicWriteFileSync(path.join(staged, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const target = gameVersionDir(root, version)
  const old = `${target}.old-${process.pid}`
  const hadOld = fs.existsSync(target)
  if (hadOld) {
    fs.renameSync(target, old)
    // A rename keeps the folder's old mtime; recoverGameInstalls reads the age of an .old-<pid> from it.
    try { const now = new Date(); fs.utimesSync(old, now, now) } catch { /* only the age check is affected */ }
  }
  try { fs.renameSync(staged, target) } catch (error) {
    // Put the previous install back; if even that fails, recoverGameInstalls() restores it on the next open.
    if (hadOld) { try { fs.renameSync(old, target) } catch (backError) { console.error(`[knowledge] restoring ${old}: ${(backError as Error).message}`) } }
    throw error
  }
  try { fs.rmSync(old, { recursive: true, force: true }) } catch (error) { console.error(`[knowledge] removing ${old}: ${(error as Error).message}`) }
  return manifest
}

/**
 * Why game/<version> cannot be read (unreadable manifest, missing or damaged index.sqlite: GAME_INDEX_BROKEN; locked or
 * not permitted: GAME_INDEX_BUSY), or null when it can.
 */
export function gameIndexProblem (dir: string): string | null {
  let g: GameData
  try { g = new GameData(dir) } catch (error) { return (error as Error).message }
  // Opening reads only the first rows; damage deeper in the file (zeroed pages) shows in a full check (Görev 29 F2).
  try {
    const row = g.check()
    return row === null ? null : `GAME_INDEX_BROKEN: ${path.join(dir, 'index.sqlite')}: quick_check: ${row}`
  } catch (error) { return gameIndexError(error, path.join(dir, 'index.sqlite')).message } finally { g.close() }
}

/** The GAME_INDEX_BUSY (locked, not permitted) or GAME_INDEX_BROKEN (damaged) error for a failed read of the index. */
export function gameIndexError (error: unknown, file: string): Error {
  // Locked by another program (a running "mcmate knowledge update", antivirus) or not permitted: not damage.
  if (gameIndexFailure(error, file) === 'busy') return Object.assign(new Error(`GAME_INDEX_BUSY: ${file}: in use or locked by another program, or not readable (${(error as Error).message}); kept as it is, not rebuilt`), { code: 'GAME_INDEX_BUSY', cause: error })
  return Object.assign(new Error(`GAME_INDEX_BROKEN: ${file}: ${(error as Error).message}`), { code: 'GAME_INDEX_BROKEN', cause: error })
}

/**
 * Görev 29: why the game index could not be read. 'corrupt' (file missing, SQLITE_CORRUPT/NOTADB, a table missing: a
 * torn or half-built index) is rebuilt from the JSON. Anything else (locked by another process, EBUSY/EPERM/EACCES,
 * read-only, I/O error) is 'busy': the file is kept, because another program may be using it.
 */
export function gameIndexFailure (error: unknown, file: string): 'corrupt' | 'busy' {
  if (!fs.existsSync(file)) return 'corrupt'
  if (indexOpenFailure(error) === 'corrupt') return 'corrupt'
  const e = error as { errcode?: unknown, message?: unknown } | null
  if (typeof e?.errcode === 'number' && (e.errcode & 0xff) === 1 && /no such table/i.test(String(e.message))) return 'corrupt'
  return 'busy'
}

/**
 * Rebuilds a damaged index.sqlite from the JSON beside it (built next to it, then swapped in). A locked index
 * (GAME_INDEX_BUSY) is never replaced: that throws and leaves it as it is.
 */
export function repairGameIndex (dir: string): Record<string, number> {
  const file = path.join(dir, 'index.sqlite')
  const problem = gameIndexProblem(dir)
  if (problem?.startsWith('GAME_INDEX_BUSY')) throw Object.assign(new Error(problem), { code: 'GAME_INDEX_BUSY' })
  const tmp = `${file}.rebuild-${process.pid}`
  try {
    const counts = buildGameIndex(dir, tmp)
    // Renamed over the old file (Windows too: libuv replaces it), so there is never a moment without index.sqlite. A
    // reader holding the file open (EPERM/EBUSY/EACCES on Windows) gets a few short retries, then it is GAME_INDEX_BUSY.
    for (let attempt = 1; ; attempt++) {
      try { fs.renameSync(tmp, file); break } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(String((error as NodeJS.ErrnoException).code))) throw error
        if (attempt >= 5) throw Object.assign(new Error(`GAME_INDEX_BUSY: ${file}: in use or locked by another program (${(error as Error).message}); the rebuilt index was not swapped in`), { code: 'GAME_INDEX_BUSY', cause: error })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt)
      }
    }
    return counts
  } finally { fs.rmSync(tmp, { force: true }) }
}

// ------------------------------------------------------------------------------------------------ reader

function fmtIngredient (v: unknown): string {
  const ids = ingredientIds(v).map((s) => s.startsWith('#') ? `#${strip(s)}` : strip(s))
  return ids.length ? ids.join('/') : '?'
}

/** One line describing a recipe JSON. */
export function describeRecipe (r: Record<string, unknown>): string {
  const type = strip(String(r.type ?? ''))
  const out = recipeOutput(r)
  const result = out ? `${out.count > 1 ? `${out.count} ` : ''}${out.id}` : '?'
  const counts = (list: unknown[]): string => {
    const m = new Map<string, number>()
    for (const x of list) { const k = fmtIngredient(x); m.set(k, (m.get(k) ?? 0) + 1) }
    return [...m].map(([k, n]) => `${n} ${k}`).join(' + ')
  }
  switch (type) {
    case 'crafting_shaped': {
      const pattern = Array.isArray(r.pattern) ? r.pattern.map(String) : []
      const key = (r.key && typeof r.key === 'object' ? r.key : {}) as Record<string, unknown>
      const cells = pattern.join('').split('').filter((c) => c !== ' ').map((c) => key[c])
      const big = pattern.length > 2 || pattern.some((row) => row.length > 2)
      return `${result} <- ${counts(cells)} (shaped ${pattern.map((p) => p.replace(/ /g, '.')).join('/')}; ${big ? 'crafting table' : '2x2 inventory grid ok'})`
    }
    case 'crafting_shapeless': {
      const ing = Array.isArray(r.ingredients) ? r.ingredients : []
      return `${result} <- ${counts(ing)} (shapeless; ${ing.length > 4 ? 'crafting table' : '2x2 inventory grid ok'})`
    }
    case 'crafting_transmute':
      return `${result} <- ${fmtIngredient(r.input)} + ${fmtIngredient(r.material)} (crafting)`
    case 'smelting': case 'blasting': case 'smoking': case 'campfire_cooking': {
      const station = { smelting: 'furnace', blasting: 'blast furnace', smoking: 'smoker', campfire_cooking: 'campfire' }[type]
      const sec = typeof r.cookingtime === 'number' ? `, ${r.cookingtime / 20} s` : ''
      const xp = typeof r.experience === 'number' ? `, ${r.experience} xp` : ''
      return `${result} <- ${fmtIngredient(r.ingredient)} (${station}${sec}${xp})`
    }
    case 'stonecutting':
      return `${result} <- ${fmtIngredient(r.ingredient)} (stonecutter)`
    case 'smithing_transform':
      return `${result} <- ${fmtIngredient(r.base)} + ${fmtIngredient(r.addition)} + template ${fmtIngredient(r.template)} (smithing table)`
    default:
      return `${result} (${type || 'unknown'} recipe)`
  }
}

export function describeLoot (s: LootSummary): string {
  const drops = s.drops.map((d) => {
    const extra = [d.count ? `x${d.count}` : '', d.chance ?? '', ...(d.when ?? []).map((w) => `if ${w}`), ...(d.notes ?? [])].filter(Boolean)
    return extra.length ? `${d.item} (${extra.join('; ')})` : d.item
  })
  return `${drops.join(', ') || 'nothing'}${s.truncated ? ', ...' : ''}`
}

const TIERS = ['stone', 'iron', 'diamond'] as const

export class GameData {
  private conn: DatabaseSync | undefined
  readonly manifest: GameManifest

  constructor (readonly dir: string) {
    let m: GameManifest | undefined
    try { m = readGameManifest(dir) } catch (error) { throw new Error(`GAME_MANIFEST_BROKEN: ${dir}: manifest.json unreadable (${(error as Error).message})`) }
    if (!m) throw new Error(`GAME_DATA_MISSING: ${dir}`)
    this.manifest = m
    let db: DatabaseSync | undefined
    try {
      // Opening is lazy: a damaged file ("file is not a database") only fails on the first read, so read every table.
      db = new DatabaseSync(path.join(dir, 'index.sqlite'), { readOnly: true })
      for (const t of ['names', 'recipes', 'loot_items', 'tags']) db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get()
    } catch (error) {
      try { db?.close() } catch { /* already unusable */ }
      throw gameIndexError(error, path.join(dir, 'index.sqlite'))
    }
    this.conn = db
  }

  /** The index, opened again on demand after release(). */
  private get db (): DatabaseSync {
    this.conn ??= new DatabaseSync(path.join(this.dir, 'index.sqlite'), { readOnly: true })
    return this.conn
  }

  /**
   * Closes the index file until the next query. Between lookups no handle is kept, so `mcmate knowledge update` can
   * swap game/<version> while the MCP runs (Windows refuses to rename a folder with an open file in it).
   */
  release (): void {
    this.conn?.close()
    this.conn = undefined
  }

  close (): void { this.release() }

  /** PRAGMA quick_check of the whole index: null when sound, else its first finding. Throws when it cannot read. */
  check (): string | null {
    const row = this.db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined
    const v = String(Object.values(row ?? {})[0] ?? 'no answer')
    return v === 'ok' ? null : v.replace(/\s+/g, ' ').trim()
  }

  private json (rel: string): unknown {
    return readJson(path.join(this.dir, ...rel.split('/')))
  }

  has (registry: string, id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM names WHERE registry=? AND id=?').get(registry, id))
  }

  /** Game ids named in free text: longest word spans first ("diamond ore" -> block diamond_ore), plural -s tolerated. */
  resolveIds (text: string, limit = 3): GameId[] {
    const words = (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    const found: GameId[] = []
    const used = new Array(words.length).fill(false)
    const order: GameRegistry[] = ['entity_type', 'block', 'item', 'mob_effect', 'biome', 'structure']
    for (let len = Math.min(4, words.length); len >= 1; len--) {
      for (let i = 0; i + len <= words.length; i++) {
        if (used.slice(i, i + len).some(Boolean)) continue
        const span = words.slice(i, i + len).join('_')
        for (const cand of [span, span.replace(/s$/, ''), span.replace(/es$/, '')]) {
          if (cand.length < 3) continue
          const regs = order.filter((r) => this.has(r, cand))
          if (!regs.length) continue
          for (const r of regs) if (!found.some((f) => f.id === cand && f.registry === r)) found.push({ registry: r, id: cand })
          for (let k = i; k < i + len; k++) used[k] = true
          break
        }
      }
    }
    return found.slice(0, limit * 2)
  }

  recipesFor (item: string, limit = 4): string[] {
    const rows = this.db.prepare('SELECT path FROM recipes WHERE output=? ORDER BY path LIMIT ?').all(item, limit) as Array<{ path: string }>
    return rows.map((r) => describeRecipe(this.json(String(r.path)) as Record<string, unknown>))
  }

  lootTable (table: string): LootSummary | undefined {
    const rel = `data/minecraft/loot_table/${table}.json`
    if (!fs.existsSync(path.join(this.dir, ...rel.split('/')))) return undefined
    return summarizeLootTable(table, this.json(rel), {
      maxDrops: 12,
      resolveTable: (id) => {
        const t = strip(id)
        const f = path.join(this.dir, 'data', 'minecraft', 'loot_table', ...`${t}.json`.split('/'))
        return fs.existsSync(f) ? readJson(f) : undefined
      }
    })
  }

  /** Loot tables that can produce an item: block/entity tables first. */
  lootSources (item: string, limit = 8): string[] {
    const rows = this.db.prepare(`SELECT tbl FROM loot_items WHERE item=? ORDER BY CASE WHEN tbl LIKE 'entities/%' THEN 0 WHEN tbl LIKE 'blocks/%' THEN 1 WHEN tbl LIKE 'gameplay/%' THEN 2 ELSE 3 END, tbl LIMIT ?`).all(item, limit + 1) as Array<{ tbl: string }>
    const out = rows.map((r) => String(r.tbl))
    return out.length > limit ? [...out.slice(0, limit), '...'] : out
  }

  tagsOf (registry: string, id: string, limit = 10): string[] {
    return (this.db.prepare('SELECT tag FROM tags WHERE registry=? AND member=? ORDER BY tag LIMIT ?').all(registry, id, limit) as Array<{ tag: string }>).map((r) => String(r.tag))
  }

  /** Harvest rule from the block tags: tool kind and minimum tier ("pickaxe, iron tier or better"). */
  harvest (block: string): { tools: string[], minTier: string | null, tags: string[] } | undefined {
    const tags = this.tagsOf('block', block, 200)
    const tools = tags.filter((t) => t.startsWith('mineable/')).map((t) => t.slice('mineable/'.length))
    const tier = TIERS.filter((t) => tags.includes(`needs_${t}_tool`)).at(-1) ?? null
    if (!tools.length && !tier) return undefined
    return { tools, minTier: tier, tags: tags.filter((t) => t.startsWith('mineable/') || /^needs_\w+_tool$/.test(t)) }
  }

  /** Short fact lines about one game id. */
  facts (g: GameId, opts: { harvestTools?: (block: string) => string[] | undefined } = {}): string[] {
    const v = this.manifest.version
    const lines: string[] = [`${g.id} (${g.registry.replace('_type', '')}, Java ${v} game data)`]
    if (g.registry === 'block') {
      const h = this.harvest(g.id)
      if (h) lines.push(`- harvest: ${h.tools.join('/') || 'any tool'}${h.minTier ? `, ${h.minTier} tier or better` : ''} (tags ${h.tags.join(', ')})`)
      const mdTools = opts.harvestTools?.(g.id)
      if (mdTools?.length) lines.push(`- drops only when mined with: ${mdTools.slice(0, 6).join(', ')}`)
      const loot = this.lootTable(`blocks/${g.id}`)
      if (loot) lines.push(`- drops (loot_table blocks/${g.id}): ${describeLoot(loot)}`)
    }
    if (g.registry === 'entity_type') {
      const loot = this.lootTable(`entities/${g.id}`)
      lines.push(loot ? `- drops (loot_table entities/${g.id}): ${describeLoot(loot)}` : '- drops: no loot table')
    }
    if (g.registry === 'item' || (g.registry === 'block' && this.has('item', g.id))) {
      const recipes = this.recipesFor(g.id)
      if (recipes.length) lines.push(...recipes.map((r) => `- recipe: ${r}`))
      const src = this.lootSources(g.id).filter((t) => t !== `blocks/${g.id}`)
      if (src.length) lines.push(`- obtained from loot tables: ${src.join(', ')}`)
      const tags = this.tagsOf('item', g.id, 8)
      if (tags.length) lines.push(`- item tags: ${tags.join(', ')}`)
    }
    if (g.registry === 'biome' || g.registry === 'structure') lines.push(`- data: data/minecraft/worldgen/${g.registry}/${g.id}.json`)
    return lines
  }
}
