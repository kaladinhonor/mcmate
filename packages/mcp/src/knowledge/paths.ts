// Where the local Minecraft knowledge library lives (Görev 28).
// <data root>/data/knowledge/           (MCMATE_KNOWLEDGE_DIR overrides; data root: MCMATE_ROOT, else the checkout,
//                                       else the user's data folder for a packaged install, Görev 30)
//   wiki/<Title>.md                     Obsidian-compatible vault: one page per file, YAML front matter, [[links]]
//   notes/<Title>.md                    verified web notes (summary + link only)
//   index.sqlite                        FTS5 index of the vault by section + links table (rebuilt from the files)
//   game/<version>/                     game data as JSON (data/minecraft/..., reports/...) + manifest.json + index.sqlite
//   wiki-pack.json, sitemap.json        pack state and the wiki's title list (with lastmod)
// No user or chat data is ever written here: only game knowledge.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The MCP package folder (minecraft-agent-mcp or packages/mcp), from this compiled file's place (dist/knowledge). */
export function mcpPackageDir (): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
}

/** Install root: the parent of the MCP package (private layout) or of packages/ (open-source layout). */
export function installRoot (pkgDir = mcpPackageDir()): string {
  const parent = path.dirname(pkgDir)
  return path.basename(parent) === 'packages' ? path.dirname(parent) : parent
}

// ---------------------------------------------------------------------------------------------
// Görev 30: install kind and the data root. Same rule as tools/install-kind.mjs (contract test:
// tools/test/g30-data-root-contract.test.mjs). A checkout keeps its data in the checkout; a packaged install
// (`npm i -g mcmate`, `npx mcmate`: code inside node_modules, no .git) never writes into its own folder and uses the
// user's data folder. MCMATE_ROOT always wins (the CLI passes it to everything it starts).
// ---------------------------------------------------------------------------------------------

export const APP_DIR_NAME = 'mcmate'
export type InstallKind = 'git' | 'npx' | 'npm' | 'source'

export interface RootProbe {
  codeRoot?: string
  exists?: (p: string) => boolean
  realpath?: (p: string) => string
  platform?: string
  env?: NodeJS.ProcessEnv
  home?: string
}

/** The user's data folder for mcmate (Windows %APPDATA%\mcmate, macOS Application Support, Linux XDG data home). */
export function userDataRoot ({ platform = process.platform, env = process.env, home = os.homedir() }: RootProbe = {}): string {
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
export function installKind ({ codeRoot = installRoot(), exists = fs.existsSync, realpath = (p: string) => fs.realpathSync.native(p) }: RootProbe = {}): InstallKind {
  let real = codeRoot
  try { real = realpath(codeRoot) } catch {}
  if (exists(path.join(real, '.git')) || exists(path.join(codeRoot, '.git'))) return 'git'
  const parts = real.split(/[\\/]+/)
  if (!parts.includes('node_modules')) return 'source'
  return parts.includes('_npx') ? 'npx' : 'npm'
}

export function isPackagedKind (kind: string): boolean {
  return kind === 'npm' || kind === 'npx'
}

/** Root used without MCMATE_ROOT: the checkout itself, or the user data folder when the code is packaged. */
export function defaultRoot (probe: RootProbe = {}): string {
  const codeRoot = probe.codeRoot ?? installRoot()
  if (!isPackagedKind(installKind({ ...probe, codeRoot }))) return codeRoot
  return userDataRoot(probe)
}

/** True when this MCP package is a packaged install (npm / npx): its data then lives under the data root only. */
export function isPackagedCode (pkgDir = mcpPackageDir(), probe: RootProbe = {}): boolean {
  return isPackagedKind(installKind({ ...probe, codeRoot: probe.codeRoot ?? installRoot(pkgDir) }))
}

/**
 * Data root of this install: MCMATE_ROOT, else defaultRoot of the code (the checkout itself, so a source install is
 * unchanged; the user's data folder for a packaged install). The knowledge library and, when packaged, the file log
 * and the default permission file live here. installRoot() stays the CODE folder (package.json, patches).
 */
export function dataRoot (env: NodeJS.ProcessEnv = process.env, pkgDir = mcpPackageDir(), probe: RootProbe = {}): string {
  const e = String(env.MCMATE_ROOT ?? '').trim()
  return e ? path.resolve(e) : defaultRoot({ env, ...probe, codeRoot: probe.codeRoot ?? installRoot(pkgDir) })
}

export function knowledgeDir (env: NodeJS.ProcessEnv = process.env, pkgDir = mcpPackageDir()): string {
  const raw = String(env.MCMATE_KNOWLEDGE_DIR ?? '').trim()
  // Görev 30: the data root (MCMATE_ROOT, else the checkout / the user's data folder), not the code folder.
  if (raw) return path.resolve(dataRoot(env, pkgDir), raw)
  return path.join(dataRoot(env, pkgDir), 'data', 'knowledge')
}

/** mcmate version for the User-Agent: the open-source root package.json (name mcmate), else the MCP package version. */
export function mcmateVersion (pkgDir = mcpPackageDir()): string {
  const candidates: Array<[string, boolean]> = [[path.join(installRoot(pkgDir), 'package.json'), true], [path.join(pkgDir, 'package.json'), false]]
  for (const [file, mustBeMcmate] of candidates) {
    let parsed: { name?: unknown, version?: unknown } | undefined
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (mustBeMcmate && parsed?.name !== 'mcmate') continue
    if (typeof parsed?.version === 'string' && /^\d+\.\d+\.\d+/.test(parsed.version)) return parsed.version
  }
  return '0.0.0'
}

/** Windows device names (also with an extension: "con.txt"), which are no files there. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i

/**
 * File name (stem + .md) of a title in the vault (Windows/Obsidian safe). Front matter keeps the real title.
 * Several titles can share one name ("A/B", "A:B"); vault.ts resolves that with a hash suffix (Görev 29 Z07).
 */
export function vaultFileName (title: string): string {
  let safe = title.replace(/[\\/:*?"<>|#^[\]\x00-\x08\x0e-\x1f\x7f]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '')
  // "CON", "nul.md", "AUX .x" name a device on Windows (the part before the first dot, trailing spaces ignored).
  if (WINDOWS_DEVICE.test(safe.split('.')[0]!.trimEnd())) safe = `_${safe}`
  return `${safe || 'untitled'}.md`
}

/** Identity of a title for file naming: titles equal after this are one page (letter case, spacing). */
export function titleKey (title: string): string {
  return String(title ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Version folder name: only plain release/snapshot ids (no path tricks). No trailing dot ("26.3." is the folder "26.3"
 * on Windows) and no Windows device name ("con", "nul.1"), Görev 29 Z07.
 */
export function safeVersion (version: string): string {
  const v = String(version ?? '').trim()
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,40}$/.test(v) || v.includes('..') || v.endsWith('.') || WINDOWS_DEVICE.test(v.split('.')[0]!)) throw new Error(`KNOWLEDGE_BAD_VERSION: ${JSON.stringify(v).slice(0, 60)}`)
  return v
}
