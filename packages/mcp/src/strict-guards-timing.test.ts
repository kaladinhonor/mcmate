// Gorev 20 A28(1)(2)(3)(5): strict guard timing (pacer idle before place, forceLook 'ignore', sent rotation for the
// attack facing check, melee retry after a dropped attack, activateEntity quiet/visibility).
import test from 'node:test'
import assert from 'node:assert/strict'
import { Vec3 } from 'vec3'
import { PacketPacer, SprintWindow, type Clock } from './human-limits.js'
import { resolveServerProfile } from './server-profile.js'
import { installStrictGuards } from './strict-guards.js'
import { ProtectionGuard } from './block-protection.js'
import { MeleeController } from './melee-controller.js'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

class FakeClock implements Clock {
  t = 0
  timers: Array<{ at: number; fn: () => void }> = []
  now(): number { return this.t }
  schedule(fn: () => void, ms: number): unknown { this.timers.push({ at: this.t + ms, fn }); return undefined }
  run(): void {
    while (this.timers.length) {
      this.timers.sort((a, b) => a.at - b.at)
      const next = this.timers.shift()!
      this.t = Math.max(this.t, next.at)
      next.fn()
    }
  }
}

test('A28(1): PacketPacer.idle() kuyruk bosalinca cozulur, bossa hemen', async () => {
  const clock = new FakeClock()
  const pacer = new PacketPacer(90, 150, clock, () => 0) as any
  assert.equal(typeof pacer.idle, 'function', 'idle() yok')
  await pacer.idle()
  const wire: string[] = []
  pacer.write('window_click', () => wire.push('click1'))
  pacer.write('window_click', () => wire.push('click2'))
  let idle = false
  const waiting = pacer.idle().then(() => { idle = true })
  await Promise.resolve()
  assert.equal(idle, false, 'kuyruk dolu')
  clock.run()
  await waiting
  assert.deepEqual(wire, ['click1', 'click2'])
})

const guardFor = () => {
  const guard = new ProtectionGuard({ enabled: true, friends: ['alice'], densityRadius: 8, densityThreshold: 20 })
  guard.setScanner(() => [])
  return guard
}

function fakeBot(blocks: Record<string, string> = { '1,63,0': 'stone', '0,63,0': 'stone' }) {
  const log: string[] = []
  const blockAt = (p: any) => {
    const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
    const name = blocks[key] ?? 'air'
    return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const bot: any = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    physics: { yawSpeed: 3, pitchSpeed: 3 },
    heldItem: null,
    blockAt,
    on: () => {}, once: () => {}, removeListener: () => {},
    look: async () => { log.push('look') },
    lookAt: async () => { log.push('lookAt') },
    dig: async () => {},
    _genericPlace: async (ref: any, _face: any, options: any) => { log.push(`place ${ref.name} forceLook=${String(options?.forceLook)}`) },
    activateBlock: async () => {},
    openBlock: async () => ({}),
    activateEntity: async (entity: any) => { log.push(`activateEntity ${entity.name}`) },
    attack: (entity: any) => { log.push(`attack ${entity.name}`) },
    chat: () => {}, whisper: () => {}, setControlState: () => {},
    _client: { write: (name: string) => { log.push(`packet ${name}`) } }
  }
  return { bot, log }
}

const strict = () => resolveServerProfile({ SERVER_PROFILE: 'public_strict' })

test('A28(1): _genericPlace kuyruktaki tiklamalar gitmeden yerlestirmez (pacer bosalana dek bekler)', async () => {
  const { bot, log } = fakeBot()
  const handle = installStrictGuards(bot, strict(), { protection: guardFor(), sprint: new SprintWindow(), selfDefenseAllows: () => false, canSeeEntity: () => true })
  bot._client.write('window_click', {})
  bot._client.write('window_click', {}) // queued ~90-150 ms
  assert.equal(handle.pacer.pending(), 1)
  const placing = bot._genericPlace(bot.blockAt(new Vec3(1, 63, 0)), new Vec3(0, 1, 0), { forceLook: 'ignore' })
  await sleep(10)
  assert.ok(!log.some((l) => l.startsWith('place')), `tiklama kuyrukta iken place cagrildi: ${log.join(',')}`)
  await placing
  const iClick = log.lastIndexOf('packet window_click')
  const iPlace = log.findIndex((l) => l.startsWith('place'))
  assert.ok(iClick >= 0 && iClick < iPlace, log.join(','))
})

test("A28(2): forceLook 'ignore' korunur (ikinci bakis yok), digerleri false olur", async () => {
  const { bot, log } = fakeBot()
  installStrictGuards(bot, strict(), { protection: guardFor(), sprint: new SprintWindow(), selfDefenseAllows: () => false, canSeeEntity: () => true })
  await bot._genericPlace(bot.blockAt(new Vec3(1, 63, 0)), new Vec3(0, 1, 0), { forceLook: 'ignore' })
  await bot._genericPlace(bot.blockAt(new Vec3(1, 63, 0)), new Vec3(0, 1, 0), { forceLook: true })
  const places = log.filter((l) => l.startsWith('place'))
  assert.deepEqual(places, ['place stone forceLook=ignore', 'place stone forceLook=false'])
})

test('A28(3): saldiri yon denetimi gonderilen (sunucunun bildigi) bakisi kullanir, bakis hedefini degil', () => {
  const { bot, log } = fakeBot()
  installStrictGuards(bot, strict(), { protection: guardFor(), sprint: new SprintWindow(), selfDefenseAllows: () => false, canSeeEntity: () => true })
  // mob 2 blocks north (-z). mineflayer yaw 0 = facing north. The look TARGET (entity.yaw) already points at the mob,
  // but the last rotation sent to the server points south (yaw PI): the server would see a hit behind the back.
  const mob = { name: 'zombie', type: 'hostile', position: new Vec3(0.5, 64, -1.5), width: 0.6, height: 1.95, metadata: [] }
  bot.entity.yaw = 0
  bot.__mcaiSentRotation = { yaw: Math.PI, pitch: 0 }
  bot._client.__mcaiSentRotationWrapper = bot._client.write
  bot.attack(mob)
  assert.ok(!log.includes('attack zombie'), `donus bitmeden saldiri gitmemeli: ${log.join(',')}`)
  bot.__mcaiSentRotation = { yaw: 0, pitch: 0 }
  bot.attack(mob)
  assert.ok(log.includes('attack zombie'), log.join(','))
})

test('A28(5): activateEntity giris sessizliginde ve gorunmeyen varlikta reddedilir', async () => {
  const { bot, log } = fakeBot()
  let quietUntil = Date.now() + 10_000
  let visible = true
  installStrictGuards(bot, strict(), { protection: guardFor(), sprint: new SprintWindow(), selfDefenseAllows: () => false, canSeeEntity: () => visible, quietUntil: () => quietUntil })
  const villager = { name: 'villager', position: new Vec3(1.5, 64, 0.5), width: 0.6, height: 1.95 }
  await assert.rejects(() => bot.activateEntity(villager), /LOGIN_QUIET/)
  quietUntil = 0
  visible = false
  await assert.rejects(() => bot.activateEntity(villager), /TARGET_NOT_VISIBLE/)
  visible = true
  await bot.activateEntity(villager)
  assert.ok(log.includes('activateEntity villager'))
  const old = process.env.MCAI_ACTIVATE_GUARD_LEGACY
  process.env.MCAI_ACTIVATE_GUARD_LEGACY = '1'
  try {
    visible = false
    await bot.activateEntity(villager)
  } finally {
    if (old === undefined) delete process.env.MCAI_ACTIVATE_GUARD_LEGACY; else process.env.MCAI_ACTIVATE_GUARD_LEGACY = old
  }
})

test('A28(3): MeleeController dusurulen saldiridan sonra tam bekleme suresini beklemeden yeniden dener', async () => {
  const listeners: Array<() => void> = []
  const attacks: number[] = []
  const target = { id: 5, position: new Vec3(0.5, 64, -1.5), height: 1.95 }
  const bot: any = {
    entities: { 5: target },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    pathfinder: { setMovements: () => {}, setGoal: () => {}, stop: () => {}, isMoving: () => false },
    on: (event: string, fn: () => void) => { if (event === 'physicsTick') listeners.push(fn) },
    removeListener: () => {},
    lookAt: async () => {},
    attack: () => {
      attacks.push(Date.now())
      // strict guard drops the first attack (still turning)
      if (attacks.length === 1) bot.__mcaiLastAttackDrop = { at: Date.now(), reason: 'not facing the target yet' }
    }
  }
  const melee = new MeleeController(bot, () => ({}) as any, () => ({}) as any, { attackCooldownMs: 1_000, forceLook: false })
  melee.start(5)
  const tick = async (): Promise<void> => { for (const fn of listeners) fn(); await sleep(5) }
  await tick()
  assert.equal(attacks.length, 1)
  for (let i = 0; i < 40 && attacks.length < 2; i++) await tick() // ~200-400 ms << 1000 ms cooldown
  melee.stop()
  assert.equal(attacks.length, 2, 'dusurulen saldiri bekleme suresini yakmamali')
})
