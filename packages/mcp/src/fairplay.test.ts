// Gorev 18 A.3-4: fair play bosluklari (duvar arkasi dusman yalniz duyulur; tezgah yalniz bilinense).
import test from 'node:test'
import assert from 'node:assert/strict'
import { compassDirection, fairStatusView, pickKnownStation, FAIRPLAY_HEARING_RADIUS } from './fairplay.js'
import { compactQuickStatus } from './status-compact.js'
import { createStatusViews } from './mcp/views.js'
import type { QuickStatus } from './mineflayer-body.js'

const base = (patch: Partial<QuickStatus> = {}): QuickStatus => ({
  sampledAt: 1, sessionInstanceId: 's', stateRevision: 9, dimension: 'overworld',
  position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 },
  health: 20, food: 20, air: 20, onGround: true, onFire: false, inWater: false, eyeInWater: false, inLava: false, inWeb: false,
  biome: 'forest', weather: 'clear', timeOfDay: 6000, blockLight: 0, skyLight: 15,
  dayPhase: 'day', isNight: false, canSleepNow: false, nightPrepRecommended: false, ticksUntilNight: 7000, realSecondsUntilNight: 350, ticksUntilDawn: 17000,
  lifeState: 'alive', justRespawned: false, deathSequence: 0, safeFoodCount: 0, heldItem: null,
  inventorySlotsUsed: 0, inventory: [], equipment: {},
  activeAction: null as any,
  localBlocks: { below: 'stone', feet: 'air', head: 'air' },
  mobility: { verticalClearanceUp: 2, scaffoldItems: [], canPillarUp: false, upwardOptions: [] },
  nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [], visibleItems: [] },
  alerts: [],
  recentEvents: [],
  ...patch
})

const zombieSeen = { id: 1, name: 'zombie', kind: 'mob' as const, distance: 6, position: { x: 6.5, y: 64, z: 0.5 } }
const zombieBehindWall = { id: 2, name: 'zombie', kind: 'mob' as const, distance: 9.4, position: { x: 0.5, y: 64, z: -8.9 } }
const skeletonFar = { id: 3, name: 'skeleton', kind: 'mob' as const, distance: 25, position: { x: -24.5, y: 60, z: 0.5 } }

const status = () => base({
  // Gorev 20 C33: the hidden zombie made a sound lately (steps), so it is heard.
  nearby: { visiblePlayers: [], visibleHostiles: [zombieSeen], trackedHostiles: [zombieSeen, zombieBehindWall, skeletonFar], visibleItems: [], heardEntityIds: [2, 3] }
})

test('compassDirection: 8 yon (+z guney, +x dogu), ayni hucre', () => {
  const o = { x: 0, y: 64, z: 0 }
  assert.equal(compassDirection(o, { x: 0, y: 64, z: 10 }), 'south')
  assert.equal(compassDirection(o, { x: 0, y: 64, z: -10 }), 'north')
  assert.equal(compassDirection(o, { x: 10, y: 64, z: 0 }), 'east')
  assert.equal(compassDirection(o, { x: -10, y: 64, z: 0 }), 'west')
  assert.equal(compassDirection(o, { x: 7, y: 64, z: -7 }), 'north-east')
  assert.equal(compassDirection(o, { x: -7, y: 64, z: 7 }), 'south-west')
  assert.equal(compassDirection(o, { x: 0.2, y: 70, z: 0 }), 'above')
})

test('fairStatusView: gorulen dusman aynen; duvar arkasi 16 blok icinde yalniz yon, disinda yok', () => {
  const input = status()
  const snapshot = JSON.stringify(input)
  const out = fairStatusView(input, {})
  assert.equal(JSON.stringify(input), snapshot, 'ham durum (refleksler) degismez')
  const tracked = out.nearby.trackedHostiles as any[]
  assert.equal(tracked.length, 2)
  assert.deepEqual(tracked[0], zombieSeen)
  assert.equal('id' in tracked[1], false, 'C33: duyulan dusmanin kalici id si sizmaz')
  assert.equal(tracked[1].name, 'zombie')
  assert.equal(tracked[1].heard, 'north')
  assert.equal(tracked[1].distance, 9)
  assert.equal('position' in tracked[1], false, 'konum sizmaz')
  assert.ok(!tracked.some((e) => e.name === 'skeleton'), `${FAIRPLAY_HEARING_RADIUS} blok disi duyulmaz`)
})

test('fairStatusView: MCAI_FAIRPLAY=0 eski davranis (ayni nesne)', () => {
  const input = status()
  const out = fairStatusView(input, { MCAI_FAIRPLAY: '0' })
  assert.deepEqual(out.nearby.trackedHostiles, input.nearby.trackedHostiles, 'tam konum ve id (eski davranis)')
  assert.equal('heardEntityIds' in out.nearby, false, 'yalniz ic alan (C33) atilir')
  const plain = base({ nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [zombieBehindWall], visibleItems: [] } })
  assert.equal(fairStatusView(plain, { MCAI_FAIRPLAY: '0' }), plain, 'ic alan yoksa ayni nesne')
})

test('compact durum: duyulan dusman yonuyle, konum/uzak dusman yok', () => {
  const compact = compactQuickStatus(fairStatusView(status(), {})) as any
  assert.equal(compact.nearby.tracked, '2 (nearest zombie@6)')
  const onlyHeard = compactQuickStatus(fairStatusView(base({
    nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [zombieBehindWall, skeletonFar], visibleItems: [], heardEntityIds: [2] }
  }), {})) as any
  assert.equal(onlyHeard.nearby.tracked, '1 (nearest zombie@9 heard north)')
})

test('MCP gorunumleri (views.ts): verbose ve compact yol fair gorunumu kullanir', () => {
  const ctx: any = { compactStatus: false, memory: { listContainers: () => [] } }
  const verbose = createStatusViews(ctx).statusView(status()) as QuickStatus
  assert.equal(verbose.nearby.trackedHostiles.length, 2)
  assert.equal(verbose.nearby.trackedHostiles.some((e) => e.id === 3), false)
  ctx.compactStatus = true
  const compact = createStatusViews(ctx).statusView(status()) as any
  assert.equal(compact.nearby.tracked, '2 (nearest zombie@6)')
})

test('pickKnownStation: yalniz bilinen aday; bayrak kapaliysa ilk (ham) aday', () => {
  const candidates = [{ id: 'behind-wall', known: false }, { id: 'seen', known: true }]
  assert.equal(pickKnownStation(candidates, (c) => c.known, {})?.id, 'seen')
  assert.equal(pickKnownStation([{ id: 'x', known: false }], (c) => c.known, {}), undefined)
  assert.equal(pickKnownStation(candidates, (c) => c.known, { MCAI_FAIRPLAY: '0' })?.id, 'behind-wall')
})
