// Plugin mode memory (Gorev 15): the same Markdown notes folder the supervisor's note tools use
// (settings `memory.notesDir`, passed in as MCMATE_NOTES_DIR). The path rules are a port of
// supervisor/src/notes.ts: relative paths only, `.md` only, no traversal, no hidden or reserved names,
// no symlinks/junctions on the way, a size cap per note. Keep both in sync.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { atomicWriteFileSync } from './atomic-write.js'
import { containsCoordinates } from './chat-safety.js'

export class NotePathError extends Error {
  readonly code = 'NOTE_PATH_INVALID'
}

export interface NotesOptions {
  root: string
  maxBytes: number
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i
const MAX_PATH_LEN = 160
const MAX_DEPTH = 3

/** Validates a relative note path and turns it into an absolute path under the root. The file need not exist. */
export function resolveNotePath (root: string, rel: unknown): string {
  if (typeof rel !== 'string' || rel.trim() === '') throw new NotePathError('empty path')
  const p = rel.trim().replace(/\\/g, '/')
  if (p.length > MAX_PATH_LEN) throw new NotePathError('path too long')
  // ':' also blocks drive letters and NTFS alternate data streams.
  if (/[\x00-\x1f<>:"|?*]/.test(p)) throw new NotePathError('character not allowed in path')
  if (p.startsWith('/') || p.startsWith('~') || /^[a-z]:/i.test(rel)) throw new NotePathError('absolute paths are not allowed')
  const parts = p.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new NotePathError('path traversal is not allowed')
    if (part.startsWith('.')) throw new NotePathError('hidden files and folders are not allowed')
    if (RESERVED.test(part)) throw new NotePathError('reserved name')
    if (/[. ]$/.test(part)) throw new NotePathError('names may not end with a dot or space')
  }
  if (!p.toLowerCase().endsWith('.md')) throw new NotePathError('only .md notes')
  const rootAbs = path.resolve(root)
  const abs = path.resolve(rootAbs, ...parts)
  const relCheck = path.relative(rootAbs, abs)
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new NotePathError('outside the notes folder')
  assertNoLinks(rootAbs, parts)
  return abs
}

/** Every existing component from the root to the target: no symlink/junction, real path stays under the root. */
function assertNoLinks (rootAbs: string, parts: string[]): void {
  let rootReal: string
  try { rootReal = fs.realpathSync.native(rootAbs) } catch { return /* root not created yet: nothing below it either */ }
  let cur = rootAbs
  for (const part of parts) {
    cur = path.join(cur, part)
    let st: fs.Stats
    try { st = fs.lstatSync(cur) } catch { return }
    if (st.isSymbolicLink()) throw new NotePathError('symlinks/junctions are not allowed')
    const r = path.relative(rootReal, fs.realpathSync.native(cur))
    if (r.startsWith('..') || path.isAbsolute(r)) throw new NotePathError('real path is outside the notes folder')
  }
}

const sha = (s: string): string => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const toRel = (root: string, abs: string): string => path.relative(path.resolve(root), abs).split(path.sep).join('/')

// Gorev 26 (A40): tmp + rename with a short retry on a transient Windows lock (atomic-write.ts).
function atomicWrite (abs: string, content: string): void {
  atomicWriteFileSync(abs, content)
}

function checkDepth (root: string, abs: string): void {
  if (toRel(root, abs).split('/').length > MAX_DEPTH) throw new NotePathError('at most 2 sub-folders')
}

export function noteRead (o: NotesOptions, rel: unknown): { path: string, sha256: string, content: string } {
  const abs = resolveNotePath(o.root, rel)
  const st = fs.statSync(abs, { throwIfNoEntry: false })
  if (!st || !st.isFile()) throw new NotePathError('note not found')
  if (st.size > o.maxBytes) throw new NotePathError('note is over the size limit')
  const content = fs.readFileSync(abs, 'utf8')
  return { path: toRel(o.root, abs), sha256: sha(content), content }
}

const COORDINATES_REFUSED = 'coordinates are not stored in memory notes (a leaked note would show where the base is); write the place by name or landmark instead'
// The "- YYYY-MM-DD HH:MM | " prefix noteAppend writes. It is not part of the text noteAppend checks, so the edit check
// leaves it out too ("10:00 | 3 4 dogs" is not a position).
const NOTE_STAMP = /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} \| /

/**
 * V-FIX-YETKI: the whole lines of `next` that the replacement at `start` (length `len`) touched, stamps removed.
 * edit_memory applies the remember coordinate rule to these, so a position cannot be written in one edit or built up
 * piece by piece ("x 120" first, "z -300" later) on one line. Lines the edit does not touch are not read.
 */
function editedLinesText (next: string, start: number, len: number): string {
  const from = start > 0 ? next.lastIndexOf('\n', start - 1) + 1 : 0
  let to = next.indexOf('\n', Math.max(start, start + len - 1))
  if (to < 0) to = next.length
  return next.slice(from, to).split('\n').map((l) => l.replace(NOTE_STAMP, '')).join('\n')
}

/** Appends one line (a new note gets a title first). Used by `remember`. */
export function noteAppend (o: NotesOptions, rel: unknown, line: unknown, now = new Date()): { path: string, status: 'created' | 'appended', sha256: string } {
  if (typeof line !== 'string' || !line.trim()) throw new NotePathError('text is empty')
  const text = line.replace(/\s+/g, ' ').trim()
  // Gorev 31 (C7b): the `remember` tool promises "never store coordinates"; the same pattern rule as game chat
  // (chat-safety.ts) now enforces it. Pattern based: a position written out in words is not caught.
  if (containsCoordinates(text)) throw new NotePathError(COORDINATES_REFUSED)
  const abs = resolveNotePath(o.root, rel)
  checkDepth(o.root, abs)
  const st = fs.statSync(abs, { throwIfNoEntry: false })
  if (st && !st.isFile()) throw new NotePathError('not a file')
  if (st && st.size > o.maxBytes) throw new NotePathError('note is over the size limit')
  const before = st ? fs.readFileSync(abs, 'utf8') : `# ${path.basename(abs, '.md')}\n\n`
  const stamp = now.toISOString().slice(0, 16).replace('T', ' ')
  const next = `${before}${before.endsWith('\n') || before === '' ? '' : '\n'}- ${stamp} | ${text}\n`
  if (Buffer.byteLength(next, 'utf8') > o.maxBytes) throw new NotePathError('note would exceed the size limit')
  atomicWrite(abs, next)
  return { path: toRel(o.root, abs), status: st ? 'appended' : 'created', sha256: sha(next) }
}

/** Replaces text that occurs exactly once (same contract as the supervisor's notes_edit). Refuses coordinates like noteAppend. */
export function noteEdit (o: NotesOptions, rel: unknown, oldText: unknown, newText: unknown): { path: string, status: 'written' | 'unchanged', sha256: string } {
  if (typeof oldText !== 'string' || oldText === '') throw new NotePathError("'old' must not be empty")
  if (typeof newText !== 'string') throw new NotePathError("'new' must be text")
  const abs = resolveNotePath(o.root, rel)
  const st = fs.statSync(abs, { throwIfNoEntry: false })
  if (!st || !st.isFile()) throw new NotePathError('note not found; use remember to start a note')
  if (st.size > o.maxBytes) throw new NotePathError('note is over the size limit')
  const content = fs.readFileSync(abs, 'utf8')
  const first = content.indexOf(oldText)
  if (first < 0) throw new NotePathError("'old' is not in the note; recall it first")
  if (content.indexOf(oldText, first + 1) >= 0) throw new NotePathError("'old' occurs more than once; give a longer unique text")
  const next = content.slice(0, first) + newText + content.slice(first + oldText.length)
  if (Buffer.byteLength(next, 'utf8') > o.maxBytes) throw new NotePathError('note would exceed the size limit')
  if (next !== content && containsCoordinates(editedLinesText(next, first, newText.length))) throw new NotePathError(COORDINATES_REFUSED)
  if (next === content) return { path: toRel(o.root, abs), status: 'unchanged', sha256: sha(content) }
  atomicWrite(abs, next)
  return { path: toRel(o.root, abs), status: 'written', sha256: sha(next) }
}

function listMd (root: string, dir = root, depth = 0, out: string[] = []): string[] {
  if (depth > MAX_DEPTH || out.length >= 500) return out
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) listMd(root, abs, depth + 1, out)
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(abs)
  }
  return out
}

const fold = (s: string): string => s.toLocaleLowerCase('tr-TR').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i')

/** Simple local search in the notes folder only (never a wider vault): short matching blocks. */
export function noteSearch (o: NotesOptions, query: unknown, budgetChars = 1500): { query: string, results: Array<{ path: string, text: string }>, files: string[] } {
  if (typeof query !== 'string' || !query.trim()) throw new NotePathError('query is empty')
  const terms = [...new Set(fold(query).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))].slice(0, 12)
  const rootAbs = path.resolve(o.root)
  const files = listMd(rootAbs)
  const hits: Array<{ path: string, score: number, text: string }> = []
  for (const abs of files) {
    let st: fs.Stats
    try { st = fs.statSync(abs) } catch { continue }
    if (st.size > o.maxBytes) continue
    const rel = toRel(rootAbs, abs)
    for (const block of fs.readFileSync(abs, 'utf8').split(/\n(?=#{1,6} )|\n\s*\n/)) {
      const f = fold(block)
      let score = 0
      for (const t of terms) if (f.includes(t)) score += 1
      if (terms[0] && fold(rel).includes(terms[0])) score += 0.5
      if (score > 0) hits.push({ path: rel, score, text: block.trim() })
    }
  }
  hits.sort((a, b) => b.score - a.score)
  const results: Array<{ path: string, text: string }> = []
  let used = 0
  for (const h of hits) {
    if (used >= budgetChars) break
    const text = h.text.length > 500 ? `${h.text.slice(0, 500)}…` : h.text
    used += text.length
    results.push({ path: h.path, text })
  }
  return { query, results, files: files.map((a) => toRel(rootAbs, a)) }
}
