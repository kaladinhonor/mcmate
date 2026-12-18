// Game data index/reader on a hand-written tiny data tree (invented ids), and the installer.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { GameData, buildGameIndex, gameVersionDir, installGameData, installedGameVersions, keptDataPath, readGameManifest } from './knowledge/game-data.js'
import { tmpDir, writeFakeGameTree } from './knowledge-fixtures.js'

function installed (root = tmpDir('gd')): { root: string, game: GameData } {
  const staged = writeFakeGameTree(path.join(root, 'game', '.staging'))
  installGameData(root, '26.3', staged, { source: 'mcmeta', sourceDetail: 'handwritten test tree' })
  return { root, game: new GameData(gameVersionDir(root, '26.3')) }
}

test('buildGameIndex returns counts for the tree', () => {
  const dir = writeFakeGameTree(tmpDir('gd-idx'))
  const counts = buildGameIndex(dir)
  assert.equal(counts.recipe, 1)
  assert.equal(counts.loot_table, 2)
  assert.equal(counts.tags, 3)
  assert.equal(counts.item, 5)
  assert.equal(counts.block, 1)
  assert.equal(counts.entity_type, 1)
  assert.ok(fs.existsSync(path.join(dir, 'index.sqlite')))
})

test('recipesFor describes the recipe of an output item', () => {
  const { game } = installed()
  try {
    const r = game.recipesFor('test_wand')
    assert.equal(r.length, 1)
    assert.match(r[0]!, /^test_wand <- 2 test_gem \+ 1 stick \(shaped AA\/B\./)
    assert.deepEqual(game.recipesFor('stick'), [])
  } finally { game.close() }
})

test('lootTable summarizes a table; lootSources lists tables that can produce an item', () => {
  const { game } = installed()
  try {
    const t = game.lootTable('blocks/test_stone')!
    assert.deepEqual(t.drops.map((d) => d.item), ['test_gem'])
    assert.equal(game.lootTable('blocks/does_not_exist'), undefined)
    assert.deepEqual(game.lootSources('test_gem'), ['blocks/test_stone'])
    assert.deepEqual(game.lootSources('rotten_flesh'), ['entities/test_zombie'])
  } finally { game.close() }
})

test('tagsOf resolves nested #tags; harvest reads tool and tier from block tags', () => {
  const { game } = installed()
  try {
    assert.deepEqual(game.tagsOf('block', 'test_stone'), ['mineable/pickaxe', 'needs_iron_tool'])
    assert.deepEqual(game.tagsOf('block', 'test_nested_block'), ['mineable/pickaxe', 'test_group']) // via #test_group
    assert.deepEqual(game.harvest('test_stone'), { tools: ['pickaxe'], minTier: 'iron', tags: ['mineable/pickaxe', 'needs_iron_tool'] })
    assert.deepEqual(game.harvest('test_nested_block'), { tools: ['pickaxe'], minTier: null, tags: ['mineable/pickaxe'] })
    assert.equal(game.harvest('stick'), undefined)
  } finally { game.close() }
})

test('resolveIds finds ids in free text, tolerating plurals and preferring longer spans', () => {
  const { game } = installed()
  try {
    assert.deepEqual(game.resolveIds('what do test zombies drop'), [{ registry: 'entity_type', id: 'test_zombie' }])
    assert.deepEqual(game.resolveIds('test wand').map((g) => `${g.registry}:${g.id}`), ['item:test_wand'])
    assert.deepEqual(game.resolveIds('a test stone block').map((g) => `${g.registry}:${g.id}`), ['block:test_stone', 'item:test_stone'])
    assert.deepEqual(game.resolveIds('nothing relevant'), [])
  } finally { game.close() }
})

test('facts combine harvest, drops, recipe and obtained-from lines', () => {
  const { game } = installed()
  try {
    const block = game.facts({ registry: 'block', id: 'test_stone' }).join('\n')
    assert.match(block, /harvest: pickaxe, iron tier or better/)
    assert.match(block, /drops \(loot_table blocks\/test_stone\): test_gem/)
    const mob = game.facts({ registry: 'entity_type', id: 'test_zombie' }).join('\n')
    assert.match(mob, /entities\/test_zombie\): rotten_flesh/)
    const gem = game.facts({ registry: 'item', id: 'test_gem' }).join('\n')
    assert.match(gem, /obtained from loot tables: blocks\/test_stone/)
  } finally { game.close() }
})

test('installGameData writes manifest.json with version, source and counts', () => {
  const { root, game } = installed()
  try {
    const m = readGameManifest(gameVersionDir(root, '26.3'))!
    assert.equal(m.version, '26.3')
    assert.equal(m.source, 'mcmeta')
    assert.equal(m.sourceDetail, 'handwritten test tree')
    assert.equal(m.counts.recipe, 1)
    assert.equal(m.counts.loot_table, 2)
    assert.equal(m.files, 7)
    assert.ok(m.bytes > 0)
    assert.ok(!Number.isNaN(Date.parse(m.generatedAt)))
    assert.deepEqual(installedGameVersions(root), ['26.3'])
    assert.equal(game.manifest.version, '26.3')
  } finally { game.close() }
})

test('installGameData replaces an older install and leaves no staging or .old folder', () => {
  const { root, game } = installed()
  game.close()
  const staged = writeFakeGameTree(path.join(root, 'game', '.staging2'))
  fs.writeFileSync(path.join(staged, 'data', 'minecraft', 'recipe', 'second.json'), JSON.stringify({ type: 'minecraft:smelting', ingredient: 'minecraft:test_gem', result: { id: 'minecraft:stick' } }))
  const m = installGameData(root, '26.3', staged, { source: 'jar', sourceDetail: 'second' })
  assert.equal(m.counts.recipe, 2)
  assert.equal(readGameManifest(gameVersionDir(root, '26.3'))!.source, 'jar')
  assert.deepEqual(fs.readdirSync(path.join(root, 'game')), ['26.3'])
  const g = new GameData(gameVersionDir(root, '26.3'))
  try { assert.equal(g.recipesFor('stick').length, 1) } finally { g.close() }
})

test('GameData without a manifest throws GAME_DATA_MISSING; unknown version folder names are rejected', () => {
  assert.throws(() => new GameData(tmpDir('gd-none')), /GAME_DATA_MISSING/)
  assert.throws(() => gameVersionDir(tmpDir('gd-none'), '../x'), /KNOWLEDGE_BAD_VERSION/)
  assert.deepEqual(installedGameVersions(tmpDir('gd-none')), [])
})

test('keptDataPath keeps recipe/loot/tag/advancement/worldgen data only', () => {
  assert.equal(keptDataPath('data/minecraft/recipe/a.json'), true)
  assert.equal(keptDataPath('data/minecraft/worldgen/biome/b.json'), true)
  assert.equal(keptDataPath('data/minecraft/tags/block/c.json'), true)
  assert.equal(keptDataPath('data/minecraft/damage_type/d.json'), false)
  assert.equal(keptDataPath('data/other/recipe/a.json'), false)
  assert.equal(keptDataPath('reports/blocks.json'), false)
})
