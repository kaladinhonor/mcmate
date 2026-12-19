// Task 31 (TWIN): the packages do not import each other, so some code exists as copies ("twins"). Two things keep the
// copies honest. (a) atomic-write: the three copies (MCP server, supervisor, voice bridge) had drifted and had no
// contract test; the same scenarios run against all three here, and the intended differences are pinned. (b) One
// registry lists every known twin group and the contract test that guards it; a file that announces itself as a TWIN
// but is not in the registry fails the test.
// Works in both layouts: private repository (minecraft-agent-mcp/, supervisor/, ses/) and open-source tree (packages/).
// The TypeScript copies are loaded from their sources (Node strips the types; atomic-write has no local imports).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, MCP_DIST, SUP_DIST, VOICE_SRC } from './layout.mjs'

const MCP_SRC = path.join(path.dirname(MCP_DIST), 'src')
const SUP_SRC = path.join(path.dirname(SUP_DIST), 'src')
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/')
const load = (file) => import(pathToFileURL(file).href)

// ---------------------------------------------------------------------------------------------------- (a) atomic-write

const COPIES = [
  { name: 'mcp', file: path.join(MCP_SRC, 'atomic-write.ts'), defaultDelay: 30 },
  { name: 'supervisor', file: path.join(SUP_SRC, 'atomic-write.ts'), defaultDelay: 50 },
  { name: 'voice', file: path.join(VOICE_SRC, 'atomic-write.js'), defaultDelay: 50 },
]

const modules = {}
for (const c of COPIES) modules[c.name] = await load(c.file)

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'g31-twins-'))
const errorWith = (code) => Object.assign(new Error(`fake ${code}`), { code })
const leftovers = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))

/** Runs fn with Atomics.wait recorded instead of waiting; returns the waits (ms). */
function recordWaits(fn) {
  const waits = []
  const original = Atomics.wait
  Atomics.wait = (_array, _index, _value, ms) => { waits.push(ms); return 'ok' }
  try { fn() } finally { Atomics.wait = original }
  return waits
}

/** A renameSync that fails `failures` times with `code`, then renames for real. Records its calls. */
function flaky(failures, code) {
  const calls = []
  const rename = (from, to) => {
    calls.push({ from, to, tmpExists: fs.existsSync(from) })
    if (calls.length <= failures) throw errorWith(code)
    fs.renameSync(from, to)
  }
  return { rename, calls }
}

for (const c of COPIES) {
  const { atomicWriteFileSync: write } = modules[c.name]

  test(`atomic-write [${c.name}]: exports the function; the temporary file name is <file>.<...>.tmp and exists during the rename`, () => {
    assert.equal(typeof write, 'function')
    const dir = tempDir()
    const file = path.join(dir, 'a.json')
    const f = flaky(0, 'EPERM')
    write(file, 'x', { renameSync: f.rename })
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].to, file)
    assert.ok(f.calls[0].from.startsWith(`${file}.`) && f.calls[0].from.endsWith('.tmp'), f.calls[0].from)
    assert.equal(f.calls[0].tmpExists, true)
    assert.deepEqual(leftovers(dir), [])
  })

  test(`atomic-write [${c.name}]: string and bytes are written, an existing file is replaced, the parent folder is created`, () => {
    const dir = tempDir()
    const file = path.join(dir, 'sub', 'deeper', 'a.txt')
    write(file, 'héllo')
    assert.equal(fs.readFileSync(file, 'utf8'), 'héllo')
    write(file, 'second')
    assert.equal(fs.readFileSync(file, 'utf8'), 'second')
    write(file, new Uint8Array([0, 255, 7]))
    assert.deepEqual([...fs.readFileSync(file)], [0, 255, 7])
    assert.deepEqual(leftovers(path.dirname(file)), [])
  })

  test(`atomic-write [${c.name}]: mkdir:false does not create the folder (the write fails with ENOENT)`, () => {
    const dir = tempDir()
    assert.throws(() => write(path.join(dir, 'missing', 'a.txt'), 'x', { mkdir: false }), (e) => e.code === 'ENOENT')
    assert.equal(fs.existsSync(path.join(dir, 'missing')), false)
  })

  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    test(`atomic-write [${c.name}]: ${code} is retried and the write then succeeds`, () => {
      const dir = tempDir()
      const file = path.join(dir, 'a.txt')
      fs.writeFileSync(file, 'old')
      const f = flaky(3, code)
      write(file, 'new', { renameSync: f.rename, delayMs: 0 })
      assert.equal(f.calls.length, 4)
      assert.equal(fs.readFileSync(file, 'utf8'), 'new')
      assert.deepEqual(leftovers(dir), [])
    })
  }

  test(`atomic-write [${c.name}]: the retries are used up: the last error is thrown as is, the old file stays, the temporary file is removed`, () => {
    const dir = tempDir()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'old')
    const thrown = []
    const rename = () => { const e = errorWith('EBUSY'); thrown.push(e); throw e }
    let caught
    try { write(file, 'new', { renameSync: rename, retries: 2, delayMs: 0 }) } catch (e) { caught = e }
    assert.equal(thrown.length, 3, 'one attempt and two retries')
    assert.equal(caught, thrown[2], 'the last error object')
    assert.equal(fs.readFileSync(file, 'utf8'), 'old')
    assert.deepEqual(leftovers(dir), [])
  })

  test(`atomic-write [${c.name}]: retries default to 5, 0 means one bare rename, a negative count counts as 0`, () => {
    const dir = tempDir()
    const attempts = (opts) => {
      const f = flaky(Infinity, 'EPERM')
      assert.throws(() => write(path.join(dir, 'a.txt'), 'x', { renameSync: f.rename, delayMs: 0, ...opts }), (e) => e.code === 'EPERM')
      return f.calls.length
    }
    assert.equal(attempts({}), 6)
    assert.equal(attempts({ retries: 0 }), 1)
    assert.equal(attempts({ retries: -3 }), 1)
    assert.deepEqual(leftovers(dir), [])
  })

  test(`atomic-write [${c.name}]: other errors are not retried and still clean up`, () => {
    const dir = tempDir()
    for (const code of ['ENOENT', 'EXDEV', 'ENOSPC', undefined]) {
      const f = flaky(Infinity, code)
      assert.throws(() => write(path.join(dir, 'a.txt'), 'x', { renameSync: f.rename, delayMs: 0 }), (e) => e.code === code)
      assert.equal(f.calls.length, 1, String(code))
    }
    assert.deepEqual(leftovers(dir), [])
  })

  test(`atomic-write [${c.name}]: the wait between attempts is delayMs; 0 does not wait; the default is ${c.defaultDelay} ms (documented difference)`, () => {
    const dir = tempDir()
    const run = (opts) => recordWaits(() => {
      const f = flaky(2, 'EPERM')
      write(path.join(dir, 'a.txt'), 'x', { renameSync: f.rename, ...opts })
    })
    assert.deepEqual(run({ delayMs: 7 }), [7, 7])
    assert.deepEqual(run({ delayMs: 0 }), [])
    assert.deepEqual(run({}), [c.defaultDelay, c.defaultDelay])
  })
}

test('atomic-write: the copies agree on the same scenario (final file, attempts, error code) with their defaults', () => {
  const outcome = (name) => {
    const dir = tempDir()
    const file = path.join(dir, 'a.txt')
    const f = flaky(2, 'EACCES')
    recordWaits(() => modules[name].atomicWriteFileSync(file, 'same', { renameSync: f.rename }))
    const g = flaky(Infinity, 'EBUSY')
    let code
    recordWaits(() => { try { modules[name].atomicWriteFileSync(path.join(dir, 'b.txt'), 'x', { renameSync: g.rename }) } catch (e) { code = e.code } })
    return { content: fs.readFileSync(file, 'utf8'), attempts: f.calls.length, failedAttempts: g.calls.length, code, leftovers: leftovers(dir), files: fs.readdirSync(dir) }
  }
  const mcp = outcome('mcp')
  assert.deepEqual(outcome('supervisor'), mcp)
  assert.deepEqual(outcome('voice'), mcp)
  assert.deepEqual(mcp, { content: 'same', attempts: 3, failedAttempts: 6, code: 'EBUSY', leftovers: [], files: ['a.txt'] })
})

test('atomic-write: the intended differences are exactly these (mode and renameWithRetrySync only in the supervisor copy)', () => {
  assert.deepEqual(Object.keys(modules.mcp).sort(), ['atomicWriteFileSync'])
  assert.deepEqual(Object.keys(modules.voice).sort(), ['atomicWriteFileSync'])
  assert.deepEqual(Object.keys(modules.supervisor).sort(), ['atomicWriteFileSync', 'renameWithRetrySync'])
  assert.deepEqual(COPIES.map((c) => [c.name, c.defaultDelay]), [['mcp', 30], ['supervisor', 50], ['voice', 50]])
})

test('atomic-write [supervisor]: mode applies to the file (POSIX)', { skip: process.platform === 'win32' && 'POSIX modes' }, () => {
  const dir = tempDir()
  const file = path.join(dir, 'secret.json')
  modules.supervisor.atomicWriteFileSync(file, '{}', { mode: 0o600 })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('atomic-write [supervisor]: renameWithRetrySync retries transient errors, throws the last one and leaves the source in place', () => {
  const { renameWithRetrySync } = modules.supervisor
  const dir = tempDir()
  const from = path.join(dir, 'from.txt')
  fs.writeFileSync(from, 'data')
  const f = flaky(2, 'EPERM')
  renameWithRetrySync(from, path.join(dir, 'to.txt'), { renameSync: f.rename, delayMs: 0 })
  assert.equal(f.calls.length, 3)
  assert.equal(fs.readFileSync(path.join(dir, 'to.txt'), 'utf8'), 'data')
  fs.writeFileSync(from, 'again')
  const g = flaky(Infinity, 'EBUSY')
  assert.throws(() => renameWithRetrySync(from, path.join(dir, 'to2.txt'), { renameSync: g.rename, retries: 1, delayMs: 0 }), (e) => e.code === 'EBUSY')
  assert.equal(g.calls.length, 2)
  assert.equal(fs.existsSync(from), true)
})

// ------------------------------------------------------------------------------------------------------- (b) registry

const TOOLS = path.join(ROOT, 'tools')
const TESTS = path.join(TOOLS, 'test')
/**
 * Every known twin group: the files that must stay in step and the contract test that guards them. `needle` must
 * appear in the contract test (so a renamed or emptied test cannot keep a group "covered"). To add a group, add it
 * here and write its contract test; a file that says TWIN in its first lines but is missing here fails below.
 */
export const TWIN_GROUPS = [
  { name: 'child-env', contract: 'g26-child-env-contract.test.mjs', needle: 'child-env', files: [path.join(TOOLS, 'child-env.mjs'), path.join(SUP_SRC, 'child-env.ts'), path.join(VOICE_SRC, 'child-env.js')] },
  { name: 'run-skill-calls', contract: 'g26-run-skill-contract.test.mjs', needle: 'run-skill-calls', files: [path.join(MCP_SRC, 'run-skill-calls.ts'), path.join(SUP_SRC, 'run-skill-calls.ts')] },
  { name: 'data-root', contract: 'g30-data-root-contract.test.mjs', needle: 'install-kind', files: [path.join(TOOLS, 'install-kind.mjs'), path.join(TOOLS, 'paths.cjs'), path.join(SUP_SRC, 'settings', 'paths.ts'), path.join(MCP_SRC, 'knowledge', 'paths.ts'), path.join(VOICE_SRC, 'settings.js')] },
  { name: 'atomic-write', contract: 'g31-twins.test.mjs', needle: 'atomic-write', files: COPIES.map((c) => c.file) },
]

test('registry: every twin group has all its files, one contract test that exists and names the group, and no file is in two groups', () => {
  const seen = new Map()
  for (const g of TWIN_GROUPS) {
    assert.ok(g.files.length >= 2, `${g.name} needs at least two copies`)
    for (const f of g.files) {
      assert.ok(fs.existsSync(f), `${g.name}: missing ${rel(f)}`)
      assert.equal(seen.has(f), false, `${rel(f)} is in groups ${seen.get(f)} and ${g.name}`)
      seen.set(f, g.name)
    }
    const contract = path.join(TESTS, g.contract)
    assert.ok(fs.existsSync(contract), `${g.name}: contract test ${g.contract} is missing`)
    assert.ok(fs.readFileSync(contract, 'utf8').includes(g.needle), `${g.name}: ${g.contract} does not mention ${g.needle}`)
  }
  assert.deepEqual(TWIN_GROUPS.map((g) => g.name), ['child-env', 'run-skill-calls', 'data-root', 'atomic-write'])
})

test('registry: a source file that says TWIN in its first 15 lines is registered', () => {
  const registered = new Set(TWIN_GROUPS.flatMap((g) => g.files.map((f) => path.resolve(f))))
  const skip = new Set(['node_modules', 'dist', 'test', 'tests', 'fixtures', '.cache', '.runtime'])
  const found = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(full) } else if (/\.(?:[cm]?[jt]s)$/.test(e.name) && !/\.test\./.test(e.name)) {
        const head = fs.readFileSync(full, 'utf8').split('\n').slice(0, 15).join('\n')
        if (/\bTWINS?\b/.test(head)) found.push(full)
      }
    }
  }
  for (const dir of [TOOLS, MCP_SRC, SUP_SRC, VOICE_SRC]) if (fs.existsSync(dir)) walk(dir)
  assert.ok(found.length >= 6, `the scan must find the known twins (found ${found.length})`)
  assert.deepEqual(found.filter((f) => !registered.has(path.resolve(f))).map(rel), [], 'register these files in TWIN_GROUPS and write a contract test')
})
