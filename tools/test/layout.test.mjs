// C35 / A44-2: tool tests find the compiled supervisor in both layouts and never hard-code the private one.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { supervisorDistFor } from './layout.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

test('supervisorDistFor: open-source layout uses packages/supervisor/dist, private uses supervisor/dist', () => {
  const oss = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-oss-'))
  fs.mkdirSync(path.join(oss, 'packages', 'supervisor'), { recursive: true })
  assert.equal(supervisorDistFor(oss), path.join(oss, 'packages', 'supervisor', 'dist'))
  const priv = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-priv-'))
  assert.equal(supervisorDistFor(priv), path.join(priv, 'supervisor', 'dist'))
})

test('tool tests do not hard-code the private supervisor/dist path (they would skip in the open-source tree)', () => {
  const bad = []
  // CLI / setup / doctor / login / ops / companion tests (other test files are owned and checked elsewhere).
  // doctor.test.mjs belongs to the private layout only: it is not part of the open-source tree, so it is read when present.
  const PRIVATE_ONLY = new Set(['doctor.test.mjs'])
  for (const f of ['cli.test.mjs', 'login.test.mjs', 'mcmate-ops.test.mjs', 'plugin-companion.test.mjs', 'doctor.test.mjs', 'doctor-player.test.mjs', 'harness-setup.test.mjs']) {
    if (PRIVATE_ONLY.has(f) && !fs.existsSync(path.join(HERE, f))) continue
    const text = fs.readFileSync(path.join(HERE, f), 'utf8')
    if (/ROOT,\s*'supervisor',\s*'dist'/.test(text)) bad.push(f)
  }
  assert.deepEqual(bad, [])
})
