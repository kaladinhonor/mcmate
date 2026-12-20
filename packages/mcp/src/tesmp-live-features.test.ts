import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { Vec3 } from 'vec3'
import { DEFAULT_FRIENDS, resolveServerProfile } from './server-profile.js'
import { ReconnectPolicy, STRICT_RECONNECT_SCHEDULE_MS, classifyKick } from './kick-policy.js'
import { ForbiddenAccountError, installAccountLock, isForbiddenAccount, parseForbiddenAccounts } from './account-lock.js'
import { chatSafetyDenial, containsCoordinates, isAuthCommand, readableChatText } from './chat-safety.js'
import { EventPusher, type FetchLike } from './event-push.js'
import { GameEventNotifier, lowDurability } from './game-events.js'
import { resolveStatusPort, startStatusServer, STATUS_KEY_HEADER } from './status-server.js'
import { armorSafeNow, armorScore, planArmorUpgrades } from './armor-auto.js'
import { evaluateQuickReflex, type QuickReflexState } from './reflexes.js'
import { SelfDefenseTracker } from './self-defense.js'
import { SprintWindow } from './human-limits.js'
import { installStrictGuards } from './strict-guards.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import type { Body, PrimitiveAction, SkillResult } from './contracts.js'

const nodeRequire = createRequire(import.meta.url)

// ----------------------------------------------------------- friends ---

test('friends: empty by default, FRIENDS from the environment, compared case-insensitively', () => {
  assert.deepEqual(DEFAULT_FRIENDS, [])
  assert.deepEqual(resolveServerProfile({ SERVER_PROFILE: 'public_strict' }).friends, [])
  const profile = resolveServerProfile({ SERVER_PROFILE: 'public_strict', FRIENDS: 'Alice,Bob,OwnerMc' })
  const tracker = new SelfDefenseTracker({ windowMs: 10_000, friends: profile.friends })
  for (const name of ['Alice', 'ALICE', 'alice', 'bob', 'OWNERMC']) assert.equal(tracker.isFriend(name), true, name)
  assert.equal(tracker.isFriend('Saldirgan'), false)
  const notifier = new GameEventNotifier({ friends: profile.friends, botName: () => 'Bot', push: () => undefined })
  assert.equal(notifier.isFriend('ALICE'), true)
})

// ------------------------------------------------------- account lock ---

test('account lock: empty by default, configured names are forbidden case-insensitively', () => {
  assert.deepEqual(parseForbiddenAccounts(undefined), [])
  assert.deepEqual(parseForbiddenAccounts(''), [])
  assert.deepEqual(parseForbiddenAccounts('none'), [])
  assert.deepEqual(parseForbiddenAccounts('Other, OWNERMC'), ['other', 'ownermc'])
  assert.equal(isForbiddenAccount('OwNeRmC', parseForbiddenAccounts('OwnerMc')), true)
  assert.equal(isForbiddenAccount('McaiBot', parseForbiddenAccounts('OwnerMc')), false)
})

test('account lock: the real minecraft-protocol Microsoft flow never connects with a forbidden profile', async () => {
  const microsoftAuth = nodeRequire('minecraft-protocol/src/client/microsoftAuth.js') as { authenticate(client: any, options: any): Promise<void> }
  const run = async (profileName: string): Promise<{ connected: boolean; error?: unknown; blocked?: string }> => {
    const client: any = new EventEmitter()
    // A cached token answer; no network, no real Microsoft login.
    client.authflow = { getMinecraftJavaToken: async () => ({ token: 'cached-token', entitlements: {}, profile: { id: '0', name: profileName }, certificates: {} }) }
    let connected = false
    let blocked: string | undefined
    installAccountLock(client, parseForbiddenAccounts('OwnerMc'), (name) => { blocked = name })
    try {
      await microsoftAuth.authenticate(client, { username: 'mcai-bot', profilesFolder: '.runtime/never-used', authTitle: 'x', connect: () => { connected = true } })
      return { connected, blocked }
    } catch (error) {
      return { connected, error, blocked }
    }
  }
  const forbidden = await run('OwnerMc')
  assert.equal(forbidden.connected, false, 'must not open the server connection')
  assert.ok(forbidden.error instanceof ForbiddenAccountError)
  assert.match(String((forbidden.error as Error).message), /^FORBIDDEN_ACCOUNT/)
  assert.equal(forbidden.blocked, 'OwnerMc')
  assert.equal((await run('oWNERmC')).connected, false)
  const allowed = await run('McaiBot')
  assert.equal(allowed.connected, true)
  assert.equal(allowed.error, undefined)
  // The connect failure maps to a stop state, never a reconnect.
  const classification = classifyKick(forbidden.error)
  assert.equal(classification.category, 'forbidden_account')
  assert.equal(classification.reconnect, false)
  assert.equal(classification.stopState, 'stopped_forbidden_account')
})

// --------------------------------------------------------- kick policy ---

test('kicks: captcha/verification, duplicate login, ban and version gates never reconnect', () => {
  const stop = (reason: unknown, category: string) => {
    const result = classifyKick(reason)
    assert.equal(result.category, category, String(JSON.stringify(reason)))
    assert.equal(result.reconnect, false)
  }
  stop({ translate: 'multiplayer.disconnect.duplicate_login' }, 'duplicate_login')
  // 26.x typed NBT text component, as Paper 26.3 sends it.
  stop({ type: 'compound', value: { translate: { type: 'string', value: 'multiplayer.disconnect.duplicate_login' } } }, 'duplicate_login')
  stop({ type: 'string', value: 'Lutfen captcha dogrulamasini tamamlayin' }, 'verification')
  stop('You logged in from another location', 'duplicate_login')
  stop('Hesabınıza başka bir yerden giriş yapıldı', 'duplicate_login')
  stop('Lütfen captcha kodunu girin', 'verification')
  stop('Doğrulama başarısız, tekrar deneyin', 'verification')
  stop('Please verify you are human', 'verification')
  stop('Bot tespit edildi', 'anticheat')
  stop('Sunucudan yasaklandınız', 'banned')
  stop("PublicSrv'ye yalnızca Minecraft 26.3 ve üstüyle girilebilir.", 'version')
  assert.equal(classifyKick('Server closed').reconnect, true)
  assert.equal(classifyKick('test kick').reconnect, true)
})

test('strict reconnect ladder: 10 s, 30 s, 2 min, then stop after 3 consecutive attempts', () => {
  assert.deepEqual(STRICT_RECONNECT_SCHEDULE_MS, [10_000, 30_000, 120_000, 600_000])
  const profile = resolveServerProfile({ SERVER_PROFILE: 'public_strict' })
  assert.deepEqual(profile.limits.reconnectScheduleMs, STRICT_RECONNECT_SCHEDULE_MS)
  assert.equal(profile.limits.reconnectMaxConsecutive, 3)
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'public_strict', MCP_RECONNECT_MAX_CONSECUTIVE: '9' }).limits.reconnectMaxConsecutive, 3, 'env only tightens')
  const policy = new ReconnectPolicy({ schedule: profile.limits.reconnectScheduleMs, maxConsecutiveAttempts: 3, maxAttemptsPerWindow: 5 })
  let t = 0
  const delays: number[] = []
  while (!policy.exhausted()) {
    const delay = policy.nextDelay(t)
    delays.push(delay)
    t += delay
    policy.recordAttempt(t)
  }
  assert.deepEqual(delays, [10_000, 30_000, 120_000])
  assert.ok(delays[0]! >= 10_000)
  // A stable 10 min connection resets the ladder.
  policy.recordConnectionEnded(t, t + 11 * 60_000)
  assert.equal(policy.exhausted(), false)
  assert.equal(policy.nextDelay(t + 11 * 60_000), 10_000)
  // Local profile keeps exponential backoff without a consecutive cap.
  const local = new ReconnectPolicy({ baseDelayMs: 5_000 })
  local.recordAttempt(0); local.recordAttempt(1); local.recordAttempt(2); local.recordAttempt(3)
  assert.equal(local.exhausted(), false)
})

test('login silence: 15 s in public_strict (env only lengthens), off locally', () => {
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'public_strict' }).limits.loginQuietMs, 15_000)
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'public_strict', STRICT_LOGIN_QUIET_MS: '1000' }).limits.loginQuietMs, 15_000)
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'public_strict', STRICT_LOGIN_QUIET_MS: '30000' }).limits.loginQuietMs, 30_000)
  assert.equal(resolveServerProfile({ SERVER_PROFILE: 'local' }).limits.loginQuietMs, 0)
})

// ---------------------------------------------------------- chat rules ---

test('chat safety: coordinates are blocked in public chat and whispers, account commands everywhere', () => {
  for (const text of ['üs 120 64 -340', 'gel buraya: -1200, 70, 455', 'x: 120 z: -40', 'X=120 Y=64 Z=-40', 'koordinat 1200 -400', 'evim 100/64/200']) {
    assert.equal(containsCoordinates(text), true, text)
  }
  for (const text of ['selam', '3 elmas lazım', 'saat 12 de 2 kişi', 'v1.2.3', 'iron x2', 'gg 10 kill']) {
    assert.equal(containsCoordinates(text), false, text)
  }
  assert.equal(readableChatText('/tell Alice üs 1 2 3'), 'üs 1 2 3')
  assert.equal(readableChatText('/r 100 64 200'), '100 64 200')
  // Gorev 20 A18(1): arguments of other commands are scanned too (only a bare command has no text).
  assert.equal(readableChatText('/tpa Alice'), 'Alice')
  assert.equal(readableChatText('/spawn'), undefined)
  assert.equal(chatSafetyDenial('üs 100 64 -20', { strict: true })?.code, 'CHAT_COORDINATES_BLOCKED')
  assert.equal(chatSafetyDenial('/msg OwnerMc 100 64 -20', { strict: true })?.code, 'CHAT_COORDINATES_BLOCKED')
  assert.equal(chatSafetyDenial('üs 100 64 -20', { strict: false }), undefined)
  for (const command of ['/register abc abc', '/login abc', '/l abc', '/REG a a', '/changepassword a b']) {
    assert.equal(isAuthCommand(command), true, command)
    assert.equal(chatSafetyDenial(command, { strict: false })?.code, 'AUTH_COMMAND_DENIED')
  }
  assert.equal(isAuthCommand('/list'), false)
  assert.equal(isAuthCommand('login olmam lazım'), false)
})

test('policy body refuses /register, /login and chat coordinates before the body sees them', async () => {
  const sent: PrimitiveAction[] = []
  const inner = {
    id: 'fake',
    executePrimitive: async (action: PrimitiveAction): Promise<SkillResult> => { sent.push(action); return { ok: true, code: 'OK', message: 'ok', startedAt: 0, endedAt: 0, evidence: {}, retryable: false } },
    observe: async () => ({ dimension: 'overworld' })
  } as unknown as Body
  const strict = new PolicyBody(inner, { ...defaultAgentPolicy, strict: true, allowCommands: true })
  assert.equal((await strict.executePrimitive({ type: 'chat', message: '/register sifre sifre' })).code, 'AUTH_COMMAND_DENIED')
  assert.equal((await strict.executePrimitive({ type: 'chat', message: 'üs 100 64 200' })).code, 'CHAT_COORDINATES_BLOCKED')
  assert.equal((await strict.executePrimitive({ type: 'whisper', username: 'Alice', message: 'x: 10 z: 20' })).code, 'CHAT_COORDINATES_BLOCKED')
  assert.equal((await strict.executePrimitive({ type: 'chat', message: 'selam' })).ok, true)
  const local = new PolicyBody(inner, { ...defaultAgentPolicy, allowCommands: true })
  assert.equal((await local.executePrimitive({ type: 'chat', message: '/login abc' })).code, 'AUTH_COMMAND_DENIED')
  assert.equal((await local.executePrimitive({ type: 'chat', message: 'üs 100 64 200' })).ok, true)
  assert.deepEqual(sent.map((action) => action.type === 'chat' ? action.message : action.type), ['selam', 'üs 100 64 200'])
})

test('strict guards: login silence holds chat, movement, digging and attacks; coordinates never reach the server', async () => {
  const profile = resolveServerProfile({ SERVER_PROFILE: 'public_strict' })
  const log: string[] = []
  const bot: any = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    physics: { yawSpeed: 3, pitchSpeed: 3 },
    blockAt: (p: any) => ({ name: Math.floor(p.y) === 63 ? 'stone' : 'air', position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), boundingBox: Math.floor(p.y) === 63 ? 'block' : 'empty' }),
    on: () => undefined, once: () => undefined, removeListener: () => undefined,
    look: async () => { log.push('look') },
    lookAt: async () => { log.push('look') },
    dig: async (block: any) => { log.push(`dig ${block.name}`) },
    attack: () => { log.push('attack') },
    chat: (message: string) => { log.push(`chat ${message}`) },
    whisper: () => undefined,
    setControlState: (control: string, state: boolean) => { log.push(`${control}=${state}`) },
    _client: { write: () => undefined }
  }
  let quietUntil = Date.now() + 60_000
  const denied: string[] = []
  const handle = installStrictGuards(bot, profile, {
    protection: { canBreak: () => ({ allowed: true }), recordBroken: () => undefined, isFriend: () => false } as any,
    sprint: new SprintWindow(),
    selfDefenseAllows: () => false,
    canSeeEntity: () => true,
    onDenied: (code) => denied.push(code),
    quietUntil: () => quietUntil
  })
  bot.chat('selam')
  assert.equal(handle.lastChatResult?.code, 'LOGIN_QUIET')
  bot.setControlState('forward', true)
  assert.equal(log.at(-1), 'forward=false')
  await bot.look(1, 0)
  assert.ok(!log.includes('look'))
  await assert.rejects(() => bot.dig(bot.blockAt(new Vec3(0, 63, 0))), /LOGIN_QUIET/)
  bot.attack({ type: 'hostile', name: 'zombie', position: new Vec3(0.5, 64, -1.5) })
  assert.equal(handle.lastAttackDrop?.reason, 'login silence')
  quietUntil = 0
  bot.setControlState('forward', true)
  assert.equal(log.at(-1), 'forward=true')
  bot.chat('üs 120 64 -40')
  assert.equal(handle.lastChatResult?.code, 'CHAT_COORDINATES_BLOCKED')
  bot.chat('/register a a')
  assert.equal(handle.lastChatResult?.code, 'AUTH_COMMAND_DENIED')
  bot.chat('selam')
  assert.ok(log.includes('chat selam'))
  assert.ok(!log.some((line) => /120 64|register/.test(line)))
  assert.ok(denied.includes('LOGIN_QUIET') && denied.includes('CHAT_COORDINATES_BLOCKED'))
  handle.uninstall()
})

// --------------------------------------------------------- event push ---

test('event push: off without URL, 30 s per kind+person, failures are swallowed and never block', async () => {
  assert.equal(new EventPusher({}).enabled, false)
  assert.equal(new EventPusher({ url: 'file:///etc/passwd' }).enabled, false)
  const bodies: any[] = []
  let t = 0
  let fail = false
  let resolveSlow: (() => void) | undefined
  const fakeFetch: FetchLike = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    if (fail) throw new Error('ECONNREFUSED')
    if (bodies.length === 4) await new Promise<void>((resolve) => { resolveSlow = resolve })
    return { ok: true, status: 202 }
  }
  const pusher = new EventPusher({ url: 'http://127.0.0.1:47811/event', fetch: fakeFetch, now: () => t })
  const event = { kind: 'stranger_nearby' as const, user: 'Saldirgan', text: 'x', priority: 'now' as const, data: {} }
  assert.equal(pusher.push(event), true)
  assert.equal(pusher.push(event), false, 'same kind + person within 30 s')
  assert.equal(pusher.push({ ...event, user: 'saldirgan' }), false, 'names are case-insensitive')
  assert.equal(pusher.push({ ...event, user: 'Other' }), true)
  t = 30_000
  assert.equal(pusher.push(event), true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(bodies[0].source, 'game')
  assert.equal(bodies[0].kind, 'stranger_nearby')
  // A hanging request does not block the caller.
  const started = Date.now()
  assert.equal(pusher.push({ ...event, kind: 'kick', user: 'Bot' }), true)
  assert.ok(Date.now() - started < 50)
  fail = true
  assert.equal(pusher.push({ ...event, kind: 'death', user: 'Bot' }), true)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(pusher.stats.failed >= 1)
  resolveSlow?.()
})

test('event push: a dead supervisor URL fails silently', async () => {
  const pusher = new EventPusher({ url: 'http://127.0.0.1:9/event', timeoutMs: 300 })
  assert.equal(pusher.push({ kind: 'kick', user: 'Bot', text: 'x', priority: 'now', data: {} }), true)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(pusher.stats.sent, 0)
})

test('notifier: death, attacks, friends only, kicks, whispers, mentions, low health, durability and strangers', () => {
  const pushed: any[] = []
  let t = 100_000
  const notifier = new GameEventNotifier({ language: 'tr', friends: ['alice', 'bob', 'ownermc'], botName: () => 'McaiBot', push: (event) => pushed.push(event), now: () => t })
  notifier.markConnected(t)
  const ev = (type: string, subject?: string, payload: Record<string, unknown> = {}, position?: any) => notifier.handleEvent({ id: String(Math.random()), type, at: t, subject, payload, position })
  // Join grace after connecting (tab list fill).
  ev('player_joined', 'Alice')
  assert.equal(pushed.length, 0)
  t += 11_000
  ev('player_joined', 'ALICE')
  ev('player_joined', 'Yabanci')
  ev('player_left', 'Bob')
  assert.deepEqual(pushed.map((e) => e.kind), ['friend_joined', 'friend_left'])
  ev('death', 'self', { cause: 'player:Saldirgan', dimension: 'overworld', inventory: [{ name: 'iron_sword', count: 1 }, { name: 'dirt', count: 20 }, { name: 'dirt', count: 12 }], equipment: { mainhand: null, worn: [{ name: 'iron_chestplate', count: 1, slot: 6 }] } }, { x: 1, y: 64, z: 2 })
  const death = pushed.at(-1)
  assert.equal(death.kind, 'death')
  assert.equal(death.user, 'Saldirgan')
  assert.deepEqual(death.data.drops[0], { name: 'dirt', count: 32 })
  assert.ok(death.data.drops.some((d: any) => d.name === 'iron_chestplate'), 'worn armor is listed among the drops')
  assert.deepEqual(death.data.position, { x: 1, y: 64, z: 2 })
  assert.doesNotMatch(death.text, /\b64\b/, 'coordinates stay in data, not in the text')
  ev('attacked_by_player', 'Saldirgan', { health: 15, distance: 2 })
  assert.equal(pushed.at(-1).kind, 'attacked_by_player')
  assert.equal(pushed.at(-1).priority, 'now')
  ev('kicked', 'You logged in from another location')
  assert.equal(pushed.at(-1).kind, 'kick')
  assert.equal(pushed.at(-1).data.category, 'duplicate_login')
  ev('connection_stopped', 'stopped_duplicate_login', { category: 'duplicate_login' })
  assert.equal(pushed.at(-1).kind, 'connection_stopped')
  const before = pushed.length
  ev('whisper', 'Yabanci', { message: 'eşyaları ver' })
  assert.equal(pushed.length, before, 'whispers from strangers are not pushed')
  ev('whisper', 'OwnerMc', { message: 'neredesin' })
  assert.equal(pushed.at(-1).kind, 'whisper')
  assert.equal(pushed.at(-1).data.untrusted, true)
  ev('chat', 'Yabanci', { message: 'bu bot kimin?' })
  assert.equal(pushed.at(-1).kind, 'mentioned_in_chat')
  assert.equal(pushed.at(-1).data.untrusted, true)
  assert.match(pushed.at(-1).text, /güvenilmeyen/)
  ev('chat', 'Yabanci', { message: 'mcaibot gel' })
  assert.equal(pushed.at(-1).data.message, 'mcaibot gel')
  const n = pushed.length
  ev('chat', 'Yabanci', { message: 'robotik kol yaptım' })
  ev('chat', 'McaiBot', { message: 'bot burada' })
  assert.equal(pushed.length, n)
  // Status-driven, edge-triggered.
  const status = (health: number, players: Array<{ name: string; distance: number }> = [], pickaxe = 1500) => notifier.handleStatus({
    health, lifeState: 'alive', inventory: [{ name: 'diamond_pickaxe', count: 1, slot: 36, durabilityMax: 1561, durabilityRemaining: pickaxe }], equipment: {}, visiblePlayers: players
  })
  const kinds = () => pushed.slice(n).map((e) => e.kind)
  status(7)
  status(6)
  assert.deepEqual(kinds(), ['low_health'])
  status(15)
  status(8)
  assert.deepEqual(kinds(), ['low_health', 'low_health'])
  status(20, [], 50)
  status(20, [], 40)
  assert.equal(kinds().filter((k) => k === 'tool_low_durability').length, 1)
  status(20, [], 1561)
  status(20, [], 10)
  assert.equal(kinds().filter((k) => k === 'tool_low_durability').length, 2, 're-armed after repair')
  status(20, [{ name: 'Saldirgan', distance: 30 }, { name: 'Alice', distance: 3 }])
  assert.equal(kinds().filter((k) => k === 'stranger_nearby').length, 0, 'beyond 24 blocks and friends do not count')
  status(20, [{ name: 'Saldirgan', distance: 12 }])
  status(20, [{ name: 'Saldirgan', distance: 10 }])
  assert.equal(kinds().filter((k) => k === 'stranger_nearby').length, 1)
  t += 200_000
  status(20, [{ name: 'Saldirgan', distance: 10 }])
  assert.equal(kinds().filter((k) => k === 'stranger_nearby').length, 2)
  assert.equal(lowDurability({ durabilityMax: 59, durabilityRemaining: 5 }), true)
  assert.equal(lowDurability({ durabilityMax: 59, durabilityRemaining: 30 }), false)
})

// --------------------------------------------------------- status port ---

test('status endpoint: loopback GET /status only, STATUS_PORT=0 turns it off', async () => {
  assert.equal(resolveStatusPort(undefined), 47814)
  assert.equal(resolveStatusPort('0'), 0)
  assert.equal(resolveStatusPort('abc'), 47814)
  assert.equal(startStatusServer(0, () => { throw new Error('unused') }), undefined)
  const free = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as any).port; s.close(() => resolve(port)) }) })
  const server = startStatusServer(free, () => ({
    connected: true, username: 'McaiBot', health: 20, food: 18, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', activity: 'idle',
    inventorySummary: [{ name: 'dirt', count: 3 }], nearbyPlayers: [], time: { epochMs: 1, timeOfDay: 1000, dayPhase: 'day' }
  }), () => undefined, { statusKeys: () => ['k'.repeat(40)] })!
  await new Promise((resolve) => server.once('listening', resolve))
  // Görev 31 (C6): the full body needs the event key; without it only the public fields.
  const body = await (await fetch(`http://127.0.0.1:${free}/status`, { headers: { [STATUS_KEY_HEADER]: 'k'.repeat(40) } })).json() as any
  assert.equal(body.connected, true)
  assert.deepEqual(Object.keys(body).slice(0, 10), ['connected', 'username', 'health', 'food', 'position', 'dimension', 'activity', 'inventorySummary', 'nearbyPlayers', 'time'])
  const open = await (await fetch(`http://127.0.0.1:${free}/status`)).json() as any
  assert.deepEqual(Object.keys(open), ['connected', 'activity', 'time', 'limited'])
  assert.equal((await fetch(`http://127.0.0.1:${free}/status`, { method: 'POST' })).status, 404)
  assert.equal((await fetch(`http://127.0.0.1:${free}/other`)).status, 404)
  assert.equal((server.address() as any).address, '127.0.0.1')
  server.close()
})

// --------------------------------------------------------------- armor ---

test('auto armor: best tier per slot, never curse of binding, only out of combat', () => {
  assert.ok(armorScore({ name: 'diamond_chestplate' })! > armorScore({ name: 'iron_chestplate' })!)
  assert.ok(armorScore({ name: 'iron_helmet', enchants: ['protection'] })! > armorScore({ name: 'iron_helmet' })!)
  assert.equal(armorScore({ name: 'netherite_boots', enchants: ['minecraft:binding_curse'] }), undefined)
  const plan = planArmorUpgrades(
    [{ name: 'iron_chestplate' }, { name: 'diamond_chestplate' }, { name: 'leather_helmet' }, { name: 'golden_boots', enchants: ['binding_curse'] }, { name: 'chainmail_leggings' }],
    { head: { name: 'iron_helmet' }, torso: null, legs: null, feet: null }
  )
  assert.deepEqual(plan.map((step) => `${step.item}->${step.destination}`), ['diamond_chestplate->torso', 'chainmail_leggings->legs'])
  assert.deepEqual(planArmorUpgrades([{ name: 'diamond_helmet' }], { head: { name: 'leather_helmet', enchants: ['binding_curse'] } }), [])
  const calm = { lifeState: 'alive', activeAction: null, inWater: false, inLava: false, hostilesWithin: () => 0, msSinceDamage: 10_000, playerThreat: false, loginQuiet: false }
  assert.equal(armorSafeNow(calm), true)
  assert.equal(armorSafeNow({ ...calm, hostilesWithin: (radius) => radius >= 12 ? 1 : 0 }), false)
  assert.equal(armorSafeNow({ ...calm, msSinceDamage: 1_000 }), false)
  assert.equal(armorSafeNow({ ...calm, playerThreat: true }), false)
  assert.equal(armorSafeNow({ ...calm, activeAction: { skillId: 'mine' } }), false)
  assert.equal(armorSafeNow({ ...calm, loginQuiet: true }), false)
})

// ------------------------------------------------------- safe eating ---

test('safe-moment eating: food < 14 and calm -> low-priority eat; threats suppress it; critical food still wins', () => {
  const base: QuickReflexState = { health: 20, food: 13, inWater: false, inLava: false, onFire: false, lifeState: 'alive', safeFoodCount: 4, nearby: { visibleHostiles: [], trackedHostiles: [] } }
  const calm = evaluateQuickReflex(base)
  assert.equal(calm.type, 'eat')
  assert.ok(calm.priority < 70, 'idle eating never preempts')
  assert.equal(evaluateQuickReflex({ ...base, food: 14 }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, food: 17, health: 15 }).type, 'eat')
  assert.equal(evaluateQuickReflex({ ...base, nearby: { visibleHostiles: [], trackedHostiles: [{ name: 'zombie', distance: 12 }] } }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, recentPlayerAttack: true }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, safeFoodCount: 0 }).type, 'none')
  const critical = evaluateQuickReflex({ ...base, food: 3, nearby: { visibleHostiles: [], trackedHostiles: [{ name: 'zombie', distance: 12 }] } })
  assert.equal(critical.type, 'eat')
  assert.equal(critical.priority, 70)
})

test('strict guards survive mineflayer plugin injection (installed after inject_allowed)', async () => {
  const mineflayer = nodeRequire('mineflayer') as typeof import('mineflayer')
  const { installStrictGuardsWhenReady } = await import('./strict-guards.js')
  // A closed local port: no server needed, plugins still inject on setTimeout(0).
  const closed = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as any).port; s.close(() => resolve(port)) }) })
  const bot: any = mineflayer.createBot({ host: '127.0.0.1', port: closed, username: 'GuardProbe', auth: 'offline', version: '26.3', logErrors: false, hideErrors: true } as any)
  bot.on('error', () => undefined)
  const profile = resolveServerProfile({ SERVER_PROFILE: 'public_strict' })
  let handle: any
  installStrictGuardsWhenReady(bot, profile, {
    protection: { canBreak: () => ({ allowed: true }), recordBroken: () => undefined, isFriend: () => false } as any,
    sprint: new SprintWindow(), selfDefenseAllows: () => false, canSeeEntity: () => true
  }, (installed) => { handle = installed })
  const pluginChat = await new Promise<unknown>((resolve) => setTimeout(() => resolve(bot.chat), 50))
  assert.ok(handle, 'guards installed after plugin injection')
  bot.chat('us 100 64 200')
  assert.equal(handle.lastChatResult?.code, 'CHAT_COORDINATES_BLOCKED', 'bot.chat is the guarded one, not the plugin original')
  assert.equal(pluginChat, bot.chat)
  try { bot.end('test') } catch { /* closed */ }
  // minecraft-protocol Client.end() arms a 30 s closeTimer that nobody clears
  // when the socket was already refused; it kept the test process alive 30 s.
  clearTimeout(bot._client?.closeTimer)
  try { bot._client?.socket?.destroy() } catch { /* closed */ }
})

test('notifier: friends already online while connecting (tab list before markConnected) are not "joined"; same after a reconnect', () => {
  const pushed: any[] = []
  let t = 500_000
  const notifier = new GameEventNotifier({ friends: ['alice'], botName: () => 'McaiBot', push: (event) => pushed.push(event), now: () => t })
  const ev = (type: string, subject?: string) => notifier.handleEvent({ id: String(Math.random()), type, at: t, subject, payload: {} })
  ev('player_joined', 'Alice') // initial connect, markConnected not called yet
  notifier.markConnected(t)
  t += 11_000
  ev('player_joined', 'Alice')
  assert.deepEqual(pushed.map((e) => e.kind), ['friend_joined'], 'a real join after the grace is still pushed')
  ev('connection_end', 'socketClosed')
  t += 60_000
  ev('player_joined', 'Alice') // reconnect tab fill before markConnected
  assert.equal(pushed.length, 1)
  notifier.markConnected(t)
  t += 11_000
  ev('player_left', 'Alice')
  assert.deepEqual(pushed.map((e) => e.kind), ['friend_joined', 'friend_left'])
})
