// Gorev 18 A.3-2: olum yeri hafizasi (saf fonksiyonlar + beceri entegrasyonu).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  DEATH_DROP_DESPAWN_MS, DEATH_ZONE_BASE_MS, DEATH_ZONE_MAX_ENTRIES, DEATH_ZONE_MAX_MS,
  DeathZoneStore, deathRecoveryAdvice, nearRecentDeath, partitionNearDeath, recordDeath, type DeathZone
} from './death-zones.js'
import { MockBody } from './core-fixtures.js'
import { createResourceSkills } from './skill-packs/resources.js'
import { createTreeSkillPack } from './tree-skills.js'
import { createHomeBaseSkills } from './skill-packs/home-base.js'
import { PolicyBody } from './policy.js'
import type { PrimitiveAction, SkillResult, Vec3 } from './contracts.js'
import { MineflayerBody } from './mineflayer-body.js'
import { attachEvents } from './body/events.js'

const P = (x: number, y = 64, z = 0): Vec3 => ({ x, y, z })
const MIN = 60_000

test('recordDeath: ilk olum 2 dk, sure dolunca bolge yok', () => {
  const zones = recordDeath([], P(0), 1000, { dimension: 'overworld' })
  assert.equal(zones.length, 1)
  assert.equal(zones[0]!.ttlMs, DEATH_ZONE_BASE_MS)
  assert.ok(nearRecentDeath(zones, P(9), 1000 + DEATH_ZONE_BASE_MS - 1, 'overworld'))
  assert.equal(nearRecentDeath(zones, P(11), 1000, 'overworld'), undefined, '10 blok disi')
  assert.equal(nearRecentDeath(zones, P(0), 1000 + DEATH_ZONE_BASE_MS, 'overworld'), undefined, 'omur doldu')
  assert.equal(nearRecentDeath(zones, P(0), 1000, 'the_nether'), undefined, 'baska boyut')
})

test('recordDeath: 10 blok icinde tekrar olum sureyi ikiye katlar, en cok 16 dk', () => {
  let zones: DeathZone[] = []
  let now = 0
  const ttls: number[] = []
  for (let i = 0; i < 6; i++) {
    zones = recordDeath(zones, P(i), now)
    assert.equal(zones.length, 1, 'ayni bolge tek kayit')
    ttls.push(zones[0]!.ttlMs)
    now += 30_000
  }
  assert.deepEqual(ttls, [2, 4, 8, 16, 16, 16].map((m) => m * MIN))
  assert.equal(zones[0]!.deaths, 6)
  assert.equal(DEATH_ZONE_MAX_MS, 16 * MIN)
  // Suresi dolmus bolgede olum yeniden 2 dk ile baslar.
  const later = recordDeath(recordDeath([], P(0), 0), P(1), DEATH_ZONE_BASE_MS + 1)
  assert.equal(later.length, 1)
  assert.equal(later[0]!.ttlMs, DEATH_ZONE_BASE_MS)
  assert.equal(later[0]!.deaths, 1)
})

test('recordDeath: en cok 16 kayit (en eski atilir), girdi degismez', () => {
  let zones: DeathZone[] = []
  for (let i = 0; i < 20; i++) zones = recordDeath(zones, P(i * 100), i)
  assert.equal(zones.length, DEATH_ZONE_MAX_ENTRIES)
  assert.equal(nearRecentDeath(zones, P(0), 20), undefined, 'en eski atildi')
  assert.ok(nearRecentDeath(zones, P(1900), 20))
  const frozen = Object.freeze([...zones])
  recordDeath(frozen, P(1900), 21)
  assert.equal(frozen.find((z) => z.position.x === 1900)!.deaths, 1)
})

test('recordDeath: olurken yonelinen uzak hedef ayri bolge olur', () => {
  const zones = recordDeath([], P(0), 0, { target: P(30) })
  assert.equal(zones.length, 2)
  assert.deepEqual(zones.map((z) => z.kind).sort(), ['death', 'target'])
  assert.equal(recordDeath([], P(0), 0, { target: P(5) }).length, 1, 'yakin hedef olum bolgesine dahil')
})

test('partitionNearDeath: bolgedeki adaylar atlanir, MCAI_DEATH_ZONES=0 filtreyi kapatir', () => {
  const zones = recordDeath([], P(0), 0)
  const candidates = [{ position: P(2) }, { position: P(40) }, { position: P(-8) }]
  const on = partitionNearDeath(candidates, zones, 10, 'overworld', {})
  assert.deepEqual(on.kept.map((c) => c.position.x), [40])
  assert.deepEqual(on.skipped.map((c) => c.position.x), [2, -8])
  const off = partitionNearDeath(candidates, zones, 10, 'overworld', { MCAI_DEATH_ZONES: '0' })
  assert.equal(off.kept.length, 3)
  assert.equal(off.skipped.length, 0)
})

test('deathRecoveryAdvice: 5 dk despawn ve 3. olumde vazgecme', () => {
  let zones = recordDeath([], P(0), 0)
  const fresh = deathRecoveryAdvice(zones, P(0), 60_000, { deathAt: 0, env: {} })
  assert.equal(fresh.despawnLikely, false)
  assert.equal(fresh.abandon, false)
  assert.equal(fresh.deathsHere, 1)
  const old = deathRecoveryAdvice(zones, P(0), DEATH_DROP_DESPAWN_MS, { deathAt: 0, env: {} })
  assert.equal(old.despawnLikely, true)
  assert.match(old.warnings.join(), /despawn/)
  // deathAt verilmezse bolgenin son olum zamani kullanilir.
  zones = recordDeath(zones, P(1), 10_000)
  const second = deathRecoveryAdvice(zones, P(0), 20_000, { env: {} })
  assert.equal(second.deathAgeMs, 10_000)
  assert.equal(second.deathsHere, 2)
  assert.equal(second.abandon, false)
  assert.match(second.warnings.join(), /Died 2 times/)
  zones = recordDeath(zones, P(2), 30_000)
  assert.equal(deathRecoveryAdvice(zones, P(0), 31_000, { env: {} }).abandon, true)
  assert.equal(deathRecoveryAdvice(zones, P(0), 31_000, { env: { MCAI_DEATH_ZONES: '0' } }).abandon, false)
})

test('DeathZoneStore: hedef notu 60 sn icinde olumle bolge olur', () => {
  let now = 0
  const store = new DeathZoneStore(() => now)
  store.noteTarget(P(50))
  now = 59_000
  store.recordDeath(P(0), 'overworld')
  assert.equal(store.active().length, 2)
  store.noteTarget(P(200))
  now = 59_000 + 61_000
  store.recordDeath(P(0), 'overworld')
  assert.equal(store.active().filter((z) => z.kind === 'target').length, 1, 'bayat hedef eklenmez (yalniz eski hedef bolgesi kalir)')
  assert.equal(store.near(P(200), 'overworld'), undefined)
})

// ---- beceri entegrasyonu ----

class ZoneBody extends MockBody {
  now = 0
  readonly deathZones = new DeathZoneStore(() => this.now)
  blocks: Array<{ name: string; position: Vec3; distance: number }> = []
  mined: Vec3[] = []
  override async queryBlocks(): Promise<any[]> {
    const gone = new Set(this.mined.map((p) => `${p.x},${p.y},${p.z}`))
    return this.blocks.filter((b) => !gone.has(`${b.position.x},${b.position.y},${b.position.z}`)).map((b) => ({ ...b }))
  }
  override async executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
    if (action.type === 'mine') this.mined.push(action.position)
    return super.executePrimitive(action)
  }
}

const collect = createResourceSkills().find((s) => s.id === 'resource.collect_visible_blocks')!
const runCollect = (body: ZoneBody, count: number) => collect.execute({ body } as any, collect.params.parse({ block: 'stone', count, timeBudgetMs: 2000 }))

test('collect_visible_blocks: yakin-olum bolgesindeki tas atlanir, skippedNearDeath raporlanir', async () => {
  const body = new ZoneBody()
  body.blocks = [
    { name: 'stone', position: P(3, 63, 0), distance: 3 },
    { name: 'stone', position: P(20, 63, 0), distance: 20 },
    { name: 'stone', position: P(21, 63, 0), distance: 21 }
  ]
  body.deathZones.recordDeath(P(0), 'overworld')
  const result = await runCollect(body, 2)
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(body.mined.map((p) => p.x), [20, 21])
  assert.equal(result.evidence.skippedNearDeath, 1)
})

test('collect_visible_blocks: hepsi bolgedeyse ONLY_NEAR_RECENT_DEATH; bayrak kapali ya da sure dolunca kazar', async () => {
  const body = new ZoneBody()
  body.blocks = [{ name: 'stone', position: P(3, 63, 0), distance: 3 }]
  body.deathZones.recordDeath(P(0), 'overworld')
  const blocked = await runCollect(body, 1)
  assert.equal(blocked.code, 'ONLY_NEAR_RECENT_DEATH')
  assert.equal(body.mined.length, 0)

  process.env.MCAI_DEATH_ZONES = '0'
  try {
    const off = await runCollect(body, 1)
    assert.equal(off.ok, true)
    assert.equal(off.evidence.skippedNearDeath, undefined)
  } finally { delete process.env.MCAI_DEATH_ZONES }

  const expired = new ZoneBody()
  expired.blocks = [{ name: 'stone', position: P(3, 63, 0), distance: 3 }]
  expired.deathZones.recordDeath(P(0), 'overworld')
  expired.now = DEATH_ZONE_BASE_MS
  assert.equal((await runCollect(expired, 1)).ok, true)
})

test('collect_visible_blocks: PolicyBody sarmalayicisi bolgeleri gecirir', async () => {
  const inner = new ZoneBody()
  inner.blocks = [{ name: 'stone', position: P(3, 63, 0), distance: 3 }]
  inner.deathZones.recordDeath(P(0), 'overworld')
  const wrapped = new PolicyBody(inner)
  assert.equal(wrapped.deathZones, inner.deathZones)
  const result = await collect.execute({ body: wrapped } as any, collect.params.parse({ block: 'stone', count: 1, timeBudgetMs: 2000 }))
  assert.equal(result.code, 'ONLY_NEAR_RECENT_DEATH')
})

test('harvest_connected_tree: otomatik secim olum bolgesindeki agaci atlar, acik koordinat atlamaz', async () => {
  const tree = createTreeSkillPack()[0]!
  const body = new ZoneBody()
  body.blocks = [{ name: 'oak_log', position: P(2, 64, 0), distance: 2 }]
  body.deathZones.recordDeath(P(0), 'overworld')
  const auto = await tree.execute({ body } as any, tree.params.parse({}))
  assert.equal(auto.code, 'ONLY_NEAR_RECENT_DEATH')
  assert.equal(auto.evidence.skippedNearDeath, 1)
  const explicit = await tree.execute({ body } as any, tree.params.parse({ x: 2, y: 64, z: 0, replant: false, maxLogs: 1 }))
  assert.notEqual(explicit.code, 'ONLY_NEAR_RECENT_DEATH')
  assert.ok(body.mined.length >= 1, 'acik hedef kazildi')
})

test('recover_death_drops: filtre yok (olum noktasina gider); 3 olumlu dongude vazgecer', async () => {
  const recover = createHomeBaseSkills().find((s) => s.id === 'survival.recover_death_drops')!
  const body = new ZoneBody()
  body.deathZones.recordDeath(P(5), 'overworld')
  const params = { x: 5, y: 64, z: 0, dimension: 'overworld' }
  const once = await recover.execute({ body } as any, recover.params.parse(params))
  assert.ok(body.actions.some((a) => a.type === 'goto'), 'olum bolgesine yine de gider')
  assert.equal(once.code, 'NO_VISIBLE_DEATH_DROPS')
  assert.equal(once.retryable, true)

  body.deathZones.recordDeath(P(5), 'overworld')
  body.deathZones.recordDeath(P(5), 'overworld')
  body.actions = []
  const loop = await recover.execute({ body } as any, recover.params.parse(params))
  assert.equal(loop.code, 'DEATH_LOOP_ABANDONED')
  assert.equal(body.actions.length, 0)
  const forced = await recover.execute({ body } as any, recover.params.parse({ ...params, acceptRepeatedDeathRisk: true }))
  assert.equal(forced.code, 'NO_VISIBLE_DEATH_DROPS')

  const stale = new ZoneBody()
  stale.deathZones.recordDeath(P(5), 'overworld')
  stale.now = DEATH_DROP_DESPAWN_MS + 1000
  // Bolge 2 dk sonra biter; despawn tavsiyesi bolgenin olum zamanina bagli oldugu icin bolge suresi uzun olmali.
  stale.deathZones.zones[0]!.until = stale.now + 1
  const late = await recover.execute({ body: stale } as any, recover.params.parse(params))
  assert.equal(late.code, 'NO_VISIBLE_DEATH_DROPS')
  assert.equal(late.retryable, false)
  assert.match(late.message, /despawn/)
})

test('MineflayerBody: bot death olayi olum bolgesi kaydeder (events.ts)', () => {
  const body = new MineflayerBody({ host: '127.0.0.1', port: 1, username: 'olum-test', auth: 'offline', version: '26.3' })
  const bot: any = new EventEmitter()
  bot._client = Object.assign(new EventEmitter(), { write: () => undefined })
  bot.entity = { position: { x: 10.5, y: 64, z: -3.5 } }
  bot.game = { dimension: 'overworld' }
  bot.inventory = { items: () => [], slots: [] }
  bot.health = 0
  bot.food = 20
  body.bot = bot
  attachEvents(body, bot)
  try {
    bot.emit('death')
    const zones = body.deathZones.active()
    assert.equal(zones.length, 1)
    assert.equal(zones[0]!.dimension, 'overworld')
    assert.ok(body.deathZones.near({ x: 12, y: 64, z: -3 }, 'overworld'))
  } finally {
    bot.emit('end', 'test')
  }
})
