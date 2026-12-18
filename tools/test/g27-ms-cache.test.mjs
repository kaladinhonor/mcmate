// Görev 27 (B3): contract between `mcmate login --microsoft` (tools/mcmate/ms-login.mjs) and the bot's MCP.
// The CLI writes the prismarine-auth token cache; the MCP later opens it through minecraft-protocol as
// Authflow(MINECRAFT_USERNAME, MINECRAFT_PROFILES_FOLDER || ~/.minecraft/nmp-cache) with the env the connection plan
// (supervisor settings/connection.js) gives it. prismarine-auth names the files <sha1(key)[0..6]>_<flow>-cache.json,
// so folder AND key must be the same on both sides or the bot answers AUTH_REQUIRED on a fresh open-source install.
// Fake login flow in temp folders; nothing touches the network or a real account.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { DEFAULT_USER_KEY, MS_CACHE_ENV, msCacheStatus, resolveMsPaths, runMicrosoftLogin } from '../mcmate/ms-login.mjs'
import { ROOT, importSup } from './layout.mjs'

const CONNECTION = await importSup('settings/connection.js')
const NO_BUILD = CONNECTION ? false : 'supervisor not built (settings/connection.js); MCMATE_TEST_REQUIRE_BUILD=1 makes this an error'

/** MCP package folder in this checkout (open-source layout first). */
const MCP_PKG = [path.join(ROOT, 'packages', 'mcp'), path.join(ROOT, 'minecraft-agent-mcp')].find((d) => fs.existsSync(path.join(d, 'package.json')))
/** The shipped open-source MCP profiles (the private repository keeps them in the export overlay). */
const OSS_PROFILES = [path.join(ROOT, 'packages', 'bot', 'mcp-profiles.json'), path.join(ROOT, 'oss', 'overlay', 'packages', 'bot', 'mcp-profiles.json')].find((f) => fs.existsSync(f))

const missing = (what) => {
  if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`${what} missing (run npm ci / npm run build)`)
  return null
}

/** prismarine-auth's cache file name for a key (src/MicrosoftAuthFlow.js + src/common/Util.js createHash). */
const cacheFile = (folder, key, flow = 'live') => path.join(folder, `${crypto.createHash('sha1').update(key ?? '', 'binary').digest('hex').substr(0, 6)}_${flow}-cache.json`)

/** Fake Authflow that writes the cache files exactly where prismarine-auth would. */
function fakeAuth() {
  const created = []
  class Authflow {
    constructor(user, cache, options) {
      this.user = user
      this.cache = cache
      this.options = options
      created.push(this)
    }
    async getMinecraftJavaToken() {
      for (const flow of ['live', 'xbl', 'mca']) fs.writeFileSync(cacheFile(this.cache, this.user, flow), '{}')
      return { profile: { name: 'CacheBot' } }
    }
  }
  return { auth: { Authflow, Titles: { MinecraftJava: 'java', MinecraftNintendoSwitch: 'switch' } }, created }
}

/** Open-source shaped checkout with the shipped MCP profiles. */
function ossCheckout() {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g27-mscache-'))
  for (const d of ['packages/supervisor', 'packages/mcp', 'packages/bot']) fs.mkdirSync(path.join(checkout, ...d.split('/')), { recursive: true })
  fs.writeFileSync(path.join(checkout, 'packages', 'supervisor', 'package.json'), '{}')
  fs.copyFileSync(OSS_PROFILES, path.join(checkout, 'packages', 'bot', 'mcp-profiles.json'))
  return { checkout, packages: path.join(checkout, 'packages'), profiles: JSON.parse(fs.readFileSync(OSS_PROFILES, 'utf8')) }
}

/** What the MCP opens: minecraft-protocol validateOptions + new Authflow(options.username, options.profilesFolder). */
function mcpOpens(planEnv, authSettings) {
  const folder = authSettings?.profilesFolder ?? (planEnv.MINECRAFT_AUTH === 'microsoft' ? planEnv.MINECRAFT_PROFILES_FOLDER : undefined)
  return { key: planEnv.MINECRAFT_USERNAME ?? 'Agent', folder: folder ?? path.join(os.homedir(), '.minecraft', 'nmp-cache') }
}

async function mcpAuthSettings(env) {
  const f = MCP_PKG && path.join(MCP_PKG, 'dist', 'server-profile.js')
  if (!f || !fs.existsSync(f)) return missing('compiled MCP server-profile.js')
  return (await import(pathToFileURL(f).href)).resolveAuthSettings(env)
}

/** One login + start, the way `mcmate login --microsoft` and `mcmate start` (supervisor index.ts) do it. */
async function loginThenPlan({ server, env = {}, installRootKnown = true }) {
  const { checkout, packages, profiles } = ossCheckout()
  const config = { version: 1, server }
  const { auth, created } = fakeAuth()
  const code = await runMicrosoftLogin({ t: (k) => k, out: () => {}, err: () => {}, root: checkout, config, env, auth, loginOptions: { sleep: async () => {} } })
  assert.equal(code, 0)
  assert.equal(created.length, 1)
  const plan = CONNECTION.connectionPlan({ profiles, server, real: false, useSettingsServer: true, root: packages, ...(installRootKnown ? { installRoot: checkout } : {}), env })
  const opens = mcpOpens(plan.env, await mcpAuthSettings(plan.env))
  return { checkout, packages, cli: { key: created[0].user, folder: created[0].cache }, plan, opens }
}

test('library contract: minecraft-protocol opens the cache as Authflow(username, profilesFolder); the file name hash matches', () => {
  if (!MCP_PKG) return missing('MCP package')
  const req = createRequire(path.join(MCP_PKG, 'package.json'))
  let src
  try { src = fs.readFileSync(req.resolve('minecraft-protocol/src/client/microsoftAuth.js'), 'utf8') } catch { return missing('minecraft-protocol') }
  assert.match(src, /new PrismarineAuth\(options\.username, options\.profilesFolder/, 'the MCP cache key is the bot user name')
  assert.match(src, /options\.profilesFolder = path\.join\(minecraftFolderPath, 'nmp-cache'\)/, 'without a folder the MCP looks in ~/.minecraft/nmp-cache')
  let util
  // prismarine-auth is minecraft-protocol's dependency; its main is index.js, the helper lives in src/common/Util.js.
  let utilFile
  try { utilFile = path.join(path.dirname(createRequire(req.resolve('minecraft-protocol/package.json')).resolve('prismarine-auth/package.json')), 'src', 'common', 'Util.js') } catch { return missing('prismarine-auth') }
  util = createRequire(utilFile)(utilFile)
  for (const k of ['mcmate-bot', 'McmateBot', 'BlueBot']) assert.equal(path.basename(cacheFile('.', k)), `${util.createHash(k)}_live-cache.json`)
  assert.notEqual(path.basename(cacheFile('.', 'mcmate-bot')), path.basename(cacheFile('.', 'McmateBot')), 'different keys, different files')
})

test('MCP source passes MINECRAFT_USERNAME and MINECRAFT_PROFILES_FOLDER straight to createBot', () => {
  const src = MCP_PKG && path.join(MCP_PKG, 'src')
  if (!src || !fs.existsSync(src)) return missing('MCP sources')
  const conn = fs.readFileSync(path.join(src, 'body', 'connection.ts'), 'utf8')
  assert.match(conn, /username: body\.options\.username,/)
  assert.match(conn, /profilesFolder: body\.options\.profilesFolder,/)
  const server = fs.readFileSync(path.join(src, 'mcp-server.ts'), 'utf8')
  assert.match(server, /username: process\.env\.MINECRAFT_USERNAME/)
  assert.match(server, /profilesFolder: authSettings\.profilesFolder/)
})

test('fresh open-source install (auth microsoft, nothing else): the MCP finds the cache the login wrote', { skip: NO_BUILD }, async () => {
  const r = await loginThenPlan({ server: { auth: 'microsoft' } })
  assert.equal(r.cli.key, DEFAULT_USER_KEY)
  assert.equal(r.cli.folder, path.join(r.checkout, 'data', 'ms-cache'))
  assert.deepEqual(r.opens, r.cli)
  assert.ok(fs.existsSync(cacheFile(r.opens.folder, r.opens.key)), 'the file the MCP opens exists')
  assert.equal(msCacheStatus(r.opens.folder).present, true)
})

test('explicit server.username, relative cacheDir and MCMATE_MS_CACHE_DIR: still one folder and one key', { skip: NO_BUILD }, async () => {
  const named = await loginThenPlan({ server: { auth: 'microsoft', username: 'BlueBot' } })
  assert.equal(named.cli.key, 'BlueBot')
  assert.deepEqual(named.opens, named.cli)

  const rel = await loginThenPlan({ server: { auth: 'microsoft', microsoftLogin: { cacheDir: 'data/ms' } } })
  assert.equal(rel.cli.folder, path.join(rel.checkout, 'data', 'ms'), 'relative to the checkout, not packages/')
  assert.deepEqual(rel.opens, rel.cli)

  const envDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g27-msenv-')), 'cache')
  const fromEnv = await loginThenPlan({ server: { auth: 'microsoft', microsoftLogin: { cacheDir: 'data/ms' } }, env: { [MS_CACHE_ENV]: envDir } })
  assert.equal(fromEnv.cli.folder, envDir)
  assert.deepEqual(fromEnv.opens, fromEnv.cli)

  // Callers that know only the package root (doctor, plugin launcher) resolve the same folder.
  const pkgOnly = await loginThenPlan({ server: { auth: 'microsoft' }, installRootKnown: false })
  assert.deepEqual(pkgOnly.opens, pkgOnly.cli)
  for (const r of [named, rel, fromEnv, pkgOnly]) assert.ok(fs.existsSync(cacheFile(r.opens.folder, r.opens.key)))
})

test('MCMATE_MS_CACHE_LEGACY=1 restores the old (mismatched) behaviour: this test would catch the bug', { skip: NO_BUILD }, async () => {
  const r = await loginThenPlan({ server: { auth: 'microsoft' }, env: { MCMATE_MS_CACHE_LEGACY: '1' } })
  assert.equal(r.cli.key, DEFAULT_USER_KEY)
  assert.equal(r.plan.env.MINECRAFT_USERNAME, 'McmateBot', 'old plan: the profile user name is the key')
  assert.equal(r.plan.env.MINECRAFT_PROFILES_FOLDER, undefined, 'old plan: no folder without cacheDir')
  assert.notDeepEqual(r.opens, r.cli)
  assert.equal(fs.existsSync(cacheFile(r.opens.folder, r.opens.key)) && r.opens.folder === r.cli.folder, false)
})

test('private bridge defaults keep their own folder and key (private layout unchanged)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g27-mspriv-'))
  const defaults = { cacheDir: path.join(root, 'private-cache'), nameFile: path.join(root, 'name.txt'), userKey: 'private-bot' }
  const p = resolveMsPaths({ root, config: { server: { auth: 'microsoft', username: 'BlueBot' } }, env: {}, defaults })
  assert.equal(p.userKey, 'private-bot')
  assert.equal(p.cacheDir, defaults.cacheDir)
  assert.equal(resolveMsPaths({ root, config: null, env: {} }).userKey, DEFAULT_USER_KEY)
  assert.equal(resolveMsPaths({ root, config: { server: { username: 'BlueBot' } }, env: { MCMATE_MS_CACHE_LEGACY: '1' } }).userKey, DEFAULT_USER_KEY)
})

test('cache presence counts only the files of the key the bot will use (an older key is not a login)', async () => {
  const { msCacheStatus, msCacheHash } = await import('../mcmate/ms-login.mjs')
  const fsm = await import('node:fs')
  const osm = await import('node:os')
  const pm = await import('node:path')
  const dir = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'g27-mskey-'))
  try {
    fsm.writeFileSync(pm.join(dir, `${msCacheHash('OldName')}_live-cache.json`), '{}')
    assert.equal(msCacheStatus(dir).present, true, 'without a key any cache file counts (old behaviour)')
    assert.equal(msCacheStatus(dir, 'NewName').present, false, 'a cache under another key is not found')
    fsm.writeFileSync(pm.join(dir, `${msCacheHash('NewName')}_live-cache.json`), '{}')
    assert.equal(msCacheStatus(dir, 'NewName').present, true)
    assert.equal(msCacheHash('mcmate-bot').length, 6)
  } finally { fsm.rmSync(dir, { recursive: true, force: true }) }
})
