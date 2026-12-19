// Görev 31: removed switches are ignored with one warning line per name that is still set (an upgrade from 0.1.0 does
// not fail and does not go unnoticed); the CLI copy and the supervisor copy hold the same list.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { REMOVED_ENV, removedEnvWarnings, migrateLegacyEnv } from '../env-compat.mjs'
import { importSup } from './layout.mjs'

test('removed switches: one warning per name that is set, none otherwise', () => {
  assert.deepEqual(removedEnvWarnings({}), [])
  const env = Object.fromEntries(Object.keys(REMOVED_ENV).map((n) => [n, '1']))
  const lines = removedEnvWarnings(env)
  assert.equal(lines.length, Object.keys(REMOVED_ENV).length)
  for (const n of Object.keys(REMOVED_ENV)) assert.equal(lines.filter((l) => l.includes(` ${n} `)).length, 1, n)
  const warns = []
  migrateLegacyEnv('/nonexistent-root', { MCMATE_STOP_GATE: '0', MCMATE_TIMEZONE: 'UTC' }, (m) => warns.push(m))
  assert.deepEqual(warns, [`WARNING: MCMATE_STOP_GATE was removed and is ignored: ${REMOVED_ENV.MCMATE_STOP_GATE}`])
})

test('removed switches: the supervisor copy has the same list and warns the same way', async (t) => {
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  assert.deepEqual(sup.REMOVED_ENV, REMOVED_ENV)
  const env = { MCMATE_STOP_QUEUE: '0', MCMATE_BRIDGE_LEGACY_ORDER: '1' }
  assert.deepEqual(sup.removedEnvWarnings(env), removedEnvWarnings(env))
})
