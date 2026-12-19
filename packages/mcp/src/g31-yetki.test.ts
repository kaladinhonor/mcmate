// Görev 31 (A-YETKI): grant_permission in plugin mode follows the supervisor's rule.
//  - C1 / revision 2: only a name in MCMATE_GRANT_LIMITS "granters" (the supervisor's grantAccess holders, written by
//    `mcmate mcp`) may grant; without the list nobody may (fail closed, the refusal says how to fix it).
//  - C2 / revision 1: the grant is bound to that person's newest request on voice, Discord or a chat channel, at most
//    5 minutes old; one request covers one spot (the same spot again passes, another spot needs a new request).
//  - 2a / revision 3: in-game chat, a greeting and "stop" never open the request; the removed switches
//    MCAI_PERMISSION_WINDOW_LEGACY and MCMATE_GAME_GRANT_WINDOW change nothing.
//  - F2-7: one start-up line for offline auth. F2-13: one rule sentence in the tool description and the plugin rules.
// The two modes against one table: tools/test/g31-yetki-contract.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { EventQueue, PLUGIN_RULES, PluginGuard, pluginModeFromEnv } from './plugin-mode.js'
import { createPluginEvents, installPluginMode } from './mcp/plugin-wiring.js'
import { registerMemoryTools } from './mcp/tools-memory.js'
import { ProtectionGuard, grantLimitsFromEnv } from './block-protection.js'
import * as plugin from './plugin-mode.js'
import * as serverProfile from './server-profile.js'
import * as protectionModule from './block-protection.js'

const MIN = 60_000
const FRIENDS = ['Owner', 'Bob', 'Alice']

type Harness = ReturnType<typeof harness>

/** A plugin-mode MCP piece by piece: the guard, the wiring of friend messages and the real grant_permission handler. */
function harness ({ granters, guard: withGuard = true }: { granters?: string[], guard?: boolean } = {}) {
  let now = 10_000_000
  const cfg: Record<string, unknown> = { maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 }
  if (granters) cfg.granters = granters.map((n) => n.toLowerCase())
  const guard = withGuard ? new PluginGuard(cfg as any, () => now) : undefined
  const gameEvents: any[] = []
  const handlers = new Map<string, (input: any) => Promise<any>>()
  const ctx: any = {
    pluginGuard: guard,
    pluginQueue: withGuard ? new EventQueue() : undefined,
    plugin: { enabled: withGuard, friends: FRIENDS, botName: 'Botley' },
    pluginHalt: async () => undefined,
    rawBody: {
      getEvents: async (since: number) => gameEvents.filter((e) => e.at >= since),
      quickStatus: () => ({ dimension: 'overworld' }),
      emitSystemEvent () {}
    },
    protection: new ProtectionGuard({ enabled: true, friends: FRIENDS.map((n) => n.toLowerCase()), densityRadius: 4, densityThreshold: 10 }),
    serverProfile: { friends: FRIENDS.map((n) => n.toLowerCase()), strict: false },
    mirrorMode: false,
    registerTool: (name: string, _def: unknown, handler: (input: any) => Promise<any>) => { handlers.set(name, handler) }
  }
  const defs = new Map<string, any>()
  const register = ctx.registerTool
  ctx.registerTool = (name: string, def: unknown, handler: (input: any) => Promise<any>) => { defs.set(name, def); register(name, def, handler) }
  const savedFriends = process.env.FRIENDS
  process.env.FRIENDS = FRIENDS.join(',')
  registerMemoryTools(ctx)
  const events = createPluginEvents(ctx)
  return {
    ctx,
    guard,
    defs,
    tick: (ms: number) => { now += ms },
    /** A verified voice/Discord/chat message through the hub. */
    channel: (user: string, text: string) => (events.pluginFriendMessage as any)(user, text, 'channel'),
    /** A verified in-game whisper (signed identity), seen by the wiring and in the body's event log. */
    game: (user: string, text: string) => {
      gameEvents.push({ type: 'whisper', subject: user, at: Date.now(), payload: { identityVerified: true, message: text } })
      events.pluginGameEvent({ kind: 'whisper', user, priority: 'next', data: { friend: true, identityVerified: true, message: text } } as any)
    },
    grant: async (grantedBy: string, x = 10, y = 64, z = 10) => {
      const r = await handlers.get('grant_permission')!({ kind: 'area', x, y, z, radius: 4, grantedBy, expiresInMinutes: 30 })
      return (r.structuredContent ?? JSON.parse(r.content[0].text)) as { ok: boolean, code?: string, message?: string }
    },
    /** grant_permission with any input fields (dimension, radius, expiresInMinutes). */
    grantWith: async (input: Record<string, unknown>) => {
      const r = await handlers.get('grant_permission')!({ kind: 'area', x: 10, y: 64, z: 10, radius: 4, expiresInMinutes: 30, ...input })
      return (r.structuredContent ?? JSON.parse(r.content[0].text)) as { ok: boolean, code?: string, message?: string }
    },
    done: () => { if (savedFriends === undefined) delete process.env.FRIENDS; else process.env.FRIENDS = savedFriends }
  }
}

async function withHarness (opts: Parameters<typeof harness>[0], fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = harness(opts)
  try { await fn(h) } finally { h.done() }
}

const allowed = (r: { ok: boolean, code?: string, message?: string }, what: string) => assert.equal(r.ok, true, `${what}: ${r.code} ${r.message}`)
const denied = (r: { ok: boolean, code?: string, message?: string }, what: string) => { assert.equal(r.ok, false, what); assert.equal(r.code, 'PERMISSION_DENIED', what) }

test('G31 yetki plugin: a friend without grantAccess cannot grant; the listed owner can', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    h.channel('Bob', 'sandığımı açabilirsin')
    const bob = await h.grant('Bob')
    denied(bob, 'Bob is a friend, not a granter')
    assert.match(bob.message ?? '', /owner/i)
    h.channel('Owner', 'sandığımı açabilirsin')
    allowed(await h.grant('Owner'), 'the owner asked on a channel')
  })
})

test('G31 yetki plugin: without the granters list nobody may grant; the refusal says how to fix it', async () => {
  await withHarness({}, async (h) => {
    h.channel('Owner', 'sandığımı açabilirsin')
    const r = await h.grant('Owner')
    denied(r, 'no list = closed')
    assert.match(r.message ?? '', /MCMATE_GRANT_LIMITS/)
    assert.match(r.message ?? '', /mcmate mcp/)
  })
  await withHarness({ granters: [] }, async (h) => {
    h.channel('Owner', 'sandığımı açabilirsin')
    const r = await h.grant('Owner')
    denied(r, 'an empty list = closed')
    assert.match(r.message ?? '', /owner\.minecraftName|grantAccess/)
  })
})

test('G31 yetki plugin: a verified in-game whisper never opens grant_permission (MCMATE_GAME_GRANT_WINDOW too)', async () => {
  const saved = process.env.MCMATE_GAME_GRANT_WINDOW
  process.env.MCMATE_GAME_GRANT_WINDOW = '1'
  try {
    await withHarness({ granters: ['Owner'] }, async (h) => {
      h.game('Owner', 'sandığımı açabilirsin')
      denied(await h.grant('Owner'), 'in-game chat (a name is not proof on an offline server)')
    })
  } finally { if (saved === undefined) delete process.env.MCMATE_GAME_GRANT_WINDOW; else process.env.MCMATE_GAME_GRANT_WINDOW = saved }
})

test('G31 yetki plugin: a greeting and "stop" do not open the request; a real request does', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    h.channel('Owner', 'selam Botley')
    denied(await h.grant('Owner'), 'greeting')
    h.channel('Owner', 'dur')
    denied(await h.grant('Owner'), 'stop')
    h.channel('Owner', 'sandığımı açabilirsin')
    allowed(await h.grant('Owner'), 'request')
  })
})

test('G31 yetki plugin: a greeting does not stretch an older request past 5 minutes', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    h.channel('Owner', 'sandığımı açabilirsin')
    h.tick(4 * MIN)
    h.channel('Owner', 'selam')
    h.tick(2 * MIN)
    denied(await h.grant('Owner'), 'the request is 6 minutes old')
  })
})

test('G31 yetki plugin: one request covers one spot; the same spot again passes; a new request opens a new spot', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    h.channel('Owner', 'evimin orada kazabilirsin')
    allowed(await h.grant('Owner', 10, 64, 10), 'first spot')
    const second = await h.grant('Owner', 50, 64, 50)
    denied(second, 'another spot, same request')
    assert.match(second.message ?? '', /one spot|another spot/i)
    allowed(await h.grant('Owner', 10, 64, 10), 'the same spot again (a retry)')
    h.channel('Owner', 'şimdi de ahırın orada kazabilirsin')
    allowed(await h.grant('Owner', 50, 64, 50), 'a new request')
  })
})

test('V-FIX-YETKI 3 plugin: one request, one spot counts the dimension: the same x,y,z in another dimension needs a new request', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    h.channel('Owner', 'evimin orada kazabilirsin')
    allowed(await h.grantWith({ grantedBy: 'Owner', dimension: 'overworld' }), 'first spot')
    allowed(await h.grantWith({ grantedBy: 'Owner', dimension: 'minecraft:overworld' }), 'the same dimension written with its namespace')
    const nether = await h.grantWith({ grantedBy: 'Owner', dimension: 'the_nether' })
    denied(nether, 'the same x,y,z in the nether, same request')
    assert.match(nether.message ?? '', /one spot|another spot/i)
    denied(await h.grantWith({ grantedBy: 'Owner' }), 'no dimension (the current one) is not taken as the written one')
    h.channel('Owner', 'netherdaki üssü de kazabilirsin')
    allowed(await h.grantWith({ grantedBy: 'Owner', dimension: 'the_nether' }), 'a new request')
  })
})

test('V-FIX-YETKI 3 plugin: a grant refused by the limits does not bind the request to its spot (the supervisor binds last too)', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    h.channel('Owner', 'evimin orada kazabilirsin')
    denied(await h.grantWith({ grantedBy: 'Owner', x: 50, z: 50, radius: 99 }), 'radius over the limit')
    allowed(await h.grantWith({ grantedBy: 'Owner', x: 10, z: 10 }), 'the request is still free for a valid spot')
  })
})

test('G31 yetki plugin: MCAI_PERMISSION_WINDOW_LEGACY is ignored (no request = no grant, a non-granter stays out)', async () => {
  const saved = process.env.MCAI_PERMISSION_WINDOW_LEGACY
  process.env.MCAI_PERMISSION_WINDOW_LEGACY = '1'
  try {
    await withHarness({ granters: ['Owner'] }, async (h) => {
      denied(await h.grant('Owner'), 'no request at all')
      h.channel('Bob', 'aç şunu')
      denied(await h.grant('Bob'), 'not a granter')
    })
  } finally { if (saved === undefined) delete process.env.MCAI_PERMISSION_WINDOW_LEGACY; else process.env.MCAI_PERMISSION_WINDOW_LEGACY = saved }
})

test('G31 yetki plugin: the request closes after 5 minutes; grantedBy must be the person who asked', async () => {
  await withHarness({ granters: ['Owner', 'Alice'] }, async (h) => {
    h.channel('Owner', 'sandığımı açabilirsin')
    denied(await h.grant('Alice'), 'Alice did not ask')
    h.tick(5 * MIN + 1)
    denied(await h.grant('Owner'), '5 minutes and 1 ms')
  })
})

test('G31 yetki plugin: the GUI window still opens on any verified friend message, in game too (unchanged)', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    assert.equal(h.guard!.anyFriendAskedWithin(5 * MIN), false)
    h.game('Bob', 'şu sandığı aç')
    assert.equal(h.guard!.anyFriendAskedWithin(5 * MIN), true)
  })
})

test('G31 yetki: without a plugin guard (under the supervisor) the MCP does not decide; the supervisor does', async () => {
  await withHarness({ guard: false }, async (h) => {
    allowed(await h.grant('Owner'), 'supervisor mode: only the MCP limits apply')
  })
})

test('G31 yetki plugin: a verified hub message opens the request through the real hub wiring; a hub greeting does not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g31-yetki-hub-'))
  const keyFile = path.join(dir, 'key')
  fs.writeFileSync(keyFile, 'k'.repeat(32))
  let pending: unknown[] = []
  const server = http.createServer((req, res) => {
    const events = req.url?.startsWith('/events') ? pending : []
    pending = []
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ events, last: 100, epoch: 'E' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const h = harness({ granters: ['Owner'] })
  try {
    Object.assign(h.ctx, {
      plugin: { ...h.ctx.plugin, channels: false, sessionMaxMin: 0, stateIntervalMs: 0, maxNoteBytes: 65_536, queueSize: 200, maxToolCallsPerHour: 0, maxActionsPerHour: 0, hubUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hubKeyFile: keyFile },
      server: { registerPrompt: () => undefined, isConnected: () => false },
      statusBody: () => ({ connected: false }),
      connectionState: 'connected'
    })
    h.ctx.rawBody.username = () => 'Botley'
    h.ctx.rawBody.getConnectionState = () => 'connected'
    installPluginMode(h.ctx)
    Object.assign(h.ctx, createPluginEvents(h.ctx))
    let id = 0
    const hub = async (text: string) => { pending = [{ id: ++id, at: Date.now(), source: 'discord', user: 'Owner', text, verifiedFriend: true }]; assert.equal(await h.ctx.pluginHub.pollOnce(), true) }
    await hub('selam')
    denied(await h.grant('Owner'), 'a greeting from Discord')
    await hub('sandığımı açabilirsin')
    allowed(await h.grant('Owner'), 'a request from Discord')
  } finally {
    h.ctx.pluginHub?.stop?.()
    h.done()
    server.close()
  }
})

test('V-FIX-YETKI 4 plugin: the request time is the message time, not the moment it was read (a 4.5-minute-old message is closed a minute later)', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    const T = 10_000_000
    const { pluginFriendMessage } = createPluginEvents(h.ctx) as any
    pluginFriendMessage('Owner', 'sandığımı açabilirsin', 'channel', T - 4.5 * MIN)
    h.tick(1 * MIN)
    denied(await h.grant('Owner'), 'the message is 5.5 minutes old now')
    pluginFriendMessage('Owner', 'sandığımı açabilirsin', 'channel', T + 10 * MIN)
    allowed(await h.grant('Owner'), 'a message time in the future counts as now')
    h.tick(1 * MIN)
    pluginFriendMessage('Owner', 'evin orada kazabilirsin', 'channel', Number.NaN)
    allowed(await h.grant('Owner', 20, 64, 20), 'a broken time counts as now')
  })
})

test('V-FIX-YETKI 4 plugin: a hub message keeps its own time through the real hub wiring', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g31-yetki-hub-at-'))
  const keyFile = path.join(dir, 'key')
  fs.writeFileSync(keyFile, 'k'.repeat(32))
  let pending: unknown[] = []
  const server = http.createServer((req, res) => {
    const events = req.url?.startsWith('/events') ? pending : []
    pending = []
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ events, last: 100, epoch: 'E' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const h = harness({ granters: ['Owner'] })
  try {
    Object.assign(h.ctx, {
      plugin: { ...h.ctx.plugin, channels: false, sessionMaxMin: 0, stateIntervalMs: 0, maxNoteBytes: 65_536, queueSize: 200, maxToolCallsPerHour: 0, maxActionsPerHour: 0, hubUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hubKeyFile: keyFile },
      server: { registerPrompt: () => undefined, isConnected: () => false },
      statusBody: () => ({ connected: false }),
      connectionState: 'connected'
    })
    h.ctx.rawBody.username = () => 'Botley'
    h.ctx.rawBody.getConnectionState = () => 'connected'
    installPluginMode(h.ctx)
    Object.assign(h.ctx, createPluginEvents(h.ctx))
    const T = Date.now()
    h.tick(T - 10_000_000) // the guard's clock on the real clock (the hub event carries a real time)
    pending = [{ id: 1, at: T - 50_000, source: 'discord', user: 'Owner', text: 'sandığımı açabilirsin', verifiedFriend: true }]
    assert.equal(await h.ctx.pluginHub.pollOnce(), true)
    h.tick(4 * MIN + 11_000)
    denied(await h.grant('Owner'), 'the Discord message was written 5 minutes 1 second ago')
  } finally {
    h.ctx.pluginHub?.stop?.()
    h.done()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('G31 yetki plugin: MCMATE_GRANT_LIMITS "granters" is read into the plugin config; the limits are unchanged by it', () => {
  const env = (v?: string) => ({ MCMATE_PLUGIN_MODE: '1', ...(v === undefined ? {} : { MCMATE_GRANT_LIMITS: v }) })
  assert.deepEqual(pluginModeFromEnv(env('{"granters":["Owner","Co_Owner","bad name!",7]}')).granters, ['owner', 'co_owner'])
  assert.deepEqual(pluginModeFromEnv(env('{"granters":[]}')).granters, [])
  assert.equal('granters' in pluginModeFromEnv(env()), false, 'not set: no key (closed in plugin mode)')
  assert.equal('granters' in pluginModeFromEnv(env('{"maxMinutes":60}')), false)
  assert.equal('granters' in pluginModeFromEnv(env('{broken')), false)
  const defaults = grantLimitsFromEnv({})
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"granters":["Owner"]}' }), defaults, 'granters do not touch the limits')
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"maxMinutes":60,"owners":["Boss"],"granters":["Boss"]}' }), { ...grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"maxMinutes":60,"owners":["Boss"]}' }) })
  assert.equal(typeof (protectionModule as any).grantersFromEnv, 'function')
})

test('G31 yetki: one rule sentence in the tool description and in plugin rule 1; no in-game path, no "the supervisor verifies"', async () => {
  await withHarness({ granters: ['Owner'] }, async (h) => {
    const description = String(h.defs.get('grant_permission')?.description ?? '')
    const rule = String((plugin as any).GRANT_RULE ?? '')
    assert.ok(rule.length > 40, 'GRANT_RULE exported')
    assert.match(rule, /owner/i)
    assert.match(rule, /grantAccess/)
    assert.match(rule, /Discord, voice or a chat channel/)
    assert.match(rule, /in-game chat do(?:es)? not count/i)
    assert.match(rule, /explicit permission sentence/i) // Görev 33 (D01)
    assert.match(rule, /never ask them to confirm/i)
    assert.ok(description.includes(rule), description)
    assert.doesNotMatch(description, /in game only|the supervisor verifies/i)
    const rule1 = PLUGIN_RULES.split('\n').find((l) => l.startsWith('1. '))!
    assert.ok(rule1.includes(rule), rule1)
  })
})

test('G31 yetki offline auth: one warning line for offline auth, nothing for microsoft', () => {
  const warn = (serverProfile as any).offlineIdentityWarning as (auth: string) => string | undefined
  assert.equal(typeof warn, 'function')
  const line = warn('offline')
  assert.match(line ?? '', /^\[mcp\] WARNING: offline auth/)
  assert.match(line ?? '', /grant_permission/)
  assert.doesNotMatch(line ?? '', /\n/)
  assert.equal(warn('microsoft'), undefined)
})
