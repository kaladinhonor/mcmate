// `mcmate logs`: tail / follow the newest log file of this install, or delete old log files (TASARIM §14).
// Log folders (whichever exist): <root>/.runtime/logs (`start --detach` output), the supervisor log folder of either
// layout, <root>/loglar in the private checkout, and the MCP server's file log (Görev 26: its default is
// <mcp package>/../loglar/mcp, see packages/mcp/src/mcp-log.ts DEFAULT_LOG_DIR; MCMATE_LOG_DIR and
// MCMATE_SUPERVISOR_LOG move them, e.g. to <root>/data/logs in the Docker image). Only top-level files are considered.
import fs from 'node:fs'
import path from 'node:path'
import { PROCESS_FILE_NAME, runtimeLogDir } from './runtime.mjs'

const LOG_FILE = /\.(log|jsonl|txt)$/i
const KEEP = [/\.pid$/i, new RegExp(`^${PROCESS_FILE_NAME.replace('.', '\\.')}$`), /^ms-giris-durum\.json$/i]

const OFF = new Set(['0', 'off', 'false', 'no'])
/** A log folder named by an environment variable (absolute, or relative to the root); null when unset or switched off. */
function envDir(root, value) {
  const v = String(value ?? '').trim()
  return v && !OFF.has(v.toLowerCase()) ? path.resolve(root, v) : null
}
const existingDirs = (list) => {
  const seen = new Set()
  return list.filter((d) => {
    if (!d) return false
    const key = process.platform === 'win32' ? path.resolve(d).toLowerCase() : path.resolve(d)
    if (seen.has(key)) return false
    seen.add(key)
    try { return fs.statSync(d).isDirectory() } catch { return false }
  })
}

/** Folders `mcmate logs` tails by default (supervisor and `start --detach` output). */
export function logDirs(root, env = {}) {
  return existingDirs([
    runtimeLogDir(root),
    path.join(root, 'supervisor', 'loglar', 'surec'),
    path.join(root, 'supervisor', 'loglar'),
    path.join(root, 'packages', 'supervisor', 'loglar'),
    path.join(root, 'loglar'),
    path.join(root, 'data', 'logs'),
    path.join(root, 'data', 'logs', 'supervisor'),
    envDir(root, env?.MCMATE_SUPERVISOR_LOG),
  ])
}

/**
 * Görev 26 (class 2): the MCP server's file log folders. Private layout <root>/loglar/mcp, open-source layout
 * <root>/packages/loglar/mcp (the MCP default is <mcp package>/../loglar/mcp), the Docker image's <root>/data/logs/mcp,
 * and MCMATE_LOG_DIR (older name MCAI_LOG_DIR) when the caller passes its environment. `mcmate logs --delete` cleans them too; the default tail
 * does not pick them (the MCP log is always the newest file), `mcmate logs --file mcp` does.
 */
export function mcpLogDirs(root, env = {}) {
  return existingDirs([
    path.join(root, 'loglar', 'mcp'),
    path.join(root, 'packages', 'loglar', 'mcp'),
    path.join(root, 'data', 'logs', 'mcp'),
    envDir(root, env?.MCMATE_LOG_DIR ?? env?.MCAI_LOG_DIR),
  ])
}

/** [{ file, name, size, mtimeMs }] newest first. `mcp: true` adds the MCP server's log folders. */
export function listLogFiles(root, { mcp = false, env = {} } = {}) {
  const out = []
  for (const d of existingDirs([...logDirs(root, env), ...(mcp ? mcpLogDirs(root, env) : [])])) {
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isFile() || !LOG_FILE.test(e.name)) continue
      const file = path.join(d, e.name)
      try { const st = fs.statSync(file); out.push({ file, name: e.name, size: st.size, mtimeMs: st.mtimeMs }) } catch {}
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** Picks the newest file, or the newest whose name contains `filter` (a filter also searches the MCP log folders). */
export function pickLogFile(root, filter, { env = {} } = {}) {
  const all = listLogFiles(root, { mcp: Boolean(filter), env })
  return (filter ? all.filter((f) => f.name.toLowerCase().includes(String(filter).toLowerCase())) : all)[0] ?? null
}

/** Last `n` lines of a file (reads at most `maxBytes` from the end). */
export function tailLines(file, n, maxBytes = 1024 * 1024) {
  const size = fs.statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString('utf8').split(/\r?\n/)
    if (lines.at(-1) === '') lines.pop()
    if (start > 0) lines.shift() // first line may be cut
    return n > 0 ? lines.slice(-n) : []
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Prints lines appended to `file` until `signal` aborts. Polls (works the same on every OS and on network drives).
 * A truncated / rotated file is read again from the start.
 */
export async function followFile(file, { onLine, signal, intervalMs = 500, from } = {}) {
  let pos = from ?? fs.statSync(file).size
  let rest = ''
  while (!signal?.aborted) {
    await new Promise((r) => {
      // Görev 20 A45: the abort listener is removed when the timer fires (one listener per round piled up).
      const onAbort = () => { clearTimeout(tm); r() }
      const tm = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); r() }, intervalMs)
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
    let size
    try { size = fs.statSync(file).size } catch { continue }
    if (size < pos) pos = 0
    if (size === pos) continue
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(size - pos)
      fs.readSync(fd, buf, 0, buf.length, pos)
      pos = size
      const parts = (rest + buf.toString('utf8')).split(/\r?\n/)
      rest = parts.pop() ?? ''
      for (const l of parts) onLine(l)
    } finally {
      fs.closeSync(fd)
    }
  }
  if (rest) onLine(rest)
}

/** Deletes log files older than `days` (never *.pid or the runtime process file). Returns deleted paths. */
export function deleteOldLogs(root, { days = 14, now = Date.now(), dryRun = false, env = {} } = {}) {
  const limit = now - days * 86_400_000
  const deleted = []
  // Görev 26: the MCP server's log files are cleaned too (they were never listed in the open-source layout).
  // MCMATE_LOGS_DELETE_MCP=0 (in `env`) keeps the older scope.
  for (const f of listLogFiles(root, { mcp: env?.MCMATE_LOGS_DELETE_MCP !== '0', env })) {
    if (f.mtimeMs >= limit || KEEP.some((re) => re.test(f.name))) continue
    if (!dryRun) { try { fs.rmSync(f.file) } catch { continue } }
    deleted.push(f.file)
  }
  return deleted
}
