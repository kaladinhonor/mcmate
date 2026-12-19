// Görev 38: npm install paths and first impression. `mcmate --version`, the update cache after an upgrade, the voice
// module line once Opus comes from opusscript (no install script), and the Node 24.17 note of the setup wizard.
// No network: every fetch is a fake; temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'
import { createI18n } from '../i18n.mjs'
import { cacheFresh, checkForUpdate, writeCache } from '../mcmate/update-check.mjs'
import { VOICE_NATIVE_MODULES, voiceNativeCheck } from '../mcmate/doctor.mjs'
import { voiceSetupNotes } from '../mcmate/setup.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g38-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const locale = (lang) => JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))

/** A code folder that looks like the installed npm package (package.json named mcmate). */
function fakeCode(version = '0.2.0') {
  const d = tmp()
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'mcmate', version }))
  return d
}

async function cli(argv, extra = {}) {
  const out = [], err = []
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), env: { MCMATE_LANG: 'en', MCMATE_ROOT: tmp() }, delegates: null, ...extra })
  return { code, out, err }
}

// ---------------------------------------------------------------- mcmate --version

test('mcmate --version and -v print the package version and exit 0 (npx mcmate@x --version works)', async () => {
  const codeRoot = fakeCode('0.2.0')
  for (const flag of ['--version', '-v']) {
    const r = await cli([flag], { codeRoot })
    assert.equal(r.code, 0, flag)
    assert.deepEqual(r.out, ['0.2.0'], flag)
    assert.deepEqual(r.err, [], flag)
  }
})

test('--version after a command stays that command\'s flag (knowledge update --version is not swallowed)', async () => {
  const r = await cli(['doctor', '--version'], { codeRoot: fakeCode('0.2.0') })
  assert.notDeepEqual(r.out, ['0.2.0'])
  assert.equal(r.code, 2, 'doctor has no --version flag: a usage error, as before')
})

test('mcmate --version in a source tree without a package version says so instead of failing', async () => {
  const r = await cli(['--version'], { codeRoot: tmp() })
  assert.equal(r.code, 0)
  assert.equal(r.out.length, 1)
  assert.match(r.out[0], /unknown/)
})

// ---------------------------------------------------------------- update cache after an upgrade

const T0 = new Date('2026-12-19T18:00:00.000Z')
const json = (body) => ({ ok: true, status: 200, json: async () => body })

test('a cache written by another installed version is stale (after an upgrade the check runs again)', () => {
  const c = { checkedAt: new Date(T0.getTime() - 60_000).toISOString(), source: 'npm', current: '0.0.1', latest: '0.0.1' }
  assert.equal(cacheFresh(c, { source: 'npm', now: T0 }), true, 'no version given: as before')
  assert.equal(cacheFresh(c, { source: 'npm', now: T0, version: '0.0.1' }), true, 'same version: fresh')
  assert.equal(cacheFresh(c, { source: 'npm', now: T0, version: '0.2.0' }), false, 'upgraded: stale')
  assert.equal(cacheFresh({ ...c, current: null }, { source: 'npm', now: T0, version: '0.2.0' }), true, 'an old cache without current keeps the 24 h rule')
})

test('doctor after an upgrade does not report the latest release as older than the installed one', async () => {
  const root = tmp()
  // Written an hour ago by 0.0.1, when 0.0.1 was the newest release (the 0.2.0 measurement: "up to date (latest: 0.0.1)").
  writeCache(root, { checkedAt: new Date(T0.getTime() - 3600_000).toISOString(), source: 'npm', current: '0.0.1', latest: '0.0.1' })
  const calls = []
  const fetchImpl = async (url) => { calls.push(url); return json({ version: '0.2.0' }) }
  const r = await checkForUpdate({ root, kind: 'npm', version: '0.2.0', env: {}, hostEnv: {}, fetchImpl, now: () => T0 })
  assert.equal(calls.length, 1, 'the stale cache is refreshed')
  assert.equal(r.latest, '0.2.0')
  assert.equal(r.available, false)
})

// ---------------------------------------------------------------- voice modules

test('voice modules: Opus comes from opusscript (no install script), the hints no longer ask for --allow-scripts', () => {
  assert.deepEqual([...VOICE_NATIVE_MODULES], ['opusscript', 'sherpa-onnx-node'])
  const missing = () => ({ modules: [{ name: 'opusscript', found: false, loaded: false, error: 'MODULE_NOT_FOUND' }, { name: 'sherpa-onnx-node', found: true, loaded: true, error: null }] })
  const cfg = { voice: { language: 'en' } }
  const packaged = voiceNativeCheck({ cfg, root: tmp(), kind: 'npm', probe: missing })
  assert.equal(packaged.level, 'warn')
  assert.equal(packaged.vars.hint, 'npm i -g mcmate')
  const source = voiceNativeCheck({ cfg, root: tmp(), kind: 'git', probe: missing })
  assert.equal(source.vars.hint, 'npm install')
  for (const lang of ['en', 'tr']) {
    const L = locale(lang)
    for (const k of Object.keys(L).filter((x) => x.startsWith('doctor.voiceNative.') || x === 'update.voiceNote')) {
      assert.doesNotMatch(L[k], /allow-scripts|@discordjs\/opus/, `${lang}: ${k}`)
    }
  }
})

// ---------------------------------------------------------------- setup: Node for Discord voice

const DISCORD = { tokenEnv: 'DISCORD_TOKEN', guildId: '111111111111111111', voiceChannelId: '222222222222222222', textChannelId: '333333333333333333' }
const allReady = () => ({ stt: { ok: true }, kws: { ok: true }, tts: { ok: true }, cloud: { ok: true } })

test('setup: Discord voice with Node older than 24.17 is said in the wizard, not first at mcmate start', async () => {
  const t = createI18n('en', path.join(ROOT, 'locales'))
  const root = tmp()
  const config = { voice: { language: 'en' }, channels: { discord: DISCORD } }
  const old = await voiceSetupNotes({ t, config, root, check: allReady, nodeVersion: '24.15.0' })
  assert.ok(old.some((l) => /Node\.js 24\.15\.0 is too old for Discord voice/.test(l) && l.includes('24.17.0')), old.join('\n'))
  assert.deepEqual(await voiceSetupNotes({ t, config, root, check: allReady, nodeVersion: '24.17.0' }), [])
  // No Discord voice channel: the older Node is fine, nothing is said.
  assert.deepEqual(await voiceSetupNotes({ t, config: { voice: { language: 'en' } }, root, check: allReady, nodeVersion: '24.15.0' }), [])
})
