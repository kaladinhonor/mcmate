// Test helper (C35 / A44-2): where the compiled packages live in this checkout.
// Private repository: <root>/supervisor/dist; open-source tree: <root>/packages/supervisor/dist.
// With MCMATE_TEST_REQUIRE_BUILD=1 (set by the OSS CI after `npm run build`) a missing build is an error instead of
// a silent skip, so tests cannot quietly stop running.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Compiled supervisor folder for a checkout root: open-source layout first. */
export function supervisorDistFor(root) {
  return fs.existsSync(path.join(root, 'packages', 'supervisor')) ? path.join(root, 'packages', 'supervisor', 'dist') : path.join(root, 'supervisor', 'dist')
}

export const SUP_DIST = supervisorDistFor(ROOT)

/** true when <SUP_DIST>/<rel> exists; throws when the build is required (CI) but missing. */
export function supBuilt(rel, env = process.env) {
  const ok = fs.existsSync(path.join(SUP_DIST, rel))
  if (!ok && env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled supervisor file missing: ${path.join(SUP_DIST, rel)} (run npm run build)`)
  return ok
}

/** Imports a compiled supervisor module, or null when it is not built. */
export async function importSup(rel) {
  if (!supBuilt(rel)) return null
  return import(pathToFileURL(path.join(SUP_DIST, rel)).href)
}

/** Voice bridge source folder: open-source tree packages/voice/src, private repository ses/src. */
export const VOICE_SRC = fs.existsSync(path.join(ROOT, 'packages', 'voice')) ? path.join(ROOT, 'packages', 'voice', 'src') : path.join(ROOT, 'ses', 'src')

/** Imports a voice bridge source module (plain JS, no build step) in either layout. */
export const importVoice = (rel) => import(pathToFileURL(path.join(VOICE_SRC, rel)).href)

/** Compiled MCP server folder: open-source tree packages/mcp/dist, private repository minecraft-agent-mcp/dist. */
export const MCP_DIST = fs.existsSync(path.join(ROOT, 'packages', 'mcp')) ? path.join(ROOT, 'packages', 'mcp', 'dist') : path.join(ROOT, 'minecraft-agent-mcp', 'dist')
