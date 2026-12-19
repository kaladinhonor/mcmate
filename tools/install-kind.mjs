// Install kind and the default install (data) root (Görev 30).
//
// A source checkout keeps its settings and data in the checkout, exactly as before. A packaged install
// (`npm i -g mcmate`, `npx mcmate`: the code sits inside a node_modules folder and has no .git) never writes into
// its own folder; its root is the user's data folder:
//   Windows  %APPDATA%\mcmate                      (APPDATA unset or relative: <home>\AppData\Roaming\mcmate)
//   macOS    ~/Library/Application Support/mcmate
//   Linux    $XDG_DATA_HOME/mcmate                 (unset or relative: ~/.local/share/mcmate)
// --root and MCMATE_ROOT always win (tools/mcmate/config-store.mjs resolveRoot). The packages (supervisor, MCP
// server, voice bridge) repeat the same rule for a process started without MCMATE_ROOT; a contract test keeps the
// copies equal.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The folder that holds tools/ (the checkout, or the installed package folder). */
export const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const APP_DIR_NAME = 'mcmate'
/** npm package name and GitHub repository of the open-source release (update check, `mcmate update`). */
export const NPM_PACKAGE = 'mcmate'
export const GITHUB_REPO = 'kaladinhonor/mcmate'

const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix)

/** The user's data folder for mcmate on `platform` (pure: env and home are passed in). */
export function userDataRoot({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = pathFor(platform)
  const abs = (v) => {
    const s = String(v ?? '').trim()
    return s && p.isAbsolute(s) ? s : ''
  }
  if (platform === 'win32') return p.join(abs(env.APPDATA) || p.join(home, 'AppData', 'Roaming'), APP_DIR_NAME)
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', APP_DIR_NAME)
  return p.join(abs(env.XDG_DATA_HOME) || p.join(home, '.local', 'share'), APP_DIR_NAME)
}

/**
 * How this copy of mcmate was installed, from the code folder alone (no process is started):
 *   'git'    a clone (`.git` in the real code folder; also `npm link` / `npm i -g .` of a clone, which point at it)
 *   'npx'    npm's exec cache (`.../_npx/<hash>/node_modules/mcmate`)
 *   'npm'    an npm install (global or inside a project): the real code folder is inside node_modules
 *   'source' a source tree without .git (an unpacked archive)
 */
export function installKind({ codeRoot = CODE_ROOT, exists = fs.existsSync, realpath = (p) => fs.realpathSync.native(p) } = {}) {
  let real = codeRoot
  try { real = realpath(codeRoot) } catch {}
  if (exists(path.join(real, '.git')) || exists(path.join(codeRoot, '.git'))) return 'git'
  const parts = real.split(/[\\/]+/)
  if (!parts.includes('node_modules')) return 'source'
  return parts.includes('_npx') ? 'npx' : 'npm'
}

/** True for the kinds that must not write into their own folder. */
export function isPackagedKind(kind) {
  return kind === 'npm' || kind === 'npx'
}

/** Root used when neither --root nor MCMATE_ROOT is given: the checkout, or the user data folder when packaged. */
export function defaultRoot({ codeRoot = CODE_ROOT, exists, realpath, platform, env, home } = {}) {
  const kind = installKind({ codeRoot, ...(exists ? { exists } : {}), ...(realpath ? { realpath } : {}) })
  if (!isPackagedKind(kind)) return codeRoot
  return userDataRoot({ ...(platform ? { platform } : {}), ...(env ? { env } : {}), ...(home ? { home } : {}) })
}

/** The open-source package version (root package.json named mcmate), or null (private layout, unreadable file). */
export function packageVersion(codeRoot = CODE_ROOT) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(codeRoot, 'package.json'), 'utf8').replace(/^﻿/, ''))
    return pkg?.name === NPM_PACKAGE && typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}
