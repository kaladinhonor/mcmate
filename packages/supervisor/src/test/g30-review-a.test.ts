// Görev 30 REVIEW-A: importing config.js in a packaged install (npm / npx) must not create folders in the default data
// folder. The CLI imports it as well (tools/mcmate/mcp-launch.mjs loads settings/connection.js), so a read-only command
// (`mcmate --help`) or a run with --root naming another root used to create <user data folder>/mcmate/bot.
// The compiled supervisor is copied into a temporary node_modules/mcmate layout and imported in a child process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { userDataRoot } from '../settings/paths.js'

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG = path.resolve(DIST, '..')
/** The node_modules folder the supervisor's dependencies resolve from (its own, or the workspace root's when hoisted). */
function depsDir(): string | null {
  for (let dir = PKG; ;) {
    if (fs.existsSync(path.join(dir, 'node_modules', 'zod', 'package.json'))) return path.join(dir, 'node_modules')
    const up = path.dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

function packagedCopy(deps: string): { tmp: string; config: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g30-review-a-sup-'))
  const code = path.join(tmp, 'node_modules', 'mcmate')
  const sup = path.join(code, 'packages', 'supervisor')
  fs.mkdirSync(sup, { recursive: true })
  fs.writeFileSync(path.join(code, 'package.json'), JSON.stringify({ name: 'mcmate', version: '0.0.0-test', type: 'module' }))
  fs.copyFileSync(path.join(PKG, 'package.json'), path.join(sup, 'package.json'))
  fs.cpSync(DIST, path.join(sup, 'dist'), { recursive: true, filter: (s) => path.basename(s) !== 'test' || path.dirname(s) !== DIST })
  // Dependencies (zod, ...) of the supervisor: linked, not copied.
  fs.symlinkSync(deps, path.join(code, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  return { tmp, config: path.join(sup, 'dist', 'config.js') }
}

function importIn(config: string, env: NodeJS.ProcessEnv): void {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(config).href)})`], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  assert.equal(r.status, 0, `import failed: ${r.stderr}`)
}

test('review-a: a packaged config.js import without a root variable creates nothing in the default data folder', (t) => {
  const deps = depsDir()
  if (!deps) { t.skip('supervisor dependencies are not installed here'); return }
  const { tmp, config } = packagedCopy(deps)
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: path.join(tmp, 'appdata'), HOME: path.join(tmp, 'home'), USERPROFILE: path.join(tmp, 'home'), XDG_DATA_HOME: path.join(tmp, 'xdg') }
    delete env.MCMATE_ROOT
    delete env.MCAI_KOK
    importIn(config, env)
    const data = userDataRoot({ env, home: path.join(tmp, 'home') })
    assert.ok(path.relative(tmp, data) && !path.relative(tmp, data).startsWith('..'), `data folder inside the temp folder: ${data}`)
    assert.equal(fs.existsSync(data), false, `created by the import: ${data}`)

    // The supervisor and the event hub get their root from `mcmate` (MCMATE_ROOT): there the bot folder (working folder
    // of the model processes) is created as before.
    const given = path.join(tmp, 'given-root')
    importIn(config, { ...env, MCMATE_ROOT: given })
    assert.equal(fs.existsSync(path.join(given, 'bot')), true, 'bot folder of the root handed over')
  } finally {
    // The link first (never recurse into the real node_modules), then the copy.
    try { fs.unlinkSync(path.join(tmp, 'node_modules', 'mcmate', 'node_modules')) } catch { try { fs.rmdirSync(path.join(tmp, 'node_modules', 'mcmate', 'node_modules')) } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
