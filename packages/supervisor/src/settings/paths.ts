// Install paths in one place (TASARIM §4). No drive letters or user names are hard-coded: everything is
// derived from the install root, which is MCMATE_ROOT or the checkout that contains this file.
//   MCMATE_ROOT    install root (repository checkout)
//   MCMATE_CONFIG  explicit config file; when set it is the only candidate and must exist
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONFIG_FILE_NAME = 'config.json'
/** Local, git-ignored override written by the setup wizard (or a private converter). Preferred over config.json. */
export const LOCAL_CONFIG_FILE_NAME = 'config.local.json'

export interface InstallPaths {
  root: string
  /** MCMATE_CONFIG, resolved; null when not set. */
  explicitConfig: string | null
  /** Files tried in order when no explicit config is given. */
  configCandidates: string[]
  /** Notes, agent database, token caches (default <root>/data). */
  dataDir: string
  /** Process-scoped state: keys, pid files, snapshots (default <root>/.runtime). */
  runtimeDir: string
}

/**
 * The checkout root: the nearest ancestor of `here` that holds the supervisor package, either as
 * `supervisor/package.json` (private layout) or `packages/supervisor/package.json` (open-source layout).
 * Falls back to three levels above the settings folder.
 */
export function findCheckoutRoot(here: string, exists: (p: string) => boolean = fs.existsSync): string {
  const ancestors: string[] = []
  for (let dir = path.dirname(here); ; ) {
    ancestors.push(dir)
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  // Open-source layout first: in it `packages/` itself also looks like a private checkout.
  for (const marker of [['packages', 'supervisor', 'package.json'], ['supervisor', 'package.json']]) {
    const hit = ancestors.find((d) => exists(path.join(d, ...marker)))
    if (hit) return hit
  }
  return path.resolve(path.dirname(here), '..', '..', '..')
}

/** true when `checkout` is the open-source layout (`packages/supervisor/package.json`). */
export function isOssLayout(checkout: string, exists: (p: string) => boolean = fs.existsSync): boolean {
  return exists(path.join(checkout, 'packages', 'supervisor', 'package.json'))
}

/**
 * Package root: the folder that holds bot/, supervisor/, gizli/ and .runtime/. Same as the checkout in the private
 * layout; `<checkout>/packages` in the open-source layout (Görev 20 A1).
 */
export function packageRoot(checkout: string, exists: (p: string) => boolean = fs.existsSync): string {
  return isOssLayout(checkout, exists) ? path.join(checkout, 'packages') : checkout
}

export function rootDir(env: NodeJS.ProcessEnv = process.env, here: string = fileURLToPath(import.meta.url)): string {
  const e = env.MCMATE_ROOT?.trim()
  return e ? path.resolve(e) : findCheckoutRoot(here)
}

export function installPaths(env: NodeJS.ProcessEnv = process.env, here?: string): InstallPaths {
  const root = rootDir(env, here)
  const c = env.MCMATE_CONFIG?.trim()
  const explicitConfig = c ? path.resolve(root, c) : null
  return {
    root,
    explicitConfig,
    configCandidates: explicitConfig ? [explicitConfig] : [path.join(root, LOCAL_CONFIG_FILE_NAME), path.join(root, CONFIG_FILE_NAME)],
    dataDir: path.join(root, 'data'),
    runtimeDir: path.join(root, '.runtime'),
  }
}

/** Resolves a config path value: `~` → home, relative → against the install root. Empty → undefined. */
export function resolveConfigPath(value: string | undefined | null, root: string): string | undefined {
  const v = value?.trim()
  if (!v) return undefined
  if (v === '~' || v.startsWith('~/') || v.startsWith('~\\')) return path.join(os.homedir(), v.slice(1))
  // Absolute values are returned as written (same string the user configured).
  return path.isAbsolute(v) ? v : path.resolve(root, v)
}
