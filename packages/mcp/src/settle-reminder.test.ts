// Gorev 22 E (koy-sekil A, Grim Simulation 0,0028 -> x0,8): Grim yalniz konum tasiyan tiki tahmin eder; 26.x'te konumsuz
// tik tick_end'de yalniz not edilir (CheckManagerListener CLIENT_TICK_END). Kayma biterken istemci kalan yatay hizi
// (< 0,003, aiStep 9.0E-6 esigi) hareketsiz bir tikte sifirlar ve paket yollamaz; Grim son konum paketindeki hizi
// (ornek 0,0028274) tasimaya devam eder, akinti degisince (koyulan blok) bayat hiz + itme = 0,0028 fark. Yeni: hareketli
// tikten sonraki ilk sessiz tikte konum yine gider (erken "20 tik hatirlatmasi", hareketsiz). Eski:
// MCAI_SETTLE_REMINDER_LEGACY=1. Gercek (yamali) mineflayer physics + prismarine-physics, sahte bot, gercek zamanli tik.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { Vec3 } = require('vec3')
const VERSION = '26.3'
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface Packet { t: number; name: string; x?: number; z?: number }

async function kayma(legacy: boolean): Promise<{ packets: Packet[]; stopTick: number }> {
  const old = process.env.MCAI_SETTLE_REMINDER_LEGACY
  if (legacy) process.env.MCAI_SETTLE_REMINDER_LEGACY = '1'
  else delete process.env.MCAI_SETTLE_REMINDER_LEGACY
  let bot: any
  try {
    const registry = require('prismarine-registry')(VERSION)
    bot = new EventEmitter()
    Object.assign(bot, { registry, version: VERSION, majorVersion: VERSION, supportFeature: registry.supportFeature })
    const packets: Packet[] = []
    let tick = 0
    bot._client = new EventEmitter()
    bot._client.write = (name: string, p: any) => {
      if (name === 'tick_end') { tick++; return }
      packets.push({ t: tick, name, x: p?.x, z: p?.z })
    }
    bot._client.state = 'play'
    bot.game = { minY: -64, height: 384, dimension: 'overworld' }
    require('mineflayer/lib/plugins/blocks.js')(bot, { version: VERSION, hideErrors: true })
    bot._client.emit('login', { worldState: { dimension: 'minecraft:overworld', name: 'minecraft:overworld' }, dimension: 'minecraft:overworld', worldName: 'minecraft:overworld' })
    const Chunk = require('prismarine-chunk')(registry)
    const chunk = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) chunk.setBlockStateId(new Vec3(x, 63, z), registry.blocksByName.stone.defaultState)
    bot.world.setColumn(0, 0, chunk)
    bot.entity = { position: new Vec3(8.5, 64, 8.5), velocity: new Vec3(0, 0, 0), onGround: true, width: 0.6, height: 1.8, effects: {}, yaw: 0, pitch: 0, attributes: {} }
    bot.inventory = { slots: [] }
    bot.isAlive = true
    require('mineflayer/lib/plugins/physics.js')(bot, { physicsEnabled: true })
    bot.emit('login')
    // Sunucu isinlamasi -> fizik acilir (yanit bir sonraki tikte).
    bot._client.emit('position', { x: 8.5, y: 64, z: 8.5, yaw: 0, pitch: 0, flags: {}, teleportId: 1 })
    await sleep(300)
    // Kayma: yerde z yonunde kucuk hiz; birkac tikte surtunme + 9.0E-6 esigi sifirlar.
    const startTick = tick
    bot.entity.velocity = new Vec3(0, 0, 0.03)
    await sleep(900)
    bot.emit('end')
    const moves = packets.filter((p) => p.t >= startTick && /position/.test(p.name))
    let stopTick = -1
    for (let i = 1; i < moves.length; i++) if (moves[i]!.z === moves[i - 1]!.z) { stopTick = moves[i]!.t; break }
    return { packets: packets.filter((p) => p.t >= startTick), stopTick }
  } finally {
    bot?.emit?.('end')
    if (old === undefined) delete process.env.MCAI_SETTLE_REMINDER_LEGACY
    else process.env.MCAI_SETTLE_REMINDER_LEGACY = old
  }
}

test('G22 E: kayma durunca ilk sessiz tikte hareketsiz konum paketi gider (Grim bayat hizi sifirlar); eski bayrakla gitmez', async () => {
  const yeni = await kayma(false)
  const yeniKonum = yeni.packets.filter((p) => /position/.test(p.name))
  assert.ok(yeniKonum.length >= 3, `kayma konum paketleri: ${JSON.stringify(yeniKonum)}`)
  // Son hareketli konumdan sonra tam bir tane ayni konumlu paket (hatirlatma), sonra 1 sn dolana kadar yok.
  const son = yeniKonum[yeniKonum.length - 1]!
  const onceki = yeniKonum[yeniKonum.length - 2]!
  assert.equal(son.z, onceki.z, `son paket hareketsiz hatirlatma olmali: ${JSON.stringify(yeniKonum.slice(-3))}`)
  assert.equal(son.t, onceki.t + 1, 'hatirlatma, son hareketli tikten hemen sonraki tikte')
  assert.ok(yeniKonum.length < 2 || yeniKonum[yeniKonum.length - 3]?.z !== onceki.z, 'tek hatirlatma, zincir yok')

  const eski = await kayma(true)
  const eskiKonum = eski.packets.filter((p) => /position/.test(p.name))
  const a = eskiKonum[eskiKonum.length - 1]!
  const b = eskiKonum[eskiKonum.length - 2]!
  assert.notEqual(a.z, b.z, `eski davranis: duran tikte paket yok (son paket hareketli): ${JSON.stringify(eskiKonum.slice(-3))}`)
  assert.equal(eskiKonum.length, yeniKonum.length - 1, 'eski yolda tam bir paket eksik')
})
