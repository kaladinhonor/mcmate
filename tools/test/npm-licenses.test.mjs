import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'npm-licenses.mjs')
function run(packages) {
  const dir = mkdtempSync(path.join(tmpdir(), 'npm-lic-'))
  try {
    const f = path.join(dir, 'package-lock.json')
    writeFileSync(f, JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'root' }, ...packages } }))
    return spawnSync(process.execPath, [script, f], { encoding: 'utf8' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('npm-licenses: lists production deps, omits dev deps, exit 0', () => {
  const r = run({
    'node_modules/a': { version: '1.0.0', license: 'MIT' },
    'node_modules/a/node_modules/@s/b': { version: '2.0.0', license: 'Apache-2.0' },
    'node_modules/devonly': { version: '9.9.9', license: 'MIT', dev: true },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /\| a \| 1\.0\.0 \| MIT \|/)
  assert.match(r.stdout, /\| @s\/b \| 2\.0\.0 \| Apache-2\.0 \|/)
  assert.doesNotMatch(r.stdout, /devonly/)
})

test('npm-licenses: a package without a license exits 1', () => {
  const r = run({ 'node_modules/a': { version: '1.0.0', license: 'MIT' }, 'node_modules/nolic': { version: '0.1.0' } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /nolic@0\.1\.0/)
})

test('npm-licenses: an unlicensed dev dependency does not fail', () => {
  assert.equal(run({ 'node_modules/d': { version: '1.0.0', dev: true } }).status, 0)
})
