// Gorev 20 A3 / A18(1) / A46(1)(5): chat safety runs on the text the server would actually see,
// account commands are recognised with a plugin namespace, every public command is scanned for
// coordinates, and secrets in Turkish auth commands / API keys are masked.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COORDS_GAME_CHAT_ALLOW_VALUES, chatSafetyDenial, containsCoordinates, coordinatesAllowedInGameChat, isAuthCommand, normalizeChatForSafety } from './chat-safety.js'
import { maskSecrets } from './secrets.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import { MockBody } from './core-fixtures.js'

test('A3: format codes and invisible characters cannot hide an account command or coordinates', () => {
  for (const message of ['\u200b/login hunter2', '§a/login hunter2', '§z/register a a', ' \u202e/login x', '\ufeff/l secret']) {
    assert.equal(chatSafetyDenial(message, { strict: false })?.code, 'AUTH_COMMAND_DENIED', JSON.stringify(message))
  }
  assert.equal(chatSafetyDenial('10§z0 6§z4 -20§z0', { strict: true })?.code, 'CHAT_COORDINATES_BLOCKED')
  assert.equal(containsCoordinates('10§z0 6§z4 -20§z0'), true)
  assert.equal(normalizeChatForSafety('§a/say\u200b hi'), '/say hi')
  // Ordinary chat is unchanged.
  assert.equal(chatSafetyDenial('hello there, need wood?', { strict: true }), undefined)
  assert.equal(chatSafetyDenial('I have 3 apples', { strict: true }), undefined)
})

test('A18(1): namespaced auth commands, public commands and z-before-x pairs are caught', () => {
  assert.equal(isAuthCommand('/authme:login pw'), true)
  assert.equal(isAuthCommand('/AuthMe:register a a'), true)
  assert.equal(isAuthCommand('/minecraft:say hi'), false)
  for (const message of ['/essentials:msg Bob 100 64 -200', '/me 100 64 -200', '/say x 10 z 20', 'z: -40 x: 120', '/broadcast base at 100 64 -200', '/minecraft:tell Bob 1 2 3']) {
    assert.equal(chatSafetyDenial(message, { strict: true })?.code, 'CHAT_COORDINATES_BLOCKED', message)
  }
  // A command that is not public text keeps working.
  assert.equal(chatSafetyDenial('/spawn', { strict: true }), undefined)
})

test('A3: policy slash-command rule sees the cleaned text (allowCommands:false)', async () => {
  const inner = new MockBody()
  const body = new PolicyBody(inner, { ...defaultAgentPolicy, allowCommands: false })
  const result = await body.executePrimitive({ type: 'chat', message: '\u200b/gamemode creative' } as any)
  assert.equal(result.ok, false)
  assert.match(String(result.message), /Slash commands are disabled/)
})

test('A3: MCAI_CHAT_SAFETY_LEGACY=1 restores the raw-text check', () => {
  process.env.MCAI_CHAT_SAFETY_LEGACY = '1'
  try {
    assert.equal(chatSafetyDenial('\u200b/login hunter2', { strict: false }), undefined)
    assert.equal(chatSafetyDenial('/authme:login pw', { strict: false }), undefined)
  } finally { delete process.env.MCAI_CHAT_SAFETY_LEGACY }
})

test('A46(1): Turkish and namespaced auth commands, event keys and api keys are masked', () => {
  const cases: Array<[string, RegExp]> = [
    ['/kayit Abc12345 Abc12345', /Abc12345/],
    ['/giris Abc12345', /Abc12345/],
    ['/sifre eski123 yeni456', /eski123|yeni456/],
    ['/authme:login Secret99', /Secret99/],
    ['x-mcmate-event-key: 0123456789abcdef0123456789abcdef', /0123456789abcdef/],
    ['x-mcmate-cancel-key: 0123456789abcdef0123456789abcdef', /0123456789abcdef/],
    ['x-mcai-olay: 0123456789abcdef0123456789abcdef', /0123456789abcdef/],
    ['api_' + 'key=sk-test-abcdefghijkl', /sk-test/],
    ['{"api' + 'Key":"sk-abcdefghijkl"}', /sk-abcdef/]
  ]
  for (const [input, leaked] of cases) assert.doesNotMatch(maskSecrets(input), leaked, input)
  assert.equal(maskSecrets('/login pw1 pw1'), '/login *** ***')
})

test('A46(5): no raw zero-width/bidi characters in MCP sources (escapes only)', () => {
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const raw = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts') && raw.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(srcDir, full))
    }
  }
  walk(srcDir)
  assert.deepEqual(offenders, [])
})

test('K8: MCMATE_COORDS_GAME_CHAT allows coordinates only with an affirmative value; false / no / off and unknown values block', () => {
  const allowed = (value: string, extra: NodeJS.ProcessEnv = {}): boolean => coordinatesAllowedInGameChat({ MCMATE_COORDS_GAME_CHAT: value, ...extra })
  assert.deepEqual([...COORDS_GAME_CHAT_ALLOW_VALUES], ['1', 'true', 'yes', 'on'])
  for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) assert.equal(allowed(v), true, `${JSON.stringify(v)} allows`)
  // before the fix every one of these was read as "allowed" (anything but '0')
  for (const v of ['false', 'FALSE', 'no', 'off', 'disabled', 'null', '2', '00', 'evet']) assert.equal(allowed(v), false, `${JSON.stringify(v)} blocks`)
  assert.equal(allowed('0'), false)
  // plugin mode does not change the reading of a set variable
  assert.equal(allowed('false', { MCMATE_PLUGIN_MODE: '1' }), false)
  assert.equal(allowed('yes', { MCMATE_PLUGIN_MODE: '1' }), true)
  // an unset or blank variable keeps the existing rule (allowed outside plugin mode, blocked in it)
  assert.equal(coordinatesAllowedInGameChat({}), true)
  assert.equal(coordinatesAllowedInGameChat({ MCMATE_COORDS_GAME_CHAT: '  ' }), true)
  assert.equal(coordinatesAllowedInGameChat({ MCMATE_COORDS_GAME_CHAT: '', MCMATE_PLUGIN_MODE: '1' }), false)
  // rollback: MCAI_CHAT_SAFETY_LEGACY=1 restores "anything but 0 allows"
  assert.equal(allowed('false', { MCAI_CHAT_SAFETY_LEGACY: '1' }), true)
  assert.equal(allowed('0', { MCAI_CHAT_SAFETY_LEGACY: '1' }), false)
  // end to end through the denial used by the chat tools
  const before = process.env.MCMATE_COORDS_GAME_CHAT
  try {
    process.env.MCMATE_COORDS_GAME_CHAT = 'false'
    assert.equal(chatSafetyDenial('base is at 120 64 -340', { strict: false })?.code, 'CHAT_COORDINATES_BLOCKED')
    process.env.MCMATE_COORDS_GAME_CHAT = 'true'
    assert.equal(chatSafetyDenial('base is at 120 64 -340', { strict: false }), undefined)
  } finally {
    if (before === undefined) delete process.env.MCMATE_COORDS_GAME_CHAT
    else process.env.MCMATE_COORDS_GAME_CHAT = before
  }
})
