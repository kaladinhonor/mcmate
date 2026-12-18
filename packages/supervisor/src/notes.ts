// Botun 4 kısıtlı not aracı: yalnız NOTES_ROOT altı, yalnız .md, yol kaçışı/symlink/ADS engelli.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { atomicWriteFileSync } from './atomic-write.js'

export class NotYoluHatasi extends Error {}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i
const MAX_PATH_LEN = 160

export interface NotesOptions {
  root: string
  maxBytes: number
}

/**
 * A path written from further up than the notes root is accepted: the model sometimes gives the path as it stands in
 * the surrounding vault or install ("projects/<project>/<notes folder>/x.md", "data/notes/x.md") instead of relative
 * to the notes root. Release fix 26: this used to be one fixed prefix (the developer's own vault path); now it follows
 * from the configured root:
 *   1. leading folders that repeat the END of the root path (two or more, compared without case) are dropped;
 *   2. the vault form `projects/<any project>/<last folder of the root>/` is dropped (what the fixed prefix covered,
 *      without the project name).
 * Only a prefix is removed; every check of resolveNotePath runs on what is left, so nothing outside the root is reachable.
 * MCMATE_NOTES_ROOT_PREFIX=0: the path is used as written.
 */
export function stripRootPrefix(root: string, rel: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.MCMATE_NOTES_ROOT_PREFIX === '0') return rel
  const parts = rel.split('/')
  const rootParts = path.resolve(root).split(/[\\/]+/).filter(Boolean).map((x) => x.toLowerCase())
  const lower = parts.map((x) => x.toLowerCase())
  // Second review: a path whose first folder really exists under the root is taken as written; only a path that
  // cannot be meant literally loses its prefix (the root's own "data/notes" folder is not turned into another file).
  try {
    if (parts.length >= 2 && fs.statSync(path.join(path.resolve(root), parts[0]!)).isDirectory()) return rel
  } catch {
    // not there: the prefix rules below apply
  }
  // The file name itself is never part of the prefix (parts.length - 1).
  for (let k = Math.min(parts.length - 1, rootParts.length); k >= 2; k--) {
    if (lower.slice(0, k).every((x, i) => x === rootParts[rootParts.length - k + i])) return parts.slice(k).join('/')
  }
  if (parts.length >= 4 && lower[0] === 'projects' && lower[2] === rootParts[rootParts.length - 1]) return parts.slice(3).join('/')
  return rel
}

/** Göreli yolu doğrular ve kök altındaki mutlak yola çevirir. Dosyanın var olması gerekmez. */
export function resolveNotePath(root: string, rel: unknown): string {
  if (typeof rel !== 'string' || rel.trim() === '') throw new NotYoluHatasi('yol boş')
  let p = rel.trim().replace(/\\/g, '/')
  if (p.length > MAX_PATH_LEN) throw new NotYoluHatasi('yol çok uzun')
  if (/[\x00-\x1f<>:"|?*]/.test(p)) throw new NotYoluHatasi('yolda izinsiz karakter') // ':' sürücü harfi ve ADS'yi de keser
  if (p.startsWith('/') || p.startsWith('~') || /^[a-z]:/i.test(rel)) throw new NotYoluHatasi('mutlak yol yasak')
  p = stripRootPrefix(root, p)
  const parts = p.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new NotYoluHatasi('yol kaçışı yasak')
    if (part.startsWith('.')) throw new NotYoluHatasi('gizli dosya/klasör yasak')
    if (RESERVED.test(part)) throw new NotYoluHatasi('ayrılmış ad')
    if (/[. ]$/.test(part)) throw new NotYoluHatasi('nokta/boşlukla biten ad yasak')
  }
  if (!p.toLowerCase().endsWith('.md')) throw new NotYoluHatasi('yalnız .md dosyaları')
  const rootAbs = path.resolve(root)
  const abs = path.resolve(rootAbs, ...parts)
  const relCheck = path.relative(rootAbs, abs)
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new NotYoluHatasi('kök dışı')
  assertNoLinks(rootAbs, parts)
  return abs
}

/** Kökten hedefe kadar her bileşen için symlink/junction kontrolü + realpath kök içinde mi. */
function assertNoLinks(rootAbs: string, parts: string[]): void {
  // Görev 20 A40(1): kök henüz yok (taze kurulum): altında link de olamaz; atomicWrite kökü oluşturur.
  // Kökün kendisi link ise (lstat) yine reddedilir.
  let kokSt: fs.Stats | undefined
  try {
    kokSt = fs.lstatSync(rootAbs)
  } catch {
    return
  }
  if (kokSt.isSymbolicLink() && !fs.existsSync(rootAbs)) throw new NotYoluHatasi('kök kırık bağlantı')
  const rootReal = fs.realpathSync.native(rootAbs)
  let cur = rootAbs
  for (const part of parts) {
    cur = path.join(cur, part)
    let st: fs.Stats
    try {
      st = fs.lstatSync(cur)
    } catch {
      return // yoksa (yeni dosya) daha derini de yok
    }
    if (st.isSymbolicLink()) throw new NotYoluHatasi('symlink/junction yasak')
    const real = fs.realpathSync.native(cur)
    const r = path.relative(rootReal, real)
    if (r.startsWith('..') || path.isAbsolute(r)) throw new NotYoluHatasi('gerçek yol kök dışında')
  }
}

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')

function atomicWrite(abs: string, content: string, exclusive: boolean): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  if (exclusive) {
    const fd = fs.openSync(abs, 'wx') // varsa EEXIST
    try {
      fs.writeFileSync(fd, content, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    return
  }
  atomicWriteFileSync(abs, content) // Görev 20 A40(2): rename kilit hatasında yeniden dener
}

export function notesRead(o: NotesOptions, rel: unknown) {
  const abs = resolveNotePath(o.root, rel)
  const st = fs.statSync(abs, { throwIfNoEntry: false })
  if (!st || !st.isFile()) throw new NotYoluHatasi('not bulunamadı')
  if (st.size > o.maxBytes) throw new NotYoluHatasi('not boyut sınırını aşıyor')
  const content = fs.readFileSync(abs, 'utf8')
  return { path: toRel(o.root, abs), sha256: sha(content), content }
}

export function notesEdit(o: NotesOptions, rel: unknown, oldText: unknown, newText: unknown) {
  if (typeof oldText !== 'string' || oldText === '') throw new NotYoluHatasi("'old' boş olamaz")
  if (typeof newText !== 'string') throw new NotYoluHatasi("'new' metin olmalı")
  const abs = resolveNotePath(o.root, rel)
  const st = fs.statSync(abs, { throwIfNoEntry: false })
  if (!st || !st.isFile()) throw new NotYoluHatasi('not bulunamadı; yeni not için notes_create')
  const content = fs.readFileSync(abs, 'utf8')
  const first = content.indexOf(oldText)
  if (first < 0) throw new NotYoluHatasi("'old' notta yok; önce notes_read ile güncel metni al")
  if (content.indexOf(oldText, first + 1) >= 0) throw new NotYoluHatasi("'old' birden çok kez geçiyor; daha uzun/benzersiz metin ver")
  const next = content.slice(0, first) + newText + content.slice(first + oldText.length)
  if (Buffer.byteLength(next, 'utf8') > o.maxBytes) throw new NotYoluHatasi('not boyut sınırını aşar')
  if (next === content) return { path: toRel(o.root, abs), status: 'unchanged', sha256: sha(content) }
  atomicWrite(abs, next, false)
  return { path: toRel(o.root, abs), status: 'written', sha256: sha(next) }
}

export function notesCreate(o: NotesOptions, rel: unknown, content: unknown) {
  if (typeof content !== 'string') throw new NotYoluHatasi("'content' metin olmalı")
  if (Buffer.byteLength(content, 'utf8') > o.maxBytes) throw new NotYoluHatasi('içerik boyut sınırını aşıyor')
  const abs = resolveNotePath(o.root, rel)
  if (fs.existsSync(abs)) throw new NotYoluHatasi('not zaten var; notes_edit kullan')
  // Ara klasörler için de link kontrolü resolveNotePath'te yapıldı; klasör derinliği sınırı:
  if (toRel(o.root, abs).split('/').length > 3) throw new NotYoluHatasi('en fazla 2 alt klasör')
  try {
    atomicWrite(abs, content, true)
  } catch (e: any) {
    if (e?.code === 'EEXIST') throw new NotYoluHatasi('not zaten var; notes_edit kullan')
    throw e
  }
  return { path: toRel(o.root, abs), status: 'created', sha256: sha(content) }
}

function toRel(root: string, abs: string): string {
  return path.relative(path.resolve(root), abs).split(path.sep).join('/')
}

function listMd(root: string, dir = root, depth = 0, out: string[] = []): string[] {
  if (depth > 3) return out
  let girdiler: fs.Dirent[]
  try {
    girdiler = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e: any) {
    if (depth === 0 && e?.code === 'ENOENT') return out // Görev 20 A40(1): not kökü henüz yok → boş
    throw e
  }
  for (const ent of girdiler) {
    if (ent.name.startsWith('.')) continue
    if (ent.isSymbolicLink()) continue
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) listMd(root, abs, depth + 1, out)
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(abs)
  }
  return out
}

const fold = (s: string) =>
  s
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ı/g, 'i')

/**
 * Basit yerel arama (kasanın geneline değil, yalnız bot klasörüne).
 * beyin.py context kasanın tamamını tarayabildiği ve proje kapsamı tanımlı olmadığı için
 * kişisel notları sızdırma riski var; bu yüzden kullanılmadı.
 */
export function notesContext(o: NotesOptions, query: unknown, budgetChars = 1500) {
  if (typeof query !== 'string' || !query.trim()) throw new NotYoluHatasi('sorgu boş')
  const terms = [...new Set(fold(query).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))].slice(0, 12)
  const rootAbs = path.resolve(o.root)
  const hits: { path: string; score: number; text: string }[] = []
  for (const abs of listMd(rootAbs)) {
    const st = fs.statSync(abs)
    if (st.size > o.maxBytes) continue
    const rel = toRel(rootAbs, abs)
    const blocks = fs.readFileSync(abs, 'utf8').split(/\n(?=#{1,6} )|\n\s*\n/)
    for (const b of blocks) {
      const f = fold(b)
      let score = 0
      for (const t of terms) if (f.includes(t)) score += 1
      if (fold(rel).includes(terms[0] ?? '\u0000')) score += 0.5
      if (score > 0) hits.push({ path: rel, score, text: b.trim() })
    }
  }
  hits.sort((a, b) => b.score - a.score)
  const results: { path: string; text: string }[] = []
  let used = 0
  for (const h of hits) {
    if (used >= budgetChars) break
    const text = h.text.length > 500 ? h.text.slice(0, 500) + '…' : h.text
    used += text.length
    results.push({ path: h.path, text })
  }
  return { query, results, files: listMd(rootAbs).map((a) => toRel(rootAbs, a)) }
}
