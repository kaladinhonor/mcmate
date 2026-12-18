// Gorev 18 U1: prismarine-world #165 (f846d14) parallel ray fix, applied as vendor/yamalar/prismarine-world-iterators.js.
// Cases ported from upstream test/raycast-parallel.test.js (MIT, PrismarineJS) + our half-block case.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const iterPath = createRequire(require.resolve('mineflayer/package.json')).resolve('prismarine-world/src/iterators')
const { RaycastIterator, BlockFace } = require(iterPath)
const { Vec3 } = require('vec3')
const unit = [[0, 0, 0, 1, 1, 1]]

test('axis-parallel rays hit box boundaries (12 cases) and miss outside the slab (6 cases)', () => {
  const faces = [[BlockFace.WEST, BlockFace.EAST], [BlockFace.BOTTOM, BlockFace.TOP], [BlockFace.NORTH, BlockFace.SOUTH]]
  for (const axis of [0, 1, 2]) {
    for (const sign of [-1, 1]) {
      for (const edge of [0, 1]) {
        const start = [edge, edge, edge]
        start[axis] = sign > 0 ? -2 : 3
        const dir = [0, 0, 0]
        dir[axis] = sign
        const hit = new RaycastIterator(new Vec3(...start), new Vec3(...dir), 5).intersect(unit, new Vec3(0, 0, 0))
        assert.ok(hit, `hit axis ${axis} sign ${sign} edge ${edge}`)
        const expected = [...start]
        expected[axis] = sign > 0 ? 0 : 1
        assert.deepEqual([hit.pos.x, hit.pos.y, hit.pos.z], expected)
        assert.equal(hit.face, faces[axis]![sign > 0 ? 0 : 1])
      }
      const start = [0.5, 0.5, 0.5]
      start[axis] = sign > 0 ? -2 : 3
      start[(axis + 1) % 3] = 1.0001
      const dir = [0, 0, 0]
      dir[axis] = sign
      assert.equal(new RaycastIterator(new Vec3(...start), new Vec3(...dir), 5).intersect(unit, new Vec3(0, 0, 0)), null)
    }
  }
})

test('zero direction gives no non-finite hit; crop box with -0 direction; nearest box; diagonal; empty', () => {
  assert.equal(new RaycastIterator(new Vec3(0.5, 0.5, 0.5), new Vec3(0, 0, 0), 5).intersect(unit, new Vec3(0, 0, 0)), null)
  const off = new Vec3(-17, 100, -13)
  const crop = new RaycastIterator(off.offset(0.5, 0.1875, 2), new Vec3(-0, -0, -1), 5).intersect([[0, 0, 0, 1, 0.1875, 1]], off)
  assert.deepEqual([crop.pos.x, crop.pos.y, crop.pos.z], [off.x + 0.5, off.y + 0.1875, off.z + 1])
  assert.equal(crop.face, BlockFace.SOUTH)
  const boxes = [[0, 0, 0, 1, 0.5, 0.25], [0, 0, 0.75, 1, 0.5, 1]]
  for (const shapes of [boxes, [...boxes].reverse()]) {
    const h = new RaycastIterator(new Vec3(0.5, 0.5, 2), new Vec3(0, 0, -1), 5).intersect(shapes, new Vec3(0, 0, 0))
    assert.deepEqual([h.pos.x, h.pos.y, h.pos.z], [0.5, 0.5, 1])
  }
  const d = new RaycastIterator(new Vec3(-1, 1, -2), new Vec3(1, 0, 1), 5).intersect(unit, new Vec3(0, 0, 0))
  assert.deepEqual([d.pos.x, d.pos.y, d.pos.z], [1, 1, 0])
  assert.equal(new RaycastIterator(new Vec3(0.5, 1, 2), new Vec3(0, 0, -1), 5).intersect([], new Vec3(0, 0, 0)), null)
})

test('our case: bot centred on a block looks straight at the 0.5 edge of a bottom slab ahead', () => {
  // Eye at x = 10.5, looking north (-z) at the slab top edge (y = 64.5) of the block at z = 7.
  const slab = [[0, 0, 0, 1, 0.5, 1]]
  const h = new RaycastIterator(new Vec3(10.5, 64.5, 9.5), new Vec3(0, 0, -1), 5).intersect(slab, new Vec3(10, 64, 7))
  assert.ok(h, 'edge of the slab is visible')
  assert.equal(h.face, BlockFace.SOUTH)
})

test('MCAI_RAYCAST_PARALLEL_LEGACY=1 restores the old (wrong) result', () => {
  const code = `const {RaycastIterator}=require(${JSON.stringify(iterPath)});const {Vec3}=require(${JSON.stringify(require.resolve('vec3'))});` +
    `const h=new RaycastIterator(new Vec3(1,1,-2),new Vec3(0,0,1),5).intersect([[0,0,0,1,1,1]],new Vec3(0,0,0));process.stdout.write(h?'hit':'miss')`
  const run = (legacy: boolean): string => spawnSync(process.execPath, ['-e', code], { env: { ...process.env, MCAI_RAYCAST_PARALLEL_LEGACY: legacy ? '1' : '' }, encoding: 'utf8' }).stdout
  assert.equal(run(false), 'hit')
  assert.equal(run(true), 'miss')
})
