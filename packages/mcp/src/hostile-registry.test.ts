// Gorev 18 U3: every 26.3 "Hostile mobs" registry entry is either a known hostile or a reasoned exception,
// so a new hostile mob in a later version (26.4) turns this test red.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { hostileNames, hostileRegistryIgnored } from './body/shared.js'
import { defendableHostiles, rangedHostiles } from './reflexes.js'

const require = createRequire(import.meta.url)

test('hostileNames covers the 26.3 hostile registry (or a reasoned exception)', () => {
  const mcData = require('minecraft-data')('26.3')
  const hostile = (mcData.entitiesArray as Array<{ name: string, category?: string }>).filter((e) => e.category === 'Hostile mobs').map((e) => e.name)
  assert.ok(hostile.length > 20, `registry has hostile mobs (${hostile.length})`)
  const missing = hostile.filter((n) => !hostileNames.has(n) && !(n in hostileRegistryIgnored))
  assert.deepEqual(missing, [], `hostile mobs neither listed nor excused: ${missing.join(', ')}`)
})

test('new hostiles: zombie villager stays a cure target, breeze is ranged, creaking is not fought', () => {
  for (const n of ['zombie_villager', 'breeze', 'creaking', 'illusioner', 'parched']) assert.ok(hostileNames.has(n), n)
  assert.equal(defendableHostiles.has('zombie_villager'), false)
  assert.equal(defendableHostiles.has('creaking'), false)
  assert.ok(rangedHostiles.has('breeze'))
})
