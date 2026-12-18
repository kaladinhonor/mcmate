// The wiki part of the knowledge library as an Obsidian-compatible Markdown vault (Görev 28).
// One .md file per page with YAML front matter (title, source, revision, fetched, license, version); links between
// pages are [[Page]] wikilinks, so the folder opens in Obsidian with working links and backlinks.
// Front matter values are written as JSON scalars/arrays, which are valid YAML.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from '../atomic-write.js'
import { titleKey, vaultFileName } from './paths.js'

export type VaultKind = 'wiki' | 'web-note'

export interface VaultFrontMatter {
  title: string
  kind: VaultKind
  source: string
  revision?: number | null
  fetched: string
  license: string
  license_url?: string | null
  minecraft_version?: string | null
  aliases?: string[]
}

export interface VaultDoc { file: string, front: VaultFrontMatter, body: string }

export const WIKI_DIR = 'wiki'
export const NOTES_DIR = 'notes'

/** Link target as a vault file stem: [[Tutorial:Beginner's guide]] -> [[Tutorial-Beginner's guide|Tutorial:Beginner's guide]]. */
export function linkStem (title: string): string {
  return vaultFileName(title).slice(0, -3)
}

/**
 * Rewrites [[Target|text]] / [[Target#frag|text]] so every target names a vault file; returns the targets (stems).
 * `resolve` maps a title to its stem in an existing vault (a title whose plain name another title holds has a hashed
 * stem, Görev 29 Z07); without it the plain linkStem is used.
 */
export function normalizeWikilinks (markdown: string, resolve: (title: string) => string = linkStem): { markdown: string, targets: string[] } {
  const targets: string[] = []
  const seen = new Set<string>()
  const out = markdown.replace(/\[\[([^\]|#\n]+)(#[^\]|\n]*)?((?:\\?\|)[^\]\n]*)?\]\]/g, (_all, target: string, frag: string | undefined, rest: string | undefined) => {
    const stem = resolve(target.trim())
    if (!seen.has(stem)) { seen.add(stem); targets.push(stem) }
    const label = rest ?? (stem !== target.trim() ? `|${target.trim()}` : '')
    return `[[${stem}${frag ?? ''}${label}]]`
  })
  return { markdown: out, targets }
}

/** [[A|b]] -> b, [[A]] -> A, [[A#x|b]] -> b: plain text for the model (fewer tokens). */
export function stripWikilinks (text: string): string {
  return text.replace(/\[\[([^\]|\n]+?)(?:\\?\|([^\]\n]*))?\]\]/g, (_a, target: string, label: string | undefined) => (label ?? target.replace(/#.*$/, '')).trim())
}

function yamlValue (v: unknown): string {
  return JSON.stringify(v)
}

export function renderDoc (front: VaultFrontMatter, body: string): string {
  const lines = ['---']
  for (const [k, v] of Object.entries(front)) {
    if (v === undefined || v === null) continue
    if (Array.isArray(v) && !v.length) continue
    lines.push(`${k}: ${yamlValue(v)}`)
  }
  lines.push('---', '')
  return `${lines.join('\n')}${body.replace(/\s+$/, '')}\n`
}

/** Reads the front matter we write (one `key: <json>` per line). Unknown lines are ignored; a broken file throws. */
export function parseDoc (text: string): { front: Record<string, unknown>, body: string } {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!src.startsWith('---\n')) return { front: {}, body: src }
  const end = src.indexOf('\n---', 4)
  if (end < 0) throw new Error('VAULT_BAD_FRONT_MATTER: no closing ---')
  const front: Record<string, unknown> = {}
  for (const line of src.slice(4, end).split('\n')) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (!m) continue
    const raw = m[2]!.trim()
    try { front[m[1]!] = JSON.parse(raw) } catch {
      front[m[1]!] = raw.replace(/^["']|["']$/g, '') // hand-edited plain YAML scalar (Obsidian): keep it as text
    }
  }
  return { front, body: src.slice(src.indexOf('\n', end + 1) + 1).replace(/^\n/, '') }
}

// ---- One file per title (Görev 29 Z07) ----
// The plain name (vaultFileName) is lossy: "A/B" and "A:B" are both "A-B.md", and letter case does not tell files
// apart on Windows. The title that has the plain name keeps it (installed vaults need no rename); another title whose
// plain name is held gets "<name>-<8 hex of sha256(title)>.md". Titles equal after titleKey (case, spacing) are one page.

const storedTitles = new Map<string, { mtimeMs: number, size: number, title: string | null }>()

/**
 * During vaultBatch (one pack update, Görev 29 F2): folder listings and stored titles are read once and kept up to date
 * by writeDoc, instead of a listing per page and a stat per link target (O(pages x links)).
 */
let batch: { names: Map<string, Map<string, string>>, titles: Map<string, string | null | undefined> } | undefined

/** Runs fn with one folder listing / title lookup per file for all its writes (not nested; other writers in this process see the same cache). */
export async function vaultBatch<T> (fn: () => Promise<T>): Promise<T> {
  if (batch) return await fn()
  batch = { names: new Map(), titles: new Map() }
  try { return await fn() } finally { batch = undefined }
}

/** The title a vault file was written for (front matter; the stem for a hand-made file), null if unreadable. */
function storedTitle (file: string): string | null | undefined {
  if (batch?.titles.has(file)) return batch.titles.get(file)
  const title = storedTitleNow(file)
  batch?.titles.set(file, title)
  return title
}

function storedTitleNow (file: string): string | null | undefined {
  let st: fs.Stats
  try { st = fs.statSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const hit = storedTitles.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.title
  let title: string | null
  try { title = readDoc(file).front.title } catch { title = null }
  storedTitles.set(file, { mtimeMs: st.mtimeMs, size: st.size, title })
  return title
}

/** Lower-case file name -> real name of a vault folder (one listing per write; empty when the folder is missing). */
function folderNames (dir: string): Map<string, string> {
  const kept = batch?.names.get(dir)
  if (kept) return kept
  const out = new Map<string, string>()
  batch?.names.set(dir, out)
  let names: string[]
  try { names = fs.readdirSync(dir) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw error
  }
  for (const n of names.sort()) if (!out.has(n.toLowerCase())) out.set(n.toLowerCase(), n)
  return out
}

function hashedStem (stem: string, title: string, chars: number): string {
  return `${stem}-${crypto.createHash('sha256').update(titleKey(title)).digest('hex').slice(0, chars)}`
}

/** Stem a title has (or gets) in one vault folder: its own existing file, else the first free plain/hashed name. */
function stemIn (dir: string, names: Map<string, string>, title: string): string {
  const plain = vaultFileName(title).slice(0, -3)
  const key = titleKey(title)
  let free: string | undefined
  for (const want of [plain, hashedStem(plain, title, 8), hashedStem(plain, title, 16)]) {
    const real = names.get(`${want}.md`.toLowerCase())
    const stored = real ? storedTitle(path.join(dir, real)) : undefined
    if (real && typeof stored === 'string' && titleKey(stored) === key) return real.slice(0, -3)
    // An unreadable file under the plain name is taken over, as before; a file of another title never is.
    if (free === undefined && (stored === undefined || stored === null)) free = real ? real.slice(0, -3) : want
  }
  if (free === undefined) throw new Error(`VAULT_NAME_TAKEN: no free file name for ${JSON.stringify(title).slice(0, 80)}`)
  return free
}

function kindDir (root: string, kind: VaultKind): string {
  return path.join(root, kind === 'wiki' ? WIKI_DIR : NOTES_DIR)
}

/** Stem of a title in the vault: its existing file, else the name it would be written to. */
export function resolveStem (root: string, kind: VaultKind, title: string): string {
  const dir = kindDir(root, kind)
  return stemIn(dir, folderNames(dir), title)
}

/** File of a title in the vault: its existing file, else the file writeDoc would write. */
export function resolveDocFile (root: string, kind: VaultKind, title: string): string {
  return path.join(kindDir(root, kind), `${resolveStem(root, kind, title)}.md`)
}

/** @deprecated plain name only (ignores a name held by another title); use resolveDocFile. */
export function docFile (root: string, kind: VaultKind, title: string): string {
  return path.join(kindDir(root, kind), vaultFileName(title))
}

/** Writes one page atomically. Returns the file path and the link targets of the body (stems of the wiki folder). */
export function writeDoc (root: string, front: VaultFrontMatter, body: string): { file: string, targets: string[] } {
  const wikiDir = kindDir(root, 'wiki')
  const wikiNames = folderNames(wikiDir)
  const { markdown, targets } = normalizeWikilinks(body, (title) => stemIn(wikiDir, wikiNames, title))
  const dir = kindDir(root, front.kind)
  const file = path.join(dir, `${stemIn(dir, front.kind === 'wiki' ? wikiNames : folderNames(dir), front.title)}.md`)
  atomicWriteFileSync(file, renderDoc(front, markdown))
  if (batch) {
    batch.names.get(dir)?.set(path.basename(file).toLowerCase(), path.basename(file))
    batch.titles.set(file, front.title)
  }
  return { file, targets }
}

export function readDoc (file: string): VaultDoc {
  const { front, body } = parseDoc(fs.readFileSync(file, 'utf8'))
  const stem = path.basename(file, '.md')
  const str = (v: unknown, d: string): string => typeof v === 'string' && v.trim() ? v : d
  return {
    file,
    body,
    front: {
      title: str(front.title, stem),
      kind: front.kind === 'web-note' ? 'web-note' : 'wiki',
      source: str(front.source, ''),
      revision: typeof front.revision === 'number' ? front.revision : null,
      fetched: str(front.fetched, ''),
      license: str(front.license, 'unknown'),
      license_url: typeof front.license_url === 'string' ? front.license_url : null,
      minecraft_version: typeof front.minecraft_version === 'string' ? front.minecraft_version : null,
      aliases: Array.isArray(front.aliases) ? front.aliases.filter((a): a is string => typeof a === 'string') : []
    }
  }
}

/** All .md files of the vault (wiki + notes), relative-path sorted. */
export function listDocs (root: string): string[] {
  const out: string[] = []
  for (const dir of [WIKI_DIR, NOTES_DIR]) {
    let names: string[]
    try { names = fs.readdirSync(path.join(root, dir)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const n of names) if (n.endsWith('.md')) out.push(path.join(root, dir, n))
  }
  return out.sort()
}

