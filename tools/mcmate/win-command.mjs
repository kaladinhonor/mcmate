// Görev 41 B2: run a command-line program on Windows the way a shell would find it, without a shell for .exe files.
//
// Node's spawn (no shell) finds only .exe/.com files on Windows, so a `colab.cmd` (or .bat) on PATH gives ENOENT.
//   resolveWindowsCommand(name, env)  PATH + PATHEXT search in two passes for a bare name (Görev 41 EK): first an
//                                     .exe/.com anywhere on PATH (PATH order, PATHEXT order inside a folder), only then
//                                     a .cmd/.bat. So a wrapper .cmd early on PATH (e.g. one that runs colab inside WSL,
//                                     which cannot see Windows paths) never hides the pip-installed colab.exe; that is
//                                     also what 0.2.1 picked (Node finds .exe/.com only). Other PATHEXT entries (.ps1,
//                                     .vbs, .js ...) are never picked for a bare name. A name with its extension or with
//                                     a folder part is checked as given. The current folder is NOT searched (cmd.exe
//                                     would, a program started by mcmate must not pick up a file from there), and
//                                     neither is a relative PATH entry (`.`, `bin`, `\\x` without a drive; Codex 11
//                                     E07): only absolute folders (C:\..., \\server\share\...).
//   cmdShimCommand(file, args, env)   what to spawn for a .cmd/.bat: `cmd.exe /d /s /c "<line>"` with
//                                     windowsVerbatimArguments, every argument quoted for the program's argv parser and
//                                     every cmd meta character escaped with ^ twice: once for `cmd /c`, once for the
//                                     `%*` line inside the .cmd that passes the arguments on (the method of cross-spawn,
//                                     https://qntm.org/cmd; no new dependency).
// A line break cannot be passed through cmd.exe at all; such an argument is refused.
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'
/** cmd.exe meta characters (cross-spawn's list): escaped with ^. */
const META = /([()\][%!^"`<>&|;, *?])/g

/** env[name] with Windows' case-insensitive names (`Path`, `PATH`, `ComSpec`). */
export function envGet(env, name) {
  if (!env) return undefined
  if (env[name] !== undefined) return env[name]
  const up = name.toUpperCase()
  const k = Object.keys(env).find((x) => x.toUpperCase() === up)
  return k === undefined ? undefined : env[k]
}

/**
 * An absolute folder: a drive letter with a separator, or a UNC path. (The search runs for real only on Windows; on
 * another host, where tests run it, that host's absolute folders count too.)
 */
const isAbsDir = (d) => /^[A-Za-z]:[\\/]/.test(d) || /^[\\/]{2}[^\\/]/.test(d) || (process.platform !== 'win32' && path.posix.isAbsolute(d))
/** Join in the style of the folder: a drive/UNC folder takes Windows separators even when the host is not Windows (tests). */
const joinDir = (d, n) => (/^[A-Za-z]:[\\/]/.test(d) || /^[\\/]{2}[^\\/]/.test(d) ? path.win32.join(d, n) : path.join(d, n))
const isFile = (f) => { try { return fs.statSync(f).isFile() } catch { return false } }

/** → { file, shell } (shell: a .cmd/.bat that needs cmd.exe) or null when nothing is found. */
export function resolveWindowsCommand(name, env = {}, { exists = isFile, delimiter = ';' } = {}) {
  const n = String(name ?? '').trim().replace(/^"(.*)"$/, '$1')
  if (!n) return null
  const exts = String(envGet(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').map((e) => e.trim().toLowerCase()).filter((e) => e.startsWith('.'))
  const ext = path.extname(n).toLowerCase()
  const explicit = Boolean(ext && exts.includes(ext))
  const hasDir = /[\\/]/.test(n) || path.win32.isAbsolute(n)
  const dirs = hasDir ? [''] : String(envGet(env, 'PATH') ?? '').split(delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(isAbsDir)
  const shellOf = (f) => /\.(cmd|bat)$/i.test(f)
  // explicit extension: as given, in PATH order
  const passes = explicit ? [[null]] : [exts.filter((e) => e === '.exe' || e === '.com'), exts.filter((e) => e === '.cmd' || e === '.bat')]
  for (const pass of passes) {
    for (const d of dirs) {
      const base = d ? joinDir(d, n) : n
      for (const e of pass) { const f = e === null ? base : `${base}${e}`; if (exists(f)) return { file: f, shell: shellOf(f) } }
    }
  }
  return null
}

/** One argument for a .cmd/.bat started through `cmd.exe /d /s /c`: argv quoting, then ^ escaping twice. */
export function quoteCmdArg(arg) {
  let a = String(arg)
  if (/[\r\n\0]/.test(a)) throw new Error('an argument for a .cmd/.bat program cannot contain a line break')
  // backslashes before a quote and at the end (before the closing quote) are doubled, quotes become \"
  a = a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
  return `"${a}"`.replace(META, '^$1').replace(META, '^$1')
}

/** The program path itself is read by `cmd /c` once: one level of ^. */
export const escapeCmdName = (file) => path.win32.normalize(String(file)).replace(META, '^$1')

/** → { command, args, options } for spawn: cmd.exe running the .cmd/.bat `file` with `args`. */
export function cmdShimCommand(file, args, env = {}) {
  const line = [escapeCmdName(file), ...args.map(quoteCmdArg)].join(' ')
  return { command: envGet(env, 'ComSpec') || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } }
}
