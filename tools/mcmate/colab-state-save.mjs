// Colab state, part 3 (split from colab-state.mjs): saveSnapshot(), the periodic and shutdown save into the state folder.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { packTar } from './tar-lite.mjs'
import { STATE_VERSION, DEFAULT_KEEP, DEFAULT_PERIOD_MS, MANIFEST_FILE, MANIFEST_BAK_FILE, SNAPSHOT_DIR, META_ENTRY, MARKER_REL, STAGE_REL, MAX_UNZIPPED, HOLD_REASONS, LEDGERS, LEDGER_RELS, CRITICAL, snapshotName, sha256, stripBom, errText, isoOf, byRestoreOrder, statePlan } from './colab-state-plan.mjs'
import { writeAll, writeFileAtomic, removeAfterFailure, writeJsonAtomic, loadState, candidates, readVerified, readMarker, loadLedgerChecks, holdBody, snapshotSqlite } from './colab-state-storage.mjs'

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
  const savedAt = isoOf(now)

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
  const got = await collectEntries({ root, env, now, previousVersion, ledgerChecks, warnings })
  if (!got.ok) return got
  const { entries, plan } = got
  return writeSnapshot({ root, stateDir, state, marker, markerRoot: root, entries, budgeted: plan.budgeted, seq, savedAt, sessionId, reason, keep, timezone: tz, installRoot: root, now, maxUnzippedBytes, warnings, log })
}

/**
 * collectEntries(opts) → { ok: true, entries, plan, stats } | { ok: false, code, error, warnings }
 * The files of one save, read and checked exactly as saveSnapshot does (ledger checks and hold files, JSON carry-over,
 * consistent SQLite copies), without writing anything outside the stage folder. Görev 32 builds its incremental
 * transfer on this. opts: { root, env, now, previousVersion(rel) → { data, mode, mtimeMs, seq } | null, ledgerChecks,
 * warnings (array, appended to), filter(rel) → boolean (only these plan items; default all) }.
 * stats: { sqliteMs (total time spent on consistent SQLite copies), sqliteFiles }.
 */
export async function collectEntries({ root, env = process.env, now = Date.now, previousVersion = () => null, ledgerChecks, warnings = [], filter } = {}) {
  root = path.resolve(root)
  const stats = { sqliteMs: 0, sqliteFiles: 0 }
  let plan
  try {
    plan = statePlan({ root, env })
  } catch (err) {
    return fail('plan-failed', errText(err), warnings)
  }
  if (typeof filter === 'function') plan = { ...plan, items: plan.items.filter((i) => filter(i.rel)) }
  for (const s of plan.skipped) if (s.reason !== 'excluded') warnings.push(`notSaved: ${s.rel} (${s.reason}${s.why ? `, ${s.why}` : ''})`)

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
          const t0 = performance.now()
          const method = await snapshotSqlite(item.abs, dest)
          stats.sqliteMs += performance.now() - t0
          stats.sqliteFiles++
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
  return { ok: true, entries, plan, stats }
}

/**
 * writeSnapshot(opts) → { ok: true, seq, file, bytes, files, sha256, warnings } | { ok: false, code, error, warnings }
 * Packs `entries` into snapshot `seq` of the state folder and commits it (archive, manifest, .bak, pruning). `state` is
 * loadState(stateDir). The local marker is written only with `markerRoot` (Görev 32: the device copy has none).
 */
export function writeSnapshot({ stateDir, state, marker = null, markerRoot = null, entries, budgeted, seq, savedAt, sessionId = '', reason = 'periodic', keep = DEFAULT_KEEP, timezone = '', installRoot, now = Date.now, maxUnzippedBytes = MAX_UNZIPPED, warnings = [], log = () => {} }) {
  const tz = timezone
  const root = installRoot
  const snapDir = path.join(stateDir, SNAPSHOT_DIR)
  const file = snapshotName(seq)
  const plan = { budgeted }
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

  if (markerRoot) {
    try {
      writeJsonAtomic(path.join(markerRoot, ...MARKER_REL.split('/')), { version: STATE_VERSION, sessionId, lastSeq: seq, lastSavedAt: savedAt, restoredFrom: marker?.restoredFrom ?? null })
    } catch (err) {
      warnings.push(`markerWriteFailed: ${MARKER_REL}: ${errText(err)}`)
    }
  }
  log(`snapshot ${seq} saved: ${entries.length} files, ${gz.length} bytes (${reason})`)
  return { ok: true, seq, file, bytes: gz.length, files: entries.length, sha256: digest, warnings }
}
