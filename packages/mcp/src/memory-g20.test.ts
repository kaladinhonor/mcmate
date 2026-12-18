// Gorev 20 A9, A29(1a)(1b)(2b)(2e), A38(3): death written to memory at once, owned-block lookups by key/index (no
// 200k-row scan), per-version skill stats from a summary table, built portal POI type, self-defense reset on death,
// per-bot state reset on the connection 'end' event.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { AgentMemory } from './memory.js'
import { createRuntimeHelpers } from './mcp/runtime-helpers.js'
import { SelfDefenseTracker } from './self-defense.js'
import { nearestOwnedBlock } from './skills/core-helpers.js'
import * as construction from './skill-packs/construction.js'
import { MineflayerBody } from './mineflayer-body.js'
import { attachEvents } from './body/events.js'
import type { WorldEvent } from './contracts.js'

function tempDb(): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mcai-g20-mem-'))
  return { path: join(dir, 'agent.sqlite'), done: () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* windows lock */ } } }
}

function withEnv<T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const old = process.env[name]
  if (value === undefined) delete process.env[name]; else process.env[name] = value
  return fn().finally(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
}

// ------------------------------------------------------------------ A9 --

function runtimeCtx(memory: AgentMemory) {
  const buffer: WorldEvent[] = []
  const eventListeners = new Set<(event: WorldEvent) => void>()
  const lifecycleListeners = new Set<(event: { type: string; deathSequence: number }) => void>()
  const selfDefense = new SelfDefenseTracker({ windowMs: 10_000, friends: [] })
  const ctx: any = {
    memory, selfDefense, metricsEnabled: false, lastEventAt: 0, lastEventIdsAt: new Set<string>(), refreshInFlight: undefined,
    world: { ingestObservation() {}, ingestEvents() {}, drainDirtyPois: () => [] },
    registry: { get: () => ({ params: {} }) },
    body: { async getEvents(after = 0) { return buffer.filter((event) => event.at > after) } },
    rawBody: {
      async observeCompact() { return {} },
      onEvent(listener: (event: WorldEvent) => void) { eventListeners.add(listener); return () => eventListeners.delete(listener) },
      onLifecycle(listener: (event: { type: string; deathSequence: number }) => void) { lifecycleListeners.add(listener); return () => lifecycleListeners.delete(listener) }
    }
  }
  let counter = 0
  const push = (type: string, subject: string, position?: { x: number; y: number; z: number }, payload: Record<string, unknown> = {}) => {
    const event: WorldEvent = { id: `s:${++counter}`, type, at: Date.now() + counter, subject, position, payload, dimension: 'overworld' } as WorldEvent
    buffer.push(event)
    for (const listener of eventListeners) listener(event)
    if (type === 'death' || type === 'respawn') for (const listener of lifecycleListeners) listener({ type, deathSequence: 1 })
    return event
  }
  return { ctx, push, selfDefense }
}

test('A9: canli olum refresh beklenmeden survival.last_death olarak yazilir; refresh cift yazmaz', async () => {
  const db = tempDb()
  const memory = new AgentMemory(db.path)
  try {
    memory.set('survival', 'last_death', { type: 'death', subject: 'self', position: { x: 100, y: 64, z: 100 } })
    const { ctx, push } = runtimeCtx(memory)
    const helpers = createRuntimeHelpers(ctx)
    push('block_update', 'stone->air', { x: 1, y: 64, z: 1 })
    push('death', 'self', { x: -500, y: 12, z: -500 }, { cause: 'lava' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const last = memory.get<any>('survival', 'last_death')
    assert.deepEqual(last?.position, { x: -500, y: 12, z: -500 }, 'onceki oturumun olumu okunmaz')
    await helpers.refresh()
    const deaths = memory.recentEvents(100).filter((event) => event.type === 'death')
    assert.equal(deaths.length, 1, 'refresh ayni olumu ikinci kez yazmaz')
    assert.ok(memory.recentEvents(100).some((event) => event.type === 'block_update'), 'olumden onceki olay kaybolmaz')
  } finally {
    memory.close?.()
    db.done()
  }
})

test('A9: MCAI_DEATH_PERSIST_LEGACY=1 eski davranis (yalniz refresh yazar)', () => withEnv('MCAI_DEATH_PERSIST_LEGACY', '1', async () => {
  const memory = new AgentMemory(':memory:')
  const { ctx, push } = runtimeCtx(memory)
  createRuntimeHelpers(ctx)
  push('death', 'self', { x: -500, y: 12, z: -500 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(memory.get('survival', 'last_death'), undefined)
}))

test('A29(2e): olumde oz savunma (saldirgan listesi, izinler) sifirlanir', async () => {
  const memory = new AgentMemory(':memory:')
  const { ctx, push, selfDefense } = runtimeCtx(memory)
  createRuntimeHelpers(ctx)
  selfDefense.recordHit({ username: 'Griefer' } as any)
  selfDefense.grantFight('Griefer')
  assert.ok(selfDefense.recentAttacker())
  push('death', 'self', { x: 0, y: 64, z: 0 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(selfDefense.recentAttacker(), undefined)
  assert.equal(selfDefense.allows('Griefer'), false)
})

// --------------------------------------------------------------- A29(1a) --

test('A29(1a): sahip olunan blok aramalari 200k satir taramaz (anahtar/indeks)', () => {
  const memory = new AgentMemory(':memory:')
  for (let i = 0; i < 2_000; i++) memory.recordOwnedBlock({ dimension: 'overworld', x: i, y: 64, z: 0, name: i === 1500 ? 'furnace' : 'cobblestone', placedAt: i })
  const original = memory.listOwnedBlocks.bind(memory)
  let scans = 0
  ;(memory as any).listOwnedBlocks = () => { scans++; return original() }
  const state: any = { dimension: 'minecraft:overworld', position: { x: 1490, y: 64, z: 0 } }
  const nearest = nearestOwnedBlock(memory, state, 'furnace')
  assert.equal(nearest?.x, 1500)
  assert.equal(scans, 0, 'nearestOwnedBlock tam tabloyu okumaz')
  const m = memory as any
  assert.equal(typeof m.isOwnedBlock, 'function')
  assert.equal(m.isOwnedBlock('minecraft:overworld', 1500, 64, 0, 'furnace'), true, 'boyut yazimi fark etmez')
  assert.equal(m.isOwnedBlock('overworld', 1500, 64, 0, 'chest'), false, 'ad uyusmali')
  assert.equal(m.isOwnedBlock('the_nether', 1500, 64, 0), false)
  assert.equal(scans, 0)
})

test('A29(1a): ada gore sorgu indeks kullanir (SCAN owned_blocks yok)', () => {
  const db = tempDb()
  const memory = new AgentMemory(db.path)
  try {
    for (let i = 0; i < 3_000; i++) memory.recordOwnedBlock({ dimension: 'overworld', x: i, y: 64, z: 0, name: i % 100 === 0 ? 'furnace' : `cobblestone${i % 7}`, placedAt: i })
    memory.close?.()
    const raw = new DatabaseSync(db.path)
    raw.exec('ANALYZE')
    const plan = raw.prepare('EXPLAIN QUERY PLAN SELECT dimension, x, y, z, name, placed_at FROM owned_blocks WHERE name=? AND dimension IN (?, ?)').all('furnace', 'overworld', 'minecraft:overworld') as any[]
    raw.close()
    const detail = plan.map((row) => String(row.detail)).join(' | ')
    assert.ok(!/SCAN owned_blocks\b(?! USING)/.test(detail), detail)
  } finally {
    db.done()
  }
})

// --------------------------------------------------------------- A29(1b) --

test('A29(1b): surum basina beceri istatistigi ozet tablodan (kosu sayisindan bagimsiz), guncelleme dogru', () => {
  const db = tempDb()
  const memory = new AgentMemory(db.path)
  try {
    const run = (id: string, version: number, okRun: boolean) => memory.recordSkillRun({ id, skillId: 'mine.ore', skillVersion: version, params: {}, result: { ok: okRun, code: okRun ? 'OK' : 'X', message: '', startedAt: 0, endedAt: 0, evidence: {}, retryable: false }, at: Date.now() })
    run('a', 1, true); run('b', 1, false); run('c', 2, true)
    run('b', 2, true) // same id rewritten: v1 fail -> v2 success
    assert.deepEqual(memory.skillStats('mine.ore', 1), { attempts: 1, successes: 1, successRate: 1 })
    assert.deepEqual(memory.skillStats('mine.ore', 2), { attempts: 2, successes: 2, successRate: 1 })
    memory.close?.()
    const raw = new DatabaseSync(db.path)
    const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='skill_version_stats'").all()
    raw.close()
    assert.equal(rows.length, 1, 'surum ozet tablosu var')
  } finally {
    db.done()
  }
})

// --------------------------------------------------------------- A29(2b) --

test('A29(2b): kurulan portal POI turu nether_portal; eski portal kaydi gocte duzelir', () => {
  const poi = (construction as any).builtPortalPoi?.('overworld', { x: 1, y: 64, z: 2 }, 'x', 1000)
  assert.equal(poi?.type, 'nether_portal', 'recover_last_death listPois(nether_portal) ile bulur')
  const db = tempDb()
  try {
    const first = new AgentMemory(db.path)
    first.upsertPoi({ id: 'nether_portal:overworld:1,64,2', type: 'portal', name: 'nether_portal', dimension: 'overworld', position: { x: 1, y: 64, z: 2 }, confidence: 1, discoveredAt: 1, lastConfirmedAt: 1, metadata: {} } as any)
    first.close?.()
    const second = new AgentMemory(db.path)
    assert.equal(second.listPois('nether_portal').length, 1)
    assert.equal(second.listPois('portal').length, 0)
    second.close?.()
  } finally {
    db.done()
  }
})

// --------------------------------------------------------------- A38(3) --

test('A38(3): baglanti end olayinda beden durumu (guard, yogunluk, kapi) sifirlanir', () => {
  const body = new MineflayerBody({ host: '127.0.0.1', port: 1, username: 'g20-test', auth: 'offline', version: '26.3' }) as any
  const bot: any = new EventEmitter()
  bot._client = Object.assign(new EventEmitter(), { write: () => undefined })
  bot.entity = { position: new Vec3(0.5, 64, 0.5) }
  bot.entities = {}
  bot.players = {}
  bot.game = { dimension: 'overworld', minY: -64 }
  bot.inventory = { items: () => [], slots: [] }
  bot.deactivateItem = () => undefined
  bot.moveVehicle = () => undefined
  bot.clearControlStates = () => undefined
  body.bot = bot
  attachEvents(body, bot)
  let uninstalled = 0
  body.strictGuards = { pacer: { clear() {} }, uninstall: () => { uninstalled++ } }
  body.densityIds = new Set([1])
  body.closingDoor = true
  body.doorsToClose.set?.('k', {})
  bot.emit('end', 'socketClosed')
  assert.equal(uninstalled, 1)
  assert.equal(body.strictGuards, undefined)
  assert.equal(body.densityIds, undefined)
  assert.equal(body.closingDoor, false)
  assert.equal(body.doorsToClose.size, 0)
})
