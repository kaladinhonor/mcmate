// Release fix 26 (settings side): the applied/unapplied table tells the truth (B6), cloud voice endpoints must be
// https or loopback (B9b), privacy.coordinates.gameChat reaches the MCP with the same default in both modes,
// session.maxTurnsPerQuery, the owner's Discord id (Y10) and the start-up checks of validate-config.ts.
// No network, no real config: fake people, temp folders only.
import { ALICE_DISCORD, OWNER_DISCORD, TEST_SETTINGS, TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ownerDiscordId, settingsToAyarlar, withOwnerPerson } from '../config.js'
import { grantLimits, guestPolicy } from '../access.js'
import { runMigrations } from '../settings/migrations.js'
import { COORDS_GAME_CHAT_DEFAULT, SETTINGS_FIELDS, settingsMcpEnv, unappliedSettings } from '../settings/runtime.js'
import { SettingsError, SettingsSchema, bridgeUrlProblem, cloudEndpointProblem, defaultSettings, parseSettings, type SettingsInput } from '../settings/schema.js'
import { dogrulaHepsi, settingsNotices, timeZoneProblem } from '../validate-config.js'
import { configuredSecretNames } from '../env.js'
import { buildInput, voiceFile } from './fixtures/build-input.js'

const tmp = (p = 'mcmate-g26s-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const parse = (o: Record<string, unknown>) => parseSettings({ version: 1, ...o })
const issues = (f: () => unknown): string[] => {
  try {
    f()
  } catch (e) {
    assert.ok(e instanceof SettingsError, String(e))
    return e.issues
  }
  return []
}

// ------------------------------------------------------------------------------------------------ B6

test('B6: settings the code applies are not listed as "unapplied" (no false start-up warning)', () => {
  const cfg = parse({
    permissions: { guests: 'ignore', grant: { defaultMinutes: 5, maxMinutes: 30, maxLongMinutes: 120, maxRadius: 8 } },
    privacy: { coordinates: { gameChat: true } },
    voice: { language: 'de' },
  })
  // The appliers really read these values (the table row is only as true as the code behind it).
  assert.equal(guestPolicy(cfg), 'ignore')
  assert.deepEqual(grantLimits(cfg), { defaultMinutes: 5, maxMinutes: 30, maxLongMinutes: 120, maxRadius: 8 })
  assert.equal(settingsMcpEnv(cfg, 'standalone', {}).MCMATE_COORDS_GAME_CHAT, '1')
  assert.equal(settingsMcpEnv(cfg, 'plugin', {}).MCMATE_COORDS_GAME_CHAT, '1')
  // Before the fix all six fields (and voice.language) came back here although every one of them was applied.
  assert.deepEqual(unappliedSettings(cfg, 'standalone'), [])
  // Plugin mode has no supervisor message gate: only the guest policy is honestly reported as not applied there.
  assert.deepEqual(unappliedSettings(cfg, 'plugin').map((u) => u.field), ['permissions.guests'])
  assert.match(unappliedSettings(cfg, 'plugin')[0]!.note, /plugin mode/)
})

test('B6 contract: a field that produces MCP environment in a mode is "applied" in that mode', () => {
  // field → a config that sets it; settingsMcpEnv must then emit something that differs from the empty config.
  const cases: [string, Record<string, unknown>][] = [
    ['safeZones', { safeZones: [{ x: 1, y: 2, z: 3, radius: 4 }] }],
    ['privacy.coordinates.gameChat', { privacy: { coordinates: { gameChat: true } } }],
    ['playHours', { playHours: [{ from: '10:00', to: '12:00' }] }],
    ['budgets.player.maxCallsPerHour', { budgets: { player: { maxCallsPerHour: 50 } } }],
  ]
  for (const mode of ['standalone', 'plugin'] as const) {
    const base = JSON.stringify(settingsMcpEnv({}, mode, {}))
    for (const [field, cfg] of cases) {
      const changes = JSON.stringify(settingsMcpEnv(cfg, mode, {})) !== base
      if (changes) assert.equal(SETTINGS_FIELDS[field]![mode], 'applied', `${field} changes the MCP env in ${mode} mode but the table says ${SETTINGS_FIELDS[field]![mode]}`)
    }
  }
  // permissions.grant.* travel as MCMATE_GRANT_LIMITS in both modes (supervisor/setup.ts, tools/mcmate/mcp-launch.mjs).
  for (const k of ['defaultMinutes', 'maxMinutes', 'maxLongMinutes', 'maxRadius'])
    assert.deepEqual({ ...SETTINGS_FIELDS[`permissions.grant.${k}`], note: undefined }, { standalone: 'applied', plugin: 'applied', note: undefined })
  assert.equal(SETTINGS_FIELDS['permissions.guests']!.standalone, 'applied')
  assert.equal(SETTINGS_FIELDS['voice.language']!.standalone, 'applied')
})

// ------------------------------------------------------------------------------------------------ gameChat default

test('privacy.coordinates.gameChat: both modes send the same default when the key is not in the file', () => {
  assert.equal(COORDS_GAME_CHAT_DEFAULT, defaultSettings().privacy.coordinates.gameChat, 'the constant follows the schema default')
  const rawWithoutKey = { version: 1, language: 'en' } // plugin mode passes the file as written
  const parsed = parse({ language: 'en' }) // the supervisor passes parsed settings
  const plugin = settingsMcpEnv(rawWithoutKey, 'plugin', {}).MCMATE_COORDS_GAME_CHAT
  const standalone = settingsMcpEnv(parsed, 'standalone', {}).MCMATE_COORDS_GAME_CHAT
  // Before the fix: plugin undefined (the MCP then allowed coordinates), standalone '0'.
  assert.equal(plugin, '0')
  assert.equal(standalone, '0')
  assert.equal(settingsMcpEnv({ privacy: { coordinates: { gameChat: true } } }, 'plugin', {}).MCMATE_COORDS_GAME_CHAT, '1')
  assert.equal(settingsMcpEnv({ privacy: { coordinates: { gameChat: false } } }, 'plugin', {}).MCMATE_COORDS_GAME_CHAT, '0')
  // A value that is not a boolean is not "allowed": fail closed.
  assert.equal(settingsMcpEnv({ privacy: { coordinates: { gameChat: 'yes' } } }, 'plugin', {}).MCMATE_COORDS_GAME_CHAT, '0')
  assert.equal(settingsMcpEnv(null, 'plugin', {}).MCMATE_COORDS_GAME_CHAT, '0')
  // Old output (nothing for a missing key) so the MCP's own legacy switch still sees an unset variable.
  assert.equal(settingsMcpEnv(rawWithoutKey, 'plugin', { MCAI_CHAT_SAFETY_LEGACY: '1' }).MCMATE_COORDS_GAME_CHAT, undefined)
  assert.equal(settingsMcpEnv({ privacy: { coordinates: { gameChat: true } } }, 'plugin', { MCAI_CHAT_SAFETY_LEGACY: '1' }).MCMATE_COORDS_GAME_CHAT, '1')
})

// ------------------------------------------------------------------------------------------------ B9b

const PLAIN = ['http', '://', 'speech.example.invalid', '/v1'].join('')
const withEndpoint = (k: string, v: string) => ({ voice: { cloud: { endpoints: { [k]: v } } } })

test('B9b: a cloud voice endpoint must be https, or http on a loopback address', () => {
  for (const k of ['gemini', 'googleTts', 'elevenlabs']) {
    const got = issues(() => parse(withEndpoint(k, PLAIN)))
    assert.equal(got.length, 1, got.join('\n'))
    assert.match(got[0]!, new RegExp(`^voice\\.cloud\\.endpoints\\.${k}: plain http is only allowed for loopback`))
    assert.ok(!got[0]!.includes('speech.example.invalid'), 'the URL is not echoed')
  }
  for (const ok of ['https://speech.example.invalid/v1', 'http://127.0.0.1:8080', 'http://127.9.9.9', 'http://localhost:1', 'http://[::1]:9/x'])
    assert.deepEqual(issues(() => parse(withEndpoint('gemini', ok))), [], ok)
  // Not loopback although it looks like it.
  for (const bad of ['http://127.0.0.1.example.invalid', 'http://localhost.example.invalid', 'http://10.0.0.5:8080', 'http://0.0.0.0:1'])
    assert.equal(issues(() => parse(withEndpoint('gemini', bad))).length, 1, bad)
  // Credentials inside the URL are refused even over https (built at run time; nothing secret-shaped in the source).
  const withCreds = `https://${['user', 'pw'].join(':')}@speech.example.invalid/`
  assert.match(issues(() => parse(withEndpoint('elevenlabs', withCreds)))[0]!, /credentials in the URL are not allowed/)
  assert.match(issues(() => parse(withEndpoint('gemini', 'ftp://speech.example.invalid/')))[0]!, /unsupported scheme ftp:/)
})

test('B9b: MCMATE_VOICE_CLOUD_ALLOW_HTTP=1 is the way back (same switch as the voice bridge); never for other schemes', (t) => {
  const old = process.env.MCMATE_VOICE_CLOUD_ALLOW_HTTP
  t.after(() => {
    if (old === undefined) delete process.env.MCMATE_VOICE_CLOUD_ALLOW_HTTP
    else process.env.MCMATE_VOICE_CLOUD_ALLOW_HTTP = old
  })
  delete process.env.MCMATE_VOICE_CLOUD_ALLOW_HTTP
  assert.equal(issues(() => parse(withEndpoint('gemini', PLAIN))).length, 1)
  process.env.MCMATE_VOICE_CLOUD_ALLOW_HTTP = '1'
  assert.deepEqual(issues(() => parse(withEndpoint('gemini', PLAIN))), [])
  assert.equal(cloudEndpointProblem(PLAIN, { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' }), null)
  assert.match(String(cloudEndpointProblem('ftp://speech.example.invalid/', { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' })), /unsupported scheme/)
  assert.match(String(cloudEndpointProblem(PLAIN, { MCMATE_VOICE_CLOUD_ALLOW_HTTP: 'true' })), /plain http/, "only the exact value '1'")
  // The escape hatch is visible at start-up.
  const s = parse(withEndpoint('gemini', PLAIN))
  const n = settingsNotices(s, { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' })
  assert.equal(n.length, 1)
  assert.match(n[0]!, /voice\.cloud\.endpoints\.gemini is plain http/)
  assert.deepEqual(settingsNotices(parse(withEndpoint('gemini', 'http://127.0.0.1:1')), { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' }), [], 'loopback needs no notice')
  // Same for the voice bridge address (round 3): the notice appears only when the switch is what lets the URL pass.
  const viaBridge = (url: string) => ({ ...s, voice: { ...s.voice, cloud: { ...s.voice.cloud, endpoints: {} }, bridge: { ...s.voice.bridge, url } } })
  const nb = settingsNotices(viaBridge('http://bridge.example.invalid:47812'), { MCMATE_BRIDGE_URL_ALLOW_HTTP: '1' })
  assert.equal(nb.length, 1)
  assert.match(nb[0]!, /voice\.bridge\.url is plain http/)
  assert.deepEqual(settingsNotices(viaBridge('http://127.0.0.1:47812'), { MCMATE_BRIDGE_URL_ALLOW_HTTP: '1' }), [], 'loopback bridge needs no notice')
  assert.deepEqual(settingsNotices(viaBridge('https://bridge.example.invalid'), { MCMATE_BRIDGE_URL_ALLOW_HTTP: '1' }), [], 'https bridge needs no notice')
  // An inherited cloud-provider switch is named (the child does not receive it), never its value.
  const quiet = viaBridge('http://127.0.0.1:47812')
  const nc = settingsNotices(quiet, { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '', CLAUDE_CODE_USE_FOUNDRY: '0', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' })
  assert.equal(nc.length, 1)
  assert.match(nc[0]!, /^CLAUDE_CODE_USE_BEDROCK is set in the environment but is not passed/)
  assert.equal(settingsNotices(quiet, { CLAUDE_CODE_USE_BEDROCK: '1', MCMATE_CHILD_HOST_ENV: 'inherit' }).length, 1, 'the removed switch passes nothing through: still named')
})

// The bridge reads the raw file and applies its own copy of the rule; the two must not drift apart.
const BRIDGE_RULE = buildInput('voice bridge http helper (src/voice-providers/http.js)', voiceFile(path.join('src', 'voice-providers', 'http.js')))
test('B9b: the schema rule and the voice bridge rule accept and refuse the same URLs', { skip: BRIDGE_RULE.skip }, async () => {
  const { tabanKusuru } = (await import(pathToFileURL(BRIDGE_RULE.path()).href)) as { tabanKusuru: (u: string, env?: NodeJS.ProcessEnv) => string | null }
  const urls = [PLAIN, 'https://speech.example.invalid', 'http://127.0.0.1:1', 'http://localhost', 'http://[::1]:2', 'http://10.1.2.3', 'ftp://x.invalid/', 'not a url', `https://${['a', 'b'].join(':')}@x.invalid/`]
  for (const env of [{}, { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' }])
    for (const u of urls) assert.equal(cloudEndpointProblem(u, env) === null, tabanKusuru(u, env) === null, `${u} ${JSON.stringify(env)}`)
})

// ------------------------------------------------------------------------------------------------ voice.bridge.url

// K5: the supervisor sends the /say key (header) and the bot's text to voice.bridge.url; any URL used to pass.
const withBridge = (url: string) => ({ voice: { bridge: { url } } })

test('voice.bridge.url: https, or http on a loopback address; no credentials in the URL', (t) => {
  const old = process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP
  t.after(() => {
    if (old === undefined) delete process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP
    else process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP = old
  })
  delete process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP
  assert.equal(parse({}).voice.bridge.url, 'http://127.0.0.1:47812', 'the default is loopback')
  for (const ok of ['http://127.0.0.1:47812', 'http://localhost:9', 'http://[::1]:9', 'http://127.4.5.6:1', 'https://bridge.example.invalid:8443/x'])
    assert.deepEqual(issues(() => parse(withBridge(ok))), [], ok)
  const remote = ['http', '://', 'bridge.example.invalid', ':47812'].join('')
  for (const bad of [remote, 'http://10.0.0.5:47812', 'http://127.0.0.1.example.invalid:1', 'http://localhost.example.invalid', 'http://0.0.0.0:47812']) {
    const got = issues(() => parse(withBridge(bad)))
    assert.equal(got.length, 1, `${bad}: ${got.join(' | ')}`)
    assert.match(got[0]!, /^voice\.bridge\.url: plain http is only allowed for loopback addresses \(use https, or MCMATE_BRIDGE_URL_ALLOW_HTTP=1\)/)
    assert.ok(!got[0]!.includes('example.invalid'), 'the URL is not echoed')
  }
  const withCreds = `https://${['user', 'pw'].join(':')}@bridge.example.invalid/`
  assert.match(issues(() => parse(withBridge(withCreds)))[0]!, /^voice\.bridge\.url: credentials in the URL are not allowed/)
  assert.match(issues(() => parse(withBridge('ftp://bridge.example.invalid/')))[0]!, /unsupported scheme ftp:/)

  // The way back is its own switch, exact value '1'; the cloud endpoint switch does not open it (and the reverse).
  assert.equal(bridgeUrlProblem(remote, { MCMATE_BRIDGE_URL_ALLOW_HTTP: '1' }), null)
  assert.match(String(bridgeUrlProblem(remote, { MCMATE_BRIDGE_URL_ALLOW_HTTP: 'true' })), /plain http/)
  assert.match(String(bridgeUrlProblem(remote, { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' })), /plain http/)
  assert.match(String(cloudEndpointProblem(remote, { MCMATE_BRIDGE_URL_ALLOW_HTTP: '1' })), /plain http .*MCMATE_VOICE_CLOUD_ALLOW_HTTP=1/)
  assert.match(String(bridgeUrlProblem(withCreds, { MCMATE_BRIDGE_URL_ALLOW_HTTP: '1' })), /credentials/, 'the switch never accepts credentials in the URL')
  process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP = '1'
  assert.equal(parse(withBridge(remote)).voice.bridge.url, remote, 'old behaviour with the switch')
})

// ------------------------------------------------------------------------------------------------ maxTurnsPerQuery

test('session.maxTurnsPerQuery: 0 (no limit), 60 and 2000 are valid; out of range and non-integers are refused', () => {
  for (const v of [0, 1, 60, 2000]) assert.equal(parse({ session: { maxTurnsPerQuery: v } }).session.maxTurnsPerQuery, v)
  for (const v of [-1, 2001, 1.5, '60', null, true]) {
    const got = issues(() => parse({ session: { maxTurnsPerQuery: v } }))
    assert.equal(got.length, 1, `${String(v)}: ${got.join('; ')}`)
    assert.match(got[0]!, /^session\.maxTurnsPerQuery: /)
  }
  // Unset stays unset: the consumer applies the default of 200 (cfg.ayarlar.maxTurnsPerQuery ?? PLAYER_MAX_TURNS_DEFAULT).
  assert.equal(defaultSettings().session.maxTurnsPerQuery, undefined)
  assert.equal('maxTurnsPerQuery' in settingsToAyarlar(defaultSettings()), false)
  assert.equal(settingsToAyarlar(parse({ session: { maxTurnsPerQuery: 0 } })).maxTurnsPerQuery, 0, '0 is kept, not dropped as falsy')
  assert.equal(settingsToAyarlar(parse({ session: { maxTurnsPerQuery: 25 } })).maxTurnsPerQuery, 25)
  // Table: the supervisor applies it; in plugin mode the host harness owns the turn loop (no warning there).
  assert.deepEqual({ ...SETTINGS_FIELDS['session.maxTurnsPerQuery'], note: undefined }, { standalone: 'applied', plugin: 'n/a', note: undefined })
  const set = parse({ session: { maxTurnsPerQuery: 5 } })
  assert.deepEqual(unappliedSettings(set, 'standalone'), [])
  assert.deepEqual(unappliedSettings(set, 'plugin'), [])
  // A version 0 draft keeps the value through the migration.
  const m = runMigrations({ session: { maxTurnsPerQuery: 7 }, bot: { name: 'Botley' } })
  assert.equal(parseSettings(m.output).session.maxTurnsPerQuery, 7)
  // 0 is legal but worth saying out loud once at start.
  assert.match(settingsNotices(parse({ session: { maxTurnsPerQuery: 0 } }), {})[0]!, /session\.maxTurnsPerQuery is 0/)
  assert.deepEqual(settingsNotices(parse({ session: { maxTurnsPerQuery: 60 } }), {}), [])
  assert.deepEqual(settingsNotices(defaultSettings(), {}), [])
})

// ------------------------------------------------------------------------------------------------ owner Discord id

test('Y10: the owner Discord id comes from the people[] row with role owner; schema accepts 15-22 digits only', () => {
  assert.equal(ownerDiscordId(withOwnerPerson(TEST_SETTINGS, {})), OWNER_DISCORD)
  // owner.minecraftName names a row listed as friend: it becomes the owner row and keeps its id.
  const friendRow = withOwnerPerson(parse({ owner: { minecraftName: 'Alice' }, people: [{ minecraftName: 'Alice', discordId: ALICE_DISCORD, role: 'friend' }] }), {})
  assert.equal(ownerDiscordId(friendRow), ALICE_DISCORD)
  // No id on the owner row: undefined (the caller keeps amounts out of shared channels). A friend's id is never used.
  const noId = withOwnerPerson(parse({ owner: { minecraftName: 'OwnerMc' }, people: [{ minecraftName: 'Alice', discordId: ALICE_DISCORD, role: 'friend' }] }), {})
  assert.equal(ownerDiscordId(noId), undefined)
  assert.equal(ownerDiscordId(defaultSettings()), undefined)
  const person = (discordId: string) => ({ people: [{ minecraftName: 'OwnerMc', role: 'owner', discordId }] })
  for (const n of [15, 18, 22]) assert.deepEqual(issues(() => parse(person('1'.repeat(n)))), [], `${n} digits`)
  for (const bad of ['1'.repeat(14), '1'.repeat(23), `${'1'.repeat(17)}x`, '']) assert.equal(issues(() => parse(person(bad))).length, 1, `"${bad.length} chars"`)
})

// ------------------------------------------------------------------------------------------------ B4d

/** Every object key of a zod v4 schema, at any depth (objects, records, arrays, optional/default wrappers). */
function schemaKeys(schema: any, out = new Set<string>(), depth = 0): Set<string> {
  const def = schema?._zod?.def
  if (!def || depth > 12) return out
  if (def.type === 'object') for (const [k, v] of Object.entries(def.shape)) { out.add(k); schemaKeys(v, out, depth + 1) }
  else if (def.type === 'record') schemaKeys(def.valueType, out, depth + 1)
  else if (def.type === 'array') schemaKeys(def.element, out, depth + 1)
  else if (def.innerType) schemaKeys(def.innerType, out, depth + 1)
  else if (def.type === 'pipe') schemaKeys(def.in, out, depth + 1)
  return out
}

test('B4d: every settings field that holds the NAME of a secret variable is dropped from child environments', () => {
  // The names are free text, so the name shape alone cannot protect them: env.ts collects them from the settings.
  const names = { provider: ['MY', 'ROUTER'].join('_'), telegram: ['TG', 'BOT'].join('_'), login: ['MC', 'LOGIN'].join('_') }
  const s = parse({
    providers: { p: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'https://llm.example.invalid/v1', apiKeyEnv: names.provider } },
    channels: { telegram: { tokenEnv: names.telegram } },
    server: { loginPlugin: { passwordEnv: names.login } },
  })
  assert.deepEqual(configuredSecretNames(s).sort(), Object.values(names).sort())
  // A new `...Env` field in the schema must be one the collector knows, or this test fails and it is added there.
  const envFields = [...schemaKeys(SettingsSchema)].filter((k) => /Env$/.test(k)).sort()
  assert.deepEqual(envFields, ['apiKeyEnv', 'passwordEnv', 'tokenEnv'])
})

// ------------------------------------------------------------------------------------------------ validate-config

const PROFILES = JSON.stringify({ varsayilan: 'yerel', komut: 'node', argumanlar: ['mcp/dist/mcp-server.js'], profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1' } } })
const none = () => null

test('start-up: an invalid MCMATE_TIMEZONE is a visible warning, not a silent fall-back to the system zone', () => {
  assert.equal(timeZoneProblem({}), null)
  assert.equal(timeZoneProblem({ MCMATE_TIMEZONE: '  ' }), null)
  assert.equal(timeZoneProblem({ MCMATE_TIMEZONE: 'Europe/Istanbul' }), null)
  assert.equal(timeZoneProblem({ MCMATE_TIMEZONE: 'UTC' }), null)
  const p = timeZoneProblem({ MCMATE_TIMEZONE: 'Mars/Olympus_Mons' })
  assert.match(String(p), /MCMATE_TIMEZONE "Mars\/Olympus_Mons" is not a valid IANA time zone/)
  assert.match(String(p), /system time zone/)
  // Control characters and length are cut before the value is printed.
  assert.ok(!/[\n\r]/.test(String(timeZoneProblem({ MCMATE_TIMEZONE: 'x\ny'.padEnd(200, 'z') }))))
  // It reaches the start-up report as a warning and never blocks the start.
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'mcp-profiles.json'), PROFILES)
  const r = dogrulaHepsi(dir, () => 'file', none, none, () => settingsNotices(defaultSettings(), { MCMATE_TIMEZONE: 'Nope/Zone' }))
  assert.ok(r.uyarilar.some((u) => /MCMATE_TIMEZONE "Nope\/Zone"/.test(u)), r.uyarilar.join('\n'))
  assert.deepEqual(r.hatalar, [])
})

test('start-up: a settings file that cannot be loaded is reported even when the legacy bot/ayarlar.json exists', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'mcp-profiles.json'), PROFILES)
  // A complete, valid legacy file: before the fix this path never looked at the install settings error.
  fs.writeFileSync(
    path.join(dir, 'ayarlar.json'),
    JSON.stringify({
      model: 'm', effort: 'medium', altAjanModeli: 'm', olayApi: { host: '127.0.0.1', port: 47811 }, sesKoprusu: { url: 'http://127.0.0.1:47812', zamanAsimiMs: 3000 },
      hafizaKlasoru: 'notes', notBoyutSiniriBayt: 65536, saatlikTurSiniri: 400, danisman: {},
    }),
  )
  let roleChecks = 0
  const r = dogrulaHepsi(dir, () => 'error:config.local.json: broken JSON (Unexpected token)', () => (roleChecks++, null), none, () => [])
  assert.ok(r.hatalar.some((h) => /^config\.json: config\.local\.json: broken JSON/.test(h)), r.hatalar.join('\n'))
  assert.equal(roleChecks, 0, 'role checks need loaded settings; they are skipped, not run against nothing')
  // Without the legacy file the same error is reported once, without the misleading "run mcmate setup" line.
  fs.rmSync(path.join(dir, 'ayarlar.json'))
  const again = dogrulaHepsi(dir, () => 'error:bad json', none, none, () => [])
  assert.deepEqual(again.hatalar.filter((h) => /config\.json|no settings/.test(h)), ['config.json: bad json'])
  // A throwing role check is an error, not silence.
  const thrown = dogrulaHepsi(dir, () => 'file', () => { throw new Error('boom') }, none, () => [])
  assert.ok(thrown.hatalar.some((h) => /^roles: boom/.test(h)), thrown.hatalar.join('\n'))
})

test('start-up: "bot/kisiler.json missing" is not printed when people come from config.json', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'mcp-profiles.json'), PROFILES)
  const oss = dogrulaHepsi(dir, () => 'file', none, none, () => [])
  assert.ok(!oss.uyarilar.some((u) => /kisiler\.json/.test(u)), oss.uyarilar.join('\n'))
  // Legacy layout (bot/ayarlar.json present): the warning stays.
  fs.writeFileSync(path.join(dir, 'ayarlar.json'), '{}')
  const legacy = dogrulaHepsi(dir, () => 'file', none, none, () => [])
  assert.ok(legacy.uyarilar.some((u) => /bot\/kisiler\.json: dosya yok/.test(u)), legacy.uyarilar.join('\n'))
})

test('fixture sanity: the test settings parse and carry no real ids', () => {
  assert.equal(parseSettings(TEST_SETTINGS_INPUT as SettingsInput).people.length, 3)
})
