// Görev 31 (C5) contract: the voice bridge's coordinate rule (packages/voice/src/coords.js, private ses/src/coords.js)
// is a twin of the MCP rule (minecraft-agent-mcp/src/chat-safety.ts normalizeChatForSafety + containsCoordinates).
// 1. both give the same answer on the same sample set;
// 2. the bridge mask leaves no text either copy still reads as coordinates.
// V-FIX-YETKI: a third copy in the supervisor (supervisor/src/discord-mcp.ts koordinatIceriyor), which refuses a Discord
// MCP send_message with coordinates when privacy.coordinates.discord is false; it must agree with the other two.
// The MCP copy is compiled code: without a build that arm is skipped out loud; with MCMATE_TEST_REQUIRE_BUILD=1 a missing
// build fails the test (same rule as the other twin contracts, layout.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MCP_DIST, SUP_DIST, VOICE_SRC, importSup, importVoice } from './layout.mjs'

const voice = await importVoice('coords.js')
const MCP_FILE = path.join(MCP_DIST, 'chat-safety.js')
let mcp = null
if (fs.existsSync(MCP_FILE)) mcp = await import(pathToFileURL(MCP_FILE).href)
else if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${MCP_FILE} (run npm run build)`)
const MCP_SKIP = mcp ? false : 'the MCP server is not built (run its build; MCMATE_TEST_REQUIRE_BUILD=1 makes this a failure)'
const sup = await importSup('discord-mcp.js')
const SUP_SKIP = sup ? false : 'the supervisor is not built (run its build; MCMATE_TEST_REQUIRE_BUILD=1 makes this a failure)'

const YES = [
  'base 120 64 -40', '120 64 -40', '120, 64, -40', '120;64;-40', '-12.5/70/300', '120|64|-40', 'at 1 2 3.', 'Konum: Dünya X 121 Y 64 Z -340',
  'x: 120 z: -40', 'X=120 Y=64 Z=-40', 'x 120, z -40', 'z: -40 x: 120', 'z=-40, x=120', 'koordinat: 120 -40', 'kordinat 120,-40',
  'coords: 5 7', 'coordinates=5, 7', 'konumum 12 34', 'cords 1 2', 'xyz 1 2', 'at 10§z0 6§z4 -20§z0', '1\u200b20 64 -40', 'line one\n120 64 -40',
  'come to 100 70 200!', '(120, 64, -40)', '+120 +64 -40',
]
const NO = [
  '', 'Elmas kazmayı sandığa koydum.', 'I have 12 logs and 3 bread', 'Canım 20 üzerinden 14.', 'v0.1.0', '2026-12-19 10:00',
  'a1 2 3', '1 2', 'x 120', 'konum yok', 'room 12b 3 4c', '12345678901 2 3', 'version 1.2.3', 'x: 120 then a long walk past the river z: -40',
]

test('twin: the bridge copy agrees with the MCP copy on every sample', { skip: MCP_SKIP }, () => {
  for (const s of [...YES, ...NO]) {
    assert.equal(voice.containsCoordinates(s), mcp.containsCoordinates(s), JSON.stringify(s))
    assert.equal(voice.normalizeForCoordinates(s), mcp.normalizeChatForSafety(s), `normalize ${JSON.stringify(s)}`)
  }
})

test('twin: the sample sets mean what they say (bridge copy)', () => {
  for (const s of YES) assert.equal(voice.containsCoordinates(s), true, JSON.stringify(s))
  for (const s of NO) assert.equal(voice.containsCoordinates(s), false, JSON.stringify(s))
})

test('mask: no masked text is read as coordinates by either copy; text without coordinates is unchanged', () => {
  for (const s of YES) {
    const m = voice.maskCoordinates(s, '[hidden]')
    assert.equal(voice.containsCoordinates(m), false, `${JSON.stringify(s)} -> ${JSON.stringify(m)}`)
    if (mcp) assert.equal(mcp.containsCoordinates(m), false, `MCP: ${JSON.stringify(s)} -> ${JSON.stringify(m)}`)
  }
  for (const s of NO) assert.equal(voice.maskCoordinates(s, '[hidden]'), s, JSON.stringify(s))
})

test('source: the bridge copy carries the MCP number and separator patterns unchanged', () => {
  const ts = fs.readFileSync(path.join(MCP_DIST, '..', 'src', 'chat-safety.ts'), 'utf8')
  const js = fs.readFileSync(path.join(VOICE_SRC, 'coords.js'), 'utf8')
  for (const name of ['NUMBER', 'SEP']) {
    const pick = (src) => new RegExp(`const ${name} = (String\\.raw\`[^\`]*\`)`).exec(src)?.[1]
    assert.ok(pick(ts), `${name} in chat-safety.ts`)
    assert.equal(pick(js), pick(ts), `${name} is the same text in both copies`)
  }
})

test('twin: the supervisor Discord MCP copy agrees with the bridge copy on every sample', { skip: SUP_SKIP }, () => {
  for (const s of [...YES, ...NO]) {
    assert.equal(sup.koordinatIceriyor(s), voice.containsCoordinates(s), JSON.stringify(s))
    assert.equal(sup.koordinatMetni(s), voice.normalizeForCoordinates(s), `normalize ${JSON.stringify(s)}`)
  }
})

test('source: the supervisor copy carries the MCP number and separator patterns unchanged', () => {
  const ts = fs.readFileSync(path.join(MCP_DIST, '..', 'src', 'chat-safety.ts'), 'utf8')
  const sv = fs.readFileSync(path.join(SUP_DIST, '..', 'src', 'discord-mcp.ts'), 'utf8')
  for (const name of ['NUMBER', 'SEP']) {
    const pick = (src) => new RegExp(`const ${name} = (String\\.raw\`[^\`]*\`)`).exec(src)?.[1]
    assert.ok(pick(sv), `${name} in discord-mcp.ts`)
    assert.equal(pick(sv), pick(ts), `${name} is the same text in both copies`)
  }
})
