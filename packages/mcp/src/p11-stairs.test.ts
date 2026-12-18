// Gorev 5 P11: merdiven/tunel adiminda gorunmeyen taban (canli: tabandaki su gorulmeden basamaga inildi).
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Body, PrimitiveAction, SkillResult, Vec3 } from './contracts.js'
import { ensureFloor } from './exploration-skills.js'

const result = (ok: boolean, code: string): SkillResult => ({ ok, code, message: code, startedAt: 0, endedAt: 0, evidence: {}, retryable: !ok })

/** Strict perception: queryBlocks returns only blocks listed as visible now (never air). */
function body(visible: () => Array<{ name: string; position: Vec3 }>, place: (target: Vec3) => SkillResult, actions: PrimitiveAction[]): Body {
  return {
    observe: async () => ({ position: { x: 0.5, y: 10, z: 0.9 }, inventory: [{ name: 'cobblestone', count: 8 }] }) as any,
    queryBlocks: async () => visible().map((b) => ({ ...b, distance: 1, visible: true, exposedFaces: [], collision: true }) as any),
    executePrimitive: async (action: PrimitiveAction) => {
      actions.push(action)
      if (action.type === 'place') return place((action as any).position)
      return result(true, 'OK')
    }
  } as unknown as Body
}

const at = { x: 0, y: 10, z: 0 }
const north = { x: 0, y: 0, z: -1 }
const floor = { x: 0, y: 8, z: -1 }

test('ensureFloor: a visible solid floor is stepped on without moving or placing', async () => {
  const actions: PrimitiveAction[] = []
  const r = await ensureFloor(body(() => [{ name: 'stone', position: floor }], () => result(false, 'X'), actions), at, north, floor)
  assert.deepEqual(r, { ok: true, peeked: false })
  assert.equal(actions.length, 0)
})

test('ensureFloor: unseen floor -> lean to the front edge and look again; water seen there gets a filler', async () => {
  const actions: PrimitiveAction[] = []
  let leaned = false
  const b = body(() => leaned ? [{ name: 'water', position: floor }] : [], () => result(true, 'OK'), actions)
  const orig = b.executePrimitive.bind(b)
  ;(b as any).executePrimitive = async (a: PrimitiveAction) => { if (a.type === 'goto') leaned = true; return orig(a) }
  const r = await ensureFloor(b, at, north, floor)
  assert.equal(r.ok, true)
  assert.equal(r.peeked, true)
  const lean = actions.find((a) => a.type === 'goto') as any
  assert.ok(lean && Math.abs(lean.position.z - 0.2) < 1e-9 && lean.position.x === 0.5, 'front edge of the current cell')
  assert.deepEqual((actions.find((a) => a.type === 'place') as any)?.position, floor)
})

test('ensureFloor: floor that stays unseen and cannot get a block is NOT a floor (the live 1-deep aquifer)', async () => {
  const actions: PrimitiveAction[] = []
  const r = await ensureFloor(body(() => [], () => result(false, 'TARGET_NOT_VISIBLE'), actions), at, north, floor)
  assert.equal(r.ok, false)
})

test('ensureFloor: unseen but occupied (hidden solid block) is a floor', async () => {
  const r = await ensureFloor(body(() => [], () => result(false, 'TARGET_OCCUPIED'), []), at, north, floor)
  assert.equal(r.ok, true)
})

test('ensureFloor: MCAI_DESCEND_BLIND_STEP=1 keeps the old blind step', async () => {
  process.env.MCAI_DESCEND_BLIND_STEP = '1'
  try {
    const actions: PrimitiveAction[] = []
    const r = await ensureFloor(body(() => [], () => result(false, 'TARGET_NOT_VISIBLE'), actions), at, north, floor)
    assert.deepEqual(r, { ok: true, peeked: false })
    assert.equal(actions.length, 0)
  } finally { delete process.env.MCAI_DESCEND_BLIND_STEP }
})

test('cancelCurrentAction stops a running dig (P10 handover); MCAI_CANCEL_KEEP_DIG=1 keeps the old behaviour', async () => {
  const { MineflayerBody } = await import('./mineflayer-body.js')
  const make = () => {
    const body = new MineflayerBody({ host: '127.0.0.1', username: 'cancel-dig-test', auth: 'offline', version: '26.3' }) as any
    const calls: string[] = []
    body.bot = {
      targetDigBlock: { position: { x: 1, y: 2, z: 3 } },
      stopDigging: () => { calls.push('stopDigging') },
      pathfinder: { stop: () => calls.push('pathfinder.stop'), setGoal: () => undefined },
      deactivateItem: () => undefined, moveVehicle: () => undefined, clearControlStates: () => calls.push('clear')
    }
    return { body, calls }
  }
  const a = make()
  await a.body.cancelCurrentAction('test')
  assert.ok(a.calls.includes('stopDigging'))
  process.env.MCAI_CANCEL_KEEP_DIG = '1'
  try {
    const b = make()
    await b.body.cancelCurrentAction('test')
    assert.equal(b.calls.includes('stopDigging'), false)
  } finally { delete process.env.MCAI_CANCEL_KEEP_DIG }
  // No dig running: stopDigging is not called.
  const c = make(); c.body.bot.targetDigBlock = null
  await c.body.cancelCurrentAction('test')
  assert.equal(c.calls.includes('stopDigging'), false)
})
