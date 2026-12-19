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
// The code lives in colab-state-plan.mjs, colab-state-storage.mjs, colab-state-save.mjs and colab-state-restore.mjs;
// this file keeps the old import path and re-exports every name it used to export.
export {
  STATE_VERSION, DEFAULT_KEEP, DEFAULT_PERIOD_MS, MANIFEST_FILE, MANIFEST_BAK_FILE, SNAPSHOT_DIR, META_ENTRY, MARKER_REL, STAGE_REL, PRE_RESTORE_PREFIX, MAX_UNZIPPED, SPEND_LEDGER_REL, VOICE_LEDGER_REL, HOLD_SUFFIX, HOLD_REASONS, snapshotName, kindOf, isExcludedName, notesDirProblem, statePlan
} from './colab-state-plan.mjs'
export {
  loadLedgerChecks
} from './colab-state-storage.mjs'
export {
  saveSnapshot, collectEntries, writeSnapshot
} from './colab-state-save.mjs'
export {
  discardIncomplete, restoreSnapshot, probeStateDir, stateStatus
} from './colab-state-restore.mjs'
