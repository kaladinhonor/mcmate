// G31 A-KUCUK M11: a .env that could not be set to mode 600 on POSIX must say so (it was swallowed silently).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeEnvSecrets, envChmodResult } from '../mcmate/config-store.mjs'

const tmpEnv = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-chmod-')), '.env')
const denied = () => { throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' }) }

test('M11: POSIX chmod failure gives a visible warning naming the file and the code, never the secret value', () => {
  const file = tmpEnv()
  const warnings = []
  const written = writeEnvSecrets(file, { OPENAI_API_KEY: 'sk-secret-value' }, { platform: 'linux', chmod: denied, warn: (m) => warnings.push(m) })
  assert.deepEqual(written, ['OPENAI_API_KEY'], 'the write itself still succeeds')
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes(file))
  assert.match(warnings[0], /EPERM/)
  assert.match(warnings[0], /600/)
  assert.doesNotMatch(warnings[0], /sk-secret-value/)
  assert.equal(envChmodResult(file), false)
})

test('M11: chmod success is silent; Windows behaviour is unchanged (no warning, no chmod result)', () => {
  const ok = tmpEnv()
  const warnings = []
  writeEnvSecrets(ok, { A_KEY: 'v' }, { platform: 'linux', chmod: () => {}, warn: (m) => warnings.push(m) })
  assert.deepEqual(warnings, [])
  assert.equal(envChmodResult(ok), true)
  const win = tmpEnv()
  writeEnvSecrets(win, { A_KEY: 'v' }, { platform: 'win32', chmod: denied, warn: (m) => warnings.push(m), run: () => ({ status: 1 }) })
  assert.deepEqual(warnings, [], 'on Windows chmod only clears the read-only bit; the ACL step has its own result')
  assert.equal(envChmodResult(win), undefined)
})
