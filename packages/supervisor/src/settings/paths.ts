// Install paths in one place (TASARIM §4). No drive letters or user names are hard-coded: everything is
// derived from the install root, which is MCMATE_ROOT or the checkout that contains this file (Görev 30: a packaged
// install, `npm i -g mcmate` / `npx mcmate`, uses the user's data folder instead; see defaultRoot below).
//   MCMATE_ROOT    install root (repository checkout, or any data folder)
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

// ---------------------------------------------------------------------------------------------
// Görev 30: install kind and the default install (data) root. Same rule as tools/install-kind.mjs (a contract test,
// tools/test/g30-data-root-contract.test.mjs, compares every copy): a checkout keeps its data in the checkout; a
// packaged install (`npm i -g mcmate`, `npx mcmate`: code inside node_modules, no .git) never writes into its own
// folder and uses the user's data folder. MCMATE_ROOT always wins.
// ---------------------------------------------------------------------------------------------

export const APP_DIR_NAME = 'mcmate'
export type InstallKind = 'git' | 'npx' | 'npm' | 'source'

export interface RootProbe {
  codeRoot?: string
  exists?: (p: string) => boolean
  realpath?: (p: string) => string
  platform?: NodeJS.Platform | string
  env?: NodeJS.ProcessEnv
  home?: string
}

/** The user's data folder for mcmate (Windows %APPDATA%\mcmate, macOS Application Support, Linux XDG data home). */
export function userDataRoot({ platform = process.platform, env = process.env, home = os.homedir() }: RootProbe = {}): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const abs = (v: unknown): string => {
    const s = String(v ?? '').trim()
    return s && p.isAbsolute(s) ? s : ''
  }
  if (platform === 'win32') return p.join(abs(env.APPDATA) || p.join(home, 'AppData', 'Roaming'), APP_DIR_NAME)
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', APP_DIR_NAME)
  return p.join(abs(env.XDG_DATA_HOME) || p.join(home, '.local', 'share'), APP_DIR_NAME)
}

/** How the code folder was installed: git clone (also `npm link`), npx cache, npm install, or a plain source tree. */
export function installKind({ codeRoot = findCheckoutRoot(fileURLToPath(import.meta.url)), exists = fs.existsSync, realpath = (p: string) => fs.realpathSync.native(p) }: RootProbe = {}): InstallKind {
  let real = codeRoot
  try { real = realpath(codeRoot) } catch {}
  if (exists(path.join(real, '.git')) || exists(path.join(codeRoot, '.git'))) return 'git'
  const parts = real.split(/[\\/]+/)
  if (!parts.includes('node_modules')) return 'source'
  return parts.includes('_npx') ? 'npx' : 'npm'
}

export function isPackagedKind(kind: string): boolean {
  return kind === 'npm' || kind === 'npx'
}

/** Root used without MCMATE_ROOT: the checkout itself, or the user data folder when the code is packaged. */
export function defaultRoot(probe: RootProbe = {}): string {
  const codeRoot = probe.codeRoot ?? findCheckoutRoot(fileURLToPath(import.meta.url))
  if (!isPackagedKind(installKind({ ...probe, codeRoot }))) return codeRoot
  return userDataRoot(probe)
}

/** True when the code that runs is a packaged install (npm / npx): data then lives under the install root only. */
export function isPackagedCode(probe: RootProbe = {}): boolean {
  return isPackagedKind(installKind({ ...probe, codeRoot: probe.codeRoot ?? findCheckoutRoot(fileURLToPath(import.meta.url)) }))
}

export function rootDir(env: NodeJS.ProcessEnv = process.env, here: string = fileURLToPath(import.meta.url)): string {
  const e = env.MCMATE_ROOT?.trim()
  return e ? path.resolve(e) : defaultRoot({ codeRoot: findCheckoutRoot(here) })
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
