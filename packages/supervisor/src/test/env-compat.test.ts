// Görev 14 B4: legacy env names are migrated to English names only via the private alias table.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyEnvAliases, loadEnvAliasTable, migrateLegacyEnv, ENV_ALIAS_FILE } from '../env-compat.js'

test('env-compat: legacy name copied to new name, explicit new value wins, value map applied', () => {
  const env: NodeJS.ProcessEnv = { OLD_A: '1', OLD_B: 'x', NEW_B: 'y', OLD_C: 'old-word' }
  const used = applyEnvAliases(env, { $comment: 'c', OLD_A: 'NEW_A', OLD_B: 'NEW_B', OLD_C: { to: 'NEW_C', values: { 'old-word': 'warn' } }, OLD_D: 'NEW_D' })
  assert.equal(env.NEW_A, '1')
  assert.equal(env.NEW_B, 'y')
  assert.equal(env.NEW_C, 'warn')
  assert.equal(env.NEW_D, undefined)
  assert.deepEqual(used.map((u) => u[0]).sort(), ['OLD_A', 'OLD_B', 'OLD_C'])
})

test('env-compat: no table (open-source tree) is a no-op; one warning lists renames', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envc-'))
  try {
    assert.equal(loadEnvAliasTable(root), null)
    const env: NodeJS.ProcessEnv = { OLD_A: '1' }
    const warns: string[] = []
    assert.deepEqual(migrateLegacyEnv(root, env, (m) => warns.push(m)), [])
    assert.equal(warns.length, 0)
    fs.mkdirSync(path.dirname(path.join(root, ENV_ALIAS_FILE)), { recursive: true })
    fs.writeFileSync(path.join(root, ENV_ALIAS_FILE), JSON.stringify({ OLD_A: 'NEW_A' }))
    migrateLegacyEnv(root, env, (m) => warns.push(m))
    assert.equal(env.NEW_A, '1')
    assert.equal(warns.length, 1)
    assert.match(warns[0], /OLD_A -> NEW_A/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('env-compat: the private alias table maps only to English MCMATE_* names', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..', '..', '..')
  const t = loadEnvAliasTable(root)
  if (!t) return // open-source tree: no private table
  for (const [k, v] of Object.entries(t)) {
    if (k.startsWith('$')) continue
    const to = typeof v === 'string' ? v : v.to
    assert.match(k, /^MCAI_/)
    assert.match(to, /^MCMATE_[A-Z0-9_]+$/)
  }
})

test('event labels: English for en, Turkish for tr (private prompt), guest label follows', async () => {
  const q = await import('../event-queue.js')
  try {
    q.setEventLabelLanguage('en')
    const base = { id: 'x', priority: 'next', receivedAt: Date.UTC(2026, 0, 1, 10, 0), text: 'hi' } as const
    assert.match(q.formatEvent({ ...base, source: 'discord_voice', user: 'Alice' } as never), /^\[voice\] Alice: hi \(time \d\d:\d\d\)$/)
    assert.match(q.formatEvent({ ...base, source: 'discord_text', user: 'Bob', dogrulandi: false, displayName: 'Bob' } as never), /^\[discord\] guest \(Bob\): hi/)
    assert.match(q.formatEvent({ ...base, source: 'game', user: 'OwnerMc' } as never), /^\[game\] /)
    assert.match(q.formatEvent({ ...base, source: 'discord_voice', neden: 'pencere', user: 'Alice' } as never), /^\[voice·window\] /)
    q.setEventLabelLanguage('tr')
    assert.match(q.formatEvent({ ...base, source: 'discord_voice', user: 'Alice' } as never), /^\[ses\] Alice: hi \(saat /)
    assert.match(q.formatEvent({ ...base, source: 'system' } as never), /^\[sistem\] /)
  } finally {
    q.setEventLabelLanguage('tr')
  }
})
