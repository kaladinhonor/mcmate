// Gorev 20 A29(2a)(2c)(2d)(2e) + C31: death-drop recovery gates (dimension spelling, void/lava cause,
// far death point, item matching against the death inventory, self-defense reset on death).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHomeBaseSkills } from './skill-packs/home-base.js'
import { createAdvancedSkillPack } from './advanced-skills.js'
import { SelfDefenseTracker } from './self-defense.js'
import type { Vec3 } from './contracts.js'

const drops = createHomeBaseSkills().find((s) => s.id === 'survival.recover_death_drops')!
const last = createAdvancedSkillPack().find((s) => s.id === 'survival.recover_last_death')!

interface FakeOpts { dimension?: string; pos?: Vec3; pickupOnGoto?: { name: string; count: number }; dropItems?: Array<{ id: number; name: string; count: number; position: Vec3 }> }
function fakeBody(opts: FakeOpts = {}) {
  const inv: Array<{ name: string; count: number }> = [{ name: 'stone', count: 5 }]
  const gotos: Vec3[] = []
  let pos = { ...(opts.pos ?? { x: 0, y: 64, z: 0 }) }
  const dropsLeft = [...(opts.dropItems ?? [])]
  const add = (name: string, count: number): void => {
    const slot = inv.find((i) => i.name === name)
    if (slot) slot.count += count
    else inv.push({ name, count })
  }
  const body: any = {
    observe: async () => ({ dimension: opts.dimension ?? 'overworld', position: { ...pos }, inventory: inv.map((i) => ({ ...i })) }),
    queryEntities: async () => dropsLeft.map((d) => ({ id: d.id, name: 'item', kind: 'item', position: d.position, distance: 1, visible: true })),
    executePrimitive: async (a: any) => {
      if (a.type === 'goto') {
        gotos.push(a.position)
        pos = { ...a.position }
        if (opts.pickupOnGoto && gotos.length === 1) add(opts.pickupOnGoto.name, opts.pickupOnGoto.count)
        const index = dropsLeft.findIndex((d) => d.position.x === a.position.x && d.position.z === a.position.z)
        if (index >= 0) { const [d] = dropsLeft.splice(index, 1); add(d!.name, d!.count) }
      }
      return { ok: true, code: 'OK', message: 'ok', startedAt: 0, endedAt: 0, evidence: {}, retryable: false }
    },
    deathZones: undefined
  }
  return { body, gotos }
}
const memoryWith = (death: unknown): any => ({ get: (_ns: string, key: string) => key === 'last_death' ? death : undefined, listPois: () => [] })
const withEnv = async <T>(key: string, value: string | undefined, fn: () => Promise<T>): Promise<T> => {
  const before = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  try { return await fn() } finally { if (before === undefined) delete process.env[key]; else process.env[key] = before }
}

test('A29(2a) recover_death_drops: "overworld" ve "minecraft:overworld" ayni boyut', async () => {
  for (const dimension of ['overworld', 'minecraft:overworld']) {
    const { body } = fakeBody()
    const result = await drops.execute({ body } as any, drops.params.parse({ x: 3, y: 64, z: 3, dimension }))
    assert.notEqual(result.code, 'WRONG_DIMENSION', dimension)
  }
  const { body } = fakeBody()
  const nether = await drops.execute({ body } as any, drops.params.parse({ x: 3, y: 64, z: 3, dimension: 'minecraft:the_nether' }))
  assert.equal(nether.code, 'WRONG_DIMENSION')
})

test('C31 recover_death_drops: yolda alinan ilgisiz esya kurtarma sayilmaz', async () => {
  const { body } = fakeBody({ pickupOnGoto: { name: 'dirt', count: 1 } })
  const result = await drops.execute({ body } as any, drops.params.parse({ x: 3, y: 64, z: 3, dimension: 'overworld' }))
  assert.equal(result.ok, false, `${result.code}: ${result.message}`)
  assert.equal(result.code, 'NO_VISIBLE_DEATH_DROPS')
})

test('C31 recover_death_drops: gorulen dusmus esya toplaninca OK (gerileme yok)', async () => {
  const { body } = fakeBody({ dropItems: [{ id: 41, name: 'diamond', count: 3, position: { x: 4, y: 64, z: 3 } }] })
  const result = await drops.execute({ body } as any, drops.params.parse({ x: 3, y: 64, z: 3, dimension: 'overworld' }))
  assert.equal(result.ok, true, `${result.code}: ${result.message}`)
})

test('C31 recover_last_death: olum envanteriyle eslesmeyen artis NO_VISIBLE_DEATH_DROPS', async () => {
  const death = { type: 'death', at: Date.now(), position: { x: 10, y: 64, z: 0 }, dimension: 'overworld', payload: { dimension: 'overworld', cause: 'unknown', inventory: [{ name: 'diamond', count: 3 }] } }
  const { body } = fakeBody({ pickupOnGoto: { name: 'dirt', count: 1 } })
  const result = await last.execute({ body, memory: memoryWith(death) } as any, last.params.parse({}))
  assert.equal(result.code, 'NO_VISIBLE_DEATH_DROPS', result.message)
  const legacy = await withEnv('MCAI_RECOVER_MATCH_LEGACY', '1', async () => {
    const fake = fakeBody({ pickupOnGoto: { name: 'dirt', count: 1 } })
    return last.execute({ body: fake.body, memory: memoryWith(death) } as any, last.params.parse({}))
  })
  assert.equal(legacy.code, 'OK', 'eski davranis bayragi')
})

test('A29(2c) recover_last_death: void olumunde yurumez, lavda acceptLavaRisk ister', async () => {
  const voidDeath = { type: 'death', at: Date.now(), position: { x: 10, y: -70, z: 0 }, dimension: 'overworld', payload: { dimension: 'overworld', cause: 'void', inventory: [{ name: 'diamond', count: 3 }] } }
  const a = fakeBody()
  const v = await last.execute({ body: a.body, memory: memoryWith(voidDeath) } as any, last.params.parse({}))
  assert.equal(v.code, 'DROPS_DESTROYED')
  assert.equal(a.gotos.length, 0)

  const lavaDeath = { ...voidDeath, position: { x: 10, y: 12, z: 0 }, payload: { ...voidDeath.payload, cause: 'lava' } }
  const b = fakeBody()
  const l = await last.execute({ body: b.body, memory: memoryWith(lavaDeath) } as any, last.params.parse({}))
  assert.equal(l.code, 'LAVA_DEATH_DROPS_LIKELY_BURNED')
  assert.equal(b.gotos.length, 0)
  const c = fakeBody()
  const accepted = await last.execute({ body: c.body, memory: memoryWith(lavaDeath) } as any, last.params.parse({ acceptLavaRisk: true }))
  assert.notEqual(accepted.code, 'LAVA_DEATH_DROPS_LIKELY_BURNED')
  assert.ok(c.gotos.length > 0)

  const legacy = await withEnv('MCAI_DEATH_CAUSE_GATE', '0', async () => {
    const d = fakeBody()
    const r = await last.execute({ body: d.body, memory: memoryWith(voidDeath) } as any, last.params.parse({}))
    return { r, gotos: d.gotos.length }
  })
  assert.notEqual(legacy.r.code, 'DROPS_DESTROYED')
  assert.ok(legacy.gotos > 0)
})

test('A29(2c) recover_death_drops: hafizadaki yakin void olumu yurumeyi engeller', async () => {
  const voidDeath = { type: 'death', at: Date.now(), position: { x: 3, y: -70, z: 3 }, dimension: 'overworld', payload: { dimension: 'overworld', cause: 'void', inventory: [{ name: 'diamond', count: 3 }] } }
  const { body, gotos } = fakeBody()
  const result = await drops.execute({ body, memory: memoryWith(voidDeath) } as any, drops.params.parse({ x: 3, y: -70, z: 3, dimension: 'overworld' }))
  assert.equal(result.code, 'DROPS_DESTROYED')
  assert.equal(gotos.length, 0)
})

test('A29(2d) recover_last_death: 500 blok uzak olumde DEATH_POINT_FAR, goto yok', async () => {
  const death = { type: 'death', at: Date.now(), position: { x: 500, y: 12, z: 0 }, dimension: 'overworld', payload: { dimension: 'overworld', cause: 'unknown', inventory: [{ name: 'diamond', count: 3 }] } }
  const { body, gotos } = fakeBody()
  const result = await last.execute({ body, memory: memoryWith(death) } as any, last.params.parse({}))
  assert.equal(result.code, 'DEATH_POINT_FAR')
  assert.equal(gotos.length, 0)
  const legacy = await withEnv('MCAI_RECOVER_FAR_LEGACY', '1', async () => {
    const f = fakeBody()
    await last.execute({ body: f.body, memory: memoryWith(death) } as any, last.params.parse({}))
    return f.gotos.length
  })
  assert.ok(legacy > 0)
})

test('A29(2e) SelfDefenseTracker.resetOnDeath: olumden sonra eski saldirgan/izin kalmaz', () => {
  let now = 1_000
  const tracker = new SelfDefenseTracker({ windowMs: 10_000, friends: [] }, () => now)
  tracker.recordHit({ username: 'Griefer' })
  tracker.grantFight('Griefer')
  assert.ok(tracker.recentAttacker())
  ;(tracker as any).resetOnDeath()
  assert.equal(tracker.recentAttacker(), undefined)
  assert.equal(tracker.allows('Griefer'), false)
  now += 1
})
