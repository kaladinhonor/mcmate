// Görev 29 (Z08): `mcmate knowledge status` / doctor (knowledgeStatus) see a damaged game index and an interrupted
// install swap; temporary folders are never counted as installed versions. Temp folders only, no network, no SQLite.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { knowledgeStatus } from '../mcmate/knowledge.mjs'
import { knowledgeChecks } from '../mcmate/doctor.mjs'

const NOW = Date.parse('2026-12-18T12:00:00.000Z')
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29k-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
function put(root, rel, content) {
  const f = path.join(root, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}
function version(dir, name, index = Buffer.concat([SQLITE_HEADER, Buffer.alloc(84)])) {
  put(dir, `game/${name}/manifest.json`, JSON.stringify({ source: 'fake-source', generatedAt: '2026-12-10T00:00:00.000Z', files: 7 }))
  if (index !== null) put(dir, `game/${name}/index.sqlite`, index)
}

test('knowledgeStatus: temporary folders (.old-<pid>, .tmp, .new, .part, .bak) are not installed versions', (t) => {
  const root = tmp(t)
  const dir = path.join(root, 'data', 'knowledge')
  version(dir, '26.3')
  for (const n of ['26.3.old-1234', '26.3.tmp', '26.3.tmp-5', '26.3.new', '26.3.new-9', '26.3.part', '26.3.bak']) version(dir, n)
  const st = knowledgeStatus(root, {}, NOW)
  assert.deepEqual(st.game.map((g) => g.version), ['26.3'])
  assert.deepEqual(st.interrupted, ['26.3.old-1234'])
})

test('knowledgeStatus: a lone .old-<pid> (interrupted update) is reported, not shown as a version', (t) => {
  const root = tmp(t)
  const dir = path.join(root, 'data', 'knowledge')
  version(dir, '26.3.old-77')
  const st = knowledgeStatus(root, {}, NOW)
  assert.deepEqual(st.game, [])
  assert.deepEqual(st.interrupted, ['26.3.old-77'])
  const checks = knowledgeChecks({ root, env: {}, now: NOW })
  assert.equal(checks.find((c) => c.id === 'knowledge.game').level, 'warn')
})

test('knowledgeStatus: a damaged index.sqlite (not an SQLite file) or an unreadable manifest is broken, not installed', (t) => {
  const root = tmp(t)
  const dir = path.join(root, 'data', 'knowledge')
  version(dir, '26.3', Buffer.from('this is not a database'))
  version(dir, '26.2')
  put(dir, 'game/26.1/manifest.json', '{ broken')
  const st = knowledgeStatus(root, {}, NOW)
  assert.deepEqual(st.game.map((g) => g.version), ['26.2'])
  assert.deepEqual(st.broken.map((b) => b.version), ['26.1', '26.3'])
  assert.match(st.broken.find((b) => b.version === '26.3').problem, /index/)
  assert.match(st.broken.find((b) => b.version === '26.1').problem, /manifest/)
  // Doctor no longer calls a damaged 26.3 healthy.
  const checks = knowledgeChecks({ root, env: {}, now: NOW })
  assert.equal(checks.find((c) => c.id === 'knowledge.game').level, 'warn')
})

test('knowledgeStatus: a healthy library has no broken/interrupted fields (shape unchanged)', (t) => {
  const root = tmp(t)
  const dir = path.join(root, 'data', 'knowledge')
  version(dir, '26.3')
  const st = knowledgeStatus(root, {}, NOW)
  assert.equal('broken' in st, false)
  assert.equal('interrupted' in st, false)
})

// Yayın sonrası: tools/test/g28-knowledge.test.mjs fakeLibrary() writes a manifest without index.sqlite and expects
// "installed"; that fixture (another owner) must get the SQLite header first, then indexProblem() says "missing".
test('knowledgeStatus (F2): a manifest without index.sqlite is broken, as the MCP side says (not "ok")', { skip: 'post-release: g28 fixture writes no index.sqlite' }, (t) => {
  const root = tmp(t)
  const dir = path.join(root, 'data', 'knowledge')
  version(dir, '26.3', null)
  version(dir, '26.2')
  const st = knowledgeStatus(root, {}, NOW)
  assert.deepEqual(st.game.map((g) => g.version), ['26.2'])
  assert.deepEqual(st.broken.map((b) => b.version), ['26.3'])
  assert.match(st.broken[0].problem, /index\.sqlite.*missing/)
})
