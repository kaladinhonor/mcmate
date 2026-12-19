// Gorev 26, the remaining MCP findings (classes 5/9 fail-open defaults, A40 atomic writes, class 1/2 layout texts):
//   - a broken MCMATE_PLAY_HOURS value used to mean "always open"; an invalid MCMATE_TIMEZONE fell back silently,
//   - in plugin mode a config without privacy.coordinates.gameChat allowed coordinates in game chat while the same
//     config under the supervisor blocked them,
//   - the connection state and the memory notes were written with a bare renameSync (one transient Windows lock lost
//     the write and left the temporary file),
//   - a stop whose cancel failed answered a bare ok; an unreadable hub key looked like "hub not reachable",
//   - user-visible hints and the patch list description named files that only exist in the private checkout.
// Pure units and temp folders (os.tmpdir()); no Minecraft, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parsePlayHours, playHoursProblem, policyTimeZone, timeZoneProblem } from './play-hours.js'
import { EventQueue, PluginGuard, pluginModeFromEnv, pluginPolicyWarnings } from './plugin-mode.js'
import { chatSafetyDenial, coordinatesAllowedInGameChat } from './chat-safety.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { readConnectionState, writeConnectionState } from './connection-state.js'
import { noteAppend, noteRead } from './plugin-notes.js'
import { DEFAULT_LOG_DIR, resolveLogDir } from './mcp-log.js'
import { registerPluginTools } from './plugin-tools.js'
import { HubClient } from './plugin-hub-client.js'
import { repoRoot } from './patch-integrity.js'

const tmp = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `g26-${name}-`))
const withEnv = <T>(set: Record<string, string | undefined>, fn: () => T): T => {
  const before = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]))
  for (const [k, v] of Object.entries(set)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  try { return fn() } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}

// ---------------------------------------------------------------- play hours: broken value = closed

const BROKEN: Array<[string, string]> = [
  ['not JSON', '[{"from":"10:00","to":"12:00"'],
  ['not a list', '{"from":"10:00","to":"12:00"}'],
  ['every window malformed', '[{"from":"25:00","to":"01:00"},{"from":"10","to":"12"}]'],
  ['a string', '"10:00-12:00"']
]

test('G26 play hours: a value that yields no usable window is a problem (closed), an absent or empty one is not', () => {
  for (const [name, raw] of BROKEN) {
    assert.deepEqual(parsePlayHours(raw), [], `${name}: the parser still returns no windows`)
    const p = playHoursProblem(raw)
    assert.equal(p?.closed, true, name)
    assert.ok(!p!.message.includes('25:00') && !p!.message.includes('10:00-12:00'), 'the message does not repeat the value')
  }
  for (const raw of [undefined, '', '   ', '[]', JSON.stringify([{ from: '10:00', to: '12:00' }])]) assert.equal(playHoursProblem(raw), undefined, String(raw))
  const partial = playHoursProblem('[{"from":"10:00","to":"12:00"},{"from":"x","to":"y"}]')
  assert.equal(partial?.closed, false, 'one valid window left: narrower than asked, so a warning only')
  assert.match(partial!.message, /1 of 2 windows/)
})

test('G26 play hours: plugin mode refuses actions while the setting is broken (before: always open); passive tools still work', () => {
  for (const [name, raw] of BROKEN) {
    const cfg = pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', MCMATE_PLAY_HOURS: raw, MCMATE_TIMEZONE: 'UTC' })
    assert.equal(cfg.playHours, undefined, name)
    assert.ok(cfg.playHoursInvalid, `${name}: marked invalid`)
    const guard = new PluginGuard(cfg)
    const denied = guard.check('run_skill')
    assert.equal(denied?.code, 'PLUGIN_PLAY_HOURS', name)
    assert.match(denied!.message, /cannot be read/)
    assert.equal(guard.actionBlock(), 'PLUGIN_PLAY_HOURS')
    assert.equal(guard.check('quick_status'), undefined)
    assert.equal(guard.check('wait_for_events'), undefined)
    assert.equal(guard.status().playHoursInvalid, cfg.playHoursInvalid)

    // The ways back: the old fail-open reading, and the run-time policy switch that turns the gate off altogether.
    for (const back of [{ MCMATE_PLAY_HOURS_INVALID_OPEN: '1' }, { MCMATE_RUNTIME_POLICY: '0' }]) {
      const old = pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', MCMATE_PLAY_HOURS: raw, ...back })
      assert.equal(old.playHoursInvalid, undefined, `${name} ${JSON.stringify(back)}`)
      assert.equal(new PluginGuard(old).check('run_skill'), undefined, 'always open, as before')
    }
  }
  // Valid, absent and empty values are untouched.
  for (const raw of [undefined, '[]', JSON.stringify([{ from: '00:00', to: '00:00' }])]) {
    const cfg = pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', ...(raw === undefined ? {} : { MCMATE_PLAY_HOURS: raw }) })
    assert.equal(cfg.playHoursInvalid, undefined)
    assert.equal(new PluginGuard(cfg).check('run_skill'), undefined)
  }
  // A partly valid list keeps its valid windows (not marked invalid).
  const partial = pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', MCMATE_PLAY_HOURS: '[{"from":"00:00","to":"00:00"},{"from":"x","to":"y"}]' })
  assert.deepEqual([partial.playHours?.length, partial.playHoursInvalid], [1, undefined])
})

test('G26 play hours and time zone: start-up warnings name the problem instead of dropping it silently', () => {
  assert.deepEqual(pluginPolicyWarnings({}), [])
  assert.deepEqual(pluginPolicyWarnings({ MCMATE_PLAY_HOURS: '[{"from":"10:00","to":"12:00"}]', MCMATE_TIMEZONE: 'Europe/Istanbul' }), [])
  const closed = pluginPolicyWarnings({ MCMATE_PLAY_HOURS: 'oops' })
  assert.equal(closed.length, 1)
  assert.match(closed[0]!, /ERROR: MCMATE_PLAY_HOURS is not valid JSON; action tools are refused.*MCMATE_PLAY_HOURS_INVALID_OPEN=1/)
  assert.match(pluginPolicyWarnings({ MCMATE_PLAY_HOURS: 'oops', MCMATE_PLAY_HOURS_INVALID_OPEN: '1' })[0]!, /WARNING: .*NOT enforced/)
  assert.match(pluginPolicyWarnings({ MCMATE_PLAY_HOURS: '[{"from":"10:00","to":"12:00"},{}]' })[0]!, /WARNING: .*1 of 2 windows/)
  assert.deepEqual(pluginPolicyWarnings({ MCMATE_PLAY_HOURS: 'oops', MCMATE_TIMEZONE: 'Mars/Olympus', MCMATE_RUNTIME_POLICY: '0' }), [], 'the gate is off: nothing to warn about')

  // An invalid zone still falls back to the system zone (unchanged), but it is said.
  assert.equal(policyTimeZone({ MCMATE_TIMEZONE: 'Mars/Olympus' }), undefined)
  assert.match(timeZoneProblem({ MCMATE_TIMEZONE: 'Mars/Olympus' }) ?? '', /"Mars\/Olympus" is not a valid IANA time zone.*system time zone/)
  assert.equal(timeZoneProblem({ MCMATE_TIMEZONE: 'Europe/Istanbul' }), undefined)
  assert.equal(timeZoneProblem({}), undefined)
  assert.equal(timeZoneProblem({ MCMATE_TIMEZONE: '  ' }), undefined)
  assert.ok(!(timeZoneProblem({ MCMATE_TIMEZONE: 'x\n[mcp] fake line\u001b[31m' }) ?? '').includes('\n'), 'no log injection through the value')
  assert.match(pluginPolicyWarnings({ MCMATE_TIMEZONE: 'Mars/Olympus' })[0]!, /WARNING: MCMATE_TIMEZONE/)
})

// ---------------------------------------------------------------- coordinates in game chat: one default in both modes

test('G26 chat safety: in plugin mode an unset gameChat setting blocks coordinates (the setting default), as under the supervisor', () => {
  const text = 'base is at 120 64 -340'
  const none = { MCMATE_COORDS_GAME_CHAT: undefined, MCMATE_PLUGIN_MODE: undefined, MCAI_CHAT_SAFETY_LEGACY: undefined }
  // Plugin mode, key absent from the config (the launcher sets no variable): before the fix this was allowed.
  withEnv({ ...none, MCMATE_PLUGIN_MODE: '1' }, () => {
    assert.equal(coordinatesAllowedInGameChat(), false)
    assert.equal(chatSafetyDenial(text, { strict: false })?.code, 'CHAT_COORDINATES_BLOCKED')
    assert.equal(chatSafetyDenial('/tell Alice x: 120 z: -340', { strict: false })?.code, 'CHAT_COORDINATES_BLOCKED')
    assert.equal(chatSafetyDenial('hello there', { strict: false }), undefined)
  })
  // The explicit setting wins in both directions and in both modes.
  for (const mode of ['1', undefined]) {
    withEnv({ ...none, MCMATE_PLUGIN_MODE: mode, MCMATE_COORDS_GAME_CHAT: '1' }, () => assert.equal(chatSafetyDenial(text, { strict: false }), undefined, `gameChat true, plugin ${mode}`))
    withEnv({ ...none, MCMATE_PLUGIN_MODE: mode, MCMATE_COORDS_GAME_CHAT: '0' }, () => assert.equal(chatSafetyDenial(text, { strict: false })?.code, 'CHAT_COORDINATES_BLOCKED', `gameChat false, plugin ${mode}`))
    withEnv({ ...none, MCMATE_PLUGIN_MODE: mode, MCMATE_COORDS_GAME_CHAT: '1' }, () => assert.equal(chatSafetyDenial(text, { strict: true })?.code, 'CHAT_COORDINATES_BLOCKED', 'strict always blocks'))
  }
  // Outside plugin mode an unset variable keeps its old meaning (the supervisor always sets it; bare MCP has no settings).
  withEnv(none, () => assert.equal(chatSafetyDenial(text, { strict: false }), undefined))
  // The way back for plugin mode without touching the config.
  withEnv({ ...none, MCMATE_PLUGIN_MODE: '1', MCAI_CHAT_SAFETY_LEGACY: '1' }, () => assert.equal(coordinatesAllowedInGameChat(), true))
  assert.equal(coordinatesAllowedInGameChat({ MCMATE_PLUGIN_MODE: 'true' }), false)
  assert.equal(coordinatesAllowedInGameChat({ MCMATE_PLUGIN_MODE: '0' }), true)
})

// ---------------------------------------------------------------- A40: atomic write with retry

const lockError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: operation not permitted, rename`), { code })

test('G26 atomic write: a transient Windows lock on the target is retried; the write lands and no temporary file stays', () => {
  const dir = tmp('atomic')
  const file = path.join(dir, 'sub', 'state.json')
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    let calls = 0
    atomicWriteFileSync(file, `{"code":"${code}"}`, { delayMs: 1, renameSync: (from, to) => { if (++calls <= 3) throw lockError(code); fs.renameSync(from, to) } })
    assert.equal(calls, 4, `${code}: three locked attempts, then success`)
    assert.equal(fs.readFileSync(file, 'utf8'), `{"code":"${code}"}`)
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'], 'no .tmp left behind')

  // The old behaviour (one bare rename = retries: 0) loses the write on the first lock.
  let bare = 0
  assert.throws(() => atomicWriteFileSync(file, 'lost', { retries: 0, renameSync: () => { bare++; throw lockError('EPERM') } }), /EPERM/)
  assert.equal(bare, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), '{"code":"EACCES"}', 'the previous content is intact')

  // A lock that never clears: bounded attempts, the error is thrown (not swallowed), the temporary file is removed.
  let stuck = 0
  assert.throws(() => atomicWriteFileSync(file, 'never', { delayMs: 1, renameSync: () => { stuck++; throw lockError('EBUSY') } }), /EBUSY/)
  assert.equal(stuck, 6, 'first attempt + 5 retries')
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'])

  // Any other error is not retried.
  let other = 0
  assert.throws(() => atomicWriteFileSync(file, 'x', { delayMs: 1, renameSync: () => { other++; throw lockError('ENOSPC') } }), /ENOSPC/)
  assert.equal(other, 1)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'])
})

test('G26 atomic write: the connection state and the memory notes go through it (round trip, no temporary files)', () => {
  const dir = tmp('state')
  const stateFile = path.join(dir, 'deep', 'agent.sqlite.baglanti.json')
  const value = { state: 'stopped_banned', reason: 'ban', at: new Date(0).toISOString(), permanent: true, loginAttempts: ['2026-01-01T00:00:00.000Z'] }
  writeConnectionState(stateFile, value)
  writeConnectionState(stateFile, { ...value, reason: 'ban (second write replaces the first)' })
  assert.equal(readConnectionState(stateFile).value?.reason, 'ban (second write replaces the first)')
  assert.equal(readConnectionState(stateFile).value?.permanent, true)
  assert.deepEqual(fs.readdirSync(path.dirname(stateFile)), ['agent.sqlite.baglanti.json'])

  const notes = { root: path.join(dir, 'notes'), maxBytes: 65_536 }
  fs.mkdirSync(notes.root)
  noteAppend(notes, 'people.md', 'Alice likes oak houses')
  noteAppend(notes, 'people.md', 'Bob asked for a bridge')
  const read = noteRead(notes, 'people.md').content
  assert.match(read, /Alice likes oak houses[\s\S]*Bob asked for a bridge/)
  assert.deepEqual(fs.readdirSync(notes.root), ['people.md'])
  // Neither file writes with a bare rename any more.
  for (const file of ['connection-state.js', 'plugin-notes.js']) {
    const source = fs.readFileSync(path.join(repoRoot, 'dist', file), 'utf8')
    assert.doesNotMatch(source, /renameSync\(/, file)
    assert.match(source, /atomicWriteFileSync\(/, file)
  }
})

// ---------------------------------------------------------------- silent failures said out loud

test('G26 stop_playing: a cancel that failed is reported (new actions stay refused), a clean stop answers as before', async () => {
  const run = async (onStop: () => Promise<void>) => {
    const guard = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 })
    const tools = new Map<string, (args: any, extra: any) => Promise<any>>()
    registerPluginTools((name, _config, cb) => { tools.set(name, cb as any) }, { cfg: pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1' }), strict: false, queue: new EventQueue(10), guard, status: () => ({}), onStop })
    const body = (await tools.get('stop_playing')!({ reason: 'user said stop' }, undefined)).structuredContent as Record<string, any>
    return { body, guard }
  }
  const failed = await run(async () => { throw new Error('job runner is gone') })
  assert.equal(failed.body.ok, true)
  assert.equal(failed.body.cancelFailed, true)
  assert.match(failed.body.warning, /could not be cancelled/)
  assert.ok(!JSON.stringify(failed.body).includes('job runner is gone'), 'no internal error text in the answer')
  assert.equal(failed.guard.check('run_skill')?.code, 'PLUGIN_STOPPED', 'the stop itself holds')
  const clean = await run(async () => undefined)
  assert.deepEqual(Object.keys(clean.body), ['ok', 'stopped'], 'unchanged answer when the cancel worked')
})

test('G26 hub key: an unusable key file is logged once with the reason and never with its content', async () => {
  const dir = tmp('key')
  const bad = path.join(dir, 'bad-key')
  fs.writeFileSync(bad, 'short')
  for (const [file, why] of [[path.join(dir, 'missing'), /ENOENT/], [bad, /not a hub key/]] as const) {
    const lines: string[] = []
    const headers: Array<Record<string, string>> = []
    const c = new HubClient({ url: 'http://127.0.0.1:1', keyFile: file, onEvent: () => undefined, log: (line) => lines.push(line), waitMs: 10, fetch: (async (_url: string, init: { headers: Record<string, string> }) => { headers.push(init.headers); return { ok: false, status: 401, json: async () => ({}) } }) as any })
    assert.equal(await c.pollOnce(), false)
    assert.equal(await c.pollOnce(), false)
    assert.equal(lines.length, 1, 'once, not on every poll')
    assert.match(lines[0]!, /MCMATE_EVENT_HUB_KEY_FILE/)
    assert.match(lines[0]!, why)
    assert.ok(!lines[0]!.includes('short'))
    assert.deepEqual(headers, [{}, {}], 'still no key is sent: the hub refuses (closed side, unchanged)')
  }
})

// ---------------------------------------------------------------- layout texts and the log folder

test('G26 layout texts: the reset hint names the mcmate command; the patch list description names no private file', () => {
  const connection = fs.readFileSync(path.join(repoRoot, 'dist', 'mcp', 'connection.js'), 'utf8')
  assert.match(connection, /mcmate start --reset-connection/)
  // The retired launcher and flag names are put together here so that this file does not contain them either.
  const retired = [['baslat', 'hepsi'], ['baglanti', 'sifirla']].map((parts) => parts.join('-'))
  assert.doesNotMatch(connection, new RegExp(retired.join('|')))
  // The list is mcai-yamalar.json in the private checkout and vendor-patches.json in the open-source tree.
  const listFile = ['mcai-yamalar.json', 'vendor-patches.json'].map((name) => path.join(repoRoot, name)).find((f) => fs.existsSync(f))
  assert.ok(listFile, 'the patch list exists in this layout')
  const list = JSON.parse(fs.readFileSync(listFile!, 'utf8')) as Record<string, unknown>
  const description = String(list.aciklama ?? list.description ?? '')
  assert.ok(description.length > 20)
  assert.doesNotMatch(description, /scripts-mcai-yamalar|BENIOKU|vendor\/yamalar|Gorev|mcai-yamalar/i)
  assert.ok(Array.isArray(list.yamalar ?? list.patches), 'the entries are untouched')
})

test('G26 MCP log folder: loglar/mcp next to the package in either layout; MCMATE_LOG_DIR moves it or turns it off', () => {
  // <root>/loglar/mcp in the private checkout, <root>/packages/loglar/mcp in the open-source tree (package = packages/mcp).
  assert.equal(DEFAULT_LOG_DIR, path.resolve(repoRoot, '..', 'loglar', 'mcp'))
  assert.equal(resolveLogDir({}), DEFAULT_LOG_DIR)
  assert.equal(resolveLogDir({ MCMATE_ROOT: path.join(os.tmpdir(), 'elsewhere') }), DEFAULT_LOG_DIR, 'MCMATE_ROOT does not move the MCP log')
  const target = path.join(os.tmpdir(), 'g26-mcp-logs')
  assert.equal(resolveLogDir({ MCMATE_LOG_DIR: target }), path.resolve(target))
  for (const off of ['0', 'off', 'OFF', 'false', 'no']) assert.equal(resolveLogDir({ MCMATE_LOG_DIR: off }), undefined, off)
})
