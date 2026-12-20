// Görev 40 (Codex 9 E02): the owner permission belongs to a target (host + port). One rule, ownerPermissionStatus,
// read by the connection plan here and by `mcmate doctor` / `mcmate start` (tools/cli-commands.mjs loads this build).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProfilHatasi, type McpProfilDosyasi } from '../config.js'
import { parseSettings } from '../settings/schema.js'
import { connectionPlan, ownerPermissionStatus } from '../settings/connection.js'
import { TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'

const PROFILES: McpProfilDosyasi = {
  varsayilan: 'yerel',
  komut: 'node',
  argumanlar: ['mcp/dist/mcp-server.js'],
  profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'McmateBot', SERVER_PROFILE: 'local' } },
}
const code = (fn: () => unknown) => {
  try {
    fn()
    return 'none'
  } catch (e) {
    assert.ok(e instanceof ProfilHatasi, String(e))
    return e.code ?? 'ProfilHatasi'
  }
}

test('ownerPermissionStatus: ok only for the recorded host AND port; no full target = unbound; another target = mismatch', () => {
  const host = 'b.example'
  assert.equal(ownerPermissionStatus({ host, port: 25571, ownerPermission: { confirmed: true, host, port: 25571 } }), 'ok')
  assert.equal(ownerPermissionStatus({ host: 'B.EXAMPLE', ownerPermission: { confirmed: true, host, port: 25565 } }), 'ok', 'default port, any case')
  assert.equal(ownerPermissionStatus({ host, port: 25572, ownerPermission: { confirmed: true, host, port: 25571 } }), 'mismatch')
  assert.equal(ownerPermissionStatus({ host, ownerPermission: { confirmed: true, host: 'a.example', port: 25565 } }), 'mismatch')
  assert.equal(ownerPermissionStatus({ host, port: 25572, ownerPermission: { confirmed: true, host } }), 'unbound')
  assert.equal(ownerPermissionStatus({ host, ownerPermission: { confirmed: true } }), 'unbound')
  assert.equal(ownerPermissionStatus({ host }), 'none')
  assert.equal(ownerPermissionStatus({ host, ownerPermission: { confirmed: false, host, port: 25565 } }), 'none')
  assert.equal(ownerPermissionStatus(undefined), 'none')
})

test('connection plan: --real with a permission for another port is refused; an older record without a port still connects with --real', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g40-'))
  try {
    const host = 'play.example.invalid'
    const base = { profiles: PROFILES, useSettingsServer: true, root, approvalFile: path.join(root, 'config.json'), botName: 'BlueBot' }
    const srv = { host, port: 25572, auth: 'offline' as const, username: 'BlueBot', profile: 'public_strict' as const }
    const other = code(() => connectionPlan({ ...base, server: { ...srv, ownerPermission: { confirmed: true, host, port: 25571 } }, real: true }))
    assert.equal(other, 'OWNER_PERMISSION')
    assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, ownerPermission: { confirmed: true, host, port: 25572 } }, real: true })), 'none')
    assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, ownerPermission: { confirmed: true, host } }, real: true })), 'none')
    assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, ownerPermission: { confirmed: true, host, port: 25572 } }, real: false })), 'REMOTE_NEEDS_REAL')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('schema: ownerPermission.port is a port number', () => {
  const server = { ...(TEST_SETTINGS_INPUT as any).server, host: 'b.example', ownerPermission: { confirmed: true, confirmedAt: 'x', host: 'b.example', port: 25571 } }
  assert.doesNotThrow(() => parseSettings({ ...(TEST_SETTINGS_INPUT as any), server }))
  assert.throws(() => parseSettings({ ...(TEST_SETTINGS_INPUT as any), server: { ...server, ownerPermission: { ...server.ownerPermission, port: 0 } } }))
})
