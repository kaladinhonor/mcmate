// Task 14 item 2: settings schema for channels.telegram / channels.web and people[].identities.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SettingsSchema } from '../settings/schema.js'

const base = { version: 1 }

test('channels settings: telegram and web default to disabled with safe defaults', () => {
  const s = SettingsSchema.parse({ ...base, channels: { telegram: {}, web: {} } })
  assert.deepEqual(s.channels.telegram, { enabled: false, tokenEnv: 'MCMATE_TELEGRAM_TOKEN', allowedUsers: [], groups: [], ownerCapture: false })
  assert.deepEqual(s.channels.web, { enabled: false, host: '127.0.0.1', port: 47815 })
  assert.equal(SettingsSchema.parse(base).channels.telegram, undefined)
})

test('channels settings: web host must be loopback; telegram token is an env NAME, ids are digits', () => {
  for (const host of ['0.0.0.0', '192.168.1.5', 'example.com']) assert.equal(SettingsSchema.safeParse({ ...base, channels: { web: { host } } }).success, false, host)
  assert.equal(SettingsSchema.safeParse({ ...base, channels: { telegram: { tokenEnv: '123:abc-token' } } }).success, false)
  assert.equal(SettingsSchema.safeParse({ ...base, channels: { telegram: { allowedUsers: ['@alice'] } } }).success, false)
  assert.equal(SettingsSchema.safeParse({ ...base, channels: { telegram: { token: 'x' } } }).success, false) // strict: no inline token
  assert.equal(SettingsSchema.safeParse({ ...base, channels: { discord: { enabled: false } } }).success, true)
})

test('channels settings: people[].identities accepts channel → id (exact strings)', () => {
  const s = SettingsSchema.parse({ ...base, people: [{ minecraftName: 'Bob', identities: { telegram: '42', web: 'panel' } }] })
  assert.deepEqual(s.people[0]!.identities, { telegram: '42', web: 'panel' })
  assert.equal(SettingsSchema.safeParse({ ...base, people: [{ minecraftName: 'Bob', identities: { Telegram: '42' } }] }).success, false)
  assert.equal(SettingsSchema.safeParse({ ...base, people: [{ minecraftName: 'Bob', identities: { telegram: 'a b' } }] }).success, false)
})
