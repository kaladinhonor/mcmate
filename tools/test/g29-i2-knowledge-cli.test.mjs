// Görev 29 (I2): `mcmate knowledge status` prints damaged and interrupted entries (exit 1 when damaged);
// doctor says "damaged" instead of "missing" for the installed version. Temp folders only, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cmdKnowledge } from '../cli-commands.mjs'
import { knowledgeChecks } from '../mcmate/doctor.mjs'
import { loadLocale } from './g29-i2-helpers.mjs'

const BAD = Buffer.from('this is not sqlite at all')
const NOW = Date.parse('2026-12-18T12:00:00.000Z')
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29i2-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
function put(root, rel, content) {
  const f = path.join(root, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}
function version(dir, name, index) {
  put(dir, `game/${name}/manifest.json`, JSON.stringify({ source: 'fake', generatedAt: '2026-12-10T00:00:00.000Z', files: 7 }))
  if (index !== null) put(dir, `game/${name}/index.sqlite`, index ?? Buffer.concat([SQLITE_HEADER, Buffer.alloc(84)]))
}
function run(lang, root, flags = {}) {
  const dict = loadLocale(lang)
  const t = (k, v = {}) => (dict[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => String(v[n]))
  const lines = []
  return cmdKnowledge({ t, root, env: {}, now: () => NOW, out: (l) => lines.push(l), err: (l) => lines.push(l) }, { positionals: ['status'], flags })
    .then((code) => ({ code, text: lines.join('\n') }))
}

for (const lang of ['en', 'tr']) {
  test(`knowledge status (${lang}): damaged version and interrupted update are named, exit 1`, async (t) => {
    const root = tmp(t)
    const dir = path.join(root, 'data', 'knowledge')
    version(dir, '26.3')
    version(dir, '26.4', BAD)
    version(dir, '26.3.old-12')
    const r = await run(lang, root)
    assert.equal(r.code, 1)
    assert.match(r.text, /26\.4/)
    assert.match(r.text, /26\.3\.old-12/)
    assert.match(r.text, /mcmate knowledge update/)
    assert.doesNotMatch(r.text, /\{\w+\}|knowledge\.status\./)
  })
  test(`knowledge status (${lang}): healthy library prints no damage line and exits 0`, async (t) => {
    const root = tmp(t)
    version(path.join(root, 'data', 'knowledge'), '26.3')
    const r = await run(lang, root)
    assert.equal(r.code, 0)
    assert.doesNotMatch(r.text, /26\.3\.old|damaged|bozuk/)
  })
  test(`knowledge status (${lang}): --json keeps exit 1 for a damaged version`, async (t) => {
    const root = tmp(t)
    version(path.join(root, 'data', 'knowledge'), '26.3', BAD)
    const r = await run(lang, root, { '--json': true })
    assert.equal(r.code, 1)
    assert.equal(JSON.parse(r.text).broken[0].version, '26.3')
  })
}

test('doctor knowledgeChecks: damaged installed version gives gameBroken (warn), not gameMissing', (t) => {
  const root = tmp(t)
  version(path.join(root, 'data', 'knowledge'), '26.3', BAD)
  const g = knowledgeChecks({ root, env: {}, cfg: null, now: NOW }).find((c) => c.id === 'knowledge.game')
  assert.equal(g.level, 'warn')
  assert.equal(g.key, 'doctor.knowledge.gameBroken')
  assert.equal(g.vars.version, '26.3')
})

test('doctor knowledgeChecks: a damaged other version keeps gameMissing', (t) => {
  const root = tmp(t)
  version(path.join(root, 'data', 'knowledge'), '99.9', BAD)
  const g = knowledgeChecks({ root, env: {}, cfg: null, now: NOW }).find((c) => c.id === 'knowledge.game')
  assert.equal(g.key, 'doctor.knowledge.gameMissing')
})

test('locales: new keys exist in both languages with the same placeholders', () => {
  const en = loadLocale('en'), tr = loadLocale('tr')
  for (const k of ['knowledge.status.broken', 'knowledge.status.interrupted', 'doctor.knowledge.gameBroken']) {
    assert.ok(en[k] && tr[k], k)
    assert.deepEqual([...en[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), [...tr[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), k)
  }
})
