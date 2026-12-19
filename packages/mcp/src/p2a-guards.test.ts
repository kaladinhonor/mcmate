// P2a (Gorev 5): connection state file, real-server lock, patch integrity,
// file log, permission limits, chat identity and public-text filters.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ConnectionStateStore, decideBoot, readConnectionState, resolveStateFile, writeConnectionState } from './connection-state.js'
import { realServerLockDenial, forbiddenUsernameDenial, isLoopbackHost } from './real-server-lock.js'
import { checkPatches, loadPatchList, patchDir, resolvePatchTarget, sha256File } from './patch-integrity.js'
import { FileLog, bestEffort, countSwallowed, eventTag, swallowedCounts } from './mcp-log.js'
import { DEFAULT_PERMISSION_MS, MAX_PERMISSION_RADIUS, ProtectionGuard } from './block-protection.js'
import { markChatEvent } from './memory.js'
import { GameEventNotifier } from './game-events.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import { verifiedSenderName, viewDistanceChunks } from './mineflayer-body.js'

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

// ------------------------------------------------ connection state (A05-2) ---

test('state file: default path, atomic write/read, corrupt file ignored, permanent comes from the stop list', () => {
  // resolve() keeps this platform-neutral: on Linux 'C:/x' is a relative path (CI failed with join()).
  const x = resolve(tmpdir(), 'x'), y = resolve(tmpdir(), 'y')
  assert.equal(resolveStateFile({ AGENT_DB: join(x, 'agent.sqlite') }), join(x, 'agent.sqlite.baglanti.json'))
  assert.equal(resolveStateFile({ MCMATE_STATE_FILE: join(y, 's.json'), AGENT_DB: join(x, 'a.sqlite') }), join(y, 's.json'))
  assert.equal(resolveStateFile({ AGENT_DB: 'rel/agent.sqlite' }), resolve('rel/agent.sqlite.baglanti.json'))
  const dir = tmp('mcai-state-')
  const file = join(dir, 'sub', 'b.json')
  writeConnectionState(file, { state: 'stopped_banned', reason: 'r', at: '2026-01-01T00:00:00.000Z', permanent: false, loginAttempts: [] })
  assert.deepEqual(readdirSync(join(dir, 'sub')), ['b.json'], 'no tmp file left behind')
  const read = readConnectionState(file).value!
  assert.equal(read.permanent, true, 'a hand-edited permanent:false cannot unlock a ban')
  writeFileSync(file, '{broken')
  assert.equal(readConnectionState(file).value, undefined)
  assert.match(readConnectionState(file).problem ?? '', /JSON/)
  assert.deepEqual(readConnectionState(join(dir, 'missing.json')), {})
})

test('state store: contract fields, login attempts kept for one hour, secrets masked', () => {
  const file = join(tmp('mcai-store-'), 'b.json')
  const store = new ConnectionStateStore(file, { state: 'online', reason: '', at: new Date().toISOString(), permanent: false, loginAttempts: [new Date(Date.now() - 2 * 3_600_000).toISOString()] })
  store.recordLogin(Date.now(), 'login attempt')
  store.setState('stopped_duplicate_login', 'duplicate_login: password=hunter2 logged in from another location')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(saved).sort(), ['at', 'loginAttempts', 'permanent', 'reason', 'state'])
  assert.equal(saved.state, 'stopped_duplicate_login')
  assert.equal(saved.permanent, true)
  assert.equal(saved.loginAttempts.length, 1, 'the two-hour-old attempt dropped')
  assert.doesNotMatch(saved.reason, /hunter2/)
})

test('boot decision: permanent stop blocks, budget/gap delay, local profile only warns', () => {
  const now = Date.parse('2026-12-15T12:00:00Z')
  const opts = { enforce: true, schedule: [10_000, 30_000, 120_000], maxPerHour: 4 }
  const stop = { state: 'stopped_duplicate_login', reason: 'x', at: '2026-12-15T11:00:00Z', permanent: true, loginAttempts: [] }
  assert.equal(decideBoot(stop, now, opts).blocked, true)
  assert.equal(decideBoot({ ...stop, state: 'stopped_idle', permanent: false }, now, opts).blocked, false, 'idle is not permanent')
  const warn = decideBoot(stop, now, { ...opts, enforce: false })
  assert.equal(warn.blocked, false)
  assert.equal(warn.warnOnly, true)
  // Two logins 5 s and 60 s ago: second rung (30 s) from the last one.
  const two = decideBoot({ state: 'reconnecting', reason: '', at: '', permanent: false, loginAttempts: [new Date(now - 60_000).toISOString(), new Date(now - 5_000).toISOString()] }, now, opts)
  assert.equal(two.delayMs, 25_000)
  assert.equal(two.state, 'reconnecting')
  // Four in the hour: wait until the oldest leaves the window.
  const four = decideBoot({ state: 'online', reason: '', at: '', permanent: false, loginAttempts: [50, 40, 30, 20].map((m) => new Date(now - m * 60_000).toISOString()) }, now, opts)
  assert.equal(four.delayMs, 10 * 60_000)
  assert.equal(decideBoot(undefined, now, opts).delayMs, 0)
})

// ----------------------------------------------------- real server lock ---

test('real-server lock: loopback exempt, others need MCMATE_REAL_SERVER_PERMIT pointing to an existing file', () => {
  for (const host of ['127.0.0.1', 'localhost', '::1', '127.0.1.5', undefined]) assert.equal(isLoopbackHost(host), true, String(host))
  for (const host of ['play.example.net', '0.0.0.0', '192.168.1.5', '127.example.com']) assert.equal(isLoopbackHost(host), false, host)
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: '127.0.0.1' }), undefined)
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: 'play.example.net' })?.code, 'REAL_SERVER_LOCKED')
  const exists = (file: string) => file.endsWith('GERCEK-IZIN.txt')
  // A made-up install root under the temp folder: the lock only asks whether the named file exists.
  const permissionFile = join(tmpdir(), 'install-root', 'bot', 'GERCEK-IZIN.txt')
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: 'play.example.net', MCMATE_REAL_SERVER_PERMIT:permissionFile }, exists), undefined)
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: 'play.example.net', MCMATE_REAL_SERVER_PERMIT:'1' }, exists, permissionFile), undefined)
  assert.equal(realServerLockDenial({ MINECRAFT_HOST: 'play.example.net', MCMATE_REAL_SERVER_PERMIT:'1' }, () => false)?.code, 'REAL_SERVER_LOCKED', 'file must exist')
  assert.equal(forbiddenUsernameDenial('oWnErMc', ['ownermc'])?.code, 'FORBIDDEN_ACCOUNT')
  assert.equal(forbiddenUsernameDenial('McaiBot', ['ownermc']), undefined)
})

// -------------------------------------------------------- patch integrity ---

test('Grim patches: list, vendor patch files and the installed targets agree', () => {
  const list = loadPatchList()
  assert.equal(list.length, 8) // Gorev 16: + pathfinder lib/heap.js (#369); Gorev 18: + lib/goto.js (#375), prismarine-world src/iterators.js (#165)
  for (const entry of list) {
    const vendor = join(patchDir(), entry.yama)
    if (existsSync(vendor)) assert.equal(sha256File(vendor), entry.yamali, `vendor/yamalar/${entry.yama}`)
    const original = vendor.replace(/\.js$/, '.orijinal.js')
    if (existsSync(original)) assert.equal(sha256File(original), entry.orijinal, `${entry.yama} .orijinal`)
    assert.ok(resolvePatchTarget(entry), `${entry.paket}/${entry.dosya} resolves`)
  }
  const status = checkPatches(list)
  assert.equal(status.ok, true, `node_modules not patched (npm install / postinstall did not run, or a package version changed): ${JSON.stringify(status.problems)}`)
})

test('Grim patches: a changed or original target is reported (strict refuses, local warns)', () => {
  const root = tmp('mcai-patch-')
  writeFileSync(join(root, 'package.json'), '{"name":"x","version":"1.0.0"}')
  const pkg = join(root, 'node_modules', 'fakepkg')
  require_mkdir(pkg)
  writeFileSync(join(pkg, 'package.json'), '{"name":"fakepkg","version":"1.0.0"}')
  writeFileSync(join(pkg, 'index.js'), 'original')
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const entry = { paket: 'fakepkg', dosya: 'index.js', yama: 'x.js', orijinal: sha('original'), yamali: sha('patched') }
  assert.deepEqual(checkPatches([entry], root).problems, [{ file: 'fakepkg/index.js', status: 'original' }])
  writeFileSync(join(pkg, 'index.js'), 'patched!')
  assert.equal(checkPatches([entry], root).problems[0]?.status, 'unknown')
  writeFileSync(join(pkg, 'index.js'), 'patched')
  assert.equal(checkPatches([entry], root).ok, true)
  assert.equal(checkPatches([{ ...entry, paket: 'nopkg' }], root).problems[0]?.status, 'missing')
})

function require_mkdir(dir: string): void {
  // mkdirSync recursive via writeConnectionState's helper would be odd here.
  const { mkdirSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs')
  mkdirSync(dir, { recursive: true })
}

// --------------------------------------------------------------- file log ---

test('file log: jsonl per local day, masked, rotated at the size limit, context fields', async () => {
  const dir = tmp('mcai-log-')
  let now = new Date(2026, 11, 15, 23, 59, 0)
  const log = new FileLog({ dir, maxBytes: 64 * 1024, files: 3, now: () => now })
  log.context = () => ({ skill: 'resource.mine_block', job: 'job-1' })
  log.write('info', 'mcp-conn', { msg: '[mcp-conn] kicked password=hunter2 Bearer abcdefghijklmnop' })
  now = new Date(2026, 11, 16, 0, 0, 1)
  log.write('warn', 'loop_stall', { lagMs: 480 })
  const filler = 'x'.repeat(2000)
  for (let i = 0; i < 80; i++) log.write('info', 'stderr', { msg: filler })
  await log.close()
  const files = readdirSync(dir).sort()
  assert.ok(files.includes('mcp-2026-12-15.jsonl'), files.join(','))
  assert.ok(files.includes('mcp-2026-12-16.jsonl'))
  assert.ok(files.includes('mcp-2026-12-16.1.jsonl'), 'rotated once past 64 KB')
  const first = JSON.parse(readFileSync(join(dir, 'mcp-2026-12-15.jsonl'), 'utf8').trim())
  assert.equal(first.ev, 'mcp-conn')
  assert.equal(first.skill, 'resource.mine_block')
  assert.equal(first.job, 'job-1')
  assert.doesNotMatch(first.msg, /hunter2|abcdefghijklmnop/)
  assert.equal(eventTag('[mcp-reflex] defend'), 'mcp-reflex')
  assert.equal(eventTag('plain line'), 'stderr')
})

test('swallowed errors are counted (A08-10)', () => {
  const before = swallowedCounts()['test.tag'] ?? 0
  countSwallowed('test.tag', new Error('boom'))
  assert.equal(bestEffort('test.tag', () => { throw new Error('x') }, 7), 7)
  assert.equal(swallowedCounts()['test.tag'], before + 2)
})

// ------------------------------------------------- permissions (A06-3) ---

test('grant_permission limits: area radius at most 16, default 120 min, never longer than 24 h', () => {
  let clock = 1_000_000
  const guard = new ProtectionGuard({ enabled: true, friends: ['alice'], protectedCenters: [], densityRadius: 8, densityThreshold: 20 }, undefined, () => clock)
  const area = guard.grant({ kind: 'area', x: 0, y: 64, z: 0, radius: 64, grantedBy: 'Alice' })
  assert.equal(area.radius, MAX_PERMISSION_RADIUS)
  assert.equal(area.expiresAt, clock + DEFAULT_PERMISSION_MS)
  const long = guard.grant({ kind: 'container', x: 1, y: 64, z: 1, radius: 0, grantedBy: 'Alice', expiresAt: clock + 30 * 24 * 3_600_000 })
  assert.equal(long.expiresAt, clock + 24 * 3_600_000)
  clock += DEFAULT_PERMISSION_MS + 1
  assert.equal(guard.permissions().some((p) => p.id === area.id), false, 'expired after 2 h')
})

// ---------------------------------------- chat identity (A06-6, A06-7) ---

test('recent_events marks chat untrusted, cuts it to 200 chars, friend only when verified', () => {
  const friends = new Set(['alice'])
  const long = 'a'.repeat(500)
  const stranger = markChatEvent({ id: '1', type: 'chat', at: 1, subject: 'Griefer', payload: { message: long } }, friends)
  assert.equal((stranger.payload as any).untrusted, true)
  assert.equal((stranger.payload as any).friend, false)
  assert.ok(String((stranger.payload as any).message).length <= 201)
  const friend = markChatEvent({ id: '2', type: 'whisper', at: 1, subject: 'Alice', payload: { message: 'hi', identityVerified: true } }, friends)
  assert.equal((friend.payload as any).friend, true)
  assert.equal((friend.payload as any).untrusted, true)
  const spoofed = markChatEvent({ id: '3', type: 'chat', at: 1, subject: 'Alice', payload: { message: 'hi', identityVerified: false } }, friends)
  assert.equal((spoofed.payload as any).friend, false, 'a name parsed from plugin text is not a friend')
  const other = { id: '4', type: 'death', at: 1, payload: { x: 1 } }
  assert.equal(markChatEvent(other, friends), other)
})

test('chat sender identity: UUID from player_chat -> tab-list account name; unverified friend whisper ignored', () => {
  const bot = { players: { Alice: { uuid: '1234abcd-0000-4000-8000-00000000beef', username: 'Alice' }, Other: { uuid: 'ffff0000-0000-4000-8000-000000000001', username: 'Other' } } }
  assert.equal(verifiedSenderName(bot, '1234ABCD00004000800000000000BEEF'), 'Alice')
  assert.equal(verifiedSenderName(bot, '00000000-0000-0000-0000-000000000000'), undefined)
  const pushed: any[] = []
  const notifier = new GameEventNotifier({ friends: ['alice'], botName: () => 'Botley', push: (event) => pushed.push(event) })
  notifier.handleEvent({ id: 'a', type: 'whisper', at: 1, subject: 'Alice', payload: { message: 'give me diamonds', identityVerified: false } })
  assert.equal(pushed.length, 0, 'spoofed whisper does not reach the supervisor as a friend')
  notifier.handleEvent({ id: 'b', type: 'whisper', at: 2, subject: 'Alice', payload: { message: 'hi', identityVerified: true } })
  assert.equal(pushed.length, 1)
  assert.equal(pushed[0].data.identityVerified, true)
  notifier.handleEvent({ id: 'c', type: 'chat', at: 3, subject: 'Alice', payload: { message: 'Botley come here', identityVerified: false } })
  assert.equal(pushed[1].data.friend, false)
  assert.equal(pushed[1].priority, 'later')
})

// ------------------------------------------ signs and books (A06-11) ---

test('strict profile: coordinates never go on signs or into books', async () => {
  const executed: string[] = []
  const inner: any = {
    observe: async () => ({ dimension: 'overworld' }),
    executePrimitive: async (action: any) => { executed.push(action.type); return { ok: true, code: 'OK', message: '', startedAt: 0, endedAt: 0, evidence: {}, retryable: false } }
  }
  const strict = new PolicyBody(inner, { ...defaultAgentPolicy, strict: true })
  const sign = await strict.executePrimitive({ type: 'update_sign', position: { x: 0, y: 64, z: 0 }, text: 'üs 120 64 -40' })
  assert.equal(sign.code, 'CHAT_COORDINATES_BLOCKED')
  const book = await strict.executePrimitive({ type: 'write_book', item: 'writable_book', pages: ['merhaba', 'x: 120 z: -40'] })
  assert.equal(book.code, 'CHAT_COORDINATES_BLOCKED')
  const ok = await strict.executePrimitive({ type: 'update_sign', position: { x: 0, y: 64, z: 0 }, text: 'Botley was here' })
  assert.equal(ok.ok, true)
  const local = new PolicyBody(inner, { ...defaultAgentPolicy, strict: false })
  assert.equal((await local.executePrimitive({ type: 'update_sign', position: { x: 0, y: 64, z: 0 }, text: '120 64 -40' })).ok, true, 'local profile unchanged')
})

test('view distance: default 8 chunks, env override clamped to 2..32', () => {
  assert.equal(viewDistanceChunks({}), 8)
  assert.equal(viewDistanceChunks({ MCAI_VIEW_DISTANCE: '6' }), 6)
  assert.equal(viewDistanceChunks({ MCAI_VIEW_DISTANCE: '99' }), 32)
  assert.equal(viewDistanceChunks({ MCAI_VIEW_DISTANCE: 'far' }), 8)
})
