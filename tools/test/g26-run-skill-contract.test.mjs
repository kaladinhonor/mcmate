// Gorev 26 B5: the run_skill input normalisation (run-skill-calls.ts) exists twice, once in the MCP server package
// and once in the supervisor package, because the two packages do not import each other. The supervisor's
// permission locks are only as good as their agreement with the server, so the two files must be the same text.
// Works in both layouts: private repository (minecraft-agent-mcp/, supervisor/) and open-source tree (packages/).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, MCP_DIST, SUP_DIST, supBuilt } from './layout.mjs'

const FILE = 'run-skill-calls'
// <package>/dist -> <package>/src, so the source paths follow whatever layout layout.mjs resolved.
const MCP_SRC = path.join(path.dirname(MCP_DIST), 'src', `${FILE}.ts`)
const SUP_SRC = path.join(path.dirname(SUP_DIST), 'src', `${FILE}.ts`)
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/')
// Line endings may differ between two checkouts (the MCP server is its own repository in the private layout).
const text = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

test('contract run_skill: the MCP server and the supervisor carry the same run-skill-calls.ts', () => {
  assert.ok(fs.existsSync(MCP_SRC), `missing ${rel(MCP_SRC)}`)
  assert.ok(fs.existsSync(SUP_SRC), `missing ${rel(SUP_SRC)}`)
  const mcp = text(MCP_SRC)
  const sup = text(SUP_SRC)
  if (mcp !== sup) {
    const a = mcp.split('\n')
    const b = sup.split('\n')
    const line = a.findIndex((value, index) => value !== b[index])
    assert.fail(`${rel(MCP_SRC)} and ${rel(SUP_SRC)} differ (first at line ${(line < 0 ? Math.min(a.length, b.length) : line) + 1}); edit one and copy it over the other`)
  }
  // The shared file must stay self-contained: one import would make the two copies resolve different modules.
  assert.equal(/^\s*import\s/m.test(mcp), false, 'run-skill-calls.ts must not import anything')
  assert.equal(/\brequire\s*\(/.test(mcp), false, 'run-skill-calls.ts must not require anything')
  assert.equal(/\bprocess\.|\bglobalThis\b/.test(mcp), false, 'run-skill-calls.ts must not read the environment')
})

test('contract run_skill: the compiled copies give the same answer for every accepted input shape', async (t) => {
  const mcpJs = path.join(MCP_DIST, `${FILE}.js`)
  const mcpBuilt = fs.existsSync(mcpJs)
  if (!mcpBuilt && process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${mcpJs} (run npm run build)`)
  if (!mcpBuilt || !supBuilt(`${FILE}.js`)) return t.skip('packages are not built')
  const mcp = await import(pathToFileURL(mcpJs).href)
  const sup = await import(pathToFileURL(path.join(SUP_DIST, `${FILE}.js`)).href)
  assert.deepEqual(Object.keys(sup).sort(), Object.keys(mcp).sort())
  assert.deepEqual({ ...sup.skillIdAliases }, { ...mcp.skillIdAliases })
  assert.deepEqual([...sup.batchWrapperIds].sort(), [...mcp.batchWrapperIds].sort())

  const chat = { skillId: 'social.chat', params: { message: 'hi' } }
  const gui = { skillId: 'gui.click_slot', params: { slot: 0 } }
  const give = { skillId: 'social.give_item', params: { username: 'Friend', item: 'diamond', count: 64 } }
  const far = { skillId: 'navigation.goto', params: { target: { x: 5000, y: 64, z: '5000' } } }
  const inputs = [
    gui, // single
    { steps: [chat, gui] }, // steps
    ...[...mcp.batchWrapperIds].map((skillId) => ({ skillId, params: { steps: [give] } })), // wrapper
    { params: { skillId: 'social.give_item', params: give.params } }, // nested-single
    { params: { steps: [gui, far] } }, // nested-steps
    { skillId: 'social.chat', params: { steps: [chat, gui] } }, // first-step-match
    { params: { skillId: 'social.chat', params: { steps: [chat, give] } } }, // nested-single + first-step-match
    { skillId: 'social.give_item', params: { steps: [give, chat] } }, // first-step-match on a locked skill
    { skillId: 'build_house', params: {} }, // bare id
    { skillId: 'mining.branch_mine', params: {} }, // alias
    far, // nested coordinates
    { skillId: 'movement.goto', params: { x: 1, y: 2, z: 3 }, background: true }, // background
    { skillId: 'social.chat', params: { steps: [gui] } }, // not unwrapped: shadow
    { params: { params: { steps: [gui] } } }, // refused
    { steps: [far], background: true }, // refused
    { skillId: 'gui.click_slot', params: '{"slot":0}' }, // schema
    null
  ]
  let run = 0
  for (const input of inputs) {
    for (const opts of [{}, { maxBatchSteps: 4 }, { skillIds: ['building.build_house', 'movement.goto', 'gui.click_slot'] }, { shadowMatchedOuter: true }]) {
      const a = mcp.flattenRunSkillCalls(input, opts)
      const b = sup.flattenRunSkillCalls(input, opts)
      assert.deepEqual(b, a, JSON.stringify(input))
      run += a.calls.length
    }
  }
  assert.ok(run > 30, 'the corpus must produce calls')
  // The property the supervisor locks rely on: a locked skill hidden in any accepted shape is in the flattened calls.
  const locked = (input) => sup.callsForLocks(sup.flattenRunSkillCalls(input)).some((call) => sup.matchesSkill(call, ['gui.click_slot', 'social.give_item']))
  for (const input of inputs.slice(0, 13)) assert.equal(locked(input), true, JSON.stringify(input))
  assert.equal(locked({ skillId: 'social.chat', params: { message: 'hi' } }), false)
  assert.equal(locked({ params: { steps: [chat] } }), false)
  // K3: the outer skill of an accepted first-step-match batch is not a call of its own in either copy (a lock that
  // requires a param on every call refused a correct batch because of it); the option restores the old listing.
  for (const flatten of [mcp.flattenRunSkillCalls, sup.flattenRunSkillCalls]) {
    for (const [input, outer] of [[inputs[10], '$'], [inputs[11], '$.params'], [inputs[12], '$']]) {
      const flat = flatten(input)
      assert.equal(flat.shape, 'first-step-match', JSON.stringify(input))
      assert.deepEqual(flat.shadow, [], JSON.stringify(input))
      assert.deepEqual(flatten(input, { shadowMatchedOuter: true }).shadow.map((call) => call.path), [outer], JSON.stringify(input))
    }
  }
})
