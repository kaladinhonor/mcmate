// Runtime check of the Grim compatibility patches (A08-3 / A09-5).
// The patches are written into node_modules by the postinstall script; a
// skipped postinstall (`npm ci --ignore-scripts`), a failed copy or an
// unexpected dependency update would silently leave vanilla physics/digging,
// which Grim kicks within minutes. public_strict refuses to log in then;
// the local profile only warns.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface PatchEntry {
  paket: string
  /** Resolve `paket` from this package's location (nested dependency). */
  kimden?: string
  dosya: string
  yama: string
  orijinal: string
  yamali: string
}

export interface PatchStatus {
  ok: boolean
  checked: number
  /** `unreadable`: the patch list itself could not be read (Gorev 20 C19: counts as not ok). */
  problems: Array<{ file: string; status: 'original' | 'unknown' | 'missing' | 'unreadable' }>
}

/** Repository root (dist/.. or src/..). */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Patch list file: `vendor-patches.json` (open-source layout, packages/mcp/) or `mcai-yamalar.json` (private layout).
 */
export function patchListFile(root = repoRoot): string {
  const oss = join(root, 'vendor-patches.json')
  return existsSync(oss) ? oss : join(root, 'mcai-yamalar.json')
}

/** Folder with the patched vendor files: <repo>/vendor-patches (open source) or ../vendor/yamalar (private). */
export function patchDir(root = repoRoot): string {
  const oss = join(root, '..', '..', 'vendor-patches')
  return existsSync(oss) ? oss : join(root, '..', 'vendor', 'yamalar')
}

/** Gorev 20 A46(4): the command that re-applies the patches, in the layout in use (open source or private). */
export function patchFixCommand(root = repoRoot): string {
  return existsSync(join(root, 'vendor-patches.json')) ? 'node scripts/apply-vendor-patches.cjs' : 'node scripts-mcai-yamalar.cjs'
}

/**
 * Gorev 20 A30+C19(1): a patch check that throws (list missing, empty or broken) is a failed check, not an
 * unchecked one, so public_strict fails closed (stopped_patches_missing) instead of logging in.
 */
export function safeCheckPatches(check: () => PatchStatus = () => checkPatches(), log: (line: string) => void = () => undefined): PatchStatus {
  try {
    return check()
  } catch (error) {
    log(error instanceof Error ? error.message : String(error))
    return { ok: false, checked: 0, problems: [{ file: 'patch-list', status: 'unreadable' }] }
  }
}

export function loadPatchList(file = patchListFile()): PatchEntry[] {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { yamalar?: PatchEntry[] }
  if (!Array.isArray(parsed.yamalar) || parsed.yamalar.length === 0) throw new Error(`patch list empty: ${file}`)
  return parsed.yamalar
}

export const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

/** The file the running process actually loads (follows nested copies). */
export function resolvePatchTarget(entry: PatchEntry, root = repoRoot): string | undefined {
  try {
    const rootRequire = createRequire(join(root, 'package.json'))
    const from = entry.kimden ? createRequire(rootRequire.resolve(`${entry.kimden}/package.json`)) : rootRequire
    return join(dirname(from.resolve(`${entry.paket}/package.json`)), entry.dosya)
  } catch {
    return undefined
  }
}

export function checkPatches(entries: PatchEntry[] = loadPatchList(), root = repoRoot): PatchStatus {
  const problems: PatchStatus['problems'] = []
  for (const entry of entries) {
    const target = resolvePatchTarget(entry, root)
    const label = `${entry.paket}/${entry.dosya}`
    if (!target || !existsSync(target)) { problems.push({ file: label, status: 'missing' }); continue }
    const hash = sha256File(target)
    if (hash === entry.yamali) continue
    problems.push({ file: label, status: hash === entry.orijinal ? 'original' : 'unknown' })
  }
  return { ok: problems.length === 0, checked: entries.length, problems }
}

export function patchSummary(status: PatchStatus): string {
  return status.ok ? `ok (${status.checked})` : `missing: ${status.problems.map((problem) => `${problem.file}=${problem.status}`).join(', ')}`
}
