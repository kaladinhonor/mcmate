// Görev 31 F2-14: one decision table for grant_permission (fixtures/g31-yetki-cases.json), run against both modes:
//   - standalone: the compiled supervisor (who is verified: event-queue resolveChatIdentity; which message opens the
//     request: supervisor/events izinPenceresiAcar, a stop never reaches the model; role: access.can; decision:
//     permissions.decide with turn binding);
//   - plugin: the compiled MCP server (who is verified: the hub's verifySender; which message opens the request:
//     mcp/plugin-wiring pluginFriendMessage / pluginGameEvent; who may grant: access.namesWith('grantAccess'), the list
//     `mcmate mcp` writes into MCMATE_GRANT_LIMITS "granters"; decision: plugin-mode pluginGrantDenial).
// Both must give the table's answer in every row. No shared module (MIMARI 20 is after the release): this test is the
// contract. A missing build skips (MCMATE_TEST_REQUIRE_BUILD=1 makes it an error).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MCP_DIST, SUP_DIST, importSup } from './layout.mjs'
import { verifySender } from '../mcmate/event-hub.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TABLE = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'g31-yetki-cases.json'), 'utf8'))
const MIN = 60_000

/** Imports a compiled MCP module, or null when it is not built (an error when the build is required). */
async function importMcp(rel) {
  const file = path.join(MCP_DIST, rel)
  if (!fs.existsSync(file)) {
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${file} (run npm run build)`)
    return null
  }
  return import(pathToFileURL(file).href)
}

const SOURCE = { discord: 'discord_text', voice: 'discord_voice', chat: 'chat', game: 'game' }
const HUB_SOURCE = { discord: 'discord', voice: 'voice', chat: 'chat' }
const idOf = (who) => TABLE.settings.people.find((p) => p.minecraftName === who)?.identities?.telegram ?? '999'
const chatBody = (who) => ({ source: 'chat', channel: 'telegram', userRef: `telegram:${idOf(who)}`, text: 'x' })

async function loadModes() {
  const perm = await importSup('permissions.js')
  const access = await importSup('access.js')
  const ev = await importSup('supervisor/events.js')
  const eq = await importSup('event-queue.js')
  const status = await importSup('status.js')
  const plugin = await importMcp('plugin-mode.js')
  const wiring = await importMcp('mcp/plugin-wiring.js')
  const guard = await importMcp('plugin-mode-guard.js')
  const intent = await importSup('grant-intent.js')
  if (!perm || !access || !ev || !eq || !status || !plugin || !wiring || !guard || !intent) return null
  return { perm, access, ev, eq, status, plugin, wiring, guard, intent }
}

/**
 * The settings as the supervisor's schema hands them to access.js: permissions present, no role = friend. A role the
 * schema does not know (the fixture's "Guest" typo) is read as a guest here, the same answer access.namesWith gives
 * (identity is still resolved from the raw people list, as event-queue chatPersonFor reads it).
 */
const ROLES = ['owner', 'trusted', 'friend', 'guest']
const accessSettings = (s) => ({
  owner: s.owner,
  people: s.people.map((p) => ({ ...p, role: ROLES.includes(p.role ?? 'friend') ? (p.role ?? 'friend') : 'guest', permissions: p.permissions ?? [] })),
  permissions: s.permissions ?? {},
})

/** A fixture grant as grant_permission input: grantedBy, x,y,z and the optional dimension and radius. */
const grantInput = (g) => ({ grantedBy: g.by, x: g.at[0], y: g.at[1], z: g.at[2], ...(g.dimension !== undefined ? { dimension: g.dimension } : {}), ...(g.radius !== undefined ? { radius: g.radius } : {}) })

/** Standalone: the supervisor's turn with these events, then decide() per grant. */
function standalone(m, c) {
  const s = TABLE.settings
  const sa = accessSettings(s)
  const names = TABLE.names
  const now = Date.now()
  m.perm.clearHumanRequests()
  m.perm.setTurnBinding({ isOwner: (u) => m.access.roleOf(u, sa) === 'owner' })
  m.perm.setRoleCheck((u, p) => m.access.can(u, p, sa))
  m.perm.turnBegin()
  c.events.forEach((e, i) => {
    const source = SOURCE[e.channel]
    let user, verified
    if (e.channel === 'game') {
      // A verified in-game whisper of a configured person (the MCP's signed identity).
      verified = m.eq.chatPersonFor(s.people, chatBody(e.who).userRef) !== undefined
      user = e.who
    } else {
      const r = m.eq.resolveChatIdentity(m.eq.parseEvent(chatBody(e.who), now), s.people)
      verified = r.dogrulandi === true
      user = verified ? r.user : undefined
    }
    const perms = verified ? m.access.permissionsOf(m.access.roleOf(user, sa), user, sa) : undefined
    // pushEvent: a verified "stop" from a person with the stop permission is handled without the model (no turn event).
    if (verified && perms.has('stop') && m.status.durIstegiMi(e.text, names)) return
    const window = verified && perms.has('command') && m.ev.izinPenceresiAcar(source, e.text, names)
    // Görev 33 (D01): the grant request: an explicit permission sentence, and the place from memory it names.
    const grant = window && m.ev.izinTalebiAcar(source, e.text, names)
    const place = grant && c.places ? m.intent.grantPlaceIn(e.text, TABLE.places) : undefined
    m.perm.turnAddEvent({ olayId: `${c.name}#${i}`, source, user, verified, human: true, perms, window, grant, ...(place ? { place } : {}), at: now - e.ageMin * MIN })
  })
  const out = c.grants.map((g) => m.perm.decide(`mcp__${m.perm.MINECRAFT_SERVER}__grant_permission`, { kind: 'area', ...grantInput(g), radius: g.radius ?? 4 }, {}).behavior === 'allow')
  m.perm.clearHumanRequests()
  m.perm.setRoleCheck(null)
  return out
}

/** Plugin: the MCP's guard and wiring fed by the hub's verification, then pluginGrantDenial per grant. */
function plugin(m, c) {
  const s = TABLE.settings
  const base = 50_000_000
  let clock = base
  const granters = m.access.namesWith('grantAccess', s).map((n) => n.toLowerCase())
  const guard = new m.plugin.PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0, granters }, () => clock)
  const memory = { listLocations: () => (c.places ? TABLE.places : []) }
  const ctx = { pluginGuard: guard, pluginQueue: new m.plugin.EventQueue(), plugin: { botName: TABLE.names[0] }, pluginHalt: async () => undefined, memory }
  const { pluginFriendMessage, pluginGameEvent } = m.wiring.createPluginEvents(ctx)
  for (const e of c.events) {
    clock = base - e.ageMin * MIN
    const v = verifySender(chatBody(e.who), s.people)
    if (e.channel === 'game') {
      pluginGameEvent({ kind: 'whisper', user: e.who, priority: 'next', data: { friend: v.verifiedFriend, identityVerified: true, message: e.text } })
      continue
    }
    // The hub client hands verified voice/Discord/chat messages to the wiring as channel messages.
    if (v.verifiedFriend && HUB_SOURCE[e.channel]) pluginFriendMessage(v.user, e.text, 'channel')
  }
  clock = base
  return c.grants.map((g) => m.plugin.pluginGrantDenial(guard, grantInput(g)) === undefined)
}

test('G31 yetki contract: standalone and plugin mode give the table\'s answer in every row', async (t) => {
  const m = await loadModes()
  if (!m) return t.skip('supervisor or MCP not built')
  assert.ok(TABLE.cases.length >= 15)
  for (const c of TABLE.cases) {
    const want = c.grants.map((g) => g.allow)
    assert.deepEqual(standalone(m, c), want, `standalone: ${c.name}`)
    assert.deepEqual(plugin(m, c), want, `plugin: ${c.name}`)
  }
})

test('G31 yetki contract: the greeting rule is the same in both modes (supervisor selamMi = MCP isGreeting)', async (t) => {
  const m = await loadModes()
  if (!m) return t.skip('supervisor or MCP not built')
  const names = TABLE.names
  for (const text of TABLE.greetings) {
    assert.equal(m.plugin.isGreeting(text, names), m.ev.selamMi(text, names), `greeting: ${JSON.stringify(text)}`)
    // A channel message opens the request in both modes alike (the stop and greeting rules together).
    assert.equal(m.plugin.opensGrantWindow(text, names), m.ev.izinTalebiAcar('discord_text', text, names), `request: ${JSON.stringify(text)}`)
  }
})

// V-FIX-YETKI: "leave the game" never opened the supervisor's window (cikisIstegiMi) but did open the plugin one.
test('G31 yetki contract: the leave rule is the same in both modes (supervisor cikisIstegiMi = MCP isQuitRequest) and opens no request', async (t) => {
  const m = await loadModes()
  if (!m) return t.skip('supervisor or MCP not built')
  assert.equal(typeof m.guard.isQuitRequest, 'function', 'plugin-mode-guard exports isQuitRequest')
  for (const names of [TABLE.names, []]) {
    for (const text of TABLE.leaves) {
      const quit = m.status.cikisIstegiMi(text, names)
      assert.equal(m.guard.isQuitRequest(text, names), quit, `leave: ${JSON.stringify(text)} (names ${names.length})`)
      assert.equal(m.plugin.opensGrantWindow(text, names), m.ev.izinTalebiAcar('discord_text', text, names), `request: ${JSON.stringify(text)}`)
      if (quit) assert.equal(m.plugin.opensGrantWindow(text, names), false, `a leave request opens no window: ${JSON.stringify(text)}`)
    }
  }
})

test('G31 yetki contract: the two leave-rule copies carry the same pattern and word lists (supervisor status.ts, MCP plugin-mode-guard.ts)', () => {
  const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
  const supFile = path.join(path.dirname(SUP_DIST), 'src', 'status.ts')
  const mcpFile = path.join(path.dirname(MCP_DIST), 'src', 'plugin-mode-guard.ts')
  if (!fs.existsSync(supFile) || !fs.existsSync(mcpFile)) assert.fail(`missing ${supFile} or ${mcpFile}`)
  const sup = read(supFile)
  const mcp = read(mcpFile)
  const pick = (src, name) => new RegExp(`^(?:export )?const ${name}(?:: [^=]+)? = (.+?);?\\s*$`, 'm').exec(src)?.[1]
  for (const name of ['CIKIS_KALIP', 'DUR_BOT', 'AD_EKI']) {
    assert.ok(pick(sup, name), `status.ts: const ${name} not found`)
    assert.equal(pick(mcp, name), pick(sup, name), `plugin-mode-guard.ts ${name} differs from status.ts`)
  }
  // The supervisor builds its leave filler from the stop filler (CIKIS_DOLGU = new Set(DUR_DOLGU)); the MCP copy spells the list out.
  assert.equal(pick(sup, 'CIKIS_DOLGU'), 'new Set(DUR_DOLGU)', 'status.ts CIKIS_DOLGU is still the Turkish stop filler')
  assert.equal(pick(mcp, 'CIKIS_DOLGU'), `new Set(${pick(sup, 'DUR_DOLGU')})`, 'plugin-mode-guard.ts CIKIS_DOLGU differs from status.ts DUR_DOLGU')
})
