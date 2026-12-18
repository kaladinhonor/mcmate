// Görev 20 (W4): settings that were in the schema but not applied, the supervisor root (A1), the connection plan
// (C01) and the implicit owner person (C11). Fake people only; temp folders; no network, no real server.
import { TEST_SETTINGS, TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { kokBul, loadAyarlar, setInstallSettings, settingsToAyarlar, type Ayarlar } from '../config.js'
import { loadKisiler } from '../people.js'
import { buildOptions, mcpEnv } from '../supervisor.js'
import { parseSettings, type SettingsInput } from '../settings/schema.js'

const tmp = (p = 'mcmate-g20w4-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const mk = (root: string, rel: string, body = '{}') => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), body)
}
const withSettings = (extra: Partial<SettingsInput>) => parseSettings({ ...TEST_SETTINGS_INPUT, ...extra }, 'test')
const EXTRA = { botServer: { type: 'sdk', name: 'bot', instance: {} as any } as any, hooks: {} }

// ------------------------------------------------------------------------------------------------ A1 root

test('A1: supervisor root follows MCMATE_ROOT, then MCAI_KOK, then the checkout; open-source layout → packages/', () => {
  const oss = tmp()
  mk(oss, 'packages/supervisor/package.json')
  const priv = tmp()
  mk(priv, 'supervisor/package.json')
  const elsewhere = path.join(tmp(), 'a', 'b', 'config.js')
  // MCMATE_ROOT (what `mcmate start` sets) is the checkout; the package root is packages/ in the open-source layout.
  assert.equal(kokBul({ MCMATE_ROOT: oss }, elsewhere), path.join(oss, 'packages'))
  assert.equal(kokBul({ MCMATE_ROOT: priv }, elsewhere), priv)
  // Legacy MCAI_KOK (shadow roots of the private experiments) still works when MCMATE_ROOT is unset.
  assert.equal(kokBul({ MCAI_KOK: priv }, elsewhere), priv)
  // No env: the checkout that contains the compiled file.
  assert.equal(kokBul({}, path.join(oss, 'packages', 'supervisor', 'dist', 'config.js')), path.join(oss, 'packages'))
  assert.equal(kokBul({}, path.join(priv, 'supervisor', 'dist', 'config.js')), priv)
})

// ------------------------------------------------------------------------------------------------ C11 owner

test('C11: the owner (Minecraft name only) is a person with role owner for every people[] reader', (t) => {
  t.after(() => setInstallSettings(TEST_SETTINGS))
  setInstallSettings(withSettings({ owner: { minecraftName: 'SoloOwner' }, people: [{ minecraftName: 'Pal', role: 'friend' }] }))
  const k = loadKisiler()
  const owner = k.find((x) => x.mc === 'SoloOwner')
  assert.ok(owner, JSON.stringify(k))
  assert.equal(owner!.rol, 'owner')
  assert.equal(owner!.arkadas, true)
  // MCP friends list (FRIENDS) includes the owner.
  assert.match(mcpEnv({}).FRIENDS ?? '', /SoloOwner/)
})

// ------------------------------------------------------------------------------------------------ privacy

test('privacy.persistModelTranscripts=false → SDK persistSession false and no resume', () => {
  const a = settingsToAyarlar(withSettings({ privacy: { persistModelTranscripts: false } }))
  const o = buildOptions({ ayarlar: a, mcp: null }, { ...EXTRA, resume: 'sess-1' })
  assert.equal(o.persistSession, false)
  assert.equal(o.resume, undefined)
  // Default (true) keeps the old behaviour.
  const d = buildOptions({ ayarlar: loadAyarlar(), mcp: null }, { ...EXTRA, resume: 'sess-1' })
  assert.equal(d.persistSession, true)
  assert.equal(d.resume, 'sess-1')
})

// ------------------------------------------------------------------------------------------------ advisor USD

test('advisor.maxUsdPerHour reaches the standalone advisor settings', () => {
  const a: Ayarlar = settingsToAyarlar(withSettings({ advisor: { ...TEST_SETTINGS_INPUT.advisor, maxUsdPerHour: 0.12 } }))
  assert.equal((a.danisman as { saatlikUsdSiniri?: number }).saatlikUsdSiniri, 0.12)
})

// ------------------------------------------------------------------------------------------------ safe zones

test('safeZones → PROTECTED_CENTERS for the MCP (profile value kept and extended, never shrunk)', (t) => {
  t.after(() => setInstallSettings(TEST_SETTINGS))
  setInstallSettings(withSettings({ safeZones: [{ x: 10, y: 64, z: -5, radius: 8, dimension: 'overworld', name: 'base' }] }))
  assert.equal(mcpEnv({}).PROTECTED_CENTERS, '10,64,-5,8,overworld')
  assert.equal(mcpEnv({ PROTECTED_CENTERS: '0,0,0,4' }).PROTECTED_CENTERS, '0,0,0,4;10,64,-5,8,overworld')
  setInstallSettings(TEST_SETTINGS)
  assert.equal(mcpEnv({}).PROTECTED_CENTERS, undefined, 'no zones → unchanged')
})
