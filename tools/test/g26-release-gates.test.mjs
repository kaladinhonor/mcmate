// Release fix 26, classes 1 and 2 (references that only resolve in one layout; text that the release gates refuse):
// the files this fix cleaned stay clean.
//
// 1. the leak gate reports nothing (no finding, no retired-name warning) for those files, read under the path they
//    have in the published tree, and it still reports the shapes that were removed from them;
// 2. the three references the reference gate reported in tools/paths.cjs and tools/session-summary.cjs are covered
//    by exceptions that are tied to the guarded source line, and no exception for these files is stale;
// 3. tools/paths.cjs offers the local test server folder only in the layout that has one.
//
// Both checkout layouts: the gates live in oss/overlay/ (private repository) or at the root (published tree).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { ROOT } from './layout.mjs'

const require = createRequire(import.meta.url)

/** Folder that holds tools/leak-gate.mjs, tools/ref-gate.mjs and .leak-gate/ in this checkout. */
const GATE_ROOT = [ROOT, path.join(ROOT, 'oss', 'overlay')].find((d) => fs.existsSync(path.join(d, 'tools', 'leak-gate.mjs')) && fs.existsSync(path.join(d, '.leak-gate')))
const NO_GATES = GATE_ROOT ? false : 'the release gates are not part of this checkout'
const gate = (name) => import(pathToFileURL(path.join(GATE_ROOT, 'tools', name)).href)

/** [path in the published tree, path in the private repository]. */
const CLEANED = [
  ['tools/child-env.mjs', 'tools/child-env.mjs'],
  ['packages/supervisor/src/child-env.ts', 'supervisor/src/child-env.ts'],
  ['packages/voice/src/child-env.js', 'ses/src/child-env.js'],
  ['tools/test/g26-child-env-contract.test.mjs', 'tools/test/g26-child-env-contract.test.mjs'],
  ['packages/supervisor/src/test/g26-child-env.test.ts', 'supervisor/src/test/g26-child-env.test.ts'],
  ['packages/voice/test/g26-child-env.test.mjs', 'ses/test/g26-child-env.test.mjs'],
  ['packages/supervisor/src/test/g26-say-bridge.test.ts', 'supervisor/src/test/g26-say-bridge.test.ts'],
  ['packages/voice/test/g26-say-contract.test.mjs', 'ses/test/g26-say-contract.test.mjs'],
  ['packages/mcp/src/p2a-guards.test.ts', 'minecraft-agent-mcp/src/p2a-guards.test.ts'],
  ['packages/mcp/src/g26-mcp-policy.test.ts', 'minecraft-agent-mcp/src/g26-mcp-policy.test.ts'],
  ['packages/mcp/src/g26-log-rotation.test.ts', 'minecraft-agent-mcp/src/g26-log-rotation.test.ts'],
  ['packages/mcp/src/mcp-log.ts', 'minecraft-agent-mcp/src/mcp-log.ts'],
  ['packages/mcp/src/debug-trace.ts', 'minecraft-agent-mcp/src/debug-trace.ts'],
  ['packages/voice/src/tts-manager.js', 'ses/src/tts-manager.js'],
  ['packages/voice/src/model-files.js', 'ses/src/model-files.js'],
  ['packages/voice/test/g26-voice-cloud-endpoint.test.mjs', 'ses/test/g26-voice-cloud-endpoint.test.mjs'],
  ['tools/test/platform.test.mjs', 'tools/test/platform.test.mjs'],
  ['tools/platform.mjs', 'tools/platform.mjs'],
  ['tools/paths.cjs', 'tools/paths.cjs'],
  ['tools/session-summary.cjs', 'tools/session-summary.cjs'],
  ['tools/test/g26-release-gates.test.mjs', 'tools/test/g26-release-gates.test.mjs'],
  ['docker/compose.yaml', 'oss/overlay/docker/compose.yaml'],
]

test('leak gate: the cleaned files have no finding and no retired-name warning', { skip: NO_GATES }, async () => {
  const leak = await gate('leak-gate.mjs')
  const lists = leak.loadLists(GATE_ROOT)
  assert.ok(lists.legacyNames.size > 0 && lists.devRoots.size > 0, 'the gate lists are loaded')
  let read = 0
  for (const [published, internal] of CLEANED) {
    const file = [published, internal].map((rel) => path.join(ROOT, rel)).find((f) => fs.existsSync(f))
    if (!file) continue // a file of the other layout's tooling
    read++
    const found = leak.scanText(published, fs.readFileSync(file, 'utf8'), lists).map((f) => `${f.at} ${f.category} ${f.kind}`)
    assert.deepEqual(found, [], `${published} must pass the leak gate`)
  }
  assert.ok(read >= CLEANED.length - 2, `only ${read} of ${CLEANED.length} files were found`)
})

test('leak gate: the shapes that were removed are still findings (the check above has teeth)', { skip: NO_GATES }, async () => {
  const leak = await gate('leak-gate.mjs')
  const lists = leak.loadLists(GATE_ROOT)
  const kinds = (rel, line) => leak.scanText(rel, line, lists).map((f) => f.kind)
  // Every sample is put together here, so this file holds none of the shapes.
  const SOURCE = path.posix.join('tools', 'sample.mjs')
  const TEST = path.posix.join('tools', 'test', 'sample.test.mjs')
  const word = ['sec', 'ret'].join('')
  assert.deepEqual(kinds(SOURCE, `    const ${word} = isSecretName(k, platform)`), ['assignment'], 'a local variable named like a credential')
  assert.deepEqual(kinds(SOURCE, `KNOWN (a real ${word}: dropped by default)`), ['assignment'], 'prose that reads like an assignment')
  assert.deepEqual(kinds(TEST, `{ ${['API', 'KEY'].join('')}: 'syn-23' }`), ['assignment'], 'a synthetic value of six characters')
  assert.deepEqual(kinds(TEST, `USERPROFILE: 'S:\\\\${'Users'}\\\\synthetic'`), ['windows-user-dir'])
  assert.deepEqual(kinds(TEST, `dmUserId: '${'1234567890'.repeat(2).slice(0, 18)}'`), ['snowflake'])
  assert.deepEqual(kinds(TEST, `dmUserId: '${'1'.repeat(18)}'`), [], 'a repeated digit is not an id')
  const retired = [...lists.legacyNames][0]
  assert.deepEqual(kinds(SOURCE, `// started by ${retired}`), [retired], 'a retired command name in a comment')
})

const REF_FILES = ['tools/paths.cjs', 'tools/session-summary.cjs']
/** The names the exporter retires that these two files mention (oss/manifest.json: one renamed folder, two excluded sources). */
const RETIRED = [
  { name: 'minecraft-agent-mcp', kind: 'dir', why: 'renamed' },
  { name: 'test-sunucu', kind: 'dir', why: 'excluded' },
  { name: 'olcum*.cjs', kind: 'file', why: 'excluded' },
]

test('reference gate: the layout-dependent paths are guarded and every exception for them is in use', { skip: NO_GATES }, async () => {
  const refs = await gate('ref-gate.mjs')
  const allow = refs.loadAllow(GATE_ROOT).filter((a) => REF_FILES.includes(a.file))
  const run = (list) => {
    const r = refs.scan(ROOT, { files: REF_FILES, retired: RETIRED, allow: list })
    return { found: r.findings.filter((f) => f.rule === 'retired-name').map((f) => `${f.at.split(':')[0]} ${f.ref}`).sort(), stale: r.staleAllow }
  }
  const bare = run([])
  assert.deepEqual(bare.found, ['tools/paths.cjs minecraft-agent-mcp/', 'tools/paths.cjs test-sunucu/', 'tools/session-summary.cjs olcum*.cjs'], 'the three references exist; no other retired name is mentioned')
  const guarded = run(allow)
  assert.deepEqual(guarded.found, [], 'each reference is covered by an exception')
  assert.deepEqual(guarded.stale, [], 'no exception for these files is stale')
  for (const a of allow) {
    assert.ok(a.line, `${a.file} ${a.ref}: the exception is tied to a source line`)
    assert.ok(a.reason && a.reason.length > 20, `${a.file} ${a.ref}: the exception says why`)
  }
  // The exceptions name the guard, so removing the guard makes the reference a finding again.
  const source = fs.readFileSync(path.join(ROOT, 'tools', 'session-summary.cjs'), 'utf8')
  assert.match(source, /fs\.existsSync\(OLCUM_ARACI\)/, 'the optional tool is only used when its file exists')
})

test('tools/paths.cjs: the local test server folder exists in the private layout only', () => {
  const { layout } = require('../paths.cjs')
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-gates-'))
  try {
    const internal = path.join(base, 'internal')
    const published = path.join(base, 'published')
    fs.mkdirSync(path.join(internal, 'minecraft-agent-mcp'), { recursive: true })
    fs.mkdirSync(path.join(published, 'packages', 'mcp'), { recursive: true })
    assert.equal(layout(internal).SUNUCU, path.join(internal, 'test-sunucu'), 'unchanged where the folder belongs')
    assert.equal(layout(internal).MCP, path.join(internal, 'minecraft-agent-mcp'))
    assert.equal(layout(published).SUNUCU, null, 'no path to a folder that the published tree does not have')
    assert.equal(layout(published).MCP, path.join(published, 'packages', 'mcp'))
    // Neither folder present (a bare root): the private names, as before.
    assert.equal(layout(path.join(base, 'bare')).SUNUCU, path.join(base, 'bare', 'test-sunucu'))
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})
