// Colab state, part 2 (split from colab-state.mjs): atomic file writes, manifest and archive reading (loadState,
// candidates, readVerified), the local marker, the money-ledger checks and hold files, SQLite copies.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { unpackTar } from './tar-lite.mjs'
import { STATE_VERSION, MANIFEST_FILE, MANIFEST_BAK_FILE, SNAPSHOT_DIR, META_ENTRY, MARKER_REL, SNAP_RE, PART_RE, MAX_UNZIPPED, CODE_ROOT, snapshotName, sha256, stripBom, errText, checkoutLayout } from './colab-state-plan.mjs'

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


export { writeAll, writeFileAtomic, removeAfterFailure, writeJsonAtomic, loadState, candidates, readVerified, readMarker, holdBody, snapshotSqlite, manifestBudgeted }
