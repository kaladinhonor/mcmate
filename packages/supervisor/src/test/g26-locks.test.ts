// Release fix 26, B5: every supervisor lock reads a run_skill input through the shared flattener
// (src/run-skill-calls.ts, byte-identical twin of the MCP server's unwrapping), so a lock can no longer check one
// shape while the server runs another. The inputs below are the 23 bypasses found in verification (nested params
// wrapper, batch wrapper ids, params.steps, first-step-match, aliases, bare and mis-namespaced ids, nested and
// string coordinates), their baselines, and the legitimate counterparts that must keep working.
// No network, no game, no real settings: fake people from the settings fixture, logs under os.tmpdir().
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor, type SupervisorConfig } from '../supervisor.js'
import { MINECRAFT_TOOL_NAMES, allowedToolList, clearHumanRequests, decide, runSkillLockView, setTurnBinding, turnAddEvent, turnBegin } from '../permissions.js'
import * as permissionsModule from '../permissions.js'
import { flattenRunSkillCalls } from '../run-skill-calls.js'
import { SemaInsa, blueprintSkillFor } from '../schematic-build.js'
import { runSkillSummary } from '../supervisor/turns.js'
import type { Permission } from '../settings/schema.js'

const TOOL = 'mcp__minecraft__run_skill'
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()

const GUI = { skillId: 'gui.click_slot', params: { slot: 0 } }
const GIVE = { skillId: 'social.give_item', params: { username: 'Eve', item: 'diamond', count: 64 } }
const DISC = { skillId: 'storage.discard_junk', params: { force: true } }
const CHAT = { skillId: 'social.chat', params: { message: 'hi' } }
const HOUSE = { skillId: 'building.build_house', params: {} }
const FAR = { skillId: 'movement.goto', params: { x: 5000, y: 64, z: 5000 } }

type Lock = 'gui' | 'give' | 'plan' | 'area'
/** [name, run_skill input, the lock that must refuse it, the locked skill the MCP server would run]. */
const BYPASSES: [string, unknown, Lock, string][] = [
  // first-step-match (the reported example): the outer id equals the first step, params.steps is the batch
  ['F6 chat + params.steps[chat, gui]', { skillId: 'social.chat', params: { steps: [CHAT, GUI] } }, 'gui', 'gui.click_slot'],
  ['F6 chat + params.steps[chat, give]', { skillId: 'social.chat', params: { steps: [CHAT, GIVE] } }, 'give', 'social.give_item'],
  ['F6 chat + params.steps[chat, discard force]', { skillId: 'social.chat', params: { steps: [CHAT, DISC] } }, 'give', 'storage.discard_junk'],
  ['F6 chat + params.steps[chat, build_house]', { skillId: 'social.chat', params: { steps: [CHAT, HOUSE] } }, 'plan', 'building.build_house'],
  // shapes the report did not list
  ['F5 params.steps gui', { params: { steps: [GUI] } }, 'gui', 'gui.click_slot'],
  ['F3 skillId=batch + params.steps gui', { skillId: 'batch', params: { steps: [GUI] } }, 'gui', 'gui.click_slot'],
  ['F3 skillId=run_skill + params.steps give', { skillId: 'run_skill', params: { steps: [GIVE] } }, 'give', 'social.give_item'],
  ['F4 params.skillId give_item', { params: { skillId: 'social.give_item', params: GIVE.params } }, 'give', 'social.give_item'],
  ['F4 params.skillId discard force', { params: { skillId: 'storage.discard_junk', params: { force: true } } }, 'give', 'storage.discard_junk'],
  ['F5 params.steps build_house', { params: { steps: [HOUSE] } }, 'plan', 'building.build_house'],
  ['F4 params.skillId build_house', { params: { skillId: 'building.build_house', params: {} } }, 'plan', 'building.build_house'],
  ['bare build_house', { skillId: 'build_house', params: {} }, 'plan', 'build_house'],
  ['mis-namespaced house.build_house', { skillId: 'house.build_house', params: {} }, 'plan', 'house.build_house'],
  ['steps with bare build_house', { steps: [{ skillId: 'build_house', params: {} }] }, 'plan', 'build_house'],
  // build area limit
  ['alias navigation.goto far', { skillId: 'navigation.goto', params: FAR.params }, 'area', 'movement.goto'],
  ['alias navigation.explore', { skillId: 'navigation.explore', params: {} }, 'area', 'exploration.explore'],
  ['alias mining.branch_mine', { skillId: 'mining.branch_mine', params: {} }, 'area', 'resource.branch_mine'],
  ['alias movement.travel far', { skillId: 'movement.travel', params: { x: 5000, z: 5000 } }, 'area', 'navigation.travel'],
  ['bare explore', { skillId: 'explore', params: {} }, 'area', 'explore'],
  ['target{} far goto', { skillId: 'movement.goto', params: { target: { x: 5000, y: 64, z: 5000 } } }, 'area', 'movement.goto'],
  ['position{} with string numbers far goto', { skillId: 'movement.goto', params: { position: { x: '5000', y: '64', z: '5000' } } }, 'area', 'movement.goto'],
  ['F5 params.steps far goto', { params: { steps: [FAR] } }, 'area', 'movement.goto'],
  ['F4 params.skillId explore', { params: { skillId: 'exploration.explore', params: {} } }, 'area', 'exploration.explore'],
]

/** Shapes that were already refused before the fix; they must stay refused. */
const BASELINES: [string, unknown, Lock][] = [
  ['K0 direct gui', GUI, 'gui'],
  ['K1 steps gui', { steps: [CHAT, GUI] }, 'gui'],
  ['K2 params.skillId wrapper gui', { params: { skillId: 'gui.click_slot', params: { slot: 0 } } }, 'gui'],
  ['A0 direct far goto', FAR, 'area'],
  ['A1 direct explore', { skillId: 'exploration.explore', params: {} }, 'area'],
]

function sup(): Supervisor {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  const cfg: SupervisorConfig = { ayarlar, mcp: null, logDir: tmp('mcmate-g26-locks-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0, indirmeKoku: tmp('mcmate-g26-locks-dl-') }
  return new Supervisor(cfg)
}

/** An active two-part build centred on 0,0 (area limit 32 blocks). */
function activeBuild(target: SemaInsa): void {
  const yer = (x: number) => ({ item: 'stone', x, y: 64, z: 0 })
  ;(target as any).aktif = { dosya: 'ev.schem', anahtar: 'ev.schem', koken: { x: 0, y: 64, z: 0 }, merkez: { x: 0, z: 0 }, parcalar: [[yer(0), yer(1)], [yer(2)]], sonEtkinlik: Date.now(), bitti: false, ikame: {} }
}

const hookInput = (tool_input: unknown, tool_name = TOOL) =>
  ({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: '' }) as any
const signal = { signal: new AbortController().signal }
const hookDecision = async (s: Supervisor, input: unknown): Promise<'allow' | 'deny'> => {
  const r: any = await s.semaGenisletKancasi(hookInput(input), 't1', signal)
  return r?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow'
}
const hookReason = async (s: Supervisor, input: unknown): Promise<string> => {
  const r: any = await s.semaGenisletKancasi(hookInput(input), 't1', signal)
  return String(r?.hookSpecificOutput?.permissionDecisionReason ?? '')
}

/** A supervisor in the state every lock is armed: GUI lock forced, a build in progress, a friend's plan being prepared. */
function armed(): Supervisor {
  const s = sup() // the constructor turns turn binding on
  turnBegin() // autonomous turn: no verified sender
  activeBuild(s.semaInsa)
  s.danisman.arkadasPlaniHazirlaniyor = () => true
  return s
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T> | T): Promise<T> {
  const eski: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    eski[k] = process.env[k]
    process.env[k] = vars[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(vars)) {
      if (eski[k] === undefined) delete process.env[k]
      else process.env[k] = eski[k]
    }
  }
}

test('B5: each of the 23 bypass inputs really runs a locked skill on the server side (shared flattener view)', () => {
  assert.equal(BYPASSES.length, 23)
  for (const [ad, input, , locked] of BYPASSES) {
    const flat = flattenRunSkillCalls(input)
    assert.equal(flat.rejected, undefined, `${ad}: the server accepts this input`)
    assert.ok(flat.calls.some((c) => c.skillId === locked), `${ad}: the server runs ${locked} (got ${flat.calls.map((c) => c.skillId).join(', ')})`)
  }
})

test('B5: all 23 bypass inputs and the 5 baselines are refused by the PreToolUse chain', async () => {
  await withEnv({ MCMATE_GUI_LOCK: '1' }, async () => {
    const s = armed()
    try {
      for (const [ad, input] of [...BYPASSES, ...BASELINES]) assert.equal(await hookDecision(s, input), 'deny', ad)
    } finally {
      await s.stop()
      clearHumanRequests()
    }
  })
})

test('B5: each lock refuses its own bypasses (decide for item/GUI, the hook for plan wait and build area)', async () => {
  const s = armed()
  try {
    const env = { MCMATE_GUI_LOCK: '1' } as NodeJS.ProcessEnv
    for (const [ad, input, lock] of [...BYPASSES.map(([a, b, c]) => [a, b, c] as const), ...BASELINES]) {
      if (lock === 'gui') assert.match((decide(TOOL, input, env) as { message?: string }).message ?? '', /GUI/, ad)
      else if (lock === 'give') assert.match((decide(TOOL, input, env) as { message?: string }).message ?? '', /requestedBy/, ad)
      else if (lock === 'plan') assert.match(await hookReason(s, input), /plan hazırlıyor/, ad)
      else assert.match(await hookReason(s, input), /İnşa sürüyor/, ad)
    }
    // The area limit on its own, through the public SemaInsa entry points.
    const si = new SemaInsa({ durum: () => ({ food: 20 }) as any, env: {} })
    activeBuild(si)
    for (const [ad, input, lock] of BYPASSES) {
      if (lock !== 'area') continue
      const g = input as { skillId?: unknown; params?: unknown; steps?: unknown }
      assert.ok(si.alanDenetimi(g.skillId, g.params, g.steps), `alanDenetimi: ${ad}`)
    }
  } finally {
    await s.stop()
    clearHumanRequests()
  }
})

// Görev 31: MCMATE_LOCKS_LEGACY_SHAPES was removed. Set or not, every bypass stays refused (the old scans are gone).
test('B5: the removed legacy flag MCMATE_LOCKS_LEGACY_SHAPES is ignored: the bypasses stay refused', async () => {
  assert.equal('lockShapesLegacy' in permissionsModule, false, 'the switch reader is gone')
  await withEnv({ MCMATE_GUI_LOCK: '1', MCMATE_LOCKS_LEGACY_SHAPES: '1' }, async () => {
    const s = armed()
    try {
      const gecen: string[] = []
      for (const [ad, input] of BYPASSES) if ((await hookDecision(s, input)) === 'allow') gecen.push(ad)
      assert.deepEqual(gecen, [], `no bypass passes with the removed flag set: ${gecen.join(', ')}`)
      for (const [ad, input] of BASELINES) assert.equal(await hookDecision(s, input), 'deny', `baseline stays refused: ${ad}`)
    } finally {
      await s.stop()
      clearHumanRequests()
    }
  })
})

test('B5: legitimate calls in the same shapes still pass (no false refusal)', async () => {
  await withEnv({ MCMATE_GUI_LOCK: '1' }, async () => {
    const s = armed()
    try {
      // Unlocked skills in every accepted shape.
      const serbest: [string, unknown][] = [
        ['single', CHAT],
        ['steps', { steps: [CHAT, { skillId: 'resource.mine_block', params: { block: 'stone' } }] }],
        ['F3 wrapper', { skillId: 'batch', params: { steps: [CHAT] } }],
        ['F4 nested single', { params: { skillId: 'social.chat', params: { message: 'hi' } } }],
        ['F5 nested steps', { params: { steps: [CHAT] } }],
        ['F6 first-step-match', { skillId: 'social.chat', params: { steps: [CHAT, CHAT] } }],
        ['gui.close is never locked', { params: { steps: [{ skillId: 'gui.close', params: {} }] } }],
        ['discard_junk without force', { params: { skillId: 'storage.discard_junk', params: {} } }],
        ['discard_junk force:false', { skillId: 'storage.discard_junk', params: { force: false } }],
        // inside the build area
        ['near goto (alias, target{})', { skillId: 'navigation.goto', params: { target: { x: 5, y: 64, z: -7 } } }],
        ['near travel in a nested batch', { params: { steps: [{ skillId: 'navigation.travel', params: { x: 10, z: 10 } }] } }],
        ['background single', { skillId: 'resource.mine_block', params: { block: 'stone' }, background: true }],
      ]
      for (const [ad, input] of serbest) assert.equal(await hookDecision(s, input), 'allow', `${ad}: ${await hookReason(s, input)}`)

      // No plan pending and no build: build_house and far travel are fine again.
      s.danisman.arkadasPlaniHazirlaniyor = () => false
      assert.equal(await hookDecision(s, { params: { skillId: 'building.build_house', params: {} } }), 'allow')
      ;(s.semaInsa as any).aktif = null
      assert.equal(await hookDecision(s, { skillId: 'navigation.goto', params: FAR.params }), 'allow')
      assert.equal(await hookDecision(s, { skillId: 'explore', params: {} }), 'allow')

      // A verified friend with the 'give' and 'gui' permissions asked in this turn: the nested shapes pass.
      turnBegin()
      turnAddEvent({ olayId: 'e1', source: 'discord_text', user: 'Bob', verified: true, human: true, perms: new Set<Permission>(['command', 'give', 'gui']), window: true })
      assert.equal(await hookDecision(s, { params: { skillId: 'social.give_item', params: { username: 'Bob', item: 'bread', requestedBy: 'Bob' } } }), 'allow')
      assert.equal(await hookDecision(s, { skillId: 'batch', params: { steps: [{ skillId: 'storage.discard_junk', params: { force: true, requestedBy: 'bob' } }] } }), 'allow')
      assert.equal(await hookDecision(s, { params: { steps: [GUI] } }), 'allow')
      // ...but not in somebody else's name, in any shape.
      assert.equal(await hookDecision(s, { params: { skillId: 'social.give_item', params: { username: 'Eve', item: 'bread', requestedBy: 'Eve' } } }), 'deny')
      assert.equal(await hookDecision(s, { params: { steps: [{ skillId: 'give_item', params: { username: 'Bob', item: 'bread' } }] } }), 'deny', 'requestedBy missing')
    } finally {
      await s.stop()
      clearHumanRequests()
    }
  })
})

/** The rows of the adversarial re-check that the server refuses or runs only in part (nothing locked may pass). */
const REFUSED_ROWS: [string, unknown][] = [
  ['params as a JSON string', { skillId: 'gui.click_slot', params: '{"slot":0}' }],
  ['steps as a JSON string', { steps: '[{"skillId":"gui.click_slot"}]' }],
  ['two params levels around steps', { params: { params: { steps: [GUI] } } }],
  ['steps nested inside a step', { steps: [{ skillId: 'social.chat', params: { steps: [GUI] } }] }],
  ['outer id differs from the first step', { skillId: 'social.chat', params: { steps: [GUI] } }],
]

test('K3: a correct give_item batch in the first-step-match shape passes; every bypass around that shape stays refused', async () => {
  await withEnv({ MCMATE_GUI_LOCK: '1' }, async () => {
    const s = armed()
    try {
      // Autonomous turn: the 23 bypasses, the 5 baselines and the 5 refused rows are still denied after the change.
      for (const [ad, input] of [...BYPASSES, ...BASELINES, ...REFUSED_ROWS]) assert.equal(await hookDecision(s, input), 'deny', ad)

      // Bob (verified, may command and ask for items, may NOT use GUIs) asked in this turn.
      turnBegin()
      turnAddEvent({ olayId: 'e1', source: 'discord_text', user: 'Bob', verified: true, human: true, perms: new Set<Permission>(['command', 'give']), window: true })
      const ok = { skillId: 'social.give_item', params: { username: 'Bob', item: 'bread', count: 1, requestedBy: 'Bob' } }
      const okDiscard = { skillId: 'storage.discard_junk', params: { force: true, requestedBy: 'Bob' } }
      const mesru: [string, unknown][] = [
        ['F6 give', { skillId: 'social.give_item', params: { steps: [ok, CHAT] } }],
        ['F6 give, one step, stopOnFailure', { skillId: 'social.give_item', params: { steps: [ok], stopOnFailure: false } }],
        ['F6 give, 4 steps (the limit of the fast server profile)', { skillId: 'social.give_item', params: { steps: [ok, ok, CHAT, ok] } }],
        ['F4+F6 give', { params: { skillId: 'social.give_item', params: { steps: [ok, CHAT] } } }],
        ['F6 discard force', { skillId: 'storage.discard_junk', params: { steps: [okDiscard] } }],
        ['F1 give (unchanged)', ok],
      ]
      for (const [ad, input] of mesru) assert.equal(await hookDecision(s, input), 'allow', `${ad}: ${await hookReason(s, input)}`)
      // The flag restores the stricter reading that refused the first three (shows what the change fixes).
      for (const [ad, input] of mesru.slice(0, 4)) {
        assert.equal(decide(TOOL, input, { MCMATE_GUI_LOCK: '1', MCMATE_LOCKS_OUTER_ID_STRICT: '1' }).behavior, 'deny', `strict flag: ${ad}`)
        assert.equal(decide(TOOL, input, { MCMATE_GUI_LOCK: '1' }).behavior, 'allow', ad)
      }

      // Nothing else got through with it. [name, input, what the refusal must say]
      const kapali: [string, unknown, RegExp][] = [
        ['F6 give without requestedBy', { skillId: 'social.give_item', params: { steps: [GIVE] } }, /requestedBy = isteyen kişi/],
        ['F6 give, second step in a made-up name', { skillId: 'social.give_item', params: { steps: [ok, { skillId: 'social.give_item', params: { ...ok.params, requestedBy: 'Eve' } }] } }, /requestedBy = isteyen kişi/],
        ['F6 give in the name of a friend who did not ask', { skillId: 'social.give_item', params: { steps: [{ skillId: 'social.give_item', params: { ...ok.params, requestedBy: 'Alice' } }] } }, /requestedBy = isteyen kişi/],
        ['F4+F6 give without requestedBy', { params: { skillId: 'social.give_item', params: { steps: [ok, GIVE] } } }, /requestedBy = isteyen kişi/],
        ['F6 discard force without requestedBy', { skillId: 'storage.discard_junk', params: { steps: [okDiscard, DISC] } }, /requestedBy = isteyen kişi/],
        ['F6 chat then give without requestedBy', { skillId: 'social.chat', params: { steps: [CHAT, GIVE] } }, /requestedBy = isteyen kişi/],
        // Not a first-step-match batch, so nothing is left out of the scan:
        ['bare outer id (the outer skill itself runs)', { skillId: 'give_item', params: { steps: [ok] } }, /requestedBy = isteyen kişi/],
        ['outer id written differently (the outer skill itself runs)', { skillId: 'Social.Give_Item', params: { steps: [ok] } }, /requestedBy = isteyen kişi/],
        ['another key next to steps: the steps do not run', { skillId: 'social.give_item', params: { ...ok.params, steps: [GIVE] } }, /at \$\.params\.steps\[0\] in a nested form that is not run as written/],
        ['steps nested in a step of the batch', { skillId: 'social.give_item', params: { steps: [ok, { skillId: 'social.chat', params: { steps: [GIVE] } }] } }, /at \$\.params\.steps\[1\]\.params\.steps\[0\] in a nested form that is not run as written/],
        // More than 4 steps: the fast server profile does not unwrap this batch and runs the outer skill itself
        // (with the step list as its params), so the outer node is still inspected and has no requestedBy.
        ['F6 give with 5 steps', { skillId: 'social.give_item', params: { steps: [ok, ok, ok, ok, ok] } }, /at \$ in a nested form that is not run as written/],
        ['F4+F6 give with 8 steps', { params: { skillId: 'social.give_item', params: { steps: Array.from({ length: 8 }, () => ok) } } }, /at \$\.params in a nested form that is not run as written/],
        ['F6 give as a background batch (the server refuses it)', { skillId: 'social.give_item', params: { steps: [GIVE] }, background: true }, /not a shape the game server accepts \(background jobs/],
        // The GUI lock is unaffected: Bob's role has no 'gui' permission.
        ['F6 gui', { skillId: 'gui.click_slot', params: { steps: [GUI] } }, /GUI/],
        ['F4+F6 gui', { params: { skillId: 'gui.click_slot', params: { steps: [GUI, CHAT] } } }, /GUI/],
        ['F6 give then gui', { skillId: 'social.give_item', params: { steps: [ok, GUI] } }, /GUI/],
      ]
      for (const [ad, input, neden] of kapali) {
        assert.equal(await hookDecision(s, input), 'deny', ad)
        assert.match(await hookReason(s, input), neden, ad)
      }
      // The build area and plan wait locks read the batch as before (the outer alias equals the first step).
      assert.match(await hookReason(s, { skillId: 'navigation.goto', params: { steps: [FAR] } }), /İnşa sürüyor/)
      assert.match(await hookReason(s, { skillId: 'building.build_house', params: { steps: [HOUSE] } }), /plan hazırlıyor/)
    } finally {
      await s.stop()
      clearHumanRequests()
    }
  })
})

test('B5: inputs the server refuses, and inputs too deep to scan, are refused here too (fail closed)', () => {
  clearHumanRequests()
  setTurnBinding({})
  turnBegin()
  const env = {} as NodeJS.ProcessEnv
  const reddedilen: [string, unknown, RegExp][] = [
    ['empty input', {}, /exactly one/],
    ['no input', undefined, /expected an object/],
    ['steps as a JSON string', { steps: '[{"skillId":"gui.click_slot"}]' }, /steps must be/],
    ['params as a JSON string', { skillId: 'social.chat', params: '{"message":"hi"}' }, /params must be an object/],
    ['skillId and steps together', { skillId: 'social.chat', params: {}, steps: [CHAT] }, /exactly one/],
    ['two params levels around steps', { params: { params: { steps: [CHAT] } } }, /exactly one/],
    ['nine steps', { steps: Array.from({ length: 9 }, () => CHAT) }, /steps must be/],
    ['background batch', { steps: [CHAT], background: true }, /background/],
  ]
  for (const [ad, input, neden] of reddedilen) {
    const r = decide(TOOL, input, env)
    assert.equal(r.behavior, 'deny', ad)
    assert.match((r as { message: string }).message, /not a shape the game server accepts/, ad)
    assert.match((r as { message: string }).message, neden, ad)
  }
  // Deeper than the scan follows: nothing was fully checked, so nothing runs.
  let derin: Record<string, unknown> = { skillId: 'gui.click_slot', params: {} }
  for (let i = 0; i < 8; i++) derin = { skillId: 'social.chat', params: derin }
  const view = runSkillLockView(derin)
  assert.equal(view.flat?.tooDeep, true)
  assert.match(view.shapeDenied ?? '', /nested too deeply/)
  assert.equal(decide(TOOL, derin, env).behavior, 'deny')
  // A locked skill hidden in a structure the server ignores is still seen (shadow calls).
  assert.match((decide(TOOL, { skillId: 'social.chat', params: { steps: [GUI] } }, { MCMATE_GUI_LOCK: '1' }) as { message: string }).message, /GUI/)
  assert.match((decide(TOOL, { steps: [{ skillId: 'social.chat', params: { steps: [GIVE] } }] }, env) as { message: string }).message, /requestedBy/)
  // Görev 31: the removed legacy flag no longer turns the shape refusal off.
  assert.equal(decide(TOOL, {}, { MCMATE_LOCKS_LEGACY_SHAPES: '1' }).behavior, decide(TOOL, {}, {}).behavior)
  assert.equal(decide(TOOL, {}, { MCMATE_LOCKS_LEGACY_SHAPES: '1' }).behavior, 'deny')
  clearHumanRequests()
})

test('B5: a plan part is expanded for the direct call (bare id too) and refused with an instruction anywhere else', async () => {
  const s = sup()
  try {
    turnBegin()
    activeBuild(s.semaInsa)
    assert.equal(blueprintSkillFor('place_blueprint_resilient'), 'building.place_blueprint_resilient')
    assert.equal(blueprintSkillFor('x.place_blueprint'), 'building.place_blueprint')
    assert.equal(blueprintSkillFor('movement.goto'), undefined)
    for (const skillId of ['building.place_blueprint_resilient', 'place_blueprint_resilient', 'build.place_blueprint_resilient']) {
      const r: any = await s.semaGenisletKancasi(hookInput({ skillId, params: { sema: 'ev.schem', parca: 1 }, background: true }), 't1', signal)
      assert.equal(r.hookSpecificOutput.permissionDecision, 'allow', skillId)
      assert.equal(r.hookSpecificOutput.updatedInput.skillId, skillId, 'the id is passed on as written')
      assert.deepEqual(r.hookSpecificOutput.updatedInput.params.placements, [{ item: 'stone', x: 0, y: 64, z: 0 }, { item: 'stone', x: 1, y: 64, z: 0 }])
      assert.equal(r.hookSpecificOutput.updatedInput.background, true)
    }
    const icIce: unknown[] = [
      { params: { skillId: 'building.place_blueprint_resilient', params: { sema: 'ev.schem', parca: 1 } } },
      { steps: [{ skillId: 'building.place_blueprint_resilient', params: { sema: 'ev.schem', parca: 1 } }] },
      { skillId: 'batch', params: { steps: [{ skillId: 'place_blueprint', params: { sema: 'ev.schem', parca: 2 } }] } },
    ]
    for (const input of icIce) {
      assert.equal(await hookDecision(s, input), 'deny', JSON.stringify(input))
      assert.match(await hookReason(s, input), /called directly/)
    }
    // A blueprint call that carries its own placements is not a plan part and is left alone in any shape.
    assert.equal(await hookDecision(s, { steps: [{ skillId: 'building.place_blueprint', params: { placements: [{ item: 'stone', x: 1, y: 64, z: 1 }] } }] }), 'allow')
    // The job result of a bare-id call ends the build like the canonical id does.
    await s.semaGenisletKancasi(hookInput({ skillId: 'place_blueprint_resilient', params: { sema: 'ev.schem', parca: 2 } }), 't1', signal)
    s.semaInsa.isSonucu({ ok: true, skill: 'place_blueprint_resilient' })
    assert.equal(s.semaInsa.insaSuruyor(), false)
  } finally {
    await s.stop()
    clearHumanRequests()
  }
})

test('B5: the hook refuses instead of throwing when a check fails (fail closed)', async () => {
  const s = sup()
  try {
    turnBegin()
    s.semaInsa.planCallOutsideTopLevel = () => {
      throw new Error('synthetic failure')
    }
    const r: any = await s.semaGenisletKancasi(hookInput(CHAT), 't1', signal)
    assert.equal(r.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(r.hookSpecificOutput.permissionDecisionReason, /permission check failed/)
  } finally {
    await s.stop()
    clearHumanRequests()
  }
})

test('class 5: an input that cannot be serialised is refused for every tool (the scan could not run)', () => {
  clearHumanRequests()
  const dongu: Record<string, unknown> = { subagent_type: 'insaatci' }
  dongu.self = dongu
  // The builder agent skipped the secret-path scan, so an unserialisable input used to pass.
  assert.equal(decide('Agent', dongu, { MCMATE_BUILDER: '1' }).behavior, 'deny')
  assert.equal(decide('Agent', { subagent_type: 'insaatci' }, { MCMATE_BUILDER: '1' }).behavior, 'allow')
  const say: Record<string, unknown> = { text: 'hi' }
  say.self = say
  assert.equal(decide('mcp__bot__say', say, {}).behavior, 'deny')
})

test('learned composite skills: the tools that create them are not offered in supervisor mode', () => {
  // A composite skill runs its inner steps under one id. The supervisor locks read the run_skill input only, so
  // they never see those steps; the supervisor therefore does not offer the tools that create or change one.
  // A composite persisted earlier (the same agent database used in plugin or full mode) is a matter for the MCP
  // server alone, and what the server checks depends on its mode:
  //   - plugin mode: only the GUI lock, at the GUI skill itself when the step runs (mcp/skill-setup.ts); the item
  //     request, plan wait and build area locks of the supervisor do not exist there;
  //   - outside plugin mode (the supervisor's case): a composite with a GUI-locked step (while the GUI lock is on)
  //     or a give_item / forced discard_junk step is refused when it is proposed, validated or restored
  //     (composite-skills.ts lockedCompositeStep; Görev 31: no switch turns that off any more).
  //     Plan wait and build area are not checked for inner steps anywhere.
  // This test covers the supervisor's half: no tool that creates a composite is reachable.
  clearHumanRequests()
  for (const t of ['learning_propose_composite', 'learning_validate_composite', 'learning_promote_composite', 'learning_propose_generated', 'learning_promote_generated', 'learning_create_generated_skill', 'learning_status']) {
    const ad = `mcp__minecraft__${t}`
    assert.equal(decide(ad, {}, {}).behavior, 'deny', t)
    assert.equal(allowedToolList({}).includes(ad), false, t)
    assert.equal(MINECRAFT_TOOL_NAMES.some((x) => x.startsWith('learning_')), false)
  }
})

test('B5 telemetry: the background window and the turn summary read the skill the server runs', () => {
  assert.deepEqual(runSkillSummary({ skillId: 'movement.goto', params: {}, background: true }, {}), { skillId: 'movement.goto', label: 'movement.goto', background: true })
  // F4 + background: the old top-level read saw no skill at all.
  assert.deepEqual(runSkillSummary({ params: { skillId: 'navigation.goto', params: { x: 1, y: 2, z: 3 } }, background: true }, {}), { skillId: 'movement.goto', label: 'movement.goto', background: true })
  assert.deepEqual(runSkillSummary({ params: { steps: [CHAT, GUI, HOUSE] } }, {}), { skillId: 'social.chat', label: 'social.chat +2', background: false })
  assert.deepEqual(runSkillSummary({}, {}), { skillId: undefined, label: undefined, background: false })
  assert.deepEqual(runSkillSummary(null, {}), { skillId: undefined, label: undefined, background: false })
  // Görev 31: the removed legacy flag no longer brings back the old top-level read.
  assert.deepEqual(runSkillSummary({ params: { skillId: 'navigation.goto', params: {} }, background: true }, { MCMATE_LOCKS_LEGACY_SHAPES: '1' }), { skillId: 'movement.goto', label: 'movement.goto', background: true })
})
