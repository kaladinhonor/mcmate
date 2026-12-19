// Görev 31 (A-YETKI): grant_permission bound to the request, one table for both modes, removed permission switches.
//  - C2 / revision 1: the grant is bound to the person's newest window-opening request in the turn (at most 5
//    minutes); a later greeting or "stop" does not renew it; one request covers one spot (the same spot again passes,
//    so the PreToolUse hook and canUseTool asking twice both pass; another spot needs a new request).
//  - C1 / revision 2: access.ts namesWith(perm, cfg) = the names `can()` answers yes for (role table, people[].permissions,
//    the owner), from a parsed or a raw settings file; `mcmate mcp` passes it to plugin mode.
//  - 2c: a role that is not owner/trusted/friend (a typo, "Guest", "admin") is a guest in chatPersonFor.
//  - 7e: MCMATE_WEB_PANEL_OWNER_FALLBACK=0 works in the supervisor as in the voice bridge.
//  - Removed: MCMATE_PERMISSION_WINDOW_LEGACY, MCMATE_GAME_GRANT_WINDOW, MCMATE_GUEST_TOOLS_LEGACY (g20-w5-security),
//    MCMATE_ROLE_GATE_ADVISOR, MCMATE_LOCKS_LEGACY_SHAPES (g26-locks), MCMATE_APPROVAL_PLAN_BIND (g11-approval).
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clearHumanRequests, decide, noteHumanRequest, setRoleCheck, setTurnBinding, turArastirmaIzni, turnAddEvent, turnBegin } from '../permissions.js'
import * as access from '../access.js'
import { can } from '../access.js'
import * as events from '../supervisor/events.js'
import { chatPersonFor } from '../event-queue.js'
import type { Permission } from '../settings/schema.js'

const MIN = 60_000
const GRANT = 'mcp__minecraft__grant_permission'
const grant = (by: string, x = 10, ek: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) =>
  decide(GRANT, { kind: 'area', x, y: 64, z: 10, radius: 4, grantedBy: by, ...ek }, env)
const ALL: ReadonlySet<Permission> = new Set(['command', 'stop', 'quit', 'gui', 'give', 'grantAccess', 'advisor', 'research', 'manage'])

function fresh(): void {
  clearHumanRequests()
  setRoleCheck(null)
  setTurnBinding({})
  turnBegin()
}
const request = (olayId: string, user: string, agoMs: number, window = true, perms: ReadonlySet<Permission> = ALL) =>
  turnAddEvent({ olayId, source: 'discord_text', user, verified: true, human: true, perms, window, grant: window, at: Date.now() - agoMs }) // Görev 33: a request here is an explicit permission sentence

test('G31 yetki: a greeting does not renew the request; the grant needs the request itself to be at most 5 minutes old', () => {
  fresh()
  request('e1', 'Owner', 6 * MIN)
  request('e2', 'Owner', 2 * MIN, false) // "selam" in the same turn
  assert.equal(grant('Owner').behavior, 'deny', 'the request is 6 minutes old; the greeting does not count')
  request('e3', 'Owner', 1 * MIN)
  assert.equal(grant('Owner').behavior, 'allow', 'a new request')
  clearHumanRequests()
})

test('G31 yetki: one request covers one spot; the same call asked twice passes twice; a new request opens a new spot', () => {
  fresh()
  request('e1', 'Owner', 1 * MIN)
  assert.equal(grant('Owner', 10).behavior, 'allow')
  assert.equal(grant('Owner', 10).behavior, 'allow', 'the PreToolUse hook and canUseTool ask the same call twice')
  const other = grant('Owner', 50)
  assert.equal(other.behavior, 'deny', 'another spot from the same request')
  assert.match((other as { message: string }).message, /one spot|another spot/i)
  request('e2', 'Owner', 0)
  assert.equal(grant('Owner', 50).behavior, 'allow', 'a new request from the same person')
  assert.equal(grant('Owner', 10).behavior, 'deny', 'the new request is bound to its own spot')
  clearHumanRequests()
})

test('V-FIX-YETKI 3: one request, one spot counts the dimension: the same x,y,z in another dimension needs a new request', () => {
  fresh()
  request('e1', 'Owner', 1 * MIN)
  assert.equal(grant('Owner', 10, { dimension: 'overworld' }).behavior, 'allow')
  assert.equal(grant('Owner', 10, { dimension: 'minecraft:overworld' }).behavior, 'allow', 'the same dimension written with its namespace')
  const nether = grant('Owner', 10, { dimension: 'the_nether' })
  assert.equal(nether.behavior, 'deny', 'the same x,y,z in the nether, same request')
  assert.match((nether as { message: string }).message, /one spot|another spot/i)
  assert.equal(grant('Owner', 10).behavior, 'deny', 'no dimension (the current one) is not taken as the written one')
  request('e2', 'Owner', 0)
  assert.equal(grant('Owner', 10, { dimension: 'the_nether' }).behavior, 'allow', 'a new request')
  clearHumanRequests()
})

test('V-FIX-YETKI 5: a radius over the limit is refused with the one-request-one-spot rule, not "give several grants"', () => {
  fresh()
  request('e1', 'Owner', 1 * MIN)
  const r = grant('Owner', 10, { radius: 99 })
  assert.equal(r.behavior, 'deny')
  const msg = (r as { message: string }).message
  assert.doesNotMatch(msg, /birkaç ayrı izin|several/i, msg)
  assert.match(msg, /16/)
  assert.match(msg, /yeni|new request|ask/i, 'each further spot needs a new request from the person')
  assert.equal(grant('Owner', 10).behavior, 'allow', 'the refused grant did not bind the request')
  clearHumanRequests()
})

test('G31 yetki: the 0.1.0 input shape (no request id) still works', () => {
  fresh()
  request('e1', 'Owner', 0)
  const r = decide(GRANT, { kind: 'container', x: 1, y: 2, z: 3, grantedBy: 'Owner' }, {})
  assert.equal(r.behavior, 'allow')
  assert.equal((r as { updatedInput: Record<string, unknown> }).updatedInput.expiresInMinutes, 120, 'default duration added as before')
  clearHumanRequests()
})

test('G31 yetki: MCMATE_PERMISSION_WINDOW_LEGACY is ignored (no global 5-minute window for any message)', () => {
  fresh()
  noteHumanRequest('Owner') // what the old switch recorded for every message, a greeting included
  request('e1', 'Owner', 0, false)
  assert.equal(grant('Owner', 10, {}, { MCMATE_PERMISSION_WINDOW_LEGACY: '1' }).behavior, 'deny')
  clearHumanRequests()
})

test('G31 yetki: the role table still decides who may grant (friend no, owner yes)', () => {
  fresh()
  const s = { owner: { minecraftName: 'Owner' }, people: [{ minecraftName: 'Bob', role: 'friend' as const, permissions: [] }], permissions: {} } as any
  setRoleCheck((u, p) => can(u, p, s))
  request('e1', 'Bob', 0)
  request('e2', 'Owner', 0)
  assert.equal(grant('Bob').behavior, 'deny')
  assert.equal(grant('Owner').behavior, 'allow')
  clearHumanRequests()
})

test('G31 yetki: izinPenceresiAcar: only voice, Discord or a chat channel; never a greeting, a stop or in-game chat', () => {
  const opens = (events as any).izinPenceresiAcar as (source: string, text: string, names: readonly string[]) => boolean
  assert.equal(typeof opens, 'function')
  const names = ['Botley']
  for (const source of ['discord_text', 'discord_voice', 'chat']) {
    assert.equal(opens(source, 'sandığımı açabilirsin', names), true, source)
    assert.equal(opens(source, 'selam Botley', names), false, `${source} greeting`)
    assert.equal(opens(source, 'Botley dur', names), false, `${source} stop`)
    assert.equal(opens(source, 'oyundan çık', names), false, `${source} quit`)
  }
  const saved = process.env.MCMATE_GAME_GRANT_WINDOW
  process.env.MCMATE_GAME_GRANT_WINDOW = '1'
  try {
    assert.equal(opens('game', 'sandığımı açabilirsin', names), false, 'in game, the removed switch set')
  } finally {
    if (saved === undefined) delete process.env.MCMATE_GAME_GRANT_WINDOW
    else process.env.MCMATE_GAME_GRANT_WINDOW = saved
  }
})

test('G31 yetki: MCMATE_ROLE_GATE_ADVISOR is ignored (the advisor and research permissions stay applied)', () => {
  fresh()
  const friend: ReadonlySet<Permission> = new Set(['command', 'stop', 'quit', 'gui', 'give'])
  request('e1', 'Bob', 0, true, friend)
  const off = { MCMATE_ROLE_GATE_ADVISOR: '0' }
  assert.equal(turArastirmaIzni(off), false, 'no research permission in this turn')
  assert.equal(decide('mcp__bot__ask_advisor', { reason: 'x' }, off).behavior, 'deny', 'no advisor permission in this turn')
  clearHumanRequests()
})

// ---------------------------------------------------------------------------------------------- namesWith

const namesWith = (perm: Permission, cfg: unknown): string[] => (access as any).namesWith(perm, cfg)

test('G31 yetki access: namesWith(grantAccess) = the names can() says yes for (default table, custom rows, people permissions)', () => {
  const settings = {
    owner: { minecraftName: 'Boss' },
    people: [
      { minecraftName: 'Boss', role: 'owner' },
      { minecraftName: 'Co_Owner', role: 'owner' },
      { minecraftName: 'Pal', role: 'friend' },
      { minecraftName: 'Tru', role: 'trusted' },
      { minecraftName: 'Keeper', role: 'friend', permissions: ['grantAccess'] },
      { minecraftName: 'Visitor', role: 'guest', permissions: ['grantAccess'] },
    ],
    permissions: {},
  }
  assert.deepEqual(namesWith('grantAccess', settings), ['Boss', 'Co_Owner', 'Keeper'])
  for (const p of settings.people) assert.equal(namesWith('grantAccess', settings).includes(p.minecraftName), can(p.minecraftName, 'grantAccess', settings as any), p.minecraftName)
  // A custom row: trusted may grant.
  const custom = { ...settings, permissions: { roles: { trusted: ['command', 'grantAccess'] } } }
  assert.deepEqual(namesWith('grantAccess', custom), ['Boss', 'Co_Owner', 'Tru', 'Keeper'])
  assert.deepEqual(namesWith('command', settings), ['Boss', 'Co_Owner', 'Pal', 'Tru', 'Keeper'])
  // The owner alone (no people), names compared without case, no duplicates.
  assert.deepEqual(namesWith('grantAccess', { owner: { minecraftName: 'Solo' } }), ['Solo'])
  assert.deepEqual(namesWith('grantAccess', { owner: { minecraftName: 'Solo' }, people: [{ minecraftName: 'SOLO', role: 'owner' }] }), ['Solo'])
})

test('G31 yetki access: namesWith reads a raw settings file defensively; a wrong role is a guest', () => {
  for (const cfg of [undefined, null, {}, 'x', { people: 'x' }, { people: [null, 7, 'a'] }, { owner: 'x' }, { owner: { minecraftName: 'bad name!' } }, { permissions: { roles: 'x' } }])
    assert.deepEqual(namesWith('grantAccess', cfg), [], JSON.stringify(cfg))
  const raw = {
    owner: { minecraftName: 'Boss' },
    people: [
      { minecraftName: 'Typo', role: 'Owner' },
      { minecraftName: 'Admin', role: 'admin', permissions: ['grantAccess'] },
      { minecraftName: 'NoRole', permissions: ['grantAccess', 'fly'] },
      { minecraftName: 'Weird', role: 'friend', permissions: 'grantAccess' },
    ],
    permissions: { roles: { friend: 'all', trusted: ['grantAccess', 'nonsense'] } },
  }
  assert.deepEqual(namesWith('grantAccess', raw), ['Boss', 'NoRole'], 'no role = friend (schema default); unknown roles are guests')
})

// ---------------------------------------------------------------------------------------------- identities

test('G31 2c: chatPersonFor: a role that is not owner, trusted or friend is a guest (bridge rule)', () => {
  const people = [
    { minecraftName: 'Ok', role: 'friend', identities: { telegram: '1' } },
    { minecraftName: 'NoRole', identities: { telegram: '2' } },
    { minecraftName: 'Typo', role: 'Guest', identities: { telegram: '3' } },
    { minecraftName: 'Admin', role: 'admin', identities: { telegram: '4' } },
    { minecraftName: 'Gst', role: 'guest', identities: { telegram: '5' } },
  ]
  assert.equal(chatPersonFor(people, 'telegram:1')?.minecraftName, 'Ok')
  assert.equal(chatPersonFor(people, 'telegram:2')?.minecraftName, 'NoRole')
  for (const id of ['3', '4', '5']) assert.equal(chatPersonFor(people, `telegram:${id}`), undefined, id)
})

test('G31 7e: MCMATE_WEB_PANEL_OWNER_FALLBACK=0 turns the web panel owner fallback off in the supervisor too', () => {
  const people = [{ minecraftName: 'Owner', role: 'owner' }, { minecraftName: 'Alice', role: 'friend' }]
  const saved = process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK
  try {
    delete process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK
    assert.equal(chatPersonFor(people, 'web:panel')?.minecraftName, 'Owner', 'default: the panel is the owner')
    process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK = '0'
    assert.equal(chatPersonFor(people, 'web:panel'), undefined, 'strict: a guest without identities.web')
    assert.equal(chatPersonFor([...people.slice(1), { minecraftName: 'Owner', role: 'owner', identities: { web: 'panel' } }], 'web:panel')?.minecraftName, 'Owner', 'an explicit mapping still works')
  } finally {
    if (saved === undefined) delete process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK
    else process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK = saved
  }
})
