// Görev 27 (B3): Microsoft token cache alignment in the connection plan. `mcmate login` writes the cache into
// <install root>/data/ms-cache (or MCMATE_MS_CACHE_DIR / server.microsoftLogin.cacheDir, relative to the install root)
// with the key server.username || 'mcmate-bot'; the MCP opens it with Authflow(MINECRAFT_USERNAME,
// MINECRAFT_PROFILES_FOLDER). The plan must hand the MCP exactly those. Temp folders only, nothing is started.
// The cross-package contract (CLI writes, MCP finds) is tools/test/g27-ms-cache.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type McpProfilDosyasi } from '../config.js'
import { MS_CACHE_ENV, MS_DEFAULT_USER_KEY, connectionPlan, installRootOf, msLoginCache } from '../settings/connection.js'

const PROFILES: McpProfilDosyasi = {
  varsayilan: 'yerel',
  komut: 'node',
  argumanlar: ['mcp/dist/mcp-server.js', '--fast'],
  profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'McmateBot', SERVER_PROFILE: 'local', AGENT_DB: 'bot/data/agent-local.sqlite' } },
}

/** Open-source shaped checkout: <checkout>/packages/supervisor/package.json. */
function ossCheckout(): { checkout: string; packages: string } {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g27-ms-'))
  fs.mkdirSync(path.join(checkout, 'packages', 'supervisor'), { recursive: true })
  fs.writeFileSync(path.join(checkout, 'packages', 'supervisor', 'package.json'), '{}')
  return { checkout, packages: path.join(checkout, 'packages') }
}

const local = (srv: object, root: string, env: NodeJS.ProcessEnv = {}, installRoot?: string) =>
  connectionPlan({ profiles: PROFILES, server: { host: '127.0.0.1', ...srv }, real: false, useSettingsServer: true, root, env, ...(installRoot ? { installRoot } : {}) })

test('Microsoft, defaults: the MCP gets <checkout>/data/ms-cache (absolute) and the login key', () => {
  const { checkout, packages } = ossCheckout()
  const p = local({ auth: 'microsoft' }, packages, {}, checkout)
  assert.equal(p.env.MINECRAFT_AUTH, 'microsoft')
  assert.equal(p.env.MINECRAFT_PROFILES_FOLDER, path.join(checkout, 'data', 'ms-cache'))
  assert.equal(p.env.MINECRAFT_USERNAME, MS_DEFAULT_USER_KEY)
  assert.equal(MS_DEFAULT_USER_KEY, 'mcmate-bot')
  // Callers that pass only the package root (doctor, plugin launcher) get the same folder.
  assert.equal(local({ auth: 'microsoft' }, packages).env.MINECRAFT_PROFILES_FOLDER, path.join(checkout, 'data', 'ms-cache'))
  assert.equal(installRootOf(packages), checkout)
})

test('Microsoft: a relative cacheDir resolves against the checkout, not packages/; absolute and env override', () => {
  const { checkout, packages } = ossCheckout()
  assert.equal(local({ auth: 'microsoft', microsoftLogin: { cacheDir: 'data/ms' } }, packages).env.MINECRAFT_PROFILES_FOLDER, path.join(checkout, 'data', 'ms'))
  const abs = path.join(checkout, 'elsewhere', 'cache')
  assert.equal(local({ auth: 'microsoft', microsoftLogin: { cacheDir: abs } }, packages).env.MINECRAFT_PROFILES_FOLDER, abs)
  const envDir = path.join(checkout, 'from-env')
  assert.equal(local({ auth: 'microsoft', microsoftLogin: { cacheDir: 'data/ms' } }, packages, { [MS_CACHE_ENV]: ` ${envDir} ` }).env.MINECRAFT_PROFILES_FOLDER, envDir)
  assert.equal(local({ auth: 'microsoft' }, packages, { [MS_CACHE_ENV]: 'rel/cache' }).env.MINECRAFT_PROFILES_FOLDER, path.join(checkout, 'rel', 'cache'))
})

test('Microsoft: an explicit server.username is the key on both sides', () => {
  const { packages } = ossCheckout()
  const p = local({ auth: 'microsoft', username: 'BlueBot' }, packages)
  assert.equal(p.env.MINECRAFT_USERNAME, 'BlueBot')
  assert.deepEqual(msLoginCache({ username: 'BlueBot' }, '/r', {}).userKey, 'BlueBot')
  assert.deepEqual(msLoginCache({}, '/r', {}).userKey, 'mcmate-bot')
})

test('Microsoft on a remote server: same folder and key; the learned in-game name is still required', () => {
  const { checkout, packages } = ossCheckout()
  const host = 'play.example.invalid'
  const p = connectionPlan({
    profiles: PROFILES, real: true, useSettingsServer: true, root: packages, installRoot: checkout, env: {},
    server: { host, auth: 'microsoft', ownerPermission: { confirmed: true, host } }, approvalFile: path.join(checkout, 'config.json'), botName: 'BlueBot',
  })
  assert.equal(p.ad, 'gercek')
  assert.equal(p.env.MINECRAFT_PROFILES_FOLDER, path.join(checkout, 'data', 'ms-cache'))
  assert.equal(p.env.MINECRAFT_USERNAME, 'mcmate-bot')
})

test('offline, profile-only (private layout) and MCMATE_MS_CACHE_LEGACY=1 keep the old plan', () => {
  const { checkout, packages } = ossCheckout()
  const off = local({ auth: 'offline' }, packages)
  assert.equal(off.env.MINECRAFT_PROFILES_FOLDER, undefined)
  assert.equal(off.env.MINECRAFT_USERNAME, 'McmateBot')
  // Old: folder only with an explicit cacheDir, resolved against the package root; user name from the profile.
  const legacy = local({ auth: 'microsoft', microsoftLogin: { cacheDir: 'data/ms' } }, packages, { MCMATE_MS_CACHE_LEGACY: '1' })
  assert.equal(legacy.env.MINECRAFT_PROFILES_FOLDER, path.join(packages, 'data', 'ms'))
  assert.equal(legacy.env.MINECRAFT_USERNAME, 'McmateBot')
  assert.equal(local({ auth: 'microsoft' }, packages, { MCMATE_MS_CACHE_LEGACY: '1' }).env.MINECRAFT_PROFILES_FOLDER, undefined)
  // Private layout: settings.server is not used, the 'gercek' profile decides (folder and key unchanged).
  const priv: McpProfilDosyasi = {
    ...PROFILES,
    profiller: { ...PROFILES.profiller, gercek: { MINECRAFT_HOST: 'play.example.invalid', MINECRAFT_AUTH: 'microsoft', MINECRAFT_USERNAME: 'private-bot', MINECRAFT_PROFILES_FOLDER: 'secret/ms-folder', SERVER_PROFILE: 'public_strict' } },
  }
  const approval = path.join(checkout, 'approval.txt')
  fs.writeFileSync(approval, 'x')
  const pp = connectionPlan({ profiles: priv, server: { auth: 'microsoft' }, real: true, useSettingsServer: false, root: checkout, legacyApprovalFile: approval, botName: 'BlueBot', env: {} })
  assert.equal(pp.env.MINECRAFT_USERNAME, 'private-bot')
  assert.equal(pp.env.MINECRAFT_PROFILES_FOLDER, path.join(checkout, 'secret', 'ms-folder'))
  // A private checkout root (no packages/) is its own install root.
  assert.equal(installRootOf(checkout), checkout)
})
