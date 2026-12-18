// Task 27 (Colab mode): the bot runs on the VM's local disk; its durable state is saved as one archive into a "state
// folder" (in Colab: a Google Drive folder) periodically and at shutdown, and restored from there at start.
//
// State folder:
//   <stateDir>/MANIFEST.json        written last (tmp + rename): the commit point of a save
//   <stateDir>/MANIFEST.json.bak    copy of the manifest, written after MANIFEST.json succeeded
//   <stateDir>/snapshots/snap-NNNNNN.tar.gz   gzip'd ustar; written as *.part, then renamed; never overwritten
// Archive: first entry `mcmate-snapshot.json` ({ version, seq, savedAt, sessionId, installRoot, timezone,
// files: [{ path, bytes, sha256 }] }), then the files (paths relative to the install root, '/' separators).
// Local marker: <root>/.runtime/colab-state.json ({ version, sessionId, lastSeq, lastSavedAt, restoredFrom }).
//   sessionId is the session that last SAVED from this install ('' right after a restore); restoredFrom names the
//   snapshot the local files came from ({ seq, file, sessionId, savedAt, at }).
//
// Rules:
// - SQLite files are not copied live: a read-only connection writes a consistent copy (VACUUM INTO, backup() as the
//   fallback); -wal / -shm / -journal never enter the archive.
// - A JSON file that does not parse (a half-written file) is never saved over a good copy: the version from the
//   previous valid snapshot is carried over (warning), or the file is left out (warning). The money ledgers are the
//   exception (next rule): an old copy of a ledger would silently lack the newest spending.
// - Görev 29 (Z01): the spend ledger (data/spend-ledger.json + .bak) is checked with the doctor's ledgerFault(), the
//   voice ledger (.runtime/voice-cost.json) with the voice bridge's defterKusuru(). A ledger that fails its check is
//   never archived as if it were good: a usable spend .bak is archived instead (the supervisor recovers from it) and a
//   hold file `<ledger>.hold` ({ v: 1, reason, since, detail }) goes into the archive; while that file exists the
//   ledger counts as untrusted (no paid turn / no cloud voice) until the owner checks the amount and deletes it.
//   Reasons written here: corrupt-at-save (primary fails its check), missing-at-save (primary gone, only the .bak is
//   left), restored-older-snapshot (restore had to fall back past corrupt newer generations). A local hold file is
//   archived like any state file. When a check cannot be loaded the ledgers are archived as they are, with a hold.
// - A read error on the spend ledger or the player session record fails the save (closed side): the previous
//   snapshots stay the latest instead of a snapshot that silently lacks money or session data.
// - Görev 29 (Z05): an archive whose unpacked size passes MAX_UNZIPPED (1 GiB, the restore limit) is not written
//   (code 'too-large'): a snapshot the restore would refuse never becomes the latest.
// - Görev 29 (Z04): with privacy.persistModelTranscripts === false in the config, the model transcripts
//   (.runtime/claude-config/projects) are not archived; neither when the config exists but cannot be read.
// - Görev 29 (Z02): the notes folders from the config (memory.notesDir / localNotesDir) are used only when they are a
//   relative path inside the install that does not leave it with '..', has no '~', ':', '$' or control character in a
//   name (F1: Windows short names and NTFS streams), and is not .runtime, a code/secret folder or an excluded folder,
//   also as the disk resolves its existing part (save and restore apply the same check).
// - The manifest records `budgeted` (a spend limit budgets.dailyUsd / monthlyUsd / voiceUsd was set in the config at
//   save time; left out when the config could not be read). A 'no-valid-snapshot' restore returns it.
// - Restore verifies the manifest checksum and every file checksum; a bad generation is skipped (not deleted) and
//   the previous one is tried; a bad manifest falls back to MANIFEST.json.bak, then to scanning snapshots/.
// - Restore only writes paths the save plan could have produced (an allowlist), each through tmp + rename. The
//   allowlist is built from the config INSIDE the verified archive (Görev 29 Z02; the local config is not restored
//   yet), from the local config only when the archive holds none. A local file that would be replaced with different
//   content is first moved to <root>/.runtime/colab-pre-restore-<time>/.
// - Every allowlisted file of the chosen archive is required. When one cannot be written the restore goes on with the
//   others and returns { restored: false, reason: 'incomplete', missing }; the marker keeps its old lastSeq and records
//   `incomplete: { seq, file, missing, at }`. The next restore (no force needed) uses the same archive and writes what
//   is missing; a save refuses to run meanwhile (code 'restore-incomplete'), so a half-restored install never becomes
//   the latest snapshot. Ways out (F1): a restore from a readable state folder without snapshots ('empty') and
//   discardIncomplete() (`colab run --no-restore`, a clean start on purpose) drop the record. A local non-folder on a
//   parent path inside a restored folder is moved aside like a replaced file. Hold files are written before the
//   ledgers; a ledger whose hold could not be written is not written either (it is listed as missing).
// - No function here calls process.exit, writes to the console or starts a child process. Warnings are strings that
//   start with a code: `<code>: <text>` (e.g. `foreignSession: ...`, `stateDirAhead: ...`, `ledgerHeld: ...`).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packTar, unpackTar, checkEntryPath } from './tar-lite.mjs'
import { knowledgeDirFor } from './knowledge.mjs'

const require = createRequire(import.meta.url)
const { layout: checkoutLayout } = require('../paths.cjs')

export const STATE_VERSION = 1
export const DEFAULT_KEEP = 3
export const DEFAULT_PERIOD_MS = 5 * 60 * 1000
export const MANIFEST_FILE = 'MANIFEST.json'
export const MANIFEST_BAK_FILE = 'MANIFEST.json.bak'
export const SNAPSHOT_DIR = 'snapshots'
export const META_ENTRY = 'mcmate-snapshot.json'
export const MARKER_REL = '.runtime/colab-state.json'
export const STAGE_REL = '.runtime/colab-stage'
export const PRE_RESTORE_PREFIX = 'colab-pre-restore-'

const SNAP_RE = /^snap-(\d{6,})\.tar\.gz$/
const PART_RE = /^snap-(\d{6,})\.tar\.gz\..+\.part$/
/** Largest unpacked archive (restore refuses more; save does not write more). */
export const MAX_UNZIPPED = 1024 * 1024 * 1024
/** Never archived, wherever they are. */
const EXCLUDED_NAME = /(?:\.lock|\.tmp|\.part|\.probe|-wal|-shm|-journal|\.env)$|\.corrupt-|^olay-anahtari$/i
const EXCLUDED_DIR = new Set(['logs', 'loglar', 'node_modules', 'dist', 'modeller', 'models', '.git'])
const EXCLUDED_DIR_UPPER = new Set([...EXCLUDED_DIR].map((s) => s.toUpperCase()))
const TRANSCRIPTS_REL = '.runtime/claude-config/projects'
const SESSION_REL = '.runtime/player-session.json'
export const SPEND_LEDGER_REL = 'data/spend-ledger.json'
export const VOICE_LEDGER_REL = '.runtime/voice-cost.json'
export const HOLD_SUFFIX = '.hold'
/** Hold reasons written by this module (the supervisor's own recovery writes 'recovered-from-backup'). */
export const HOLD_REASONS = Object.freeze({ corruptAtSave: 'corrupt-at-save', missingAtSave: 'missing-at-save', restoredOlder: 'restored-older-snapshot' })
/** The money ledgers: checked on save, never carried over from an older snapshot, guarded by a hold file. */
const LEDGERS = [
  { kind: 'spend', rel: SPEND_LEDGER_REL, bak: `${SPEND_LEDGER_REL}.bak`, hold: `${SPEND_LEDGER_REL}${HOLD_SUFFIX}` },
  { kind: 'voice', rel: VOICE_LEDGER_REL, bak: null, hold: `${VOICE_LEDGER_REL}${HOLD_SUFFIX}` },
]
const LEDGER_RELS = new Set(LEDGERS.flatMap((l) => [l.rel, l.bak, l.hold].filter(Boolean)))
/** Files whose loss changes money accounting or session resume: an I/O error on them fails the save. */
const CRITICAL = new Set([SPEND_LEDGER_REL, `${SPEND_LEDGER_REL}.bak`, SESSION_REL])
/**
 * First path segments a notes folder may not use (Z02): code, secrets and checkout folders. The allowlist of a
 * restore comes from the archived config, so a notes folder there must never open code paths for writing.
 */
const UNSAFE_NOTES_TOP = new Set([
  '.runtime', '.git', '.github', 'tools', 'packages', 'colab', 'locales', 'docs', 'oss', 'plugin', 'vendor', 'secrets', 'gizli', 'private', 'node_modules',
  // The package folders of the older (root-level) layout, as paths.cjs names them.
  ...(() => {
    const r = path.resolve('/')
    const L = checkoutLayout(r, () => true)
    return [L.MCP, L.BOT, L.SUP, L.SES].map((p) => path.relative(r, p).split(path.sep)[0])
  })(),
].map((s) => s.toUpperCase()))
/** Checkout root of this code (the ledger checks are loaded from here, not from the install being saved). */
const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export const snapshotName = (seq) => `snap-${String(seq).padStart(6, '0')}.tar.gz`
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const stripBom = (text) => String(text).replace(/^\uFEFF/, '')
const errText = (err) => (err && err.code ? `${err.code}: ${err.message}` : String(err?.message ?? err))
const isoOf = (now) => new Date(now()).toISOString()

/** rel ('a/b') of abs under root, or null when abs is not inside root. */
function relInside(root, abs) {
  const rel = path.relative(root, abs)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

/** 'sqlite' | 'json' | 'file' by name. */
export function kindOf(rel) {
  if (/\.(?:sqlite|db)$/i.test(rel)) return 'sqlite'
  if (/\.json(?:\.bak)?$/i.test(rel)) return 'json'
  return 'file'
}

/** True when a file name is never archived (locks, temp and partial files, SQLite side files, env files, event key). */
export function isExcludedName(name) {
  return EXCLUDED_NAME.test(name)
}

function isExcludedRel(rel) {
  const segs = rel.split('/')
  if (isExcludedName(segs[segs.length - 1])) return true
  return segs.slice(0, -1).some((s) => EXCLUDED_DIR.has(s))
}

// ---------------------------------------------------------------------------------------------------------------
// Plan: which files belong to a snapshot

/** Config files to consider: MCMATE_CONFIG (only that one, as config-store's resolveConfigPath), else both names. */
function configCandidates(root, env) {
  const explicit = String(env?.MCMATE_CONFIG ?? '').trim()
  if (explicit) return [path.resolve(root, explicit)]
  return [path.join(root, 'config.local.json'), path.join(root, 'config.json')]
}

/** The config the plan reads: the first candidate that exists on disk → { file, text } | { file, error } | null. */
function diskConfig(configs, exists) {
  const file = configs.find((c) => exists(c))
  if (!file) return null
  try {
    return { file, text: fs.readFileSync(file, 'utf8') }
  } catch (err) {
    return { file, error: errText(err) }
  }
}

/**
 * Why a configured notes folder is not used (Z02), or null when it is a safe folder inside the install: relative,
 * no '..' segment, no leading '~', not the root itself, not under .runtime, a code/secret folder or an excluded one.
 */
export function notesDirProblem(root, value) {
  const v = String(value ?? '').trim()
  if (!v) return 'empty'
  if (v.startsWith('~')) return 'starts with ~ (outside the install)'
  if (path.posix.isAbsolute(v) || path.win32.isAbsolute(v) || /^[A-Za-z]:/.test(v)) return 'absolute path (use a path relative to the install)'
  const parts = v.split(/[\\/]+/).filter(Boolean)
  if (parts.some((p) => p.replace(/[. ]+$/, '') === '' && p !== '.')) return 'uses .. (leaves the folder)'
  // F1: '~' (Windows 8.3 short names such as RUNTIM~1 name another folder), ':' / '$' (NTFS streams such as
  // tools::$INDEX_ALLOCATION) and control characters never appear in a plain folder name.
  if (parts.some((p) => /[~:$\x00-\x1f\x7f]/.test(p))) return 'uses ~, :, $ or a control character (short names and streams are not allowed)'
  const rel = relInside(path.resolve(root), path.resolve(root, v))
  if (rel === null) return 'not a folder inside the install'
  const why = blockedNotesRel(rel)
  if (why) return why
  // The part of the path that exists, as the disk resolves it (long names, links): checked the same way.
  const top = path.resolve(root)
  let p = path.resolve(root, v)
  while (p !== top && p !== path.dirname(p) && !fs.existsSync(p)) p = path.dirname(p)
  if (p === top) return null
  try {
    const real = relInside(fs.realpathSync.native(top), fs.realpathSync.native(p))
    return real === null ? 'resolves outside the install (a link)' : blockedNotesRel(real)
  } catch {
    return null
  }
}

/** Why a notes folder path ('a/b', inside the install) is a code, secret or excluded folder, or null. */
function blockedNotesRel(rel) {
  // Windows ignores the case and trailing dots/spaces of a name: compare the folder names the way the disk does.
  const segs = rel.split('/').map((s) => s.replace(/[. ]+$/, '').toUpperCase())
  if (UNSAFE_NOTES_TOP.has(segs[0])) return `${rel.split('/')[0]} is not a notes folder`
  if (segs.some((s) => EXCLUDED_DIR_UPPER.has(s))) return 'an excluded folder'
  return null
}

const limitSet = (v) => v !== undefined && v !== null && v !== ''

/**
 * The sources of a snapshot for a checkout: [{ rel, type: 'file'|'dir', only? }] plus notes on what was left out.
 * The same list is the restore allowlist. `cfgSource` ({ file, text } | { file, error } | null) replaces the config
 * read from disk (restore passes the config inside the archive). Also returns `budgeted` (true / false, undefined when
 * the config could not be read).
 */
function planSources(root, env, exists, cfgSource) {
  const L = checkoutLayout(root, exists)
  const sources = []
  const skipped = []
  const addFile = (abs, why) => {
    const rel = relInside(root, abs)
    if (rel === null) skipped.push({ rel: abs, reason: 'outside-root', why })
    else sources.push({ rel, type: 'file' })
  }
  const addDir = (abs, why, only) => {
    const rel = relInside(root, abs)
    if (rel === null) skipped.push({ rel: abs, reason: 'outside-root', why })
    else if (rel === '.runtime' || (rel.startsWith('.runtime/') && rel !== TRANSCRIPTS_REL && !rel.startsWith(`${TRANSCRIPTS_REL}/`))) skipped.push({ rel, reason: 'excluded', why })
    else sources.push({ rel, type: 'dir', ...(only ? { only } : {}) })
  }

  const configs = configCandidates(root, env)
  for (const c of configs) addFile(c, 'config')

  // Notes folder from the settings (memory.notesDir / memory.localNotesDir), when it is a safe folder inside the root.
  const src = cfgSource === undefined ? diskConfig(configs, exists) : cfgSource
  let cfg = null
  let budgeted = false
  if (src) {
    budgeted = undefined
    try {
      if (src.error) throw new Error(src.error)
      cfg = JSON.parse(stripBom(src.text))
      const b = cfg?.budgets
      budgeted = Boolean(b && typeof b === 'object' && ['dailyUsd', 'monthlyUsd', 'voiceUsd'].some((k) => limitSet(b[k])))
    } catch (err) {
      skipped.push({ rel: relInside(root, src.file) ?? src.file, reason: 'unreadable', why: `config (notes folder not resolved): ${err.message}` })
    }
    for (const key of ['notesDir', 'localNotesDir']) {
      const v = cfg?.memory?.[key]
      if (typeof v !== 'string' || !v.trim()) continue
      const problem = notesDirProblem(root, v)
      if (problem) skipped.push({ rel: v, reason: 'unsafe-path', why: `memory.${key}: ${problem}` })
      else addDir(path.resolve(root, v.trim()), `memory.${key}`)
    }
  }

  addFile(path.join(root, ...SPEND_LEDGER_REL.split('/')), 'ledger')
  addFile(path.join(root, ...`${SPEND_LEDGER_REL}.bak`.split('/')), 'ledger')
  addFile(path.join(root, ...`${SPEND_LEDGER_REL}${HOLD_SUFFIX}`.split('/')), 'ledger hold')
  addDir(path.join(root, 'data', 'notes'), 'notes')
  addFile(path.join(root, 'data', 'minecraft-name.txt'), 'name')
  addDir(path.join(root, 'data', 'ms-cache'), 'microsoft login cache')
  // Görev 28: the knowledge library (a few MB; without it every new VM re-downloads it, 1-3 min). Outside the root: skipped.
  addDir(knowledgeDirFor(root, env), 'knowledge library')

  // MCP memory folder(s): the folder of every AGENT_DB in the bot's profile file (relative values resolve against the
  // folder that holds bot/, as the supervisor does). Without a usable profile: <bot>/data, the MCP default.
  const dbDirs = new Set()
  const profFile = path.join(L.BOT, 'mcp-profiles.json')
  if (exists(profFile)) {
    try {
      const prof = JSON.parse(stripBom(fs.readFileSync(profFile, 'utf8')))
      for (const p of Object.values(prof?.profiller ?? {})) {
        const v = p && typeof p === 'object' ? p.AGENT_DB : undefined
        if (typeof v === 'string' && v.trim()) dbDirs.add(path.dirname(path.isAbsolute(v) ? path.resolve(v) : path.resolve(L.PAKET_KOK, v)))
      }
    } catch (err) {
      skipped.push({ rel: relInside(root, profFile) ?? profFile, reason: 'unreadable', why: `profiles (memory folder defaulted): ${errText(err)}` })
    }
  }
  if (!dbDirs.size) dbDirs.add(path.join(L.BOT, 'data'))
  for (const d of dbDirs) addDir(d, 'memory database')

  // Z04: transcripts are not kept when the owner switched their storage off.
  if (cfg?.privacy?.persistModelTranscripts === false) skipped.push({ rel: TRANSCRIPTS_REL, reason: 'excluded', why: 'privacy.persistModelTranscripts=false' })
  // F1: a config that exists but cannot be read may have switched them off: the closed side.
  else if (src && !cfg) skipped.push({ rel: TRANSCRIPTS_REL, reason: 'unknown-setting', why: 'the config cannot be read, so privacy.persistModelTranscripts is not known; transcripts left out' })
  else addDir(path.join(root, ...TRANSCRIPTS_REL.split('/')), 'transcripts', '.jsonl')
  addFile(path.join(root, ...SESSION_REL.split('/')), 'session record')
  addFile(path.join(root, ...VOICE_LEDGER_REL.split('/')), 'voice ledger')
  addFile(path.join(root, ...`${VOICE_LEDGER_REL}${HOLD_SUFFIX}`.split('/')), 'voice ledger hold')
  addFile(path.join(root, 'secrets', 'subscriptions.json'), 'subscription logins')
  return { layout: L.OSS ? 'oss' : 'private', sources, skipped, budgeted }
}

/** Order inside an archive: transcripts first, the session record last (restore writes in this order). */
function rank(rel) {
  if (rel.startsWith(`${TRANSCRIPTS_REL}/`)) return 0
  if (rel === SESSION_REL) return 2
  return 1
}
const byRestoreOrder = (a, b) => rank(a.rel) - rank(b.rel) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)

/**
 * statePlan({ root, env, exists }) → { layout: 'oss'|'private', items: [{ rel, abs, kind }], skipped: [{ rel, reason, why? }],
 *   budgeted: true|false|undefined }
 * Lists the files that exist now. `exists` is used for the layout and config detection; folders are walked on disk.
 */
export function statePlan({ root, env = process.env, exists = fs.existsSync } = {}) {
  if (typeof root !== 'string' || !root) throw new TypeError('statePlan: root is required')
  root = path.resolve(root)
  const { layout, sources, skipped, budgeted } = planSources(root, env, exists)
  const items = []
  const seen = new Set()
  const consider = (abs, rel, dirent) => {
    if (seen.has(rel)) return
    if (isExcludedRel(rel)) {
      skipped.push({ rel, reason: 'excluded' })
      return
    }
    if (dirent.isSymbolicLink()) {
      skipped.push({ rel, reason: 'symlink' })
      return
    }
    if (!dirent.isFile()) {
      skipped.push({ rel, reason: 'not-a-file' })
      return
    }
    seen.add(rel)
    items.push({ rel, abs, kind: kindOf(rel) })
  }
  const walk = (dirAbs, only) => {
    let list
    try {
      list = fs.readdirSync(dirAbs, { withFileTypes: true })
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') skipped.push({ rel: relInside(root, dirAbs) ?? dirAbs, reason: 'unreadable', why: errText(err) })
      return
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const d of list) {
      const abs = path.join(dirAbs, d.name)
      const rel = relInside(root, abs)
      if (rel === null) continue
      if (d.isDirectory()) {
        if (EXCLUDED_DIR.has(d.name)) skipped.push({ rel, reason: 'excluded' })
        else walk(abs, only)
      } else if (!only || d.name.endsWith(only) || d.isSymbolicLink()) {
        consider(abs, rel, d)
      }
    }
  }
  for (const s of sources) {
    const abs = path.join(root, ...s.rel.split('/'))
    if (s.type === 'dir') {
      walk(abs, s.only)
      continue
    }
    let st
    try {
      st = fs.lstatSync(abs)
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') skipped.push({ rel: s.rel, reason: 'unreadable', why: errText(err) })
      continue
    }
    consider(abs, s.rel, { isSymbolicLink: () => st.isSymbolicLink(), isFile: () => st.isFile() })
  }
  items.sort(byRestoreOrder)
  return { layout, items, skipped, budgeted }
}

/** Restore allowlist: true when `rel` is a path the save plan of this checkout could have produced. */
function allowedRel(rel, sources) {
  if (isExcludedRel(rel)) return false
  for (const s of sources) {
    if (s.type === 'file' && s.rel === rel) return true
    if (s.type === 'dir' && rel.startsWith(`${s.rel}/`) && (!s.only || rel.endsWith(s.only))) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------------
// File helpers

function writeAll(fd, data) {
  let off = 0
  while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off)
}

/** Writes `data` to `file` through a unique temp file in the same folder, fsync, then rename. Throws on failure. */
function writeFileAtomic(file, data, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    const fd = fs.openSync(tmp, 'wx', mode)
    try {
      writeAll(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
  } catch (err) {
    removeAfterFailure(tmp, err)
    throw err
  }
}

/** Removes a temp/part file after a failed write; a failed removal is attached to the original error, not hidden. */
function removeAfterFailure(file, err) {
  try {
    fs.rmSync(file, { force: true })
  } catch (rmErr) {
    err.message = `${err.message} (also could not remove ${path.basename(file)}: ${errText(rmErr)})`
  }
}

const writeJsonAtomic = (file, obj) => writeFileAtomic(file, Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8'))

/** { value } | { missing: true } | { error } for a JSON file. */
function readJson(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { missing: true }
    return { error: errText(err) }
  }
  try {
    return { value: JSON.parse(stripBom(text)) }
  } catch (err) {
    return { error: `invalid JSON: ${err.message}` }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// State folder reading

function validManifest(m) {
  if (!m || typeof m !== 'object' || m.version !== STATE_VERSION) return false
  if (!Number.isInteger(m.latest) || m.latest < 1 || !Array.isArray(m.snapshots) || !m.snapshots.length) return false
  return m.snapshots.every((s) => s && Number.isInteger(s.seq) && s.seq >= 1 && s.file === snapshotName(s.seq) && /^[0-9a-f]{64}$/.test(s.sha256) && Number.isInteger(s.bytes) && s.bytes >= 0)
}

/**
 * Reads the state folder: { exists, manifest, source: 'manifest'|'bak'|'scan'|null, latest, files: [{ seq, file }],
 * parts: [{ seq, file }], warnings }.
 */
function loadState(stateDir) {
  const res = { exists: false, manifest: null, source: null, latest: 0, files: [], parts: [], warnings: [] }
  try {
    if (!fs.statSync(stateDir).isDirectory()) {
      res.warnings.push(`stateDirNotFolder: ${stateDir} is not a folder`)
      return res
    }
  } catch (err) {
    if (err.code !== 'ENOENT') res.warnings.push(`stateDirUnreadable: ${errText(err)}`)
    return res
  }
  res.exists = true
  for (const [name, source] of [[MANIFEST_FILE, 'manifest'], [MANIFEST_BAK_FILE, 'bak']]) {
    const r = readJson(path.join(stateDir, name))
    if (r.missing) continue
    if (r.error || !validManifest(r.value)) {
      res.warnings.push(`manifestCorrupt: ${name} is not usable (${r.error ?? 'unexpected shape'})`)
      continue
    }
    res.manifest = r.value
    res.source = source
    if (source === 'bak') res.warnings.push(`manifestFromBak: using ${MANIFEST_BAK_FILE}`)
    break
  }
  const snapDir = path.join(stateDir, SNAPSHOT_DIR)
  let names = []
  try {
    names = fs.readdirSync(snapDir)
  } catch (err) {
    if (err.code !== 'ENOENT') res.warnings.push(`snapshotsUnreadable: ${errText(err)}`)
  }
  for (const n of names) {
    let m = SNAP_RE.exec(n)
    if (m) res.files.push({ seq: Number(m[1]), file: n })
    else if ((m = PART_RE.exec(n))) res.parts.push({ seq: Number(m[1]), file: n })
  }
  res.files.sort((a, b) => b.seq - a.seq)
  if (res.manifest) res.latest = res.manifest.latest
  else if (res.files.length) {
    res.source = 'scan'
    res.latest = res.files[0].seq
    res.warnings.push(`manifestMissing: no usable manifest; scanning ${SNAPSHOT_DIR}/`)
  }
  return res
}

/** Candidates newest first: manifest entries (seq <= latest), then other archives on disk with seq <= latest. */
function candidates(state) {
  const out = []
  const seen = new Set()
  for (const s of [...(state.manifest?.snapshots ?? [])].sort((a, b) => b.seq - a.seq)) {
    if (s.seq > state.latest || seen.has(s.seq)) continue
    seen.add(s.seq)
    out.push({ seq: s.seq, file: s.file, sha256: s.sha256, bytes: s.bytes, savedAt: s.savedAt, sessionId: s.sessionId })
  }
  for (const f of state.files) {
    if (f.seq > state.latest || seen.has(f.seq)) continue
    seen.add(f.seq)
    out.push({ seq: f.seq, file: f.file })
  }
  return out.sort((a, b) => b.seq - a.seq)
}

/** Reads and fully verifies one archive: { ok: true, meta, entries, sha256, bytes } | { ok: false, error }. */
function readVerified(stateDir, cand) {
  let buf
  try {
    buf = fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, cand.file))
  } catch (err) {
    return { ok: false, error: `unreadable: ${errText(err)}` }
  }
  const digest = sha256(buf)
  if (cand.sha256 && digest !== cand.sha256) return { ok: false, error: 'archive checksum does not match the manifest' }
  if (Number.isInteger(cand.bytes) && buf.length !== cand.bytes) return { ok: false, error: 'archive size does not match the manifest' }
  let entries
  try {
    entries = unpackTar(zlib.gunzipSync(buf, { maxOutputLength: MAX_UNZIPPED }))
  } catch (err) {
    return { ok: false, error: `unreadable archive: ${err.message}` }
  }
  if (!entries.length || entries[0].path !== META_ENTRY) return { ok: false, error: `first entry is not ${META_ENTRY}` }
  let meta
  try {
    meta = JSON.parse(entries[0].data.toString('utf8'))
  } catch (err) {
    return { ok: false, error: `${META_ENTRY}: ${err.message}` }
  }
  if (!meta || meta.version !== STATE_VERSION || meta.seq !== cand.seq || !Array.isArray(meta.files)) return { ok: false, error: `${META_ENTRY}: unexpected content` }
  const files = entries.slice(1)
  if (files.length !== meta.files.length) return { ok: false, error: 'file count does not match the snapshot list' }
  for (let i = 0; i < files.length; i++) {
    const want = meta.files[i]
    const got = files[i]
    if (!want || want.path !== got.path) return { ok: false, error: `entry ${i + 1} is not ${JSON.stringify(want?.path)}` }
    if (want.bytes !== got.data.length || want.sha256 !== sha256(got.data)) return { ok: false, error: `checksum mismatch: ${got.path}` }
  }
  return { ok: true, meta, entries: files, sha256: digest, bytes: buf.length }
}

/** Local marker: { marker } | { missing: true } | { error }. */
function readMarker(root) {
  const r = readJson(path.join(root, ...MARKER_REL.split('/')))
  if (r.missing) return { missing: true }
  if (r.error) return { error: r.error }
  const m = r.value
  if (!m || typeof m !== 'object' || !Number.isInteger(m.lastSeq) || m.lastSeq < 0) return { error: 'unexpected shape' }
  return { marker: m }
}

/** Newest readable manifest's `budgeted` (MANIFEST.json or .bak, the higher `latest`), or undefined. */
function manifestBudgeted(stateDir) {
  let best = null
  for (const name of [MANIFEST_FILE, MANIFEST_BAK_FILE]) {
    const r = readJson(path.join(stateDir, name))
    const m = r.value
    if (!m || typeof m !== 'object' || typeof m.budgeted !== 'boolean') continue
    const latest = Number.isInteger(m.latest) ? m.latest : 0
    if (!best || latest > best.latest) best = { latest, budgeted: m.budgeted }
  }
  return best ? best.budgeted : undefined
}

// ---------------------------------------------------------------------------------------------------------------
// Ledger checks (Z01)

let ledgerChecksPromise = null
/**
 * The ledger checks of this checkout: { spend(file) → null|reason, voice(json) → null|reason, spendError?, voiceError? }.
 * spend = tools/mcmate/doctor.mjs ledgerFault, voice = <voice package>/src/voice-providers/cost.js defterKusuru (both
 * layouts). A check that cannot be loaded is missing and its error is set: the caller then treats the ledger as
 * untrusted.
 */
export function loadLedgerChecks() {
  ledgerChecksPromise ??= (async () => {
    const out = {}
    try {
      const m = await import('./doctor.mjs')
      if (typeof m.ledgerFault !== 'function') throw new Error('doctor.mjs has no ledgerFault')
      out.spend = m.ledgerFault
    } catch (err) {
      out.spendError = errText(err)
    }
    try {
      const file = path.join(checkoutLayout(CODE_ROOT).SES, 'src', 'voice-providers', 'cost.js')
      const m = await import(pathToFileURL(file).href)
      if (typeof m.defterKusuru !== 'function') throw new Error('cost.js has no defterKusuru')
      out.voice = m.defterKusuru
    } catch (err) {
      out.voiceError = errText(err)
    }
    return out
  })()
  return ledgerChecksPromise
}

/** Body of a hold file (shared contract with the supervisor, the voice bridge and the doctor). */
function holdBody(reason, since, detail) {
  return Buffer.from(`${JSON.stringify({ v: 1, reason, since, detail: String(detail).replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200) })}\n`, 'utf8')
}

// ---------------------------------------------------------------------------------------------------------------
// SQLite

/** Consistent copy of a (possibly live, WAL-mode) SQLite file at `dest`. Returns 'vacuum' | 'backup'. Throws. */
async function snapshotSqlite(src, dest) {
  const sqlite = await import('node:sqlite')
  fs.rmSync(dest, { force: true })
  const db = new sqlite.DatabaseSync(src, { readOnly: true, timeout: 5000 })
  let method = 'vacuum'
  try {
    try {
      db.prepare('VACUUM INTO ?').run(dest)
    } catch (err) {
      if (typeof sqlite.backup !== 'function') throw err
      fs.rmSync(dest, { force: true })
      method = 'backup'
      try {
        await sqlite.backup(db, dest)
      } catch (err2) {
        err2.message = `${err2.message} (after VACUUM INTO failed: ${err.message})`
        throw err2
      }
    }
  } finally {
    db.close()
  }
  const check = new sqlite.DatabaseSync(dest, { readOnly: true })
  try {
    const row = check.prepare('PRAGMA quick_check').get()
    const verdict = row ? Object.values(row)[0] : undefined
    if (verdict !== 'ok') throw new Error(`copy failed quick_check: ${verdict}`)
  } finally {
    check.close()
  }
  return method
}

// ---------------------------------------------------------------------------------------------------------------
// Save

function fail(code, error, warnings) {
  return { ok: false, code, error, warnings }
}

/**
 * saveSnapshot(opts) → { ok: true, seq, file, bytes, files, sha256, warnings } | { ok: false, error, code, warnings }
 * opts: { root, stateDir, env, now, sessionId, reason, keep, timezone, log, periodMs, maxUnzippedBytes, ledgerChecks }
 * periodMs (default 5 min) only sizes the foreignSession window (2 periods). maxUnzippedBytes (default MAX_UNZIPPED)
 * and ledgerChecks (default loadLedgerChecks()) are for tests.
 */
export async function saveSnapshot({ root, stateDir, env = process.env, now = Date.now, sessionId = '', reason = 'periodic', keep = DEFAULT_KEEP, timezone, log = () => {}, periodMs = DEFAULT_PERIOD_MS, maxUnzippedBytes = MAX_UNZIPPED, ledgerChecks } = {}) {
  const warnings = []
  if (typeof root !== 'string' || !root) return fail('bad-args', 'root is required', warnings)
  if (typeof stateDir !== 'string' || !stateDir) return fail('bad-args', 'stateDir is required', warnings)
  if (!Number.isInteger(keep) || keep < 1 || keep > 100) return fail('bad-args', `keep must be an integer 1..100 (got ${keep})`, warnings)
  root = path.resolve(root)
  stateDir = path.resolve(stateDir)
  const tz = typeof timezone === 'string' ? timezone : String(env?.MCMATE_TIMEZONE ?? '')
  const snapDir = path.join(stateDir, SNAPSHOT_DIR)
  try {
    fs.mkdirSync(snapDir, { recursive: true })
  } catch (err) {
    return fail('state-dir', `cannot create ${snapDir}: ${errText(err)}`, warnings)
  }

  const state = loadState(stateDir)
  warnings.push(...state.warnings)
  const mk = readMarker(root)
  if (mk.error) warnings.push(`markerUnreadable: ${MARKER_REL}: ${mk.error}`)
  const marker = mk.marker ?? null
  // Z02: a half-finished restore is completed first; saving now would make the partial install the latest snapshot.
  if (marker?.incomplete) {
    const inc = marker.incomplete
    return fail('restore-incomplete', `the restore of snapshot ${inc.seq} is not complete (${Array.isArray(inc.missing) ? inc.missing.length : '?'} files missing): run the restore again first (or delete ${MARKER_REL} to discard it)`, warnings)
  }

  // Single writer: warn when the newest snapshot is another session's and recent (the save still happens).
  const last = state.manifest?.snapshots?.find((s) => s.seq === state.latest)
  if (last && last.sessionId && last.sessionId !== sessionId && last.sessionId !== marker?.sessionId) {
    const age = now() - Date.parse(last.savedAt)
    if (Number.isFinite(age) && age < 2 * periodMs) {
      warnings.push(`foreignSession: snapshot ${last.seq} was saved by another session ${Math.max(0, Math.round(age / 1000))} s ago; this save becomes the latest (last writer wins)`)
    }
  }

  const seq = Math.max(state.latest, state.files[0]?.seq ?? 0) + 1
  const file = snapshotName(seq)
  const savedAt = isoOf(now)

  let plan
  try {
    plan = statePlan({ root, env })
  } catch (err) {
    return fail('plan-failed', errText(err), warnings)
  }
  for (const s of plan.skipped) if (s.reason !== 'excluded') warnings.push(`notSaved: ${s.rel} (${s.reason}${s.why ? `, ${s.why}` : ''})`)

  // The previous valid snapshot, read only when a file has to be carried over.
  let prev
  const previousVersion = (rel) => {
    if (prev === undefined) {
      prev = null
      for (const c of candidates(state)) {
        const r = readVerified(stateDir, c)
        if (r.ok) {
          prev = { seq: c.seq, map: new Map(r.entries.map((e) => [e.path, e])) }
          break
        }
        warnings.push(`snapshotCorrupt: ${c.file} skipped while looking for a previous version (${r.error})`)
      }
    }
    const e = prev?.map.get(rel)
    return e ? { data: e.data, mode: e.mode, mtimeMs: e.mtimeMs, seq: prev.seq } : null
  }
  const carryOver = (rel, why) => {
    const p = previousVersion(rel)
    if (p) {
      warnings.push(`carriedOver: ${rel} (${why}); kept the copy from snapshot ${p.seq}`)
      return p
    }
    warnings.push(`notSaved: ${rel} (${why}); no previous copy to keep`)
    return null
  }

  const stageDir = path.join(root, ...STAGE_REL.split('/'))
  try {
    fs.rmSync(stageDir, { recursive: true, force: true })
    fs.mkdirSync(stageDir, { recursive: true })
  } catch (err) {
    return fail('stage-failed', `cannot prepare ${STAGE_REL}: ${errText(err)}`, warnings)
  }

  const entries = []
  let sqliteIndex = 0
  const byRel = new Map(plan.items.map((i) => [i.rel, i]))
  try {
    for (const item of plan.items) {
      if (LEDGER_RELS.has(item.rel)) continue // below, with their checks
      let data
      let st
      if (item.kind === 'sqlite') {
        const dest = path.join(stageDir, `db-${++sqliteIndex}.sqlite`)
        try {
          st = fs.statSync(item.abs)
          const method = await snapshotSqlite(item.abs, dest)
          if (method !== 'vacuum') warnings.push(`sqliteBackupFallback: ${item.rel} copied with backup()`)
          data = fs.readFileSync(dest)
        } catch (err) {
          if (err.code === 'ENOENT' && !fs.existsSync(item.abs)) {
            warnings.push(`vanished: ${item.rel} disappeared before it was read`)
            continue
          }
          const p = carryOver(item.rel, `consistent copy failed: ${errText(err)}`)
          if (p) entries.push({ path: item.rel, data: p.data, mode: p.mode, mtimeMs: p.mtimeMs })
          continue
        }
      } else {
        try {
          data = fs.readFileSync(item.abs)
          st = fs.statSync(item.abs)
        } catch (err) {
          if (err.code === 'ENOENT') {
            warnings.push(`vanished: ${item.rel} disappeared before it was read`)
            continue
          }
          if (CRITICAL.has(item.rel)) return fail('read-failed', `cannot read ${item.rel}: ${errText(err)}`, warnings)
          const p = carryOver(item.rel, `unreadable: ${errText(err)}`)
          if (p) entries.push({ path: item.rel, data: p.data, mode: p.mode, mtimeMs: p.mtimeMs })
          continue
        }
        if (item.kind === 'json') {
          let parseError = null
          try {
            JSON.parse(stripBom(data.toString('utf8')))
          } catch (err) {
            parseError = err.message
          }
          if (parseError !== null) {
            const p = carryOver(item.rel, `invalid JSON: ${parseError}`)
            if (p) entries.push({ path: item.rel, data: p.data, mode: p.mode, mtimeMs: p.mtimeMs })
            continue
          }
        }
      }
      entries.push({ path: item.rel, data, mode: st.mode & 0o777, mtimeMs: st.mtimeMs })
    }

    // Z01: the money ledgers. Never carried over from an older snapshot (it would lack the newest spending).
    const checks = ledgerChecks ?? (await loadLedgerChecks())
    let checkIndex = 0
    const readLedgerFile = (rel) => {
      const item = byRel.get(rel)
      if (!item) return { missing: true }
      try {
        const data = fs.readFileSync(item.abs)
        const st = fs.statSync(item.abs)
        return { data, mode: st.mode & 0o777, mtimeMs: st.mtimeMs }
      } catch (err) {
        if (err.code === 'ENOENT') {
          warnings.push(`vanished: ${rel} disappeared before it was read`)
          return { missing: true }
        }
        return { error: errText(err) }
      }
    }
    /** 'ok' | 'bad' (reason) | 'unchecked' (the check could not be loaded) for the bytes about to be archived. */
    const judge = (kind, data) => {
      if (kind === 'spend') {
        if (typeof checks?.spend !== 'function') return { state: 'unchecked', reason: `ledger check unavailable: ${checks?.spendError ?? 'not loaded'}` }
        // The check reads a file: give it a copy of exactly these bytes (the live file may change meanwhile).
        const f = path.join(stageDir, `ledger-check-${++checkIndex}.json`)
        fs.writeFileSync(f, data)
        const why = checks.spend(f)
        return why ? { state: 'bad', reason: String(why) } : { state: 'ok' }
      }
      if (typeof checks?.voice !== 'function') return { state: 'unchecked', reason: `ledger check unavailable: ${checks?.voiceError ?? 'not loaded'}` }
      let j
      try {
        j = JSON.parse(stripBom(data.toString('utf8')))
      } catch {
        return { state: 'bad', reason: 'not valid JSON' }
      }
      const why = checks.voice(j)
      return why ? { state: 'bad', reason: String(why) } : { state: 'ok' }
    }
    const look = (L, rel) => {
      if (!rel) return { state: 'missing' }
      const f = readLedgerFile(rel)
      if (f.missing) return { state: 'missing' }
      if (f.error) {
        if (CRITICAL.has(rel)) return { fatal: `cannot read ${rel}: ${f.error}` }
        return { state: 'bad', reason: `cannot be read (${f.error})` }
      }
      let verdict
      try {
        verdict = judge(L.kind, f.data)
      } catch (err) {
        verdict = { state: 'unchecked', reason: `ledger check failed: ${errText(err)}` }
      }
      return { ...f, ...verdict }
    }
    const since = isoOf(now)
    for (const L of LEDGERS) {
      const P = look(L, L.rel)
      if (P.fatal) return fail('read-failed', P.fatal, warnings)
      const B = look(L, L.bak)
      if (B.fatal) return fail('read-failed', B.fatal, warnings)
      const keep = []
      let hold = null
      if (P.state === 'unchecked' || B.state === 'unchecked') {
        // Closed side without a check: the files go in as they are (the amount is not lost) and a hold keeps paid calls off.
        for (const [rel, f] of [[L.rel, P], [L.bak, B]]) if (f.data) keep.push([rel, f])
        hold = { reason: HOLD_REASONS.corruptAtSave, detail: (P.state === 'unchecked' ? P : B).reason }
      } else if (P.state === 'ok') {
        keep.push([L.rel, P])
        if (B.state === 'ok') keep.push([L.bak, B])
        else if (B.state === 'bad') warnings.push(`notSaved: ${L.bak} (fails the ledger check: ${B.reason}); the current ledger is saved`)
      } else if (P.state === 'bad') {
        if (B.state === 'ok') keep.push([L.bak, B])
        hold = { reason: HOLD_REASONS.corruptAtSave, detail: `${L.rel} ${P.reason}${B.state === 'ok' ? '; the .bak copy was saved instead' : L.bak ? '; no usable .bak copy' : ''}` }
      } else if (B.state === 'ok') {
        keep.push([L.bak, B])
        hold = { reason: HOLD_REASONS.missingAtSave, detail: `${L.rel} was missing; only the .bak copy was saved` }
      } else if (B.state === 'bad') {
        hold = { reason: HOLD_REASONS.missingAtSave, detail: `${L.rel} was missing and its .bak copy ${B.reason}` }
      }
      for (const [rel, f] of keep) entries.push({ path: rel, data: f.data, mode: f.mode, mtimeMs: f.mtimeMs })
      const H = readLedgerFile(L.hold)
      if (H.data) {
        entries.push({ path: L.hold, data: H.data, mode: H.mode, mtimeMs: H.mtimeMs })
        warnings.push(`ledgerHeld: ${L.rel} (${hold ? `${hold.reason}: ${hold.detail}; ` : ''}the local ${L.hold} is kept); paid use stays off until the owner checks the amount and deletes ${L.hold}`)
      } else if (hold || H.error) {
        const h = hold ?? { reason: HOLD_REASONS.corruptAtSave, detail: `the local hold file could not be read (${H.error})` }
        entries.push({ path: L.hold, data: holdBody(h.reason, since, h.detail), mode: 0o644, mtimeMs: now() })
        warnings.push(`ledgerHeld: ${L.rel} (${h.reason}: ${h.detail}); paid use stays off until the owner checks the amount and deletes ${L.hold}`)
      }
    }
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true })
    } catch (err) {
      warnings.push(`stageCleanup: ${errText(err)}`)
    }
  }
  entries.sort((a, b) => byRestoreOrder({ rel: a.path }, { rel: b.path }))

  const meta = {
    version: STATE_VERSION,
    seq,
    savedAt,
    sessionId,
    installRoot: root,
    timezone: tz,
    files: entries.map((e) => ({ path: e.path, bytes: e.data.length, sha256: sha256(e.data) })),
  }
  let gz
  try {
    const tar = packTar([{ path: META_ENTRY, data: Buffer.from(JSON.stringify(meta, null, 1), 'utf8'), mode: 0o644, mtimeMs: now() }, ...entries])
    // Z05: the restore refuses an archive that unpacks to more than MAX_UNZIPPED; such a snapshot is never written.
    if (tar.length > maxUnzippedBytes) {
      const big = [...entries].sort((a, b) => b.data.length - a.data.length).slice(0, 3).map((e) => `${e.path} ${e.data.length} bytes`)
      return fail('too-large', `the snapshot would unpack to ${tar.length} bytes, more than the ${maxUnzippedBytes} a restore accepts (largest: ${big.join(', ')}); the previous snapshots stay the latest`, warnings)
    }
    gz = zlib.gzipSync(tar)
  } catch (err) {
    return fail('pack-failed', errText(err), warnings)
  }
  const digest = sha256(gz)

  // Archive: unique *.part, fsync, read back and compare, then rename to the final name (never over an existing one).
  const final = path.join(snapDir, file)
  const part = `${final}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`
  try {
    if (fs.existsSync(final)) throw Object.assign(new Error(`${file} already exists`), { code: 'EEXIST' })
    const fd = fs.openSync(part, 'wx', 0o600)
    try {
      writeAll(fd, gz)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (sha256(fs.readFileSync(part)) !== digest) throw new Error('archive read back with a different checksum')
    if (fs.existsSync(final)) throw Object.assign(new Error(`${file} already exists`), { code: 'EEXIST' })
    fs.renameSync(part, final)
  } catch (err) {
    removeAfterFailure(part, err)
    return fail('write-failed', `cannot write ${SNAPSHOT_DIR}/${file}: ${errText(err)}`, warnings)
  }

  // Manifest: new entry first, then the previous entries still on disk, `keep` in total.
  const entry = { seq, file, sha256: digest, bytes: gz.length, files: entries.length, savedAt, sessionId, reason }
  const older = []
  const onDisk = new Set(state.files.map((f) => f.file))
  if (state.manifest) {
    for (const s of state.manifest.snapshots) if (s.seq < seq && onDisk.has(s.file)) older.push(s)
  } else {
    // No usable manifest: describe the newest archives on disk (checksum of the file as it is; restore still
    // verifies the content).
    for (const f of state.files) {
      if (older.length >= keep - 1) break
      try {
        const buf = fs.readFileSync(path.join(snapDir, f.file))
        older.push({ seq: f.seq, file: f.file, sha256: sha256(buf), bytes: buf.length, files: null, savedAt: null, sessionId: null, reason: 'recovered' })
      } catch (err) {
        warnings.push(`snapshotUnreadable: ${f.file} left out of the manifest (${errText(err)})`)
      }
    }
  }
  older.sort((a, b) => b.seq - a.seq)
  const kept = [entry, ...older].slice(0, keep)
  const manifest = { version: STATE_VERSION, latest: seq, sessionId, savedAt, timezone: tz, installRoot: root, ...(typeof plan.budgeted === 'boolean' ? { budgeted: plan.budgeted } : {}), snapshots: kept }
  const manifestText = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  try {
    writeFileAtomic(path.join(stateDir, MANIFEST_FILE), manifestText)
  } catch (err) {
    return fail('manifest-failed', `cannot write ${MANIFEST_FILE}: ${errText(err)} (${file} stays uncommitted)`, warnings)
  }
  try {
    writeFileAtomic(path.join(stateDir, MANIFEST_BAK_FILE), manifestText)
  } catch (err) {
    warnings.push(`manifestBakFailed: ${errText(err)}`)
  }

  // Old generations go only after the manifest no longer names them; leftover parts of lower numbers are stale.
  const oldest = kept[kept.length - 1].seq
  for (const f of state.files) {
    if (f.seq >= oldest) continue
    try {
      fs.rmSync(path.join(snapDir, f.file), { force: true })
    } catch (err) {
      warnings.push(`pruneFailed: ${f.file}: ${errText(err)}`)
    }
  }
  // state.parts was listed before this save wrote its own part (already renamed), so every part up to `seq` is stale.
  for (const p of state.parts) {
    if (p.seq > seq) continue
    try {
      fs.rmSync(path.join(snapDir, p.file), { force: true })
    } catch (err) {
      warnings.push(`pruneFailed: ${p.file}: ${errText(err)}`)
    }
  }

  try {
    writeJsonAtomic(path.join(root, ...MARKER_REL.split('/')), { version: STATE_VERSION, sessionId, lastSeq: seq, lastSavedAt: savedAt, restoredFrom: marker?.restoredFrom ?? null })
  } catch (err) {
    warnings.push(`markerWriteFailed: ${MARKER_REL}: ${errText(err)}`)
  }
  log(`snapshot ${seq} saved: ${entries.length} files, ${gz.length} bytes (${reason})`)
  return { ok: true, seq, file, bytes: gz.length, files: entries.length, sha256: digest, warnings }
}

// ---------------------------------------------------------------------------------------------------------------
// Restore

/** Moves `abs` (if present) to the same relative place under preDir() (made on first use). True when something moved. */
function moveAside(root, abs, preDirOf) {
  if (!fs.existsSync(abs)) return false
  const preDir = preDirOf()
  const rel = relInside(root, abs)
  if (rel === null) throw new Error(`refusing to move a path outside the install root: ${abs}`)
  const dest = path.join(preDir, ...rel.split('/'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.renameSync(abs, dest)
  return true
}

/**
 * F1: a local non-folder on a parent path of `rel` strictly inside a restored folder (data/notes/b is a file, the
 * archive has data/notes/b/c.md) is moved aside like a replaced file; otherwise every restore would end 'incomplete'.
 * Paths outside the folders the restore writes into are left alone.
 */
function moveAsideFileParent(root, rel, sources, preDirOf) {
  const segs = rel.split('/')
  for (let i = 1; i < segs.length; i++) {
    const parent = segs.slice(0, i).join('/')
    if (!sources.some((s) => s.type === 'dir' && parent.startsWith(`${s.rel}/`))) continue
    let st
    try {
      st = fs.statSync(path.join(root, ...segs.slice(0, i)))
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return
      throw err
    }
    if (!st.isDirectory()) {
      moveAside(root, path.join(root, ...segs.slice(0, i)), preDirOf)
      return
    }
  }
}

/**
 * discardIncomplete({ root }) → { cleared: false } | { cleared: true, seq, missing } | { cleared: false, error }
 * F1: drops the `incomplete` record of the local marker (everything else stays): the owner chose to go on without the
 * missing files (`colab run --no-restore`), or no snapshot is left to complete them from. Saves are allowed again.
 */
export function discardIncomplete({ root } = {}) {
  if (typeof root !== 'string' || !root) return { cleared: false, error: 'root is required' }
  root = path.resolve(root)
  const mk = readMarker(root)
  if (!mk.marker?.incomplete) return { cleared: false }
  const { incomplete, ...rest } = mk.marker
  try {
    writeJsonAtomic(path.join(root, ...MARKER_REL.split('/')), rest)
  } catch (err) {
    return { cleared: false, error: errText(err) }
  }
  return { cleared: true, seq: incomplete.seq, missing: Array.isArray(incomplete.missing) ? incomplete.missing : [] }
}

/**
 * restoreSnapshot(opts) → { restored, reason: 'ok'|'empty'|'local-newer'|'no-valid-snapshot'|'incomplete'|'failed',
 *   seq?, file?, files?, missing?: [rel], budgeted?, skippedCorrupt: [{ seq, file, error }], timezone?, sessionId?,
 *   preRestoreDir?, error?, warnings }
 * opts: { root, stateDir, env, now, force, log }
 * 'incomplete': allowlisted files of snapshot `seq` could not be written (`missing`); the marker did not move and the
 * next call (no force needed) completes them from the same snapshot. 'no-valid-snapshot' carries `budgeted` from the
 * newest readable manifest when that manifest has it.
 */
export async function restoreSnapshot({ root, stateDir, env = process.env, now = Date.now, force = false, log = () => {} } = {}) {
  const warnings = []
  const skippedCorrupt = []
  if (typeof root !== 'string' || !root || typeof stateDir !== 'string' || !stateDir) {
    return { restored: false, reason: 'failed', error: 'root and stateDir are required', skippedCorrupt, warnings }
  }
  root = path.resolve(root)
  stateDir = path.resolve(stateDir)
  const state = loadState(stateDir)
  warnings.push(...state.warnings)
  if (!state.latest) {
    log('state folder has no snapshot: clean start')
    // F1: no snapshot is left to complete a pending incomplete restore from: drop it (only when the folder was read).
    if (state.exists && !state.warnings.some((w) => w.startsWith('snapshotsUnreadable:'))) {
      const d = discardIncomplete({ root })
      if (d.cleared) warnings.push(`incompleteCleared: the state folder has no snapshot left to complete the restore of snapshot ${d.seq} from; ${d.missing.length} files stay missing`)
      else if (d.error) warnings.push(`markerWriteFailed: ${MARKER_REL}: ${d.error}`)
    }
    return { restored: false, reason: 'empty', skippedCorrupt, warnings }
  }

  const mk = readMarker(root)
  // Z02: an earlier restore stopped with files missing: complete it from the same snapshot (no force needed).
  const pending = mk.marker?.incomplete && Number.isInteger(mk.marker.incomplete.seq) ? mk.marker.incomplete : null
  if (pending) {
    warnings.push(`resumingIncomplete: completing the restore of snapshot ${pending.seq} (${Array.isArray(pending.missing) ? pending.missing.length : '?'} files were missing)`)
  } else if (mk.error || mk.marker) {
    if (mk.marker && mk.marker.lastSeq >= state.latest) {
      return { restored: false, reason: 'local-newer', seq: mk.marker.lastSeq, skippedCorrupt, warnings }
    }
    if (mk.error) warnings.push(`markerUnreadable: ${MARKER_REL}: ${mk.error}`)
    else warnings.push(`stateDirAhead: the state folder has snapshot ${state.latest}, the local files come from ${mk.marker.lastSeq}`)
    if (!force) return { restored: false, reason: 'local-newer', seq: mk.marker?.lastSeq, skippedCorrupt, warnings }
  }

  let chosen = null
  let cand = null
  const order = candidates(state)
  if (pending) {
    const i = order.findIndex((c) => c.seq === pending.seq)
    if (i > 0) order.unshift(...order.splice(i, 1))
  }
  for (const c of order) {
    const r = readVerified(stateDir, c)
    if (r.ok) {
      chosen = r
      cand = c
      break
    }
    skippedCorrupt.push({ seq: c.seq, file: c.file, error: r.error })
    log(`snapshot ${c.file} skipped: ${r.error}`)
  }
  if (!chosen) {
    log('no valid snapshot: clean start')
    const budgeted = manifestBudgeted(stateDir)
    return { restored: false, reason: 'no-valid-snapshot', ...(typeof budgeted === 'boolean' ? { budgeted } : {}), skippedCorrupt, warnings }
  }

  // Z02: the allowlist follows the config inside the verified archive (the local one is not restored yet); the local
  // config only when the archive holds none (e.g. MCMATE_CONFIG outside the root at save time).
  const archived = new Map(chosen.entries.map((e) => [e.path, e]))
  let cfgSource
  for (const c of configCandidates(root, env)) {
    const rel = relInside(root, c)
    if (rel !== null && archived.has(rel)) {
      cfgSource = { file: c, text: archived.get(rel).data.toString('utf8') }
      break
    }
  }
  const { sources } = planSources(root, env, fs.existsSync, cfgSource)
  const stamp = isoOf(now).replace(/[:.]/g, '-')
  let preDir = null
  const preRestoreDir = () => {
    if (!preDir) {
      let d = path.join(root, '.runtime', `${PRE_RESTORE_PREFIX}${stamp}`)
      for (let i = 2; fs.existsSync(d); i++) d = path.join(root, '.runtime', `${PRE_RESTORE_PREFIX}${stamp}-${i}`)
      preDir = d
    }
    return preDir
  }

  // Every allowlisted entry is required: a file that cannot be written does not stop the others, it is listed in
  // `missing` and the restore ends 'incomplete' (the marker does not move).
  let written = 0
  const missing = []
  const intended = new Set()
  /** Ledgers whose hold file could not be written: the ledger itself is not written either (F1). */
  const holdFailed = new Set()
  const ledgerOf = (rel) => LEDGERS.find((L) => rel === L.rel || rel === L.bak)

  // Z01: newer generations were corrupt, so the ledgers of this snapshot are older than the last spending (or missing
  // although there was spending): hold both until checked, whether this archive has a ledger or not. Written before
  // any ledger file (F1), so a ledger never lands without its hold. A resumed restore of the same snapshot keeps the
  // decision of the first try (V4): the pending snapshot is tried first, so the corrupt newer ones are not skipped again.
  const olderHold = skippedCorrupt.some((s) => s.seq > cand.seq) || (pending?.olderHold === true && pending.seq === cand.seq)
  if (olderHold) {
    for (const L of LEDGERS) {
      if (archived.has(L.hold) && allowedRel(L.hold, sources)) {
        warnings.push(`ledgerHeld: ${L.rel} (snapshot ${cand.seq} is older than the corrupt newer snapshots; it already holds ${L.hold})`)
        continue
      }
      const holdAbs = path.join(root, ...L.hold.split('/'))
      try {
        if (!fs.existsSync(holdAbs)) writeFileAtomic(holdAbs, holdBody(HOLD_REASONS.restoredOlder, isoOf(now), `restored from snapshot ${cand.seq}; newer snapshots were corrupt, later spending may be missing`))
        warnings.push(`ledgerHeld: ${L.rel} (${HOLD_REASONS.restoredOlder}: snapshot ${cand.seq} is older than the corrupt newer snapshots); paid use stays off until the owner checks the amount and deletes ${L.hold}`)
      } catch (err) {
        missing.push(L.hold)
        holdFailed.add(L)
        warnings.push(`notWritten: ${L.hold}: ${errText(err)}`)
      }
    }
  }

  // Hold files first (F1): archives list them after their ledgers (name order).
  const isHold = (rel) => LEDGERS.some((L) => L.hold === rel)
  const ordered = [...chosen.entries.filter((e) => isHold(e.path)), ...chosen.entries.filter((e) => !isHold(e.path))]
  for (const e of ordered) {
    try {
      checkEntryPath(e.path)
    } catch (err) {
      warnings.push(`notRestored: ${e.path} (${err.message})`)
      continue
    }
    if (!allowedRel(e.path, sources)) {
      warnings.push(`notRestored: ${e.path} (not a state file of this checkout)`)
      continue
    }
    const target = path.join(root, ...e.path.split('/'))
    if (relInside(root, target) !== e.path) {
      warnings.push(`notRestored: ${e.path} (resolves outside the install root)`)
      continue
    }
    intended.add(e.path)
    const L = ledgerOf(e.path)
    if (L && holdFailed.has(L)) {
      missing.push(e.path)
      warnings.push(`notWritten: ${e.path}: its hold file ${L.hold} could not be written`)
      continue
    }
    try {
      let same = false
      try {
        const lst = fs.lstatSync(target)
        same = lst.isFile() && sha256(fs.readFileSync(target)) === sha256(e.data)
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
      }
      if (same) {
        written++
        continue
      }
      moveAsideFileParent(root, e.path, sources, preRestoreDir)
      moveAside(root, target, preRestoreDir)
      if (kindOf(e.path) === 'sqlite') {
        // A stale WAL next to the restored database would be replayed into it: move the side files away as well.
        for (const side of ['-wal', '-shm', '-journal']) moveAside(root, `${target}${side}`, preRestoreDir)
      }
      writeFileAtomic(target, e.data, e.mode & 0o777 || 0o644)
      if (e.mtimeMs > 0) {
        try {
          fs.utimesSync(target, new Date(e.mtimeMs), new Date(e.mtimeMs))
        } catch (err) {
          warnings.push(`mtimeNotRestored: ${e.path}: ${errText(err)}`)
        }
      }
      written++
    } catch (err) {
      missing.push(e.path)
      warnings.push(`notWritten: ${e.path}: ${errText(err)}`)
      if (isHold(e.path)) holdFailed.add(LEDGERS.find((x) => x.hold === e.path))
    }
  }

  const meta = chosen.meta
  if (meta.installRoot && path.resolve(meta.installRoot) !== root) {
    warnings.push(`installRootChanged: snapshot was saved from ${meta.installRoot}, restored into ${root} (the player session will not resume)`)
  }
  const markerFile = path.join(root, ...MARKER_REL.split('/'))
  if (missing.length) {
    // The marker keeps the old lastSeq (a fresh install: 0) and records what is missing; the next restore completes it.
    const base = mk.marker ?? { version: STATE_VERSION, sessionId: '', lastSeq: 0, lastSavedAt: null, restoredFrom: null }
    try {
      writeJsonAtomic(markerFile, { ...base, incomplete: { seq: cand.seq, file: cand.file, missing, at: isoOf(now), ...(olderHold ? { olderHold: true } : {}) } })
    } catch (err) {
      warnings.push(`markerWriteFailed: ${MARKER_REL}: ${errText(err)}`)
    }
    log(`snapshot ${cand.seq} restored only partly: ${missing.length} files could not be written`)
    return {
      restored: false,
      reason: 'incomplete',
      seq: cand.seq,
      file: cand.file,
      files: written,
      missing,
      error: `snapshot ${cand.seq}: ${missing.length} of ${intended.size} files could not be written (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}); run the restore again to complete it`,
      skippedCorrupt,
      ...(preDir ? { preRestoreDir: preDir } : {}),
      warnings,
    }
  }
  try {
    writeJsonAtomic(markerFile, {
      version: STATE_VERSION,
      sessionId: '',
      lastSeq: cand.seq,
      lastSavedAt: meta.savedAt,
      restoredFrom: { seq: cand.seq, file: cand.file, sessionId: meta.sessionId ?? '', savedAt: meta.savedAt, at: isoOf(now) },
    })
  } catch (err) {
    warnings.push(`markerWriteFailed: ${MARKER_REL}: ${errText(err)}`)
  }
  const timezone = typeof state.manifest?.timezone === 'string' && state.source !== 'scan' ? state.manifest.timezone : (meta.timezone ?? '')
  log(`snapshot ${cand.seq} restored: ${written} files`)
  return {
    restored: true,
    reason: 'ok',
    seq: cand.seq,
    files: written,
    skippedCorrupt,
    timezone,
    sessionId: meta.sessionId ?? '',
    ...(preDir ? { preRestoreDir: preDir } : {}),
    warnings,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Status and probe

/**
 * probeStateDir(stateDir) → { ok, error? }: creates the folder, writes a probe file, renames it, reads it back and
 * deletes it.
 */
export function probeStateDir(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) return { ok: false, error: 'no state folder given' }
  const dir = path.resolve(stateDir)
  const tag = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  const a = path.join(dir, `.mcmate-${tag}.probe`)
  const b = path.join(dir, `.mcmate-${tag}.renamed.probe`)
  const body = Buffer.from(`mcmate state folder probe ${tag}\n`, 'utf8')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const fd = fs.openSync(a, 'wx', 0o600)
    try {
      writeAll(fd, body)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(a, b)
    if (!fs.readFileSync(b).equals(body)) throw new Error('probe file read back with different content')
    fs.rmSync(b)
    return { ok: true }
  } catch (err) {
    const cleanup = []
    for (const f of [a, b]) {
      try {
        fs.rmSync(f, { force: true })
      } catch (rmErr) {
        cleanup.push(`${path.basename(f)}: ${errText(rmErr)}`)
      }
    }
    return { ok: false, error: `${errText(err)}${cleanup.length ? ` (cleanup failed: ${cleanup.join('; ')})` : ''}` }
  }
}

/**
 * stateStatus({ root, stateDir, now }) → { stateDir, exists, writable, writeError?, manifest, manifestSource, ageMs,
 *   local: { marker } | null, localError?, snapshots: [{ seq, file, bytes, inManifest }], parts: [file], warnings }
 * Reads only; the writability probe runs only when the folder exists (it never creates the folder).
 */
export function stateStatus({ root, stateDir, now = Date.now } = {}) {
  const dir = path.resolve(String(stateDir ?? ''))
  const state = loadState(dir)
  const warnings = [...state.warnings]
  const probe = state.exists ? probeStateDir(dir) : { ok: false, error: 'state folder does not exist' }
  const listed = new Set((state.manifest?.snapshots ?? []).map((s) => s.file))
  const snapshots = state.files.map((f) => {
    let bytes = null
    try {
      bytes = fs.statSync(path.join(dir, SNAPSHOT_DIR, f.file)).size
    } catch (err) {
      warnings.push(`snapshotUnreadable: ${f.file}: ${errText(err)}`)
    }
    return { seq: f.seq, file: f.file, bytes, inManifest: listed.has(f.file) }
  })
  let local = null
  let localError
  if (typeof root === 'string' && root) {
    const mk = readMarker(path.resolve(root))
    if (mk.marker) local = { marker: mk.marker }
    else if (mk.error) localError = mk.error
  }
  const savedMs = state.manifest ? Date.parse(state.manifest.savedAt) : NaN
  return {
    stateDir: dir,
    exists: state.exists,
    writable: probe.ok,
    ...(probe.ok ? {} : { writeError: probe.error }),
    manifest: state.manifest,
    manifestSource: state.source,
    ageMs: Number.isFinite(savedMs) ? now() - savedMs : null,
    local,
    ...(localError ? { localError } : {}),
    snapshots,
    parts: state.parts.map((p) => p.file),
    warnings,
  }
}
