// `mcmate knowledge update|status` and the knowledge line of `mcmate setup` (Görev 28).
// The work itself runs in the MCP package (dist/knowledge/cli.js) as a child process with the 'helper' environment
// (secret-shaped names dropped); the Java data generator it starts gets only system names (javaEnv in game-source.ts).
// The library lives in <install root>/data/knowledge (MCMATE_KNOWLEDGE_DIR overrides, relative to the root).
// Doctor reads the library's manifest files directly (no SQLite, no network).
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { childEnv } from '../child-env.mjs'
import { PACKAGED, codeRootFor, ensureRoot } from './config-store.mjs'

const require = createRequire(import.meta.url)
const PATHS = require('../paths.cjs')

/** Same default as the MCP server's DEFAULT_MINECRAFT_VERSION (server-profile.ts). */
export const DEFAULT_KNOWLEDGE_VERSION = '26.3'
/** Age after which doctor suggests an update. */
export const KNOWLEDGE_STALE_DAYS = 90

export function knowledgeDirFor(root, env = process.env) {
  const raw = String(env.MCMATE_KNOWLEDGE_DIR ?? '').trim()
  return raw ? path.resolve(root, raw) : path.join(root, 'data', 'knowledge')
}

/** The MCP package's knowledge CLI. Görev 30: a packaged install root has no program files; the code folder's copy. */
export function knowledgeCliFor(root, opts = {}) {
  return path.join(PATHS.layout(codeRootFor(root, opts)).MCP, 'dist', 'knowledge', 'cli.js')
}

/** Game version for the knowledge pack: --version, else the server version saved by setup, else the default (said). */
export function knowledgeVersion(config, flag) {
  if (typeof flag === 'string' && flag.trim()) return { version: flag.trim(), from: 'flag' }
  const v = config?.server?.version
  if (typeof v === 'string' && v.trim() && v.trim() !== 'auto') return { version: v.trim(), from: 'config' }
  return { version: DEFAULT_KNOWLEDGE_VERSION, from: 'default' }
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
    if (e?.code === 'ENOENT') return undefined
    return { unreadable: e?.message ?? String(e) }
  }
}

/** Work folders of an install (x.old-<pid>, x.tmp, x.new-3, x.part, x.bak, .staging-*): never an installed version. */
const TEMP_GAME_DIR = /^\.|\.(?:old|new|tmp|bak|part)(?:[-._]\w*)?$/i
const SQLITE_MAGIC = 'SQLite format 3\0'

/** null when index.sqlite is absent or starts like an SQLite file; else why it is not one (header only, no SQLite). */
function indexProblem(file) {
  let fd
  try { fd = fs.openSync(file, 'r') } catch (e) { return e?.code === 'ENOENT' ? null : `index.sqlite unreadable (${e?.code ?? e?.message})` }
  try {
    const head = Buffer.alloc(16)
    const n = fs.readSync(fd, head, 0, 16, 0)
    return n === 16 && head.toString('latin1') === SQLITE_MAGIC ? null : 'index.sqlite is damaged (not an SQLite file)'
  } finally { fs.closeSync(fd) }
}

/**
 * What is installed, from the files: { dir, game: [{version, source, generatedAt, ageDays, files}], wiki: {pages,
 * updatedAt, ageDays} | null, notes }, plus `broken: [{version, problem}]` (unreadable manifest, damaged index) and
 * `interrupted: [folder]` (an update cut off between its renames; the next knowledge command restores it) when there
 * are any. Never throws for a missing library.
 */
export function knowledgeStatus(root, env = process.env, now = Date.now()) {
  const dir = knowledgeDirFor(root, env)
  const days = (iso) => (iso && Number.isFinite(Date.parse(iso)) ? Math.floor((now - Date.parse(iso)) / 86_400_000) : null)
  const game = []
  let names = []
  try { names = fs.readdirSync(path.join(dir, 'game')) } catch (e) { if (e?.code !== 'ENOENT') throw e }
  const broken = []
  const interrupted = names.filter((n) => /\.old-\d+$/.test(n) && fs.existsSync(path.join(dir, 'game', n, 'manifest.json'))).sort()
  for (const v of names.filter((n) => !TEMP_GAME_DIR.test(n)).sort()) {
    const m = readJson(path.join(dir, 'game', v, 'manifest.json'))
    if (!m) continue
    const problem = m.unreadable ? `manifest.json unreadable (${m.unreadable})` : indexProblem(path.join(dir, 'game', v, 'index.sqlite'))
    if (problem) { broken.push({ version: v, problem }); continue }
    game.push({ version: v, source: m.source, generatedAt: m.generatedAt, ageDays: days(m.generatedAt), files: m.files })
  }
  const pack = readJson(path.join(dir, 'wiki-pack.json'))
  let pages = 0
  try { pages = fs.readdirSync(path.join(dir, 'wiki')).filter((n) => n.endsWith('.md')).length } catch (e) { if (e?.code !== 'ENOENT') throw e }
  let notes = 0
  try { notes = fs.readdirSync(path.join(dir, 'notes')).filter((n) => n.endsWith('.md')).length } catch (e) { if (e?.code !== 'ENOENT') throw e }
  const wiki = pages || pack ? { pages, updatedAt: pack?.updatedAt ?? null, ageDays: days(pack?.updatedAt) } : null
  return { dir, game, wiki, notes, ...(broken.length ? { broken } : {}), ...(interrupted.length ? { interrupted } : {}) }
}

/**
 * Runs the knowledge CLI of the install's MCP package. `onLine(stream, line)` gets its output lines.
 * Returns { code, skipped? }: skipped = 'notBuilt' when the MCP package has no build yet.
 */
export function runKnowledgeCli(root, args, { env = process.env, platform = process.platform, execPath = process.execPath, spawnImpl = spawn, onLine = () => {} } = {}) {
  const cli = knowledgeCliFor(root)
  if (!fs.existsSync(cli)) return Promise.resolve({ code: 1, skipped: 'notBuilt', cli })
  const childEnvVars = childEnv('helper', env, { platform })
  // Görev 30: a packaged install names the library folder explicitly (its root may come from --root; the MCP package
  // would otherwise work the data root out again).
  if (env.MCMATE_KNOWLEDGE_DIR || PACKAGED) childEnvVars.MCMATE_KNOWLEDGE_DIR = knowledgeDirFor(root, env)
  // Görev 39: `mcmate setup` asks for '@progress' lines (shown as a progress bar).
  if (env.MCMATE_PROGRESS === '1') childEnvVars.MCMATE_PROGRESS = '1'
  // The child runs in the install root; a packaged one may not exist before the first command that writes there.
  if (!fs.existsSync(root)) ensureRoot(root)
  return new Promise((resolve) => {
    const child = spawnImpl(execPath, [cli, ...args], { cwd: root, env: childEnvVars, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const pipe = (stream, name) => {
      let buf = ''
      stream?.on('data', (d) => {
        buf += d.toString('utf8')
        let i
        while ((i = buf.indexOf('\n')) >= 0) { onLine(name, buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1) }
      })
      stream?.on('end', () => { if (buf) onLine(name, buf) })
    }
    pipe(child.stdout, 'out')
    pipe(child.stderr, 'err')
    child.on('error', (e) => resolve({ code: 1, error: e.message }))
    child.on('close', (code) => resolve({ code: code ?? 1 }))
  })
}
