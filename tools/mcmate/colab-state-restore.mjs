// Colab state, part 4 (split from colab-state.mjs): restoreSnapshot(), discardIncomplete(), and the state folder
// probe / status helpers used by the CLI.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { checkEntryPath } from './tar-lite.mjs'
import { STATE_VERSION, SNAPSHOT_DIR, MARKER_REL, PRE_RESTORE_PREFIX, HOLD_REASONS, LEDGERS, sha256, errText, isoOf, relInside, kindOf, configCandidates, planSources, allowedRel } from './colab-state-plan.mjs'
import { writeAll, writeFileAtomic, writeJsonAtomic, loadState, candidates, readVerified, readMarker, manifestBudgeted, holdBody } from './colab-state-storage.mjs'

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
