// Görev 32 (`mcmate colab remote`): incremental transfer of the Colab state between the VM and the user's device.
//
// Choice: the device keeps a MERGED CURRENT COPY, not a base plus a chain of changes. Every transfer that changes
// something becomes one ordinary, complete snapshot in the device's state folder (colab-state format: MANIFEST.json,
// .bak, snapshots/snap-NNNNNN.tar.gz). Why: each device snapshot restores and verifies on its own with the existing,
// tested restore code (Görev 27/29 rules, `.hold`, allowlist, fall back to the previous generation); a chain would
// make every snapshot depend on all earlier links (one bad link breaks the rest) and would need its own restore and
// pruning rules. The device spends a little CPU to pack the full archive locally; only the changed files cross the
// network.
//
// VM side (buildDelta): the files of a save are collected with collectEntries() (the same ledger checks, hold files,
// JSON carry-over and consistent SQLite copies as a full save). Their checksums are compared with the list the device
// has confirmed ("acked"). Only changed or new files go into the delta archive; when nothing changed there is no delta.
// scope 'important' (spend/voice ledgers with their .bak/.hold and the notes folders) collects only those files and
// keeps the acked entry of every other file: a small transfer right after a ledger or note change.
//
// Delta archive (gzip'd ustar, tar-lite): first entry `mcmate-delta.json`
//   { version, kind: 'delta', scope, baseId, id, count, savedAt, sessionId, installRoot, timezone, budgeted?,
//     removed: [path], changed: [{ path, bytes, sha256 }] }
// then one entry per changed path. id = listId(resulting list), count = its length; baseId = the acked list's id
// ('' = full transfer). Only the difference travels: the device rebuilds the list (base − removed + changed) and
// refuses it unless count and id match.
//
// Device side (mergeDelta): the base must be the NEWEST valid local snapshot (Görev 35 E02): its file list id must be
// baseId. It takes changed files from the delta and every other file from that base, checks every checksum against
// the list, then writes the result with writeSnapshot(). An older match → 'base-stale', no match → 'base-missing':
// the caller asks the VM for a full transfer. Removal checks compare with the newest valid local snapshot, full
// transfers included (E03); a list that lost more than half of its files and is less than half as long is refused at
// any size (E09). Nothing is written on any failure.
import crypto from 'node:crypto'
import path from 'node:path'
import zlib from 'node:zlib'
import { packTar, unpackTar } from './tar-lite.mjs'
import { STATE_VERSION, DEFAULT_KEEP, SNAPSHOT_DIR, MAX_UNZIPPED, SPEND_LEDGER_REL, VOICE_LEDGER_REL, HOLD_SUFFIX, sha256, stripBom, isoOf, byRestoreOrder, notesDirProblem, configCandidates } from './colab-state-plan.mjs'
import { loadState, candidates, readVerified } from './colab-state-storage.mjs'
import { collectEntries, writeSnapshot } from './colab-state-save.mjs'
import fs from 'node:fs'

export const DELTA_VERSION = 1
export const DELTA_META = 'mcmate-delta.json'

/** Order-independent id of a file list: sha256 over sorted "path NUL sha256" lines. */
export function listId(files) {
  const lines = (files ?? []).map((f) => `${f.path}\0${f.sha256}\n`).sort()
  return crypto.createHash('sha256').update(lines.join('')).digest('hex')
}

/**
 * isImportant(rel, notesPrefixes) → true for the files that are sent at once after a change: the spend and voice
 * ledgers (with .bak and .hold) and every file in a notes folder.
 */
export function isImportant(rel, notesPrefixes = ['data/notes/']) {
  if ([SPEND_LEDGER_REL, `${SPEND_LEDGER_REL}.bak`, `${SPEND_LEDGER_REL}${HOLD_SUFFIX}`, VOICE_LEDGER_REL, `${VOICE_LEDGER_REL}${HOLD_SUFFIX}`].includes(rel)) return true
  return notesPrefixes.some((p) => rel.startsWith(p))
}

/** Notes folders of an install ('data/notes/' plus safe memory.notesDir / localNotesDir from the config), as 'a/b/'. */
export function notesPrefixes(root, env = process.env) {
  const out = new Set(['data/notes/'])
  for (const file of configCandidates(path.resolve(root), env)) {
    let cfg
    try {
      cfg = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
    } catch {
      continue
    }
    for (const key of ['notesDir', 'localNotesDir']) {
      const v = cfg?.memory?.[key]
      if (typeof v !== 'string' || !v.trim() || notesDirProblem(root, v)) continue
      const rel = path.relative(path.resolve(root), path.resolve(root, v.trim())).split(path.sep).join('/')
      if (rel && !rel.startsWith('..')) out.add(`${rel}/`)
    }
    break
  }
  return [...out]
}

/** Empty acked list (the device has nothing yet: the first delta is a full transfer). */
export const EMPTY_ACK = Object.freeze({ id: '', files: [] })

/**
 * buildDelta(opts) → { ok: true, skipped: true, id, stats } (nothing changed)
 *                  | { ok: true, skipped: false, buf, meta, changedBytes, stats, warnings }
 *                  | { ok: false, code, error, warnings }
 * opts: { root, env, acked: { id, files }, scope: 'all'|'important', sessionId, timezone, now, previousVersion,
 *         ledgerChecks }.
 */
export async function buildDelta({ root, env = process.env, acked = EMPTY_ACK, scope = 'all', sessionId = '', timezone = '', now = Date.now, previousVersion, ledgerChecks } = {}) {
  const warnings = []
  if (scope !== 'all' && scope !== 'important') return { ok: false, code: 'bad-args', error: `scope must be all or important (got ${scope})`, warnings }
  root = path.resolve(root)
  // Without an acked list there is no base to keep the other files from: an important-only transfer would become a
  // partial "full" snapshot. It is a full transfer instead.
  if (scope === 'important' && !acked?.id) scope = 'all'
  const prefixes = notesPrefixes(root, env)
  const filter = scope === 'important' ? (rel) => isImportant(rel, prefixes) : undefined
  const got = await collectEntries({ root, env, now, previousVersion, ledgerChecks, warnings, filter })
  if (!got.ok) return { ...got, warnings }
  const { entries, plan, stats } = got
  const ackedList = Array.isArray(acked?.files) ? acked.files : []
  const ackedMap = new Map(ackedList.map((f) => [f.path, f]))
  const fresh = entries.map((e) => ({ path: e.path, bytes: e.data.length, sha256: sha256(e.data), entry: e }))
  let files
  if (scope === 'important') {
    // The acked entries of other files stay; important files are exactly what was collected now (a deleted note leaves).
    files = ackedList.filter((f) => !isImportant(f.path, prefixes)).map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
    files.push(...fresh.map(({ path: p, bytes, sha256: s }) => ({ path: p, bytes, sha256: s })))
  } else {
    files = fresh.map(({ path: p, bytes, sha256: s }) => ({ path: p, bytes, sha256: s }))
  }
  files.sort((a, b) => byRestoreOrder({ rel: a.path }, { rel: b.path }))
  const id = listId(files)
  if (acked?.id && id === acked.id) return { ok: true, skipped: true, id, stats, warnings }
  const paths = new Set(files.map((f) => f.path))
  const changedEntries = fresh.filter((f) => ackedMap.get(f.path)?.sha256 !== f.sha256 || !acked?.id).map((f) => f.entry)
  const meta = {
    version: DELTA_VERSION,
    kind: 'delta',
    scope,
    baseId: acked?.id ?? '',
    id,
    savedAt: isoOf(now),
    sessionId,
    installRoot: root,
    timezone,
    ...(typeof plan.budgeted === 'boolean' ? { budgeted: plan.budgeted } : {}),
    // Only the difference travels; the device rebuilds the full list from its base and checks it against `id`.
    count: files.length,
    removed: acked?.id ? ackedList.filter((f) => !paths.has(f.path)).map((f) => f.path) : [],
    changed: changedEntries.map((e) => ({ path: e.path, bytes: e.data.length, sha256: sha256(e.data) })),
  }
  const tar = packTar([{ path: DELTA_META, data: Buffer.from(JSON.stringify(meta), 'utf8'), mode: 0o644, mtimeMs: now() }, ...changedEntries])
  if (tar.length > MAX_UNZIPPED) return { ok: false, code: 'too-large', error: `the delta would unpack to ${tar.length} bytes`, warnings }
  const buf = zlib.gzipSync(tar)
  return { ok: true, skipped: false, buf, meta, files, changedBytes: changedEntries.reduce((n, e) => n + e.data.length, 0), stats, warnings }
}

/** Reads a delta archive: { ok: true, meta, changed: Map(path → entry) } | { ok: false, code, error }. Checks every changed file. */
export function readDelta(buf) {
  let entries
  try {
    entries = unpackTar(zlib.gunzipSync(buf, { maxOutputLength: MAX_UNZIPPED }))
  } catch (err) {
    return { ok: false, code: 'delta-corrupt', error: `unreadable delta: ${err.message}` }
  }
  if (!entries.length || entries[0].path !== DELTA_META) return { ok: false, code: 'delta-corrupt', error: `first entry is not ${DELTA_META}` }
  let meta
  try {
    meta = JSON.parse(entries[0].data.toString('utf8'))
  } catch (err) {
    return { ok: false, code: 'delta-corrupt', error: `${DELTA_META}: ${err.message}` }
  }
  if (!meta || meta.version !== DELTA_VERSION || meta.kind !== 'delta' || !Array.isArray(meta.changed) || !Array.isArray(meta.removed) || !Number.isInteger(meta.count) || typeof meta.id !== 'string') return { ok: false, code: 'delta-corrupt', error: `${DELTA_META}: unexpected content` }
  const want = new Map(meta.changed.map((f) => [f?.path, f]))
  const changed = new Map()
  for (const e of entries.slice(1)) {
    const w = want.get(e.path)
    if (!w) return { ok: false, code: 'delta-corrupt', error: `${e.path} is not in the changed list` }
    if (w.bytes !== e.data.length || w.sha256 !== sha256(e.data)) return { ok: false, code: 'delta-corrupt', error: `checksum mismatch: ${e.path}` }
    changed.set(e.path, e)
  }
  if (changed.size !== want.size) return { ok: false, code: 'delta-corrupt', error: 'the changed files do not match the list' }
  return { ok: true, meta, changed }
}

/**
 * mergeDelta(opts) → { ok: true, seq, file, bytes, files, sha256, id, warnings } | { ok: false, code, error, warnings }
 * opts: { stateDir, buf (the delta archive), keep, reason, log }. Writes one complete snapshot into the device's state
 * folder; nothing is written when the delta is damaged or its base is not there.
 */
export function mergeDelta({ stateDir, buf, keep = DEFAULT_KEEP, reason = 'remote', log = () => {} } = {}) {
  const warnings = []
  stateDir = path.resolve(stateDir)
  const d = readDelta(buf)
  if (!d.ok) return { ...d, warnings }
  const { meta, changed } = d
  const state = loadState(stateDir)
  warnings.push(...state.warnings)
  // The newest valid local snapshot: the only allowed base of a delta, and the reference of the removal checks below
  // (also for a full transfer, which has no base of its own).
  let newest = null
  let older = null
  for (const c of candidates(state)) {
    const r = readVerified(stateDir, c)
    if (!r.ok) {
      warnings.push(`snapshotCorrupt: ${c.file} skipped while looking for the base (${r.error})`)
      continue
    }
    if (!newest) newest = r
    else if (meta.baseId && listId(r.meta.files) === meta.baseId) { older = r; break }
    if (!meta.baseId || listId(r.meta.files) === meta.baseId) break
  }
  let base = new Map()
  let baseList = []
  if (meta.baseId) {
    // Görev 35 E02: a delta on an older generation would turn its old content into the newest copy (a stored transfer
    // whose ack never reached the VM). It is refused; the caller asks the VM for a full transfer.
    if (!newest || listId(newest.meta.files) !== meta.baseId) {
      return older
        ? { ok: false, code: 'base-stale', error: `the base of this delta is snapshot ${older.meta.seq}, not the newest valid snapshot ${newest.meta.seq}; a full transfer is needed`, warnings }
        : { ok: false, code: 'base-missing', error: 'no local snapshot matches the base of this delta; a full transfer is needed', warnings }
    }
    base = new Map(newest.entries.map((e) => [e.path, e]))
    baseList = newest.meta.files
  }
  const refList = newest ? newest.meta.files : []
  // The resulting list: base − removed + changed; it must have exactly the id (and size) the VM computed.
  const list = new Map(baseList.map((f) => [f.path, { path: f.path, bytes: f.bytes, sha256: f.sha256 }]))
  for (const p of meta.removed) list.delete(p)
  for (const f of meta.changed) list.set(f.path, { path: f.path, bytes: f.bytes, sha256: f.sha256 })
  const files = [...list.values()].sort((a, b) => byRestoreOrder({ rel: a.path }, { rel: b.path }))
  if (files.length !== meta.count || listId(files) !== meta.id) return { ok: false, code: 'base-mismatch', error: 'the rebuilt file list does not match the delta (base differs)', warnings }
  // Safety net against a half-restored or emptied install on the VM: such a list never becomes the newest snapshot.
  const had = (l, p) => l.some((f) => f.path === p)
  const ledgerRels = [SPEND_LEDGER_REL, `${SPEND_LEDGER_REL}.bak`]
  // A ledger that failed its check on the VM leaves with a hold file (Görev 29): that removal is the rule, not damage.
  if (ledgerRels.some((p) => had(refList, p)) && !ledgerRels.some((p) => list.has(p)) && !list.has(`${SPEND_LEDGER_REL}${HOLD_SUFFIX}`)) return { ok: false, code: 'suspicious-removal', error: `the delta removes ${SPEND_LEDGER_REL} and its .bak; not stored (the newest valid snapshot stays)`, warnings }
  // Görev 35 E03/E09: compared with the newest valid local snapshot (a full transfer too), for every size: more than
  // half of its files gone, and the new list shorter than half of it, is refused. A folder that was renamed (as many
  // files or more under new paths, e.g. an installer's staging folder) is not an emptied install (live run, L01).
  const removedCount = refList.filter((f) => !list.has(f.path)).length
  if (refList.length > 0 && removedCount * 2 > refList.length && files.length * 2 < refList.length) return { ok: false, code: 'suspicious-removal', error: `the transfer removes ${removedCount} of ${refList.length} files; not stored (the newest valid snapshot stays)`, warnings }
  const entries = []
  for (const f of files) {
    const e = changed.get(f.path) ?? base.get(f.path)
    if (!e) return { ok: false, code: 'base-mismatch', error: `${f.path} is neither in the delta nor in its base`, warnings }
    if (e.data.length !== f.bytes || sha256(e.data) !== f.sha256) return { ok: false, code: 'base-mismatch', error: `checksum mismatch for ${f.path} (base copy differs)`, warnings }
    entries.push({ path: f.path, data: e.data, mode: e.mode ?? 0o644, mtimeMs: e.mtimeMs ?? Date.parse(meta.savedAt) })
  }
  {
    try {
      fs.mkdirSync(path.join(stateDir, SNAPSHOT_DIR), { recursive: true })
    } catch (err) {
      return { ok: false, code: 'state-dir', error: `cannot create ${stateDir}: ${err.message}`, warnings }
    }
  }
  const seq = Math.max(state.latest, state.files[0]?.seq ?? 0) + 1
  const r = writeSnapshot({ stateDir, state, entries, budgeted: meta.budgeted, seq, savedAt: meta.savedAt, sessionId: meta.sessionId, reason, keep, timezone: meta.timezone ?? '', installRoot: meta.installRoot, warnings, log, now: () => Date.parse(meta.savedAt) || Date.now() })
  return r.ok ? { ...r, id: meta.id } : r
}

/** The acked list of a verified snapshot archive file (VM: the snapshot the device uploaded at start). */
export function ackFromSnapshot(stateDir, cand) {
  const r = readVerified(stateDir, cand)
  if (!r.ok) return { ok: false, error: r.error }
  const files = r.meta.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
  return { ok: true, ack: { id: listId(files), files, seq: r.meta.seq } }
}

export { STATE_VERSION }
