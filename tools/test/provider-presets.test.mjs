// A33-3: the setup wizard's subscription-plan presets and the supervisor presets (supervisor/presets/providers/*.json)
// name the same key variable and endpoint, so docs, .env.example, wizard and supervisor agree.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROVIDER_PRESETS } from '../mcmate/providers.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIR = [path.join(ROOT, 'packages', 'supervisor', 'presets', 'providers'), path.join(ROOT, 'supervisor', 'presets', 'providers')].find((d) => fs.existsSync(d))
/** Wizard id -> supervisor preset id where they differ. */
const ALIAS = {}

test('wizard presets match the supervisor presets (apiKeyEnv, baseUrl, adapter)', (t) => {
  // Task 26 (Y02 class): the presets are source files in both layouts, so their absence is a failure, not a skip.
  assert.ok(DIR, 'supervisor presets folder not found (packages/supervisor/presets/providers or supervisor/presets/providers)')
  const sup = Object.fromEntries(fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => { const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); return [j.id, j] }))
  let compared = 0
  for (const p of PROVIDER_PRESETS) {
    const s = sup[ALIAS[p.id] ?? p.id]
    if (!s) continue
    compared++
    assert.deepEqual({ id: p.id, apiKeyEnv: p.apiKeyEnv, baseUrl: p.baseUrl, adapter: p.adapter }, { id: p.id, apiKeyEnv: s.apiKeyEnv, baseUrl: s.baseUrl, adapter: s.adapter })
  }
  assert.ok(compared >= 6, `only ${compared} presets compared`)
})
