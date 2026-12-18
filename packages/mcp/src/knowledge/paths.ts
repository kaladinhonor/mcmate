// Where the local Minecraft knowledge library lives (Görev 28).
// <install root>/data/knowledge/        (MCMATE_KNOWLEDGE_DIR overrides)
//   wiki/<Title>.md                     Obsidian-compatible vault: one page per file, YAML front matter, [[links]]
//   notes/<Title>.md                    verified web notes (summary + link only)
//   index.sqlite                        FTS5 index of the vault by section + links table (rebuilt from the files)
//   game/<version>/                     game data as JSON (data/minecraft/..., reports/...) + manifest.json + index.sqlite
//   wiki-pack.json, sitemap.json        pack state and the wiki's title list (with lastmod)
// No user or chat data is ever written here: only game knowledge.
import fs from 'node:fs'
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

export function knowledgeDir (env: NodeJS.ProcessEnv = process.env, pkgDir = mcpPackageDir()): string {
  const raw = String(env.MCMATE_KNOWLEDGE_DIR ?? '').trim()
  if (raw) return path.resolve(installRoot(pkgDir), raw)
  return path.join(installRoot(pkgDir), 'data', 'knowledge')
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
