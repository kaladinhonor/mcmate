import test from 'node:test'
import assert from 'node:assert/strict'
import { Vec3 } from 'vec3'
import { MineflayerBody } from './mineflayer-body.js'

const body = (): MineflayerBody => new MineflayerBody({
  host: '127.0.0.1', username: 'cache-test', auth: 'offline', version: '26.1'
})

test('block candidate cache reuses entries and remains bounded by LRU limit', () => {
  const instance = body() as any
  let findCalls = 0
  const bot = {
    game: { dimension: 'overworld' },
    findBlocks: ({ point }: { point: Vec3 }) => {
      findCalls++
      return [point.clone()]
    }
  }
  const center = { x: 0.2, y: 64.1, z: 0.8 }
  const query = (key: string): void => {
    instance.cachedBlockCandidates(bot, center, 8, 16, key, () => true)
  }

  query('nonair')
  query('nonair')
  assert.equal(findCalls, 1)

  for (let i = 0; i < 32; i++) query(`ids:${i}`)
  assert.equal(instance.blockCandidateCache.size, 32)
  query('nonair')
  assert.equal(findCalls, 34, 'oldest entry should be evicted once cache exceeds 32 entries')
})

test('block candidate cache invalidation preserves state-only and generic non-air hits', () => {
  const instance = body() as any
  const pos = [new Vec3(0, 64, 0)]
  instance.blockCandidateCache.set('overworld:0,64,0:8:16:nonair', pos)
  instance.blockCandidateCache.set('overworld:0,64,0:8:16:ids:1,2', pos)

  instance.invalidateBlockCandidateCacheForUpdate('lever', 'lever')
  assert.equal(instance.blockCandidateCache.size, 2, 'state-only update should preserve candidates')

  instance.invalidateBlockCandidateCacheForUpdate('stone', 'dirt')
  assert.equal(instance.blockCandidateCache.size, 1)
  assert.ok([...instance.blockCandidateCache.keys()].every((key: string) => key.endsWith(':nonair')))

  instance.invalidateBlockCandidateCacheForUpdate('air', 'stone')
  assert.equal(instance.blockCandidateCache.size, 0, 'air/non-air membership change must invalidate all candidates')
})

test('cave_air and void_air are air: not query candidates, no cache churn between air kinds (A01-3)', async () => {
  const { isAirName } = await import('./mineflayer-body.js')
  for (const name of ['air', 'cave_air', 'void_air']) assert.equal(isAirName(name), true, name)
  for (const name of ['stone', 'water', 'light', undefined]) assert.equal(isAirName(name as any), false, String(name))
  const instance = body() as any
  const pos = [new Vec3(0, 64, 0)]
  instance.blockCandidateCache.set('overworld:0,64,0:8:16:nonair', pos)
  instance.invalidateBlockCandidateCacheForUpdate('air', 'cave_air')
  assert.equal(instance.blockCandidateCache.size, 1, 'air -> cave_air keeps the non-air set')
  instance.invalidateBlockCandidateCacheForUpdate('stone', 'cave_air')
  assert.equal(instance.blockCandidateCache.size, 0, 'stone -> cave_air leaves the non-air set')
})
