// Release fix 26 (second round, adversarial check K7): `plugin validate` passed packages that were built before a
// waker fix, because it only looked at manifests. The copy of plugin/shared/waker-core.js inside a package is what
// the harness runs, so it must equal the source.
// Builds into a temp folder; no network, nothing is installed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPlugins } from '../plugin-build.mjs'
import { DEFAULT_WAKER_SOURCE, validateHarness, validatePlugins } from '../plugin-validate.mjs'
import { ROOT } from './layout.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-stale-'))
const WAKER_HARNESSES = ['opencode', 'dsh', 'commandcode']
const COPY = { opencode: 'waker-core.js', dsh: 'waker-core.js', commandcode: 'mod/waker-core.js' }
const build = () => { const out = tmp(); buildPlugins({ root: ROOT, outDir: out, harnesses: WAKER_HARNESSES, launcher: 'npx' }); return out }
const errorsOf = (out, extra = {}) => Object.fromEntries(validatePlugins({ dir: out, harnesses: WAKER_HARNESSES, ...extra }).map((r) => [r.harness, r.errors.map((e) => `${e.file}: ${e.message}`)]))

test('a fresh build carries the current waker and passes', () => {
  const out = build()
  assert.deepEqual(errorsOf(out), { opencode: [], dsh: [], commandcode: [] })
  const source = fs.readFileSync(DEFAULT_WAKER_SOURCE, 'utf8')
  for (const h of WAKER_HARNESSES) assert.equal(fs.readFileSync(path.join(out, h, ...COPY[h].split('/')), 'utf8'), source, h)
})

test('a package with an older waker copy fails validation (it used to pass)', () => {
  const out = build()
  for (const h of WAKER_HARNESSES) {
    const file = path.join(out, h, ...COPY[h].split('/'))
    const fresh = fs.readFileSync(file, 'utf8')
    // "older": the same module without one of its later lines
    fs.writeFileSync(file, fresh.replace(/^export const giveUpDropEnabled.*$/m, ''))
    assert.notEqual(fs.readFileSync(file, 'utf8'), fresh, 'the test changed the copy')
    const errors = errorsOf(out)[h]
    assert.equal(errors.length, 1, `${h}: ${errors.join(' | ')}`)
    assert.match(errors[0], new RegExp(`^${COPY[h]}: differs from plugin/shared/waker-core\\.js \\(stale build`))
    fs.writeFileSync(file, fresh)
    assert.deepEqual(errorsOf(out)[h], [])
  }
})

test('line endings alone are not a difference; a missing copy is an error; without the source the check only warns', () => {
  const out = build()
  const file = path.join(out, 'opencode', 'waker-core.js')
  const fresh = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, fresh.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'))
  assert.deepEqual(errorsOf(out).opencode, [], 'a checkout that converts line endings is not a stale build')
  // no source to compare with (a package validated away from the repository): said, not failed
  const r = validateHarness('opencode', path.join(out, 'opencode'), { wakerSource: path.join(out, 'nowhere', 'waker-core.js') })
  assert.deepEqual(r.errors, [])
  assert.ok(r.warnings.some((w) => /not compared with the source/.test(w.message)))
  // a stray copy somewhere else in the package is checked too
  fs.mkdirSync(path.join(out, 'opencode', 'lib'))
  fs.writeFileSync(path.join(out, 'opencode', 'lib', 'waker-core.js'), '// old\n')
  assert.match(errorsOf(out).opencode.join('\n'), /lib\/waker-core\.js: differs/)
  fs.rmSync(path.join(out, 'opencode', 'lib'), { recursive: true })
  fs.rmSync(path.join(out, 'dsh', 'waker-core.js'))
  assert.ok(errorsOf(out).dsh.some((e) => /^waker-core\.js: missing/.test(e)), errorsOf(out).dsh.join(' | '))
})

test('harnesses without a waker are not affected', () => {
  const out = tmp()
  buildPlugins({ root: ROOT, outDir: out, harnesses: ['claude', 'cursor'], launcher: 'npx' })
  for (const r of validatePlugins({ dir: out, harnesses: ['claude', 'cursor'] })) assert.deepEqual(r.errors, [], r.harness)
})
