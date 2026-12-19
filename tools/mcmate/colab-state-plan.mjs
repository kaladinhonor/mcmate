// Colab state, part 1 (split from colab-state.mjs): constants, name/path rules and statePlan(), the list of what a
// snapshot contains (and which files restore may write back).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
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
/**
 * Work folders of an installer that are never state (Görev 35 live run: the knowledge pack downloads into
 * game/.staging-<version>-<pid>/ and is renamed when complete; the MCP's TEMP_GAME_DIR names the same set).
 */
const WORK_DIR = /^\.staging-|\.(?:old|new|tmp|part)(?:[-._]\w*)?$/i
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
        if (EXCLUDED_DIR.has(d.name) || WORK_DIR.test(d.name)) skipped.push({ rel, reason: 'excluded' })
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


export { SNAP_RE, PART_RE, CODE_ROOT, sha256, stripBom, errText, checkoutLayout, LEDGERS, LEDGER_RELS, CRITICAL, isoOf, byRestoreOrder, relInside, configCandidates, planSources, allowedRel }
