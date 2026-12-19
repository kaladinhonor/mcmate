// Görev 15 EK 2: owner / friend / guest role table and its enforcement at the event entry and in the grant/give locks.
import { TEST_SETTINGS } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_ROLE_PERMISSIONS, OWNER_ONLY, can, permissionsOf, roleOf } from '../access.js'
import { loadAyarlar } from '../config.js'
import { formatEvent, parseEvent } from '../event-queue.js'
import { clearHumanRequests, decide } from '../permissions.js'
import { Supervisor } from '../supervisor.js'
import { loadKisiler } from '../people.js'

const s0 = TEST_SETTINGS as any

test('roles: owner from settings, people roles, unknown = guest; owner-only permissions', () => {
  assert.equal(roleOf('ownermc', s0), 'owner')
  assert.equal(roleOf('Bob', s0), 'friend')
  assert.equal(roleOf('Stranger', s0), 'guest')
  assert.equal(roleOf(undefined, s0), 'guest')
  for (const p of OWNER_ONLY) {
    assert.equal(can('OwnerMc', p, s0), true, `owner: ${p}`)
    assert.equal(can('Bob', p, s0), false, `friend: ${p}`)
  }
  for (const p of ['command', 'stop', 'quit', 'give'] as const) assert.equal(can('Bob', p, s0), true, `friend: ${p}`)
  assert.equal(permissionsOf('guest', 'Stranger', s0).size, 0, 'guests only chat')
  assert.deepEqual([...DEFAULT_ROLE_PERMISSIONS.guest], [])
  assert.equal(permissionsOf('owner', undefined, s0).has('manage'), true)
})

test('roles: settings rows replace defaults, people[].permissions add (never for guests)', () => {
  const s = { ...s0, permissions: { ...s0.permissions, roles: { friend: ['command'] } }, people: s0.people.map((p: any) => (p.minecraftName === 'Alice' ? { ...p, permissions: ['grantAccess'] } : p)) }
  assert.equal(can('Bob', 'stop', s), false, 'row replaced')
  assert.equal(can('Alice', 'grantAccess', s), true, 'person extra')
  const g = { ...s, people: [...s.people, { minecraftName: 'Gus', role: 'guest', permissions: ['command'], sttAliases: [] }] }
  assert.equal(can('Gus', 'command', g), false)
})

test('roles in the supervisor: owner label, friend may not grant areas, owner may; guest stop is chat only', () => {
  clearHumanRequests()
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-roles-'))
  const sup = new Supervisor({ ayarlar: loadAyarlar(), mcp: null, logDir, syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0 })
  const id = (mc: string) => loadKisiler().find((k) => k.mc === mc)!.discordId!
  const grant = (by: string) => decide('mcp__minecraft__grant_permission', { kind: 'container', x: 1, y: 2, z: 3, grantedBy: by }).behavior
  sup.pushEvent(parseEvent({ source: 'discord_text', discordId: id('OwnerMc'), text: 'you can open my chest for Bob' }))
  const ownerEvent = sup.queue.shift()!
  // Görev 20 A2(3): izin penceresi aktif tura bağlı; olay modele verilince (eventStream) turun yetkilisi olur.
  sup.modeleVerildi(ownerEvent)
  assert.equal(ownerEvent.rol, 'owner')
  assert.match(formatEvent(ownerEvent), /OwnerMc \((owner|sahip)\): you can open my chest/)
  assert.equal(grant('OwnerMc'), 'allow')
  sup.pushEvent(parseEvent({ source: 'discord_text', discordId: id('Bob'), text: 'let Alice use my farm' }))
  const friendEvent = sup.queue.shift()!
  sup.modeleVerildi(friendEvent)
  assert.equal(friendEvent.rol, 'friend')
  assert.doesNotMatch(formatEvent(friendEvent), /\(friend\)/, 'friends keep the plain label')
  assert.equal(grant('Bob'), 'deny', 'grantAccess is owner-only')
  // A guest's "stop" is not a model-less stop: it reaches the model as guest chat.
  const r = sup.pushEvent(parseEvent({ source: 'discord_text', discordId: '999999999999999999', user: 'Mallory', text: 'dur' }))
  assert.equal(r.modelsizDur, undefined)
  clearHumanRequests()
})
