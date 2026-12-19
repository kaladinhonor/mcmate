// G31 A-KUCUK: M10 goto_with_scaffold must hand back the scaffold it placed on every exit path
// (partial approach, path error, cancel), and the blueprint skill must clean it up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import minecraftData from 'minecraft-data'
import { runMovementPrimitive } from './body/primitives-movement.js'
import { createAdvancedSkillPack } from './advanced-skills.js'

function fakeBot(): any {
  const bot: any = new EventEmitter()
  bot.registry = minecraftData('1.21.1')
  bot.entity = { position: new Vec3(0, 64, 0) }
  bot.pathfinder = { setMovements() {}, setGoal() {} }
  return bot
}

function fakeBody(gotoImpl: (bot: any) => Promise<void>): any {
  return {
    options: {},
    applyMovementSafety: (_bot: any, m: any) => m,
    boundedNavigationTimeout: () => 1000,
    isAbortError: (e: unknown) => e instanceof Error && e.name === 'AbortError',
    pathfinderGoto: async (bot: any) => gotoImpl(bot),
    fail: (startedAt: number, code: string, message: string, retryable: boolean, evidence: Record<string, unknown> = {}) => ({ ok: false, code, message, startedAt, endedAt: Date.now(), evidence, retryable })
  }
}

const place = (bot: any, x: number, y: number, z: number, name = 'cobblestone'): void => { bot.emit('blockPlaced', null, { position: { x, y, z }, name }) }
const action: any = { type: 'goto_with_scaffold', position: { x: 10, y: 64, z: 0 }, scaffoldItems: ['cobblestone'], tolerance: 1 }

test('M10: partial approach (bot stops short) returns placedScaffolds', async () => {
  const bot = fakeBot()
  const body = fakeBody(async () => { place(bot, 1, 63, 0); place(bot, 2, 63, 0) })
  const r: any = await runMovementPrimitive(body, bot, action, Date.now(), new AbortController().signal)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PATH_GOAL_NOT_REACHED')
  assert.deepEqual(r.evidence.placedScaffolds, [{ x: 1, y: 63, z: 0, name: 'cobblestone' }, { x: 2, y: 63, z: 0, name: 'cobblestone' }])
})

test('M10: a path error after placing returns the failure code and placedScaffolds', async () => {
  const bot = fakeBot()
  const body = fakeBody(async () => { place(bot, 1, 63, 0); throw new Error('No path to the goal!') })
  const r: any = await runMovementPrimitive(body, bot, action, Date.now(), new AbortController().signal)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PATH_NOT_FOUND', 'same classification the dispatcher gives')
  assert.deepEqual(r.evidence.placedScaffolds, [{ x: 1, y: 63, z: 0, name: 'cobblestone' }])
})

test('M10: an unexpected error and a cancel keep placedScaffolds too', async () => {
  const bot = fakeBot()
  const boom = fakeBody(async () => { place(bot, 3, 63, 0); throw new Error('boom') })
  const r: any = await runMovementPrimitive(boom, bot, action, Date.now(), new AbortController().signal)
  assert.equal(r.code, 'EXECUTION_ERROR')
  assert.equal(r.evidence.placedScaffolds.length, 1)
  const ac = new AbortController()
  const cancel = fakeBody(async () => { place(bot, 4, 63, 0); const e = new Error('stop'); e.name = 'AbortError'; ac.abort(e); throw e })
  const c: any = await runMovementPrimitive(cancel, bot, action, Date.now(), ac.signal)
  assert.equal(c.code, 'ACTION_CANCELLED')
  assert.deepEqual(c.evidence.placedScaffolds, [{ x: 4, y: 63, z: 0, name: 'cobblestone' }])
})

test('M10: the success path is unchanged', async () => {
  const bot = fakeBot()
  const body = fakeBody(async () => { place(bot, 1, 63, 0); bot.entity.position = new Vec3(10, 64, 0) })
  const r: any = await runMovementPrimitive(body, bot, action, Date.now(), new AbortController().signal)
  assert.equal(r.ok, true)
  assert.equal(r.evidence.placedScaffolds.length, 1)
})

test('M10: the blueprint skill mines scaffold reported by a failed approach', async () => {
  const skill: any = createAdvancedSkillPack().find((s: any) => s.id === 'building.place_blueprint_resilient')
  assert.ok(skill, 'skill found')
  const mined: string[] = []
  const body: any = {
    observe: async () => ({ position: { x: 0, y: 64, z: 0 }, inventory: [] }),
    queryBlocks: async (q: any) => [{ name: q.names[0], position: { x: q.center.x, y: q.center.y, z: q.center.z } }],
    executePrimitive: async (a: any) => {
      if (a.type === 'place') return { ok: false, code: 'TARGET_OCCUPIED_X', message: 'no', evidence: {} }
      if (a.type === 'goto_with_scaffold') return { ok: false, code: 'PATH_GOAL_NOT_REACHED', message: 'short', evidence: { placedScaffolds: [{ x: 1, y: 63, z: 0, name: 'cobblestone' }] } }
      if (a.type === 'mine') { mined.push(`${a.position.x},${a.position.y},${a.position.z}`); return { ok: true, code: 'OK', message: '', evidence: {} } }
      throw new Error(`unexpected ${a.type}`)
    }
  }
  const params = skill.params.parse({ placements: [{ item: 'stone', x: 5, y: 70, z: 5 }] })
  const r = await skill.execute({ body }, params)
  assert.equal(r.ok, false)
  assert.deepEqual(mined, ['1,63,0'])
})
