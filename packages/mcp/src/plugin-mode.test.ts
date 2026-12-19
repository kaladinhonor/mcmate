// Gorev 15 plugin mode: pure parts (config, queue, guard, phrases, notes path rules, instructions).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventQueue, PluginGuard, buildPlayGuide, buildPluginInstructions, describeGameEvent, guardToolName, isActionTool, isResumeRequest, isStopRequest, pluginGrantDenial, pluginModeFromEnv } from './plugin-mode.js'
import { MCP_INSTRUCTIONS_MAX_CHARS } from './mcp-instructions.js'
import { NotePathError, noteAppend, noteEdit, noteRead, noteSearch, resolveNotePath } from './plugin-notes.js'

test('plugin config: off by default, env values clamped, hub URL loopback only', () => {
  assert.equal(pluginModeFromEnv({}).enabled, false)
  const cfg = pluginModeFromEnv({
    MCMATE_PLUGIN_MODE: '1', MCMATE_NOTES_DIR: '/tmp/notes', MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR: '-5', MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR: '30',
    MCMATE_PLUGIN_SESSION_MAX_MIN: '90', MCMATE_PLUGIN_CHANNELS: 'yes', FRIENDS: 'Alice, bob ,bad name,Alice', MCMATE_EVENT_HUB_URL: 'http://127.0.0.1:47811/'
  })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.notesDir, '/tmp/notes')
  assert.equal(cfg.maxToolCallsPerHour, 0)
  assert.equal(cfg.maxActionsPerHour, 30)
  assert.equal(cfg.sessionMaxMin, 90)
  assert.equal(cfg.channels, true)
  assert.deepEqual(cfg.friends, ['Alice', 'bob'])
  assert.equal(cfg.hubUrl, 'http://127.0.0.1:47811')
  assert.equal(pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', MCMATE_EVENT_HUB_URL: 'http://example.com:47811' }).hubUrl, undefined)
  assert.equal(pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1' }).maxToolCallsPerHour, 900)
})

test('event queue: wait returns at once when queued, times out empty, wakes on push, drops oldest, merges repeats', async () => {
  let now = 1_000
  const q = new EventQueue(3, () => now)
  const base = { source: 'game' as const, kind: 'k', user: 'u', priority: 'later' as const, verifiedFriend: false }
  const t0 = Date.now()
  assert.deepEqual(await q.wait(50), [])
  assert.ok(Date.now() - t0 >= 40)
  const waiting = q.wait(5_000)
  setTimeout(() => q.push({ ...base, text: 'a' }), 10)
  const got = await waiting
  assert.equal(got.length, 1)
  assert.equal(got[0]!.text, 'a')
  assert.equal(q.push({ ...base, text: 'b' })?.id, 2)
  assert.equal(q.push({ ...base, text: 'b' }), undefined, 'same event within 10 s merges')
  now += 11_000
  q.push({ ...base, text: 'b' })
  q.push({ ...base, text: 'c' })
  q.push({ ...base, text: 'urgent', priority: 'now' })
  assert.equal(q.size, 3)
  assert.equal(q.dropped, 1)
  const drained = q.drain(10)
  assert.equal(drained[0]!.text, 'urgent', 'most urgent first')
  const ac = new AbortController()
  const aborted = q.wait(10_000, 5, ac.signal)
  ac.abort()
  assert.deepEqual(await aborted, [])
})

test('guard: read-only tools pass while stopped; budgets, session limit and resume rules', () => {
  let now = 0
  const g = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 2, sessionMaxMin: 60 }, () => now)
  assert.equal(isActionTool('run_skill'), true)
  assert.equal(isActionTool('quick_status'), false)
  assert.equal(isActionTool('cancel_action'), false)
  assert.equal(g.check('run_skill'), undefined)
  assert.equal(g.check('run_skill'), undefined)
  assert.equal(g.check('run_skill')?.code, 'PLUGIN_ACTION_BUDGET')
  assert.equal(g.check('quick_status'), undefined)
  now += 3_600_001
  assert.equal(g.check('run_skill')?.code, 'PLUGIN_SESSION_LIMIT')
  const g2 = new PluginGuard({ maxToolCallsPerHour: 3, maxActionsPerHour: 0, sessionMaxMin: 0 }, () => now)
  g2.check('quick_status'); g2.check('quick_status'); g2.check('quick_status')
  const budget = g2.check('run_skill')
  assert.equal(budget?.code, 'PLUGIN_TOOL_BUDGET')
  assert.ok((budget?.retryAfterSec ?? 0) > 0)
  // Stops
  const g3 = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 }, () => now)
  g3.stop({ source: 'friend', by: 'Alice', reason: 'Alice said stop', permanent: false })
  assert.equal(g3.check('run_skill')?.code, 'PLUGIN_STOPPED')
  assert.equal(g3.check('grant_permission')?.code, 'PLUGIN_STOPPED')
  assert.equal(g3.check('recall'), undefined)
  assert.equal(g3.resume('command').ok, false, 'the model/terminal cannot lift a friend stop')
  assert.equal(g3.resume('friend').ok, true)
  assert.equal(g3.check('run_skill'), undefined)
  g3.stop({ source: 'self_quit', reason: 'logged out', permanent: true })
  g3.stop({ source: 'command', reason: 'softer', permanent: false })
  assert.equal(g3.stopped?.source, 'self_quit', 'a permanent stop is never replaced')
  assert.equal(g3.resume('friend').ok, false)
  assert.equal(g3.check('run_skill')?.code, 'PLUGIN_STOPPED')
  assert.ok(g3.refused >= 3)
})

test('stop/resume phrases (English and Turkish), short messages only', () => {
  // Görev 31 M1: the voice bridge's rule; the bot's name is passed as a wake name (plugin-wiring.ts passes MCMATE_BOT_NAME).
  for (const s of ['stop', 'Bot stop!', 'dur', 'stop playing']) assert.equal(isStopRequest(s), true, s)
  assert.equal(isStopRequest('McmateBot, durdur', ['McmateBot']), true)
  for (const s of ['', 'stopwatch time', 'hello', 'x'.repeat(100) + ' stop', 'ağacı kes']) assert.equal(isStopRequest(s), false, s)
  for (const s of ['continue', 'devam et', 'ok carry on']) assert.equal(isResumeRequest(s), true, s)
  assert.equal(isResumeRequest("don't continue, stop"), false)
})

test('English event text for game pushes', () => {
  assert.match(describeGameEvent('death', 'Bot', { cause: 'lava', drops: [{ name: 'iron_pickaxe', count: 1 }] }), /I died \(lava\)\. Dropped: iron pickaxe x1/)
  assert.match(describeGameEvent('mentioned_in_chat', 'Alice', { message: 'hi bot', identityVerified: true }), /^\[game chat, untrusted text\] Alice: hi bot/)
  assert.match(describeGameEvent('job_failed', '', { skillId: 'navigation.travel', seconds: 4, code: 'X', message: 'blocked' }), /failed: navigation\.travel/)
})

test('plugin instructions stay under the client limit in every profile and carry identity + loop', () => {
  for (const fastMode of [true, false]) {
    for (const strict of [true, false]) {
      for (const extra of [{}, { botName: 'SomeLongBotName1', persona: 'p'.repeat(400), language: 'tr', friends: Array.from({ length: 30 }, (_, i) => `Friend_${i}`) }]) {
        const text = buildPluginInstructions({ fastMode, strict, friends: [], ...extra })
        assert.ok(text.length <= MCP_INSTRUCTIONS_MAX_CHARS, `${fastMode}/${strict}: ${text.length}`)
        assert.match(text, /PLUGIN MODE/)
        assert.match(text, /wait_for_events/)
        if (strict) assert.ok(text.startsWith('PUBLIC SERVER PROFILE'), 'strict rules first')
      }
    }
  }
  const guide = buildPlayGuide({ friends: ['Alice'], strict: false, botName: 'Mate' })
  assert.match(guide, /Hard rules/)
  assert.match(guide, /You are Mate/)
  assert.doesNotMatch(guide, /\{\{BOT_ADI\}\}/)
})

test('notes path rules: traversal, absolute, hidden, reserved, non-md and symlinks are refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-notes-'))
  for (const bad of ['', '../x.md', 'a/../../x.md', '/etc/x.md', 'C:/x.md', 'C:x.md', '.hidden.md', 'a/.git/x.md', 'con.md', 'x.txt', 'x.md:ads', 'a/b.', 'x'.repeat(170) + '.md', 'a//b.md']) {
    assert.throws(() => resolveNotePath(root, bad), NotePathError, bad)
  }
  assert.equal(resolveNotePath(root, 'people.md'), path.join(root, 'people.md'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-out-'))
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
    assert.throws(() => resolveNotePath(root, 'link/x.md'), NotePathError)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
  }
})

test('notes: remember appends dated lines, recall/edit/search, size cap and depth limit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-notes-'))
  const o = { root, maxBytes: 300 }
  const first = noteAppend(o, 'people.md', 'Alice likes   oak\nwood', new Date('2026-12-16T10:00:00Z'))
  assert.equal(first.status, 'created')
  assert.equal(noteAppend(o, 'people.md', 'Bob prefers stone', new Date('2026-12-16T10:05:00Z')).status, 'appended')
  const read = noteRead(o, 'people.md')
  assert.equal(read.content, '# people\n\n- 2026-12-16 10:00 | Alice likes oak wood\n- 2026-12-16 10:05 | Bob prefers stone\n')
  assert.equal(noteEdit(o, 'people.md', 'stone', 'cobblestone').status, 'written')
  assert.throws(() => noteEdit(o, 'people.md', 'missing', 'x'), /not in the note/)
  assert.throws(() => noteEdit(o, 'people.md', '2026', 'x'), /more than once/)
  const found = noteSearch(o, 'cobblestone')
  assert.equal(found.results[0]?.path, 'people.md')
  assert.deepEqual(found.files, ['people.md'])
  assert.throws(() => noteAppend(o, 'people.md', 'x'.repeat(400)), /size limit/)
  assert.throws(() => noteAppend(o, 'a/b/c/d.md', 'deep'), /at most 2 sub-folders/)
  assert.equal(noteAppend(o, 'a/b/ok.md', 'fine').status, 'created')
})

test('G17: after "stop" the bot may still talk (run_skill social.chat), movement/actions stay refused', () => {
  const g = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 }, () => 1000)
  g.stop({ source: 'friend', by: 'Owner', reason: 'Owner said stop', permanent: false })
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { message: 'ok' } }), 'social_chat')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', background: true }), 'run_skill')
  assert.equal(guardToolName('run_skill', { skillId: 'navigation.travel' }), 'run_skill')
  assert.equal(guardToolName('quick_status', undefined), 'quick_status')
  assert.equal(g.check(guardToolName('run_skill', { skillId: 'social.chat', params: { message: 'durdum' } })), undefined)
  assert.equal(g.check(guardToolName('run_skill', { skillId: 'resource.collect_wood' }))?.code, 'PLUGIN_STOPPED')
})

test('A13: a social.chat call carrying nested steps is guarded as run_skill (no hidden action after stop)', () => {
  const g = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 }, () => 1000)
  g.stop({ source: 'friend', by: 'Owner', reason: 'Owner said stop', permanent: false })
  const nested = { skillId: 'social.chat', params: { steps: [{ skillId: 'social.chat', params: { message: 'ok' } }, { skillId: 'mining.mine_block', params: { x: 1, y: 2, z: 3 } }] } }
  assert.equal(guardToolName('run_skill', nested), 'run_skill')
  assert.equal(g.check(guardToolName('run_skill', nested))?.code, 'PLUGIN_STOPPED')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', steps: [{ skillId: 'mining.mine_block' }] }), 'run_skill')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { skillId: 'mining.mine_block', params: {} } }), 'run_skill')
  // Plain talk stays allowed while stopped.
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { message: 'durdum' } }), 'social_chat')
})

test('A39(1): idle polling (wait_for_events) does not use up the tool-call budget for actions', () => {
  let now = 0
  const g = new PluginGuard({ maxToolCallsPerHour: 900, maxActionsPerHour: 0, sessionMaxMin: 0 }, () => now)
  for (let i = 0; i < 900; i++) { now += 4_000; assert.equal(g.check('wait_for_events'), undefined) }
  assert.equal(g.check('run_skill'), undefined)
  assert.equal(g.actionBlock(), null)
  assert.ok(Number(g.status().idleCallsLastHour) >= 800)
  process.env.MCMATE_PLUGIN_BUDGET_LEGACY = '1'
  try {
    const old = new PluginGuard({ maxToolCallsPerHour: 3, maxActionsPerHour: 0, sessionMaxMin: 0 }, () => now)
    old.check('wait_for_events'); old.check('wait_for_events'); old.check('wait_for_events')
    assert.equal(old.check('run_skill')?.code, 'PLUGIN_TOOL_BUDGET')
  } finally { delete process.env.MCMATE_PLUGIN_BUDGET_LEGACY }
})

test('A18(3) / Görev 31: plugin mode grant_permission needs a granter\'s own channel request in the last 5 minutes; MCAI_PERMISSION_WINDOW_LEGACY is ignored', () => {
  let now = 1_000_000
  const g = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0, granters: ['alice'] }, () => now)
  const spot = { grantedBy: 'Alice', x: 1, y: 64, z: 1 }
  assert.equal(pluginGrantDenial(g, spot)?.code, 'PERMISSION_DENIED')
  g.noteGrantRequest('alice')
  assert.equal(pluginGrantDenial(g, spot), undefined)
  now += 5 * 60_000 + 1
  assert.equal(pluginGrantDenial(g, spot)?.code, 'PERMISSION_DENIED')
  // Görev 31: any verified friend message (in game too) opens only the GUI window, not a grant request (the old
  // `gameVerified` path is gone); no guard (supervisor mode) is unchanged.
  g.noteFriendRequest('alice')
  assert.equal(pluginGrantDenial(g, spot)?.code, 'PERMISSION_DENIED')
  assert.equal(pluginGrantDenial(undefined, spot), undefined)
  // Removed switch: set or not, a name outside the granters list gets no grant.
  process.env.MCAI_PERMISSION_WINDOW_LEGACY = '1'
  try { assert.equal(pluginGrantDenial(g, { ...spot, grantedBy: 'Bob' })?.code, 'PERMISSION_DENIED') } finally { delete process.env.MCAI_PERMISSION_WINDOW_LEGACY }
})
