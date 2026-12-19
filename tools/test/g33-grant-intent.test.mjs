// Görev 33 (D01, D02): one grant rule in code, in both modes.
//   D01: only an explicit permission sentence opens a grant_permission request (positive recognition; nothing is asked
//        back). The rule lives in two twin files with the same text (supervisor/src/grant-intent.ts,
//        minecraft-agent-mcp/src/grant-intent.ts); both decide the shared sentence set fixtures/grant-corpus.json. A
//        sentence that names a place from memory binds the request to that place.
//   D02: the same event handed over again (or an older one) never clears the spot the request's first grant bound.
// The full decision table for both modes is tools/test/g31-yetki-contract.test.mjs. A missing build skips
// (MCMATE_TEST_REQUIRE_BUILD=1 makes it an error).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MCP_DIST, SUP_DIST, importSup } from './layout.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORPUS = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'grant-corpus.json'), 'utf8'))
const MIN = 60_000

async function importMcp(rel) {
  const file = path.join(MCP_DIST, rel)
  if (!fs.existsSync(file)) {
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${file} (run npm run build)`)
    return null
  }
  return import(pathToFileURL(file).href)
}

async function load() {
  const sup = await importSup('grant-intent.js')
  const mcp = await importMcp('grant-intent.js')
  const perm = await importSup('permissions.js')
  const ev = await importSup('supervisor/events.js')
  const plugin = await importMcp('plugin-mode.js')
  const wiring = await importMcp('mcp/plugin-wiring.js')
  if (!sup || !mcp || !perm || !ev || !plugin || !wiring) return null
  return { sup, mcp, perm, ev, plugin, wiring }
}

test('G33 D01: the two grant-intent files are the same text (supervisor and MCP twins)', () => {
  const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
  const sup = path.join(path.dirname(SUP_DIST), 'src', 'grant-intent.ts')
  const mcp = path.join(path.dirname(MCP_DIST), 'src', 'grant-intent.ts')
  assert.ok(fs.existsSync(sup) && fs.existsSync(mcp), `missing ${sup} or ${mcp}`)
  assert.equal(read(mcp), read(sup))
})

test('G33 D01: only explicit permission sentences open a request, in both twins and both channel rules', async (t) => {
  const m = await load()
  if (!m) return t.skip('supervisor or MCP not built')
  assert.ok(CORPUS.opens.length >= 20 && CORPUS.closed.length >= 30)
  const wrong = []
  for (const [name, isGrant] of [['supervisor', m.sup.isGrantSentence], ['mcp', m.mcp.isGrantSentence]]) {
    for (const s of CORPUS.opens) if (isGrant(s) !== true) wrong.push(`${name} missed "${s}"`)
    for (const s of CORPUS.closed) if (isGrant(s) !== false) wrong.push(`${name} opened "${s}"`)
  }
  // The full channel rules (with the stop, greeting and leave rules) agree with the corpus too.
  for (const s of CORPUS.opens) {
    if (!m.plugin.opensGrantWindow(s, ['Botley'])) wrong.push(`plugin opensGrantWindow missed "${s}"`)
    if (!m.ev.izinTalebiAcar('discord_text', s, ['Botley'])) wrong.push(`supervisor izinTalebiAcar missed "${s}"`)
    if (m.ev.izinTalebiAcar('game', s, ['Botley'])) wrong.push(`in-game chat opened "${s}"`)
  }
  for (const s of CORPUS.closed) {
    if (m.plugin.opensGrantWindow(s, ['Botley'])) wrong.push(`plugin opensGrantWindow opened "${s}"`)
    if (m.ev.izinTalebiAcar('discord_text', s, ['Botley'])) wrong.push(`supervisor izinTalebiAcar opened "${s}"`)
  }
  assert.deepEqual(wrong, [])
})

test('G33 D01: a place from memory named in the sentence is found (longest name, Turkish endings, no "evet" for "ev")', async (t) => {
  const m = await load()
  if (!m) return t.skip('supervisor or MCP not built')
  for (const c of CORPUS.places.cases) {
    for (const [name, mod] of [['supervisor', m.sup], ['mcp', m.mcp]]) {
      assert.equal(mod.grantPlaceIn(c.text, CORPUS.places.list)?.name ?? null, c.place, `${name}: "${c.text}"`)
    }
  }
})

/** Plugin mode: the MCP guard and wiring, a hub channel message with its event id and epoch. */
function pluginSetup(m) {
  let clock = 10_000_000
  const guard = new m.plugin.PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0, granters: ['owner'] }, () => clock)
  const ctx = { pluginGuard: guard, pluginQueue: new m.plugin.EventQueue(), plugin: { botName: 'Botley' }, pluginHalt: async () => undefined, memory: { listLocations: () => CORPUS.places.list } }
  const { pluginFriendMessage } = m.wiring.createPluginEvents(ctx)
  const grant = (x, y, z, extra = {}) => m.plugin.pluginGrantDenial(guard, { grantedBy: 'Owner', x, y, z, ...extra })
  return { guard, pluginFriendMessage, grant, tick: (ms) => { clock += ms }, now: () => clock }
}

test('G33 D01 plugin: the request is bound to the person, the hub event, its channel and a named place', async (t) => {
  const m = await load()
  if (!m) return t.skip('supervisor or MCP not built')
  const p = pluginSetup(m)
  p.pluginFriendMessage('Owner', 'Canın kaç?', 'channel', p.now(), { eventId: 7, epoch: 'e1', channel: 'discord' })
  assert.ok(p.grant(10, 64, 10), 'small talk opens nothing')
  p.pluginFriendMessage('Owner', 'evin sandığını kullanabilirsin', 'channel', p.now(), { eventId: 8, epoch: 'e1', channel: 'discord' })
  const r = p.guard.grantRequestOf('owner')
  assert.equal(r.eventId, 8)
  assert.equal(r.channel, 'discord')
  assert.equal(r.place?.name, 'ev')
  assert.match(p.grant(10, 64, 10)?.message ?? '', /named the place "ev"/, 'far from the named place')
  assert.equal(p.grant(103, 64, -42), undefined, 'at the named place')
  p.tick(5 * MIN + 1)
  assert.ok(p.grant(103, 64, -42), 'expired after 5 minutes')
})

test('G33 D02 plugin: the same hub event again, or an older one, keeps the spot the first grant bound', async (t) => {
  const m = await load()
  if (!m) return t.skip('supervisor or MCP not built')
  const p = pluginSetup(m)
  const at = p.now()
  p.pluginFriendMessage('Owner', 'sandığımı açabilirsin', 'channel', at, { eventId: 20, epoch: 'e1', channel: 'discord' })
  assert.equal(p.grant(10, 64, 10), undefined, 'first spot')
  assert.ok(p.grant(50, 64, 50), 'another spot is refused')
  p.pluginFriendMessage('Owner', 'sandığımı açabilirsin', 'channel', at, { eventId: 20, epoch: 'e1', channel: 'discord' })
  assert.ok(p.grant(50, 64, 50), 'the same event again does not free the request')
  p.pluginFriendMessage('Owner', 'eve girebilirsin', 'channel', at - 1000, { eventId: 19, epoch: 'e1', channel: 'discord' })
  assert.ok(p.grant(50, 64, 50), 'an older event does not replace it')
  // Codex's repeat (no event id): the same user, text and time twice.
  const q = pluginSetup(m)
  q.pluginFriendMessage('Owner', 'sandığımı açabilirsin', 'channel', q.now())
  assert.equal(q.grant(10, 64, 10), undefined)
  q.pluginFriendMessage('Owner', 'sandığımı açabilirsin', 'channel', q.now())
  assert.ok(q.grant(50, 64, 50), 'the same message at the same time again keeps the spot')
  // A newer explicit sentence is a new request.
  p.tick(1000)
  p.pluginFriendMessage('Owner', 'fırını da açabilirsin', 'channel', p.now(), { eventId: 21, epoch: 'e1', channel: 'discord' })
  assert.equal(p.grant(50, 64, 50), undefined, 'a newer request binds a new spot')
})

/** Standalone: the supervisor's turn binding and decide(). */
function standaloneGrant(m, x, y, z, extra = {}) {
  return m.perm.decide(`mcp__${m.perm.MINECRAFT_SERVER}__grant_permission`, { kind: 'area', radius: 4, grantedBy: 'Owner', x, y, z, ...extra }, {})
}

test('G33 D01 standalone: the grant records the event and channel in its note; a named place binds it', async (t) => {
  const m = await load()
  if (!m) return t.skip('supervisor or MCP not built')
  const perms = new Set(['command', 'stop', 'grantAccess', 'give'])
  m.perm.clearHumanRequests()
  m.perm.setTurnBinding({ isOwner: () => true })
  m.perm.setRoleCheck(() => true)
  try {
    m.perm.turnBegin()
    const text = 'evin sandığını kullanabilirsin'
    const place = m.sup.grantPlaceIn(text, CORPUS.places.list)
    m.perm.turnAddEvent({ olayId: 'ev-1', source: 'discord_text', user: 'Owner', verified: true, human: true, perms, window: true, grant: m.ev.izinTalebiAcar('discord_text', text, []), place, at: Date.now() })
    assert.equal(standaloneGrant(m, 10, 64, 10).behavior, 'deny', 'far from the named place')
    const ok = standaloneGrant(m, 103, 64, -42)
    assert.equal(ok.behavior, 'allow')
    assert.match(ok.updatedInput.note, /request ev-1 via discord_text at ev/)
    // Small talk afterwards opens the item window but neither renews nor replaces the grant request.
    m.perm.turnAddEvent({ olayId: 'ev-2', source: 'discord_text', user: 'Owner', verified: true, human: true, perms, window: true, grant: m.ev.izinTalebiAcar('discord_text', 'Canın kaç?', []), at: Date.now() })
    assert.match(standaloneGrant(m, 103, 64, -42).updatedInput?.note ?? '', /request ev-1/)
  } finally {
    m.perm.clearHumanRequests()
    m.perm.setRoleCheck(null)
  }
})

test('G33 D02 standalone: the same event again, or an older one, keeps the spot the first grant bound', async (t) => {
  const m = await load()
  if (!m) return t.skip('supervisor or MCP not built')
  const perms = new Set(['command', 'stop', 'grantAccess', 'give'])
  const add = (olayId, at, text = 'sandığımı açabilirsin') => m.perm.turnAddEvent({ olayId, source: 'discord_text', user: 'Owner', verified: true, human: true, perms, window: true, grant: m.ev.izinTalebiAcar('discord_text', text, []), at })
  m.perm.clearHumanRequests()
  m.perm.setTurnBinding({ isOwner: () => true })
  m.perm.setRoleCheck(() => true)
  try {
    m.perm.turnBegin()
    const now = Date.now()
    add('e-10', now - 1000)
    assert.equal(standaloneGrant(m, 10, 64, 10).behavior, 'allow')
    assert.equal(standaloneGrant(m, 50, 64, 50).behavior, 'deny')
    add('e-10', now - 1000)
    assert.equal(standaloneGrant(m, 50, 64, 50).behavior, 'deny', 'the same event again')
    add('e-09', now - 2000, 'eve girebilirsin')
    assert.equal(standaloneGrant(m, 50, 64, 50).behavior, 'deny', 'an older event')
    add('e-11', now)
    assert.equal(standaloneGrant(m, 50, 64, 50).behavior, 'allow', 'a newer request binds a new spot')
    // Without turn binding (no supervisor) the kept request follows the same rule.
    m.perm.clearHumanRequests()
    m.perm.setRoleCheck(() => true)
    m.perm.noteHumanRequest('Owner', now - 1000, { olayId: 'n-1', source: 'chat', grant: true })
    assert.equal(standaloneGrant(m, 10, 64, 10).behavior, 'allow')
    m.perm.noteHumanRequest('Owner', now - 1000, { olayId: 'n-1', source: 'chat', grant: true })
    assert.equal(standaloneGrant(m, 50, 64, 50).behavior, 'deny', 'no turn binding: the same event again')
    m.perm.noteHumanRequest('Owner', now - 500, { olayId: 'n-2', source: 'chat', grant: false })
    assert.equal(standaloneGrant(m, 50, 64, 50).behavior, 'deny', 'a later message without a permission sentence keeps the request')
  } finally {
    m.perm.clearHumanRequests()
    m.perm.setRoleCheck(null)
  }
})
