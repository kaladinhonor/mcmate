// Görev 20 (W4): contract — every leaf of SettingsSchema is either applied by each mode or listed as unapplied
// (start-up warning), and the policy/ledger/play-hours/connection-plan rules. No network, temp folders only.
import { TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProfilHatasi, type McpProfilDosyasi } from '../config.js'
import { SettingsSchema, parseSettings } from '../settings/schema.js'
import { SETTINGS_FIELDS, safeZonesToProtectedCenters, settingsMcpEnv, unappliedSettings } from '../settings/runtime.js'
import { connectionPlan, useSettingsServerDefault } from '../settings/connection.js'
import { playHoursState } from '../play-hours.js'
import { SpendLedger } from '../spend-ledger.js'
import { RuntimePolicy, attachRuntimePolicy, policyOptionsFrom } from '../runtime-policy.js'

const tmp = (p = 'mcmate-g20c-') => fs.mkdtempSync(path.join(os.tmpdir(), p))

/** Leaf paths of a zod v4 object schema (arrays, records, enums and primitives are leaves). */
function leaves(schema: any, prefix = ''): string[] {
  let s = schema
  for (let i = 0; i < 10; i++) {
    const def = s?._zod?.def
    if (def && ['optional', 'default', 'prefault', 'nullable', 'readonly', 'catch'].includes(def.type)) s = def.innerType
    else if (def && def.type === 'pipe') s = def.in
    else break
  }
  const def = s?._zod?.def
  // An object listed in the table as a whole (roles.<role>: one provider/model unit) counts as one leaf.
  if (def?.type === 'object' && !(prefix in SETTINGS_FIELDS)) return Object.entries(def.shape).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k))
  return [prefix]
}

test('contract: every schema leaf is in SETTINGS_FIELDS (applied or a warned unapplied field), and no stale entries', () => {
  const all = leaves(SettingsSchema)
  assert.ok(all.length > 60, `walked ${all.length} leaves`)
  const missing = all.filter((f) => !(f in SETTINGS_FIELDS))
  assert.deepEqual(missing, [], 'schema fields without a status: bind them or list them as unapplied')
  const stale = Object.keys(SETTINGS_FIELDS).filter((f) => !all.includes(f))
  assert.deepEqual(stale, [], 'status entries for fields that are no longer in the schema')
  for (const [f, st] of Object.entries(SETTINGS_FIELDS)) if (st.standalone === 'unapplied' || st.plugin === 'unapplied') assert.ok(st.note, `${f}: unapplied needs a note`)
})

test('contract: defaults warn about nothing; a configured unapplied field warns (per mode)', () => {
  const d = parseSettings({ version: 1 })
  assert.deepEqual(unappliedSettings(d, 'standalone'), [])
  assert.deepEqual(unappliedSettings(d, 'plugin'), [])
  const s = parseSettings({ version: 1, voice: { tts: { engine: 'x' } }, playHours: [{ from: '10:00', to: '12:00' }], logging: { retentionDays: 3 } })
  assert.deepEqual(unappliedSettings(s, 'standalone').map((u) => u.field).sort(), ['logging.retentionDays', 'voice.tts.engine'])
  // W10: plugin mode applies play hours through the MCP action gate (MCMATE_PLAY_HOURS) now.
  assert.ok(!unappliedSettings(s, 'plugin').some((u) => u.field === 'playHours'), 'plugin mode applies play hours')
  const b = parseSettings({ version: 1, budgets: { onLimit: 'stop' } })
  assert.ok(unappliedSettings(b, 'plugin').some((u) => u.field === 'budgets.onLimit'), 'plugin mode has no onLimit')
})

test('safe zones: sphere when y is given, a covering column of spheres when y is missing', () => {
  assert.equal(safeZonesToProtectedCenters([{ x: 1.5, y: 64, z: -2, radius: 6, dimension: 'minecraft:the_nether' }]), '1.5,64,-2,6,the_nether')
  const col = safeZonesToProtectedCenters([{ x: 0, z: 0, radius: 10 }]).split(';')
  assert.ok(col.length >= 38, String(col.length))
  // Every point of the cylinder (r=10, y -64..320) lies in some sphere.
  const spheres = col.map((e) => e.split(',').map(Number))
  for (const y of [-64, -10, 63.7, 100, 319]) {
    const pt = [10 / Math.SQRT2, y, 10 / Math.SQRT2]
    assert.ok(spheres.some(([x, yy, z, r]) => Math.hypot(pt[0]! - x!, pt[1]! - yy!, pt[2]! - z!) <= r!), `y=${y}`)
  }
  assert.equal(safeZonesToProtectedCenters([{ x: 'a', z: 0, radius: 1 }, null]), '')
  assert.deepEqual(settingsMcpEnv({ budgets: { player: { maxCallsPerHour: 50 } } }, 'standalone').MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR, undefined)
})

// ------------------------------------------------------------------------------------------------ play hours

test('play hours: inside/outside, midnight crossing, day list, ms until change (UTC)', () => {
  const tz = 'UTC'
  const at = (iso: string) => new Date(iso)
  const day = [{ from: '13:00', to: '14:00' }]
  assert.equal(playHoursState(day, at('2026-12-14T12:59:00Z'), tz).open, false)
  assert.equal(playHoursState(day, at('2026-12-14T12:59:00Z'), tz).msUntilChange, 60_000)
  assert.equal(playHoursState(day, at('2026-12-14T13:00:00Z'), tz).open, true)
  assert.equal(playHoursState(day, at('2026-12-14T14:00:00Z'), tz).open, false)
  const night = [{ days: ['fri' as const], from: '23:00', to: '02:00' }]
  // 2026-12-18 is a Friday.
  assert.equal(playHoursState(night, at('2026-12-18T23:30:00Z'), tz).open, true)
  assert.equal(playHoursState(night, at('2026-12-19T01:59:00Z'), tz).open, true, 'Saturday morning belongs to Friday night')
  assert.equal(playHoursState(night, at('2026-12-19T02:00:00Z'), tz).open, false)
  assert.equal(playHoursState(night, at('2026-12-17T23:30:00Z'), tz).open, false, 'Thursday night is not listed')
  const mon = [{ days: ['mon' as const], from: '00:00', to: '00:00' }]
  assert.equal(playHoursState(mon, at('2026-12-14T08:00:00Z'), tz).open, true)
  assert.equal(playHoursState(mon, at('2026-12-15T08:00:00Z'), tz).open, false)
  assert.deepEqual(playHoursState(undefined, new Date(), tz), { open: true, msUntilChange: null })
})

// ------------------------------------------------------------------------------------------------ ledger + policy

test('spend ledger: day and month totals survive a restart; next day starts at zero', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  const d1 = new Date('2026-12-14T10:00:00Z')
  const l = new SpendLedger(file, { tz: 'UTC' })
  l.add('player', 0.6, d1)
  l.add('advisor', 0.5, d1)
  const again = new SpendLedger(file, { tz: 'UTC' })
  assert.equal(Number(again.today(d1).toFixed(2)), 1.1)
  assert.equal(again.today(new Date('2026-12-15T00:00:01Z')), 0)
  assert.equal(Number(again.thisMonth(new Date('2026-12-31T23:00:00Z')).toFixed(2)), 1.1)
  assert.equal(again.thisMonth(new Date('2027-01-01T00:00:00Z')), 0)
})

function fakeSup() {
  const lines: Record<string, unknown>[] = []
  const blocks: [number, string][] = []
  const danisman = { o: { engel: () => null as string | null } }
  return { lines, blocks, danisman, write: (o: Record<string, unknown>) => void lines.push(o), gate: { blockFor: (ms: number, r: string) => void blocks.push([ms, r]) } }
}

test('budgets.dailyUsd: 0.6 + 0.5 USD → gate closes (pause); restart keeps it closed; next day opens', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  let now = new Date('2026-12-14T10:00:00Z')
  const mk = () => new RuntimePolicy({ dailyUsd: 1, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger: new SpendLedger(file, { tz: 'UTC', now: () => now }), tz: 'UTC', now: () => now })
  const s = fakeSup()
  const stops: string[] = []
  const detach = attachRuntimePolicy(s, mk(), { onStop: (r) => void stops.push(r), tickMs: 3600_000 })
  s.write({ t: 'sonuc', usdFark: 0.6 })
  assert.equal(s.blocks.length, 0)
  s.write({ t: 'sonuc', usdFark: 0.5 })
  assert.equal(s.blocks.at(-1)?.[1], 'günlük bütçe')
  assert.ok(s.lines.some((l) => l.t === 'calisma_siniri' && l.durum === 'kapali' && l.neden === 'dailyUsd'))
  assert.deepEqual(stops, [])
  detach()
  // Restart: a fresh policy reads the ledger and closes the gate at once.
  const s2 = fakeSup()
  attachRuntimePolicy(s2, mk(), { onStop: () => {}, tickMs: 3600_000 })()
  assert.equal(s2.blocks.at(-1)?.[1], 'günlük bütçe')
  now = new Date('2026-12-15T08:00:00Z')
  assert.equal(mk().block(), null)
})

test('budgets.onLimit=stop: the supervisor stop hook runs once; monthlyUsd counts the whole month', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  const now = new Date('2026-12-20T10:00:00Z')
  const ledger = new SpendLedger(file, { tz: 'UTC', now: () => now })
  ledger.add('player', 3, new Date('2026-12-02T10:00:00Z'))
  const s = fakeSup()
  const stops: string[] = []
  attachRuntimePolicy(s, new RuntimePolicy({ monthlyUsd: 3, onLimit: 'stop', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now }), { onStop: (r) => void stops.push(r), tickMs: 3600_000 })()
  s.write({ t: 'sonuc', usdFark: 0.01 })
  assert.equal(stops.length, 1)
  assert.match(stops[0]!, /monthlyUsd/)
  assert.equal(s.blocks.length, 0, 'stop does not pause')
})

test('playHours: outside the window the gate closes with reason "oyun saati"; inside nothing changes', () => {
  let now = new Date('2026-12-14T09:00:00Z')
  const p = new RuntimePolicy({ playHours: [{ from: '10:00', to: '12:00' }], tz: 'UTC', onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', now: () => now })
  const s = fakeSup()
  const detach = attachRuntimePolicy(s, p, { onStop: () => {}, tickMs: 3600_000 })
  assert.deepEqual(s.blocks.at(-1), [60_000, 'oyun saati'])
  now = new Date('2026-12-14T10:30:00Z')
  const n = s.blocks.length
  s.write({ t: 'sonuc', usdFark: 0 })
  assert.equal(s.blocks.length, n)
  assert.ok(s.lines.some((l) => l.t === 'calisma_siniri' && l.durum === 'acik'))
  detach()
})

test('advisor.maxUsdPerHour (standalone): 0.07 + 0.06 USD → the third consultation is vetoed; an hour later free', () => {
  let now = new Date('2026-12-14T10:00:00Z')
  const p = new RuntimePolicy({ advisorUsdPerHour: 0.12, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', now: () => now })
  const s = fakeSup()
  attachRuntimePolicy(s, p, { onStop: () => {}, tickMs: 3600_000 })()
  assert.equal(s.danisman.o.engel(), null)
  s.write({ t: 'danisma', ok: true, usd: 0.07 })
  assert.equal(s.danisman.o.engel(), null)
  s.write({ t: 'danisma', ok: true, usd: 0.06 })
  assert.match(String(s.danisman.o.engel()), /^advisor_usd/)
  now = new Date('2026-12-14T11:00:01Z')
  assert.equal(s.danisman.o.engel(), null)
})

test('privacy.persistModelTranscripts=false: jsonl keeps names/lengths, not model text; logging.level quiet drops text lines', () => {
  const s = fakeSup()
  attachRuntimePolicy(s, new RuntimePolicy({ onLimit: 'pause', persistTranscripts: false, logLevel: 'normal' }), { onStop: () => {} })
  s.write({ t: 'metin', text: 'secret plan at 100 64 200' })
  s.write({ t: 'arac', id: 'a', name: 'mcp__minecraft__run_skill', girdi: '{"x":1}' })
  s.write({ t: 'arac_sonuc', id: 'a', name: 'x', ok: true, ozet: 'long result' })
  s.write({ t: 'basla', profil: 'yerel' })
  assert.deepEqual(s.lines[0], { t: 'metin', textLen: 25 })
  assert.deepEqual(s.lines[1], { t: 'arac', id: 'a', name: 'mcp__minecraft__run_skill', girdiLen: 7 })
  assert.deepEqual(s.lines[2], { t: 'arac_sonuc', id: 'a', name: 'x', ok: true, ozetLen: 11 })
  assert.deepEqual(s.lines[3], { t: 'basla', profil: 'yerel' })
  const q = fakeSup()
  attachRuntimePolicy(q, new RuntimePolicy({ onLimit: 'pause', persistTranscripts: true, logLevel: 'quiet' }), { onStop: () => {} })
  q.write({ t: 'metin', text: 'x' })
  q.write({ t: 'sonuc', usdFark: 0 })
  assert.deepEqual(q.lines.map((l) => l.t), ['sonuc'])
  // Settings → options: nothing configured → no gating, transcripts kept.
  const o = policyOptionsFrom(parseSettings({ version: 1 }), path.join(tmp(), 'l.json'), {})
  assert.equal(new RuntimePolicy(o).gating, false)
  assert.equal(o.persistTranscripts, true)
  assert.equal(o.ledger, undefined)
})

// ------------------------------------------------------------------------------------------------ C01 connection plan

const PROFILES: McpProfilDosyasi = {
  varsayilan: 'yerel',
  komut: 'node',
  argumanlar: ['mcp/dist/mcp-server.js', '--fast'],
  profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'McmateBot', SERVER_PROFILE: 'local', AGENT_DB: 'bot/data/agent-local.sqlite' } },
}
const code = (fn: () => unknown) => {
  try {
    fn()
    return 'none'
  } catch (e) {
    assert.ok(e instanceof ProfilHatasi, String(e))
    return e.code ?? 'ProfilHatasi'
  }
}

test('C01: the open-source plan uses setup’s server, port and bot name (not the base profile)', () => {
  const root = tmp()
  const p = connectionPlan({ profiles: PROFILES, server: { host: 'localhost', port: 25571, auth: 'offline', username: 'BlueBot' }, real: false, useSettingsServer: true, root })
  assert.equal(p.source, 'settings')
  assert.equal(`${p.env.MINECRAFT_HOST}:${p.env.MINECRAFT_PORT}`, 'localhost:25571')
  assert.equal(p.env.MINECRAFT_USERNAME, 'BlueBot')
  assert.equal(p.ad, 'yerel')
  assert.equal(p.env.AGENT_DB, path.join(root, 'bot', 'data', 'agent-localhost-25571.sqlite'), 'another world, its own place memory')
  assert.equal(p.argumanlar[0], path.join(root, 'mcp', 'dist', 'mcp-server.js'))
  // Profile-only (private layout or MCMATE_PROFILE_ONLY=1): the base profile.
  const legacy = connectionPlan({ profiles: PROFILES, server: { host: 'localhost', port: 25571 }, real: false, useSettingsServer: false, root, botName: 'x' })
  assert.equal(legacy.env.MINECRAFT_PORT, '25565')
  assert.equal(useSettingsServerDefault(true, {}), true)
  assert.equal(useSettingsServerDefault(true, { MCMATE_PROFILE_ONLY: '1' }), false)
  assert.equal(useSettingsServerDefault(false, {}), false)
  assert.equal(useSettingsServerDefault(false, { MCMATE_SETTINGS_SERVER: '1' }), true)
})

test('C01: a remote target needs --real, the owner permission for that host, public_strict and a settings file', () => {
  const root = tmp()
  const host = 'play.example.invalid'
  const perm = { confirmed: true, confirmedAt: '2026-12-01T00:00:00Z', host }
  const base = { profiles: PROFILES, useSettingsServer: true, root, approvalFile: path.join(root, 'config.local.json'), botName: 'BlueBot' }
  const srv = { host, auth: 'offline', username: 'BlueBot', ownerPermission: perm }
  assert.equal(code(() => connectionPlan({ ...base, server: srv, real: false })), 'REMOTE_NEEDS_REAL')
  assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, ownerPermission: undefined }, real: true })), 'OWNER_PERMISSION')
  assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, ownerPermission: { ...perm, host: 'other.invalid' } }, real: true })), 'OWNER_PERMISSION')
  assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, profile: 'local' }, real: true })), 'NOT_STRICT')
  assert.equal(code(() => connectionPlan({ ...base, approvalFile: undefined, server: srv, real: true })), 'OWNER_PERMISSION')
  assert.equal(code(() => connectionPlan({ ...base, server: { ...srv, auth: 'microsoft' }, real: true, botName: 'bilinmiyor' })), 'OYUN_ADI_YOK')
  const ok = connectionPlan({ ...base, server: srv, real: true })
  assert.equal(ok.ad, 'gercek')
  assert.equal(ok.env.SERVER_PROFILE, 'public_strict', "profile 'auto' on a remote host → public_strict")
  assert.equal(ok.izinDosyasi, base.approvalFile, 'MCP real-server lock points at the settings file')
  assert.equal(ok.remote, true)
  // --real without a server and without a 'gercek' profile: a clear error instead of "profile not found: gercek".
  assert.equal(code(() => connectionPlan({ ...base, server: null, real: true })), 'NO_PROFILE')
  void TEST_SETTINGS_INPUT
})
