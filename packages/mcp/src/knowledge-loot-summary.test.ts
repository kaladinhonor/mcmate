import test from 'node:test'
import assert from 'node:assert/strict'
import { describeCondition, lootTableItems, summarizeLootTable } from './knowledge/loot-summary.js'

const SILK_NEW = { condition: 'minecraft:match_tool', predicate: { predicates: { 'minecraft:enchantments': [{ enchantments: 'minecraft:silk_touch', levels: { min: 1 } }] } } }
const SILK_OLD = { condition: 'minecraft:match_tool', predicate: { enchantments: [{ enchantment: 'minecraft:silk_touch', levels: { min: 1 } }] } }
const SURVIVES = { condition: 'minecraft:survives_explosion' }

function oreTable(silk: unknown): unknown {
  return {
    type: 'minecraft:block',
    pools: [{
      rolls: 1,
      entries: [{
        type: 'minecraft:alternatives',
        children: [
          { type: 'minecraft:item', name: 'minecraft:test_ore', conditions: [silk] },
          {
            type: 'minecraft:item', name: 'minecraft:test_gem',
            conditions: [SURVIVES],
            functions: [
              { function: 'minecraft:apply_bonus', enchantment: 'minecraft:fortune', formula: 'minecraft:ore_drops' },
              { function: 'minecraft:explosion_decay' }
            ]
          }
        ]
      }]
    }]
  }
}

for (const [label, silk] of [['1.21 predicate form', SILK_NEW], ['old enchantments form', SILK_OLD]] as const) {
  test(`silk touch alternatives (${label})`, () => {
    const s = summarizeLootTable('blocks/test_ore', oreTable(silk))
    assert.equal(s.type, 'block')
    assert.deepEqual(s.rolls, ['1'])
    assert.equal(s.drops.length, 2)
    assert.equal(s.drops[0]?.item, 'test_ore')
    assert.deepEqual(s.drops[0]?.when, ['silk touch'])
    assert.equal(s.drops[1]?.item, 'test_gem')
    assert.deepEqual(s.drops[1]?.when, ['not silk touch'])
    assert.ok(s.drops[1]?.notes?.includes('fortune: ore_drops'))
    assert.ok(s.drops[1]?.notes?.includes('explosion decay'))
    assert.equal(JSON.stringify(s).includes('survives'), false)
  })
}

test('rolls formats and bonus rolls', () => {
  const s = summarizeLootTable('t', {
    pools: [
      { rolls: 1, entries: [] },
      { rolls: { min: 1, max: 3 }, entries: [] },
      { rolls: { type: 'minecraft:binomial', n: 3, p: 0.5 }, entries: [] },
      { rolls: 2, bonus_rolls: 1, entries: [] },
      { entries: [] }
    ]
  })
  assert.deepEqual(s.rolls, ['1', '1-3', 'binomial n=3 p=0.5', '2 (+1 per luck)', '1'])
})

test('counts, add, enchanted increase and conditional count', () => {
  const s = summarizeLootTable('t', {
    pools: [{
      rolls: 1,
      entries: [
        { type: 'item', name: 'test_a', functions: [{ function: 'set_count', count: { min: 1, max: 3 } }] },
        { type: 'item', name: 'test_b', functions: [{ function: 'set_count', count: 1, add: true }] },
        { type: 'item', name: 'test_c', functions: [
          { function: 'set_count', count: 2 },
          { function: 'minecraft:enchanted_count_increase', enchantment: 'minecraft:looting', count: { min: 0, max: 1 } }
        ] }
      ]
    }]
  })
  assert.equal(s.drops[0]?.count, '1-3')
  assert.equal(s.drops[1]?.count, '+1')
  assert.equal(s.drops[2]?.count, '2')
  assert.ok(s.drops[2]?.notes?.some(n => n.includes('looting')))
  assert.equal(s.drops[0]?.chance, 'weight 1/3')
})

test('chances: random_chance, killed_by_player, enchanted bonus, table_bonus', () => {
  const s = summarizeLootTable('entities/test_mob', {
    type: 'minecraft:entity',
    pools: [
      { rolls: 1, entries: [{ type: 'item', name: 'test_gem', conditions: [{ condition: 'random_chance', chance: 0.05 }, { condition: 'killed_by_player' }] }] },
      { rolls: 1, entries: [{ type: 'item', name: 'test_ore', conditions: [{ condition: 'minecraft:random_chance_with_enchanted_bonus', enchantment: 'minecraft:looting', unenchanted_chance: 0.025, enchanted_chance: { type: 'minecraft:linear', base: 0.035, per_level_above_first: 0.01 } }] }] },
      { rolls: 1, entries: [{ type: 'item', name: 'test_sapling', conditions: [{ condition: 'table_bonus', enchantment: 'minecraft:fortune', chances: [0.05, 0.0625, 0.083, 0.1] }] }] }
    ]
  })
  assert.equal(s.drops[0]?.chance, '5%')
  assert.deepEqual(s.drops[0]?.when, ['killed by player'])
  assert.match(s.drops[1]?.chance ?? '', /^2\.5% \(/)
  assert.match(s.drops[1]?.chance ?? '', /looting/)
  assert.match(s.drops[2]?.chance ?? '', /5%\/6\.25%.*by fortune level/)
})

test('match_tool shears and furnace_smelt', () => {
  const s = summarizeLootTable('t', {
    pools: [{ rolls: 1, entries: [{
      type: 'item', name: 'test_leaf',
      conditions: [{ condition: 'match_tool', predicate: { items: 'minecraft:shears' } }],
      functions: [{ function: 'furnace_smelt', conditions: [{ condition: 'entity_properties', entity: 'this', predicate: { flags: { is_on_fire: true } } }] }]
    }] }]
  })
  assert.deepEqual(s.drops[0]?.when, ['tool: shears'])
  assert.deepEqual(s.drops[0]?.notes, ['smelted if on fire'])
})

test('weighted entries, empty entry and tag', () => {
  const s = summarizeLootTable('t', {
    pools: [{ rolls: 1, entries: [
      { type: 'item', name: 'test_a', weight: 5 },
      { type: 'tag', name: 'minecraft:test_tag', expand: true, weight: 10 },
      { type: 'empty', weight: 5 }
    ] }]
  })
  assert.equal(s.drops[0]?.chance, 'weight 5/20')
  assert.equal(s.drops[1]?.item, '#test_tag')
  assert.equal(s.drops[2]?.item, 'nothing')
  assert.equal(s.drops[2]?.chance, 'weight 5/20')
})

test('loot_table reference resolved with via note, depth limited, else placeholder', () => {
  const inner = { pools: [{ rolls: 1, entries: [{ type: 'item', name: 'test_a' }] }] }
  const ref = (v: string) => ({ pools: [{ rolls: 1, entries: [{ type: 'loot_table', value: v }] }] })
  const tables: Record<string, unknown> = {
    'minecraft:inner': inner,
    'minecraft:l1': ref('minecraft:l2'),
    'minecraft:l2': ref('minecraft:l3'),
    'minecraft:l3': inner
  }
  const resolveTable = (id: string): unknown => tables[id]
  const ok = summarizeLootTable('t', ref('minecraft:inner'), { resolveTable })
  assert.equal(ok.drops[0]?.item, 'test_a')
  assert.ok(ok.drops[0]?.notes?.includes('via inner'))
  const none = summarizeLootTable('t', ref('minecraft:inner'))
  assert.equal(none.drops[0]?.item, 'loot table inner')
  const deep = summarizeLootTable('t', ref('minecraft:l1'), { resolveTable })
  assert.equal(deep.drops[0]?.item, 'loot table l3')
  const missing = summarizeLootTable('t', ref('minecraft:nope'), { resolveTable })
  assert.equal(missing.drops[0]?.item, 'loot table nope')
})

test('maxDrops truncates (default 24)', () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({ type: 'item', name: `test_${i}` }))
  const table = { pools: [{ rolls: 1, entries }] }
  const d = summarizeLootTable('t', table)
  assert.equal(d.drops.length, 24)
  assert.equal(d.truncated, true)
  const small = summarizeLootTable('t', table, { maxDrops: 3 })
  assert.equal(small.drops.length, 3)
  assert.equal(small.truncated, true)
  const exact = summarizeLootTable('t', { pools: [{ rolls: 1, entries: entries.slice(0, 3) }] }, { maxDrops: 3 })
  assert.equal(exact.truncated, undefined)
})

test('garbage input does not throw', () => {
  const empty = { table: 'g', rolls: [], drops: [] }
  for (const g of [null, undefined, 5, 'x', [], true]) assert.deepEqual(summarizeLootTable('g', g), empty)
  const weird = summarizeLootTable('g', { pools: [null, 3, { entries: [null, 'x', { type: 5 }, { type: 'item' }, { type: 'alternatives', children: 7 }], conditions: 'x', functions: [null, 1, {}] }] })
  assert.ok(Array.isArray(weird.drops))
  assert.doesNotThrow(() => describeCondition(undefined))
  assert.doesNotThrow(() => lootTableItems(undefined))
})

test('describeCondition', () => {
  assert.equal(describeCondition(SURVIVES), '')
  assert.equal(describeCondition(SILK_NEW), 'silk touch')
  assert.equal(describeCondition({ condition: 'inverted', term: SILK_NEW }), 'not silk touch')
  assert.equal(describeCondition({ condition: 'inverted', term: { condition: 'inverted', term: SILK_NEW } }), 'silk touch')
  assert.equal(describeCondition({ condition: 'any_of', terms: [SILK_NEW, { condition: 'killed_by_player' }] }), '(silk touch or killed by player)')
  assert.equal(describeCondition({ condition: 'all_of', terms: [SILK_NEW, { condition: 'killed_by_player' }] }), '(silk touch and killed by player)')
  assert.equal(describeCondition({ condition: 'test:custom_thing' }), 'test:custom_thing')
  assert.equal(describeCondition({}), 'unknown condition')
  // 26.x: a string condition is a predicate reference id.
  assert.equal(describeCondition('x'), 'predicate x')
  assert.equal(describeCondition('minecraft:tool/can_silk_touch'), 'silk touch')
})

test('lootTableItems dedupes items and tags, descends children, not references', () => {
  const items = lootTableItems({
    pools: [
      { entries: [
        { type: 'minecraft:alternatives', children: [
          { type: 'minecraft:item', name: 'minecraft:test_ore' },
          { type: 'minecraft:group', children: [{ type: 'minecraft:item', name: 'test_gem' }] }
        ] },
        { type: 'minecraft:tag', name: 'minecraft:test_tag' },
        { type: 'minecraft:loot_table', value: 'minecraft:other' }
      ] },
      { entries: [{ type: 'minecraft:item', name: 'minecraft:test_ore' }] }
    ]
  })
  assert.deepEqual(items.sort(), ['#minecraft:test_tag', 'minecraft:test_gem', 'minecraft:test_ore'])
  assert.deepEqual(lootTableItems(null), [])
})

test('26.x format: modifier/condition keys and type ids', () => {
  const t = {
    type: 'minecraft:block',
    pools: [{ rolls: 1, entries: [{ type: 'minecraft:alternatives', children: [
      { type: 'minecraft:item', condition: 'minecraft:tool/can_silk_touch', name: 'minecraft:test_ore' },
      { type: 'minecraft:item', modifier: [{ type: 'minecraft:apply_bonus', enchantment: 'minecraft:fortune', formula: 'minecraft:ore_drops' }, { type: 'minecraft:explosion_decay' }], name: 'minecraft:test_gem' }
    ] }] },
    { rolls: 1, condition: { type: 'minecraft:all_of', terms: [{ type: 'minecraft:killed_by_player' }, { type: 'minecraft:random_chance', chance: 0.25 }] },
      entries: [{ type: 'minecraft:item', name: 'minecraft:test_head', modifier: { type: 'minecraft:set_count', count: { type: 'minecraft:uniform', min: 1, max: 2 } } }] }]
  }
  const s = summarizeLootTable('blocks/test_ore', t)
  assert.deepEqual(s.drops[0], { item: 'test_ore', when: ['silk touch'] })
  assert.equal(s.drops[1]!.item, 'test_gem')
  assert.deepEqual(s.drops[1]!.when, ['not silk touch'])
  assert.ok(s.drops[1]!.notes!.includes('fortune: ore_drops'))
  assert.ok(s.drops[1]!.notes!.includes('explosion decay'))
  assert.equal(s.drops[2]!.count, '1-2')
  assert.ok(JSON.stringify(s.drops[2]).includes('killed by player'))
  assert.ok(!JSON.stringify(s).includes('unknown'))
})

test('26.x tag entries name their tag in `items: "#ns:tag"`', () => {
  const t = { pools: [{ rolls: 1, entries: [{ type: 'minecraft:tag', expand: true, items: '#minecraft:test_discs' }] }] }
  assert.ok(JSON.stringify(summarizeLootTable('entities/test_mob', t)).includes('#test_discs'))
  assert.ok(!JSON.stringify(summarizeLootTable('entities/test_mob', t)).includes('#?'))
  assert.deepEqual(lootTableItems(t), ['#minecraft:test_discs'])
})
