import test from 'node:test'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'
import { DEFAULT_FRIENDS, disabledSkillIds, parseProtectedCenters, resolveAuthSettings, resolveMinecraftVersion, resolveServerProfile } from './server-profile.js'
import { installConsoleMasking, maskSecrets } from './secrets.js'
import { KickRetryBudget, ReconnectPolicy, classifyKick, kickText } from './kick-policy.js'
import {
  AttackLimiter, ChatLimiter, PacketPacer, SprintWindow, attackCooldownMs, cellsOnSegment, isCellVisible,
  lookSpeedForTick, sanitizeChat, stepLook, type Clock
} from './human-limits.js'
import { ProtectionGuard, classifyBlock, classifyInteraction, countsForDensity } from './block-protection.js'
import { SelfDefenseTracker } from './self-defense.js'
import { AgentMemory, foldSearchText } from './memory.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import { installStrictGuards } from './strict-guards.js'
import { classifyActionError } from './mcp-guards.js'
import type { Body, PrimitiveAction, SkillResult } from './contracts.js'

const nodeRequire = createRequire(import.meta.url)

class FakeClock implements Clock {
  t = 1_000_000
  private timers: Array<{ at: number; fn: () => void }> = []
  now(): number { return this.t }
  schedule(fn: () => void, ms: number): unknown { this.timers.push({ at: this.t + ms, fn }); return undefined }
  advance(ms: number): void {
    const end = this.t + ms
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at)
      const next = this.timers[0]
      if (!next || next.at > end) break
      this.timers.shift()
      this.t = Math.max(this.t, next.at)
      next.fn()
    }
    this.t = end
  }
}

// ------------------------------------------------------------ profile ----

test('server profile: public host defaults to strict, explicit local stays loose, env cannot loosen strict', () => {
  const strict = resolveServerProfile({ MINECRAFT_HOST: 'play.example.net' })
  assert.equal(strict.name, 'public_strict')
  assert.equal(strict.strict, true)
  assert.equal(strict.protection, true)
  assert.equal(strict.allowParkour, false)
  assert.equal(strict.allowOneByOneTowers, false)
  assert.equal(strict.allowHawkeye, false)
  assert.equal(strict.limits.maxCps, 3)
  assert.ok(strict.limits.maxBlockReach <= 4.0)
  assert.ok(strict.limits.maxInteractReach <= 4.5)
  assert.ok(strict.limits.chatMinIntervalMs >= 1500)
  assert.ok(strict.limits.clickDelayMinMs >= 80 && strict.limits.clickDelayMaxMs <= 150)
  assert.ok(strict.limits.maxLookDegPerTick <= 45)
  // Typos never loosen a public server.
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'lokal', MINECRAFT_HOST: 'play.example.net' }).name, 'public_strict')
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'local', MINECRAFT_HOST: '127.0.0.1' }).strict, false)
  assert.equal(resolveServerProfile({}).name, 'local')
  // Environment may tighten but not loosen.
  const tightened = resolveServerProfile({ SERVER_PROFILE: 'public_strict', STRICT_MAX_CPS: '10', STRICT_CHAT_MIN_INTERVAL_MS: '100' })
  assert.equal(tightened.limits.maxCps, 3)
  assert.equal(tightened.limits.chatMinIntervalMs, 1500)
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'public_strict', STRICT_MAX_CPS: '2' }).limits.maxCps, 2)
  assert.deepEqual(strict.friends, DEFAULT_FRIENDS.map((name) => name.toLowerCase()))
  assert.deepEqual(strict.friends, [], 'no built-in friends')
  assert.deepEqual(resolveServerProfile({ FRIENDS: 'A, b ,A' }).friends, ['a', 'b'])
  assert.ok(disabledSkillIds(strict).includes('navigation.pillar_up'))
  assert.ok(disabledSkillIds(strict).includes('navigation.parkour_to'))
  assert.ok(disabledSkillIds(strict).includes('navigation.elytra_fly_to'))
  assert.deepEqual(disabledSkillIds(resolveServerProfile({ SERVER_PROFILE: 'local' })), [])
})

test('version and auth configuration come from the environment with safe defaults', () => {
  assert.equal(resolveMinecraftVersion({}), '26.3')
  assert.equal(resolveMinecraftVersion({ MINECRAFT_VERSION: '26.1' }), '26.1')
  assert.equal(resolveMinecraftVersion({ MINECRAFT_VERSION: 'auto' }), undefined)
  assert.deepEqual(resolveAuthSettings({}), { auth: 'offline', profilesFolder: undefined, interactive: false })
  assert.deepEqual(resolveAuthSettings({ MINECRAFT_AUTH: 'Microsoft', MINECRAFT_PROFILES_FOLDER: 'C:/x/ms-profil' }), { auth: 'microsoft', profilesFolder: 'C:/x/ms-profil', interactive: false })
  assert.equal(resolveAuthSettings({ MINECRAFT_AUTH: 'microsoft', MINECRAFT_AUTH_INTERACTIVE: '1' }).interactive, true)
  assert.deepEqual(parseProtectedCenters('10,64,-20,32;bad;1,2,3,0;5,6,7,8,minecraft:the_nether'), [
    { center: { x: 10, y: 64, z: -20 }, radius: 32 },
    { center: { x: 5, y: 6, z: 7 }, radius: 8, dimension: 'the_nether' }
  ])
})

// ------------------------------------------------------------ secrets ----

test('maskSecrets hides JWTs, tokens, passwords and login commands', () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlX3ZhbHVlX2hlcmU'
  const masked = maskSecrets(`auth failed for ${jwt} while refreshing`)
  assert.ok(!masked.includes('eyJzdWIi'))
  assert.match(masked, /ey\*\*\*/)
  assert.ok(!maskSecrets('{"accessToken":"abcdef123456","name":"x"}').includes('abcdef123456'))
  assert.ok(!maskSecrets('refresh_token=M.C512_BAY.2.U.abcdefghijklmnop').includes('abcdefghijklmnop'))
  assert.ok(!maskSecrets('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'))
  assert.equal(maskSecrets('/login hunter2'), '/login ***')
  assert.equal(maskSecrets('/register hunter2 hunter2'), '/register *** ***')
  assert.equal(maskSecrets('Kicked: You logged in from another location'), 'Kicked: You logged in from another location')
  const lines: string[] = []
  const fake = { log: (...a: unknown[]) => lines.push(a.join(' ')), error: (...a: unknown[]) => lines.push(a.join(' ')), warn: () => {}, info: () => {}, debug: () => {} } as unknown as Console
  installConsoleMasking(fake)
  fake.error(`token ${jwt}`, new Error(`boom ${jwt}`))
  assert.ok(!lines.join('\n').includes('eyJzdWIi'))
})

// ------------------------------------------------------------- kicks -----

test('kick classification: duplicate login, bans, anti-cheat and version stop; others back off', () => {
  const dup = [
    'You logged in from another location',
    '{"translate":"multiplayer.disconnect.duplicate_login"}',
    { text: '', extra: [{ text: 'Başka bir yerden giriş yapıldı', color: 'red' }] },
    'Hesabınıza başka bir cihazdan giriş yapıldı.',
    'Başka yerden giriş',
    'You are already connected to this proxy!',
    'Bu hesap zaten oyunda.'
  ]
  for (const reason of dup) {
    const result = classifyKick(reason)
    assert.equal(result.category, 'duplicate_login', JSON.stringify(reason))
    assert.equal(result.reconnect, false)
    assert.equal(result.stopState, 'stopped_duplicate_login')
  }
  for (const reason of ['You are banned from this server!', 'Sunucudan yasaklandınız. Sebep: hile', '{"translate":"multiplayer.disconnect.banned.reason","with":["x"]}', 'Banlandınız']) {
    assert.equal(classifyKick(reason).category, 'banned', String(reason))
  }
  for (const reason of ['[Grim] Unfair advantage', 'Kicked by Vulcan: Speed', 'Flying is not enabled on this server', 'Too many packets', 'disconnect.spam']) {
    assert.equal(classifyKick(reason).category, 'anticheat', reason)
    assert.equal(classifyKick(reason).reconnect, false)
  }
  const publicSrv = { color: 'gray', extra: [{ color: '#FFD23F', text: 'Minecraft 26.3' }, { text: ' ve üstüyle girilebilir. Oyununu güncelleyip tekrar bağlan.' }], text: "PublicSrv'ye yalnızca " }
  assert.equal(kickText(publicSrv), "PublicSrv'ye yalnızca Minecraft 26.3 ve üstüyle girilebilir. Oyununu güncelleyip tekrar bağlan.")
  assert.equal(classifyKick(publicSrv).category, 'version')
  assert.equal(classifyKick('Kicked by an operator.').stopState, 'stopped_kicked')
  for (const reason of ['Server closed', 'Sunucu yeniden başlatılıyor', 'socketClosed', 'Timed out', 'Proxy lost connection to server', 'ECONNRESET']) {
    const result = classifyKick(reason)
    assert.equal(result.category, 'transient', reason)
    assert.equal(result.reconnect, true)
  }
  assert.equal(kickText('§cBanned §lnow'), 'Banned now')
})

test('reconnect backoff: 30s, 60s, 120s ... and at most 5 attempts per hour', () => {
  const policy = new ReconnectPolicy()
  let t = 0
  const delays: number[] = []
  for (let i = 0; i < 5; i++) {
    const delay = policy.nextDelay(t)
    delays.push(delay)
    t += delay
    policy.recordAttempt(t)
  }
  assert.deepEqual(delays.slice(0, 3), [30_000, 60_000, 120_000])
  const firstAttemptAt = delays[0]!
  // Sixth attempt has to wait until the first one leaves the hour window.
  const sixth = policy.nextDelay(t)
  assert.ok(t + sixth >= firstAttemptAt + 3_600_000, `sixth attempt at ${t + sixth} must be after ${firstAttemptAt + 3_600_000}`)
  assert.equal(policy.attemptsInWindow(t), 5)
  // A long stable connection resets the ladder.
  policy.recordConnectionEnded(0, 20 * 60_000)
  const later = 10 * 3_600_000
  assert.equal(policy.nextDelay(later), 30_000)
})

// -------------------------------------------------------------- chat -----

test('chat sanitising strips § codes and control characters and caps the length', () => {
  assert.equal(sanitizeChat('§cMerhaba §lDünya\u0007', 200), 'Merhaba Dünya')
  assert.equal(sanitizeChat('a§', 200), 'a')
  assert.equal(sanitizeChat('x'.repeat(300), 200).length, 200)
  assert.equal(sanitizeChat('§a§b', 200), '')
  assert.equal(sanitizeChat('satır1\nsatır2', 200), 'satır1 satır2')
})

test('chat limiter keeps >= 1.5 s between messages, drops duplicates and paces commands', () => {
  const clock = new FakeClock()
  const sent: Array<{ text: string; at: number }> = []
  const limiter = new ChatLimiter({ minIntervalMs: 1500, maxLength: 200, duplicateWindowMs: 10_000, commandMinIntervalMs: 3000, commandsPerMinute: 6 }, clock)
  const send = (text: string) => sent.push({ text, at: clock.now() })
  assert.equal(limiter.submit('selam', send).code, 'SENT')
  assert.equal(limiter.submit('nasılsın', send).code, 'QUEUED')
  assert.equal(limiter.submit('selam', send).code, 'CHAT_DUPLICATE')
  assert.equal(limiter.submit('§§', send).code, 'CHAT_EMPTY')
  limiter.submit('/msg OwnerMc geldim', send)
  limiter.submit('/msg OwnerMc tamam', send)
  clock.advance(20_000)
  assert.deepEqual(sent.map((entry) => entry.text), ['selam', 'nasılsın', '/msg OwnerMc geldim', '/msg OwnerMc tamam'])
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i]!.at - sent[i - 1]!.at >= 1500, `gap ${i}`)
  assert.ok(sent[3]!.at - sent[2]!.at >= 3000, 'commands need >= 3 s between them')
  // Queue is bounded.
  for (let i = 0; i < 10; i++) limiter.submit(`m${i}`, send)
  assert.equal(limiter.submit('fazla', send).code, 'CHAT_QUEUE_FULL')
})

// ------------------------------------------------------------- attack ----

test('attack limiter respects 1.9 cooldown and a 3 CPS ceiling', () => {
  assert.equal(attackCooldownMs('diamond_sword'), 625)
  assert.equal(attackCooldownMs('stone_axe'), 1250)
  assert.equal(attackCooldownMs(null), 250)
  const clock = new FakeClock()
  const limiter = new AttackLimiter(3, clock)
  assert.equal(limiter.intervalFor(null), 334)
  assert.equal(limiter.tryAttack('iron_sword'), true)
  clock.advance(500)
  assert.equal(limiter.tryAttack('iron_sword'), false)
  clock.advance(125)
  assert.equal(limiter.tryAttack('iron_sword'), true)
  // Bare hand: 4 attacks/s by cooldown, but CPS caps at 3.
  clock.advance(300)
  assert.equal(limiter.tryAttack(null), false)
  clock.advance(34)
  assert.equal(limiter.tryAttack(null), true)
})

// --------------------------------------------------------------- look ----

test('look steps never exceed the per-tick ceiling and land exactly on the target', () => {
  let state = { yaw: 0, pitch: 0 }
  const target = { yaw: Math.PI * 0.95, pitch: -0.6 }
  let rng = 0.1
  const rand = () => { rng = (rng * 9301 + 49297) % 233280 / 233280; return rng }
  let steps = 0
  for (; steps < 100; steps++) {
    const next = stepLook(state, target, 40, 1.2, rand)
    const dYaw = Math.atan2(Math.sin(next.yaw - state.yaw), Math.cos(next.yaw - state.yaw))
    const moved = Math.hypot(dYaw, next.pitch - state.pitch) * 180 / Math.PI
    assert.ok(moved <= 40 + 1e-9, `step ${steps} moved ${moved}°`)
    state = next
    if (next.done) break
  }
  assert.ok(steps >= 4, 'a ~170° turn must take several ticks')
  assert.ok(Math.abs(Math.atan2(Math.sin(state.yaw - target.yaw), Math.cos(state.yaw - target.yaw))) < 1e-9)
  assert.equal(state.pitch, target.pitch)
  for (const r of [0, 0.5, 1]) {
    const degPerTick = lookSpeedForTick(40, () => r) * 0.05 * 180 / Math.PI
    assert.ok(degPerTick <= 40 + 1e-9 && degPerTick >= 28, `speed ${degPerTick}`)
  }
})

// --------------------------------------------------------- visibility ----

test('raytrace visibility: a wall hides the block behind it, open faces are visible', () => {
  const walls = new Set(['2,64,0', '2,65,0'])
  const blocking = (c: { x: number; y: number; z: number }) => walls.has(`${c.x},${c.y},${c.z}`) || `${c.x},${c.y},${c.z}` === '3,64,0'
  const eye = { x: 0.5, y: 65.62, z: 0.5 }
  assert.equal(isCellVisible(eye, { x: 3, y: 64, z: 0 }, blocking), false)
  assert.equal(isCellVisible(eye, { x: 2, y: 64, z: 0 }, blocking), true)
  assert.equal(isCellVisible(eye, { x: 2, y: 64, z: 3 }, (c) => c.x === 2 && c.z === 3 && c.y === 64), true)
  const cells = cellsOnSegment({ x: 0.5, y: 0.5, z: 0.5 }, { x: 3.5, y: 0.5, z: 0.5 })
  assert.deepEqual(cells.map((c) => c.x), [0, 1, 2, 3])
})

// ------------------------------------------------------- classification --

test('block classification separates natural, player-made and container blocks for the whole registry', () => {
  const minecraftData = nodeRequire('minecraft-data') as any
  const versions = (minecraftData.supportedVersions?.pc ?? []) as string[]
  const version = [...versions].reverse().find((candidate) => { try { return Boolean(minecraftData(candidate)?.blocksArray?.length) } catch { return false } })
  assert.ok(version, 'minecraft-data must provide at least one pc version')
  const blocks = minecraftData(version).blocksArray as Array<{ name: string }>
  const counts = { natural: 0, man_made: 0, container: 0, unbreakable: 0, air: 0 }
  for (const block of blocks) counts[classifyBlock(block.name)]++
  assert.ok(counts.natural > 100 && counts.man_made > 300 && counts.container >= 25, JSON.stringify(counts))
  for (const name of ['oak_log', 'birch_leaves', 'stone', 'deepslate', 'granite', 'dirt', 'grass_block', 'sand', 'gravel', 'iron_ore', 'deepslate_diamond_ore', 'ancient_debris', 'snow', 'snow_block', 'short_grass', 'netherrack', 'crimson_stem']) {
    assert.equal(classifyBlock(name), 'natural', name)
  }
  for (const name of ['oak_planks', 'cobblestone', 'stone_bricks', 'glass', 'glass_pane', 'oak_door', 'red_bed', 'torch', 'wall_torch', 'oak_sign', 'rail', 'white_wool', 'oak_stairs', 'smooth_stone', 'polished_andesite', 'crafting_table', 'farmland', 'wheat', 'redstone_wire', 'repeater', 'oak_wood', 'obsidian', 'stripped_oak_log']) {
    assert.equal(classifyBlock(name), 'man_made', name)
  }
  for (const name of ['chest', 'trapped_chest', 'ender_chest', 'barrel', 'shulker_box', 'red_shulker_box', 'furnace', 'blast_furnace', 'smoker', 'hopper', 'dropper', 'dispenser', 'brewing_stand']) {
    assert.equal(classifyBlock(name), 'container', name)
  }
  assert.equal(classifyBlock('bedrock'), 'unbreakable')
  assert.equal(classifyInteraction('oak_door'), 'passable')
  assert.equal(classifyInteraction('iron_door'), 'stateful')
  assert.equal(classifyInteraction('crafting_table'), 'workstation')
  assert.equal(classifyInteraction('lever'), 'stateful')
  assert.equal(classifyInteraction('chest'), 'container')
  assert.equal(countsForDensity('oak_planks'), true)
  assert.equal(countsForDensity('stone'), false)
})

// ---------------------------------------------------------- protection ----

const guardFor = (manMade: Array<{ x: number; y: number; z: number }> = [], extra: Partial<ConstructorParameters<typeof ProtectionGuard>[0]> = {}) => {
  const guard = new ProtectionGuard({ enabled: true, friends: ['alice', 'ownermc', 'bob'], densityRadius: 8, densityThreshold: 20, ...extra })
  guard.setScanner((_dimension, center, radius) => manMade.filter((p) => Math.hypot(p.x - center.x, p.y - center.y, p.z - center.z) <= radius))
  return guard
}

test('protection: natural blocks are free, player-made blocks only when the bot placed them', () => {
  const guard = guardFor()
  const at = { x: 10, y: 64, z: 10 }
  assert.equal(guard.canBreak('overworld', at, 'stone').allowed, true)
  assert.equal(guard.canBreak('overworld', at, 'oak_log').allowed, true)
  const planks = guard.canBreak('overworld', at, 'oak_planks')
  assert.equal(planks.allowed, false)
  assert.equal(planks.code, 'PROTECTED_BLOCK')
  guard.recordPlaced('minecraft:overworld', at, 'oak_planks')
  assert.equal(guard.canBreak('overworld', at, 'oak_planks').allowed, true)
  // Someone replaced the bot's block with glass: no longer the bot's.
  assert.equal(guard.canBreak('overworld', at, 'glass').allowed, false)
  // Wall torch / torch are the same family.
  guard.recordPlaced('overworld', { x: 1, y: 64, z: 1 }, 'torch')
  assert.equal(guard.canBreak('overworld', { x: 1, y: 64, z: 1 }, 'wall_torch').allowed, true)
  guard.recordBroken('overworld', at)
  assert.equal(guard.canBreak('overworld', at, 'oak_planks').allowed, false)
  assert.equal(guard.canBreak('overworld', at, 'bedrock').allowed, false)
})

test('protection: containers open only when owned or granted by a friend; non-friends cannot grant', () => {
  const guard = guardFor()
  const chest = { x: 5, y: 70, z: -3 }
  const denied = guard.canOpen('overworld', chest, 'chest')
  assert.equal(denied.allowed, false)
  assert.equal(denied.code, 'PROTECTED_CONTAINER')
  assert.equal(guard.canBreak('overworld', chest, 'chest').code, 'PROTECTED_CONTAINER')
  assert.throws(() => guard.grant({ kind: 'container', x: 5, y: 70, z: -3, radius: 0, grantedBy: 'RandomGriefer' }), /PERMISSION_DENIED/)
  const permission = guard.grant({ kind: 'container', x: 5, y: 70, z: -3, radius: 0, grantedBy: 'OwnerMc' })
  assert.equal(guard.canOpen('overworld', chest, 'chest').allowed, true)
  // The other half of a double chest.
  assert.equal(guard.canOpen('overworld', { x: 6, y: 70, z: -3 }, 'chest').allowed, true)
  // A different chest elsewhere stays protected; doors and workstations are fine.
  assert.equal(guard.canOpen('overworld', { x: 50, y: 70, z: -3 }, 'barrel').allowed, false)
  assert.equal(guard.canOpen('overworld', { x: 50, y: 70, z: -3 }, 'oak_door').allowed, true)
  assert.equal(guard.canOpen('overworld', { x: 50, y: 70, z: -3 }, 'crafting_table').allowed, true)
  assert.equal(guard.canOpen('overworld', { x: 50, y: 70, z: -3 }, 'lever').code, 'PROTECTED_BLOCK')
  assert.equal(guard.canOpen('the_nether', chest, 'chest').allowed, false, 'permission is per dimension')
  assert.equal(guard.revoke(permission.id), true)
  assert.equal(guard.canOpen('overworld', chest, 'chest').allowed, false)
  // Expired permissions are ignored.
  let now = 1_000
  const timed = new ProtectionGuard({ enabled: true, friends: ['ownermc'], densityRadius: 8, densityThreshold: 20 }, undefined, () => now)
  timed.grant({ kind: 'container', x: 0, y: 0, z: 0, radius: 0, grantedBy: 'ownermc', expiresAt: 5_000 })
  assert.equal(timed.canOpen('overworld', { x: 0, y: 0, z: 0 }, 'chest').allowed, true)
  now = 10_000
  assert.equal(timed.canOpen('overworld', { x: 0, y: 0, z: 0 }, 'chest').allowed, false)
})

test('protection: built-up areas and protected centres allow walking only; area grants lift it', () => {
  const base: Array<{ x: number; y: number; z: number }> = []
  for (let i = 0; i < 30; i++) base.push({ x: 100 + (i % 6), y: 64 + Math.floor(i / 6), z: 100 })
  const guard = guardFor(base)
  const inside = { x: 103, y: 63, z: 102 }
  const dig = guard.canBreak('overworld', inside, 'dirt')
  assert.equal(dig.allowed, false)
  assert.equal(dig.code, 'PROTECTED_AREA')
  assert.equal(guard.canPlace('overworld', { x: 103, y: 64, z: 103 }).code, 'PROTECTED_AREA')
  assert.equal(guard.canBreak('overworld', { x: 300, y: 63, z: 300 }, 'dirt').allowed, true)
  // The bot's own blocks do not count toward density.
  const own = guardFor(base)
  for (const p of base) own.recordPlaced('overworld', p, 'cobblestone')
  assert.equal(own.canBreak('overworld', inside, 'dirt').allowed, true)
  // Area permission from a friend.
  guard.grant({ kind: 'area', x: 103, y: 64, z: 101, radius: 10, grantedBy: 'Bob' })
  assert.equal(guard.canBreak('overworld', inside, 'dirt').allowed, true)
  assert.equal(guard.canBreak('overworld', { x: 101, y: 64, z: 100 }, 'oak_planks').allowed, true)
  const centred = guardFor([], { protectedCenters: [{ center: { x: 0, y: 64, z: 0 }, radius: 16 }] })
  assert.equal(centred.canBreak('overworld', { x: 3, y: 60, z: 3 }, 'stone').code, 'PROTECTED_AREA')
  assert.equal(centred.canBreak('overworld', { x: 40, y: 60, z: 3 }, 'stone').allowed, true)
  const disabled = new ProtectionGuard({ enabled: false, friends: [], densityRadius: 8, densityThreshold: 20 })
  assert.equal(disabled.canBreak('overworld', inside, 'oak_planks').allowed, true)
})

test('protection: friends, villagers, pets and penned animals are never attacked', () => {
  const pen: Array<{ x: number; y: number; z: number }> = []
  for (let i = 0; i < 24; i++) pen.push({ x: i % 8, y: 64, z: Math.floor(i / 8) })
  const guard = guardFor(pen)
  assert.equal(guard.canAttackEntity('overworld', { name: 'Alice', kind: 'player' }).code, 'PROTECTED_ENTITY')
  assert.equal(guard.canAttackEntity('overworld', { name: 'stranger', kind: 'player' }).allowed, true)
  assert.equal(guard.canAttackEntity('overworld', { name: 'villager', kind: 'animal' }).allowed, false)
  assert.equal(guard.canAttackEntity('overworld', { name: 'wolf', kind: 'animal' }).allowed, false)
  assert.equal(guard.canAttackEntity('overworld', { name: 'cow', kind: 'animal', position: { x: 3, y: 64, z: 1 } }).code, 'PROTECTED_ENTITY')
  assert.equal(guard.canAttackEntity('overworld', { name: 'cow', kind: 'animal', position: { x: 300, y: 64, z: 1 } }).allowed, true)
  assert.equal(guard.canAttackEntity('overworld', { name: 'cow', kind: 'animal', position: { x: 300, y: 64, z: 1 }, named: true }).allowed, false)
  assert.equal(guard.canAttackEntity('overworld', { name: 'zombie', kind: 'mob', position: { x: 3, y: 64, z: 1 } }).allowed, true)
})

// -------------------------------------------------------- self-defense ---

test('self-defense: flee first, fight only after escape failed, never friends, permit expires', () => {
  let now = 0
  const tracker = new SelfDefenseTracker({ windowMs: 10_000, friends: ['ownermc'], fightPermitMs: 8_000 }, () => now)
  assert.equal(tracker.decide(2).action, 'none')
  tracker.recordHit({ username: 'OwnerMc' })
  assert.equal(tracker.decide(2).action, 'none', 'friendly hits are not answered')
  tracker.recordHit({ username: 'Griefer' })
  const first = tracker.decide(2)
  assert.equal(first.action, 'flee')
  assert.equal(tracker.allows('Griefer'), false, 'no fight permit before a failed escape')
  tracker.recordFleeResult('Griefer', false, true)
  assert.equal(tracker.decide(2).action, 'fight')
  assert.equal(tracker.decide(8).action, 'none', 'attacker far away: nothing to do')
  tracker.grantFight('Griefer')
  assert.equal(tracker.allows('griefer'), true)
  tracker.grantFight('OwnerMc')
  assert.equal(tracker.allows('OwnerMc'), false)
  now = 9_000
  assert.equal(tracker.allows('Griefer'), false, 'permit expired')
  now = 30_000
  assert.equal(tracker.decide(2).action, 'none', 'hit is too old')
})

// ---------------------------------------------------------- click pace ---

test('packet pacer spaces window clicks 90-150 ms and keeps later actions in order', () => {
  const clock = new FakeClock()
  const sent: Array<{ name: string; at: number }> = []
  const pacer = new PacketPacer(90, 150, clock, () => 0.5)
  const write = (name: string) => pacer.write(name, () => sent.push({ name, at: clock.now() }))
  write('window_click')
  write('window_click')
  write('held_item_slot')
  write('position')
  write('window_click')
  clock.advance(1_000)
  assert.deepEqual(sent.map((entry) => entry.name), ['window_click', 'position', 'window_click', 'held_item_slot', 'window_click'])
  const clicks = sent.filter((entry) => entry.name === 'window_click')
  for (let i = 1; i < clicks.length; i++) assert.ok(clicks[i]!.at - clicks[i - 1]!.at >= 90, 'click spacing')
  assert.equal(sent.find((entry) => entry.name === 'position')!.at, 1_000_000, 'movement is never delayed')
})

test('packet pacer keeps the 26.3 attack and punch behind delayed clicks (equip -> attack -> swing)', () => {
  const clock = new FakeClock()
  const sent: string[] = []
  const pacer = new PacketPacer(90, 150, clock, () => 0.5)
  const write = (name: string) => pacer.write(name, () => sent.push(name))
  write('window_click')
  write('window_click')
  write('held_item_slot')
  write('attack')
  write('punch')
  clock.advance(1_000)
  assert.deepEqual(sent, ['window_click', 'window_click', 'held_item_slot', 'attack', 'punch'])
})

// -------------------------------------------------------------- memory ---

test('locations: Turkish-aware FTS search, update by name, markdown export, permissions persist', () => {
  const path = `${tmpdir()}/mc-agent-locations-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  try {
    const memory = new AgentMemory(path)
    memory.markLocation({ name: 'Ana sandık', kind: 'chest', x: 10.4, y: 64, z: -5.6, dimension: 'minecraft:overworld', owner: 'Şeyma', note: 'demir ve kömür' })
    memory.markLocation({ name: 'Buğday tarlası', kind: 'farm', x: 40, y: 63, z: 12 })
    memory.markLocation({ name: 'Nether geçidi', kind: 'portal', x: 0, y: 70, z: 0, dimension: 'overworld' })
    assert.equal(foldSearchText('SANDIK Işık Ğ'), 'sandik isik g')
    for (const query of ['sandik', 'sandık', 'SANDIK', 'sand', 'Ana sandik', 'seyma', 'komur']) {
      const found = memory.findLocations(query)
      assert.equal(found[0]?.name, 'Ana sandık', query)
    }
    assert.equal(memory.findLocations('bugday')[0]?.name, 'Buğday tarlası')
    assert.equal(memory.findLocations('gecit')[0]?.name, 'Nether geçidi')
    assert.equal(memory.findLocations('depo')[0]?.kind, 'chest', 'kind aliases are searchable')
    assert.deepEqual(memory.findLocations('yokboyleyer'), [])
    const moved = memory.markLocation({ name: 'ana SANDIK', kind: 'chest', x: 11, y: 64, z: -6 })
    assert.equal(memory.listLocations('chest').length, 1, 'same name updates the place')
    assert.equal(moved.x, 11)
    assert.equal(memory.findLocations('sandık')[0]?.x, 11)
    const markdown = memory.exportLocationsMarkdown()
    assert.match(markdown, /^# Yerler/)
    assert.match(markdown, /## Sandıklar/)
    assert.match(markdown, /\| ana SANDIK \| overworld \| 11 \| 64 \| -6 \|/)
    assert.match(markdown, /## Portallar/)
    memory.addPermission({ id: 'p1', kind: 'container', dimension: 'overworld', x: 1, y: 2, z: 3, radius: 0, grantedBy: 'OwnerMc', grantedAt: 5 })
    memory.recordOwnedBlock({ dimension: 'overworld', x: 4, y: 5, z: 6, name: 'oak_planks', placedAt: 7 })
    memory.close()
    const reopened = new AgentMemory(path)
    try {
      assert.equal(reopened.findLocations('sandik')[0]?.x, 11)
      const guard = new ProtectionGuard({ enabled: true, friends: ['ownermc'], densityRadius: 8, densityThreshold: 20 }, reopened)
      assert.equal(guard.canOpen('overworld', { x: 1, y: 2, z: 3 }, 'chest').allowed, true)
      assert.equal(guard.canBreak('overworld', { x: 4, y: 5, z: 6 }, 'oak_planks').allowed, true)
      assert.equal(reopened.removePermission('p1'), true)
      assert.equal(reopened.listPermissions().length, 0)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(path, { force: true })
    rmSync(`${path}-shm`, { force: true })
    rmSync(`${path}-wal`, { force: true })
  }
})

// --------------------------------------------------------- policy body ---

class FakeBody implements Body {
  readonly id = 'fake'
  readonly calls: PrimitiveAction[] = []
  entities: Array<{ id: number; name: string; kind: string; position: { x: number; y: number; z: number } }> = []
  connect = async () => {}
  disconnect = async () => {}
  observe = async () => ({ dimension: 'overworld' }) as any
  getEvents = async () => []
  queryBlocks = async () => []
  queryEntities = async () => this.entities as any
  inspectContainer = async () => ({}) as any
  inspectVillager = async () => ({}) as any
  cancelCurrentAction = async () => {}
  async executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
    this.calls.push(action)
    return { ok: true, code: 'OK', message: 'ok', startedAt: 0, endedAt: 0, evidence: {}, retryable: false }
  }
}

test('strict policy body: parkour becomes walking, autopilots are refused, PvP only as granted self-defense', async () => {
  const inner = new FakeBody()
  let permit = false
  const body = new PolicyBody(inner, {
    ...defaultAgentPolicy,
    strict: true,
    friends: ['ownermc'],
    selfDefense: { allows: (name) => permit && name === 'Griefer' }
  })
  const parkour = await body.executePrimitive({ type: 'goto_parkour', position: { x: 1, y: 2, z: 3 }, tolerance: 1 })
  assert.equal(parkour.ok, true)
  assert.equal(inner.calls.at(-1)?.type, 'goto')
  for (const action of [
    { type: 'elytra_fly_to', x: 0, z: 0 },
    { type: 'drive_vehicle_to', position: { x: 0, y: 0, z: 0 } },
    { type: 'ranged_attack', entityId: 9, weapon: 'bow' },
    { type: 'set_control', control: 'sprint', state: true }
  ] as PrimitiveAction[]) {
    const result = await body.executePrimitive(action)
    assert.equal(result.code, 'STRICT_PROFILE_DENIED', action.type)
  }
  inner.entities = [
    { id: 1, name: 'Griefer', kind: 'player', position: { x: 0, y: 0, z: 0 } },
    { id: 2, name: 'OwnerMc', kind: 'player', position: { x: 0, y: 0, z: 0 } }
  ]
  const pvp = await body.executePrimitive({ type: 'attack', entityId: 1 })
  assert.equal(pvp.code, 'POLICY_DENIED')
  assert.match(pvp.message, /PvP is disabled/)
  permit = true
  assert.equal((await body.executePrimitive({ type: 'attack', entityId: 1 })).ok, true)
  assert.equal((await body.executePrimitive({ type: 'attack', entityId: 2 })).code, 'PROTECTED_ENTITY')
  const guard = guardFor()
  const protectedBody = new PolicyBody(inner, { ...defaultAgentPolicy, protection: guard })
  assert.equal((await protectedBody.executePrimitive({ type: 'update_sign', position: { x: 0, y: 0, z: 0 }, text: 'x' })).code, 'PROTECTED_BLOCK')
})

test('guard error prefixes map to stable primitive failure codes', () => {
  assert.deepEqual(classifyActionError(new Error('PROTECTED_CONTAINER: chest at 1,2,3 belongs to someone else')), { code: 'PROTECTED_CONTAINER', message: 'chest at 1,2,3 belongs to someone else', retryable: false })
  assert.equal(classifyActionError(new Error('OUT_OF_REACH: 5 blocks'))?.retryable, true)
  assert.equal(classifyActionError(new Error('PROTECTED_BLOCK: x'))?.code, 'PROTECTED_BLOCK')
})

// ------------------------------------------------- guards on a fake bot ---

function fakeBot(blocks: Record<string, string> = {}) {
  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  const log: string[] = []
  const blockAt = (p: any) => {
    const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
    const name = blocks[key] ?? 'air'
    return { name, position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: name === 'air' ? 'empty' : 'block' }
  }
  const bot: any = {
    __blocks: blocks,
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    physics: { yawSpeed: 3, pitchSpeed: 3 },
    heldItem: null,
    blockAt,
    on: (event: string, fn: any) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]) },
    once: (event: string, fn: any) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]) },
    removeListener: () => {},
    look: async (_y: number, _p: number, force?: boolean) => { log.push(`look force=${String(force)}`) },
    lookAt: async function (this: any, _point: any, force?: boolean) { return bot.look(0, 0, force) },
    dig: async (block: any) => { log.push(`dig ${block.name}`) },
    _genericPlace: async (ref: any) => { log.push(`place ${ref.name}`) },
    activateBlock: async (block: any) => { log.push(`activate ${block.name}`) },
    openBlock: async (block: any) => { log.push(`open ${block.name}`); return {} },
    attack: (entity: any) => { log.push(`attack ${entity.username ?? entity.name}`) },
    chat: (message: string) => { log.push(`chat ${message}`) },
    whisper: () => {},
    setControlState: (control: string, state: boolean) => { log.push(`${control}=${state}`) },
    _client: { write: (name: string) => { log.push(`packet ${name}`) } }
  }
  return { bot, log, emit: (event: string, ...args: unknown[]) => { for (const fn of listeners.get(event) ?? []) fn(...args) } }
}

test('strict guards on the bot: smooth look, protected dig/open, reach, pillar, sprint, chat and friend attacks', async () => {
  const profile = resolveServerProfile({ SERVER_PROFILE: 'public_strict' })
  const { bot, log, emit } = fakeBot({ '2,64,0': 'oak_planks', '2,65,0': 'oak_planks', '1,64,0': 'stone', '1,63,0': 'stone', '1,64,1': 'chest', '0,63,0': 'stone', '9,64,0': 'stone', '3,64,0': 'dirt' })
  const protection = guardFor()
  const sprint = new SprintWindow()
  const handle = installStrictGuards(bot, profile, {
    protection,
    sprint,
    selfDefenseAllows: () => false,
    canSeeEntity: () => true
  })
  await bot.lookAt(new Vec3(5, 64, 5), true)
  assert.ok(log.includes('look force=false'), 'forced looks become smooth')
  emit('physicsTick')
  assert.ok(bot.physics.yawSpeed * 0.05 * 180 / Math.PI <= profile.limits.maxLookDegPerTick + 1e-9)

  await bot.dig(bot.blockAt(new Vec3(1, 64, 0)))
  assert.ok(log.includes('dig stone'))
  await assert.rejects(() => bot.dig(bot.blockAt(new Vec3(2, 64, 0))), /PROTECTED_BLOCK/)
  await assert.rejects(() => bot.dig(bot.blockAt(new Vec3(9, 64, 0))), /OUT_OF_REACH/)
  // dirt at 3,64,0 is behind a two-high oak_planks wall at x=2 (eye at 0.5,65.62,0.5): hidden.
  await assert.rejects(() => bot.dig(bot.blockAt(new Vec3(3, 64, 0))), /TARGET_NOT_VISIBLE/)
  await assert.rejects(() => bot.openBlock(bot.blockAt(new Vec3(1, 64, 1))), /PROTECTED_CONTAINER/)
  assert.ok(!log.includes('open chest'))
  protection.recordPlaced('overworld', { x: 1, y: 64, z: 1 }, 'chest')
  await bot.openBlock(bot.blockAt(new Vec3(1, 64, 1)))
  assert.ok(log.includes('open chest'))

  // Pillar: jump-placing under the own feet.
  bot.entity.onGround = false
  bot.entity.position = new Vec3(0.5, 64.6, 0.5)
  await assert.rejects(() => bot._genericPlace(bot.blockAt(new Vec3(0, 63, 0)), new Vec3(0, 1, 0)), /STRICT_NO_PILLAR/)
  bot.entity.onGround = true
  bot.entity.position = new Vec3(0.5, 64, 0.5)

  bot.setControlState('sprint', true)
  assert.equal(log.at(-1), 'sprint=false')
  sprint.open(5_000)
  bot.setControlState('sprint', true)
  assert.equal(log.at(-1), 'sprint=true')

  bot.chat('§cselam')
  assert.ok(log.includes('chat selam'))
  bot.chat('ikinci')
  assert.equal(handle.lastChatResult?.code, 'QUEUED')

  assert.throws(() => bot.attack({ type: 'player', username: 'OwnerMc', position: new Vec3(1.5, 64, 0.5) }), /PROTECTED_ENTITY/)
  assert.throws(() => bot.attack({ type: 'player', username: 'Stranger', position: new Vec3(1.5, 64, 0.5) }), /PVP_DENIED/)
  // A zombie straight ahead (yaw 0 looks toward -z) in reach is attacked once, then the cooldown applies.
  const zombie = { type: 'hostile', name: 'zombie', position: new Vec3(0.5, 64, -1.5), width: 0.6, height: 1.95 }
  bot.attack(zombie)
  bot.attack(zombie)
  assert.equal(log.filter((line) => line === 'attack zombie').length, 1)
  assert.match(handle.lastAttackDrop?.reason ?? '', /cooldown|CPS/)

  // Tilling: grass -> farmland by item use becomes the bot's own farmland.
  const blocks = (bot as any).__blocks as Record<string, string>
  blocks['1,63,-1'] = 'grass_block'
  await bot.activateBlock(bot.blockAt(new Vec3(1, 63, -1)), new Vec3(0, 1, 0))
  blocks['1,63,-1'] = 'farmland'
  assert.equal(protection.canOpen('overworld', { x: 1, y: 63, z: -1 }, 'farmland').allowed, false)
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(protection.canOpen('overworld', { x: 1, y: 63, z: -1 }, 'farmland').allowed, true)
  // A friend's lever stays untouched.
  blocks['0,64,-1'] = 'lever'
  await assert.rejects(() => bot.activateBlock(bot.blockAt(new Vec3(0, 64, -1))), /PROTECTED_BLOCK/)
  handle.uninstall()
})

test('Gorev 9: socket closed during a write (kick packet raced, A2 17:22:10Z) is a suspected kick: slow, budgeted retry', () => {
  for (const reason of ['write ECONNABORTED', 'write ECONNRESET', 'write EPIPE']) {
    const result = classifyKick(reason)
    assert.equal(result.category, 'suspected_kick', reason)
    assert.equal(result.reconnect, true)
    assert.ok((result.minDelayMs ?? 0) >= 600_000, 'no fast rejoin after a possible kick')
  }
  // read-side resets and plain socket closes stay transient
  for (const reason of ['ECONNRESET', 'read ECONNRESET', 'socketClosed']) assert.equal(classifyKick(reason).category, 'transient', reason)
  const budget = new KickRetryBudget()
  const first = budget.decide(classifyKick('write ECONNABORTED'), 0)
  assert.equal(first.reconnect, true)
  budget.record('suspected_kick', 0)
  const second = budget.decide(classifyKick('write ECONNABORTED'), 30 * 60_000)
  assert.equal(second.reconnect, false)
  assert.equal(second.stopState, 'stopped_suspected_kick')
  process.env.MCAI_SUSPECTED_KICK = '0'
  try { assert.equal(classifyKick('write ECONNABORTED').category, 'transient') } finally { delete process.env.MCAI_SUSPECTED_KICK }
})
