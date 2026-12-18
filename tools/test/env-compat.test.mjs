// Görev 14 B4: CLI/launcher twin of the supervisor legacy env migration.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyEnvAliases, migrateLegacyEnv, ENV_ALIAS_FILE } from '../env-compat.mjs'

test('env-compat.mjs: copies legacy names, keeps explicit new values, warns once', () => {
  const env = { OLD_A: '1', OLD_B: 'x', NEW_B: 'y' }
  applyEnvAliases(env, { OLD_A: 'NEW_A', OLD_B: { to: 'NEW_B' } })
  assert.equal(env.NEW_A, '1')
  assert.equal(env.NEW_B, 'y')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envc-'))
  try {
    const warns = []
    assert.deepEqual(migrateLegacyEnv(root, { OLD_A: '1' }, (m) => warns.push(m)), [])
    fs.mkdirSync(path.dirname(path.join(root, ENV_ALIAS_FILE)), { recursive: true })
    fs.writeFileSync(path.join(root, ENV_ALIAS_FILE), JSON.stringify({ OLD_A: 'NEW_A' }))
    const e2 = { OLD_A: '1' }
    migrateLegacyEnv(root, e2, (m) => warns.push(m))
    assert.equal(e2.NEW_A, '1')
    assert.equal(warns.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
