import test from 'node:test'
import assert from 'node:assert/strict'
import { housePlan } from './house-skill.js'

test('house plan: closed box with one doorway, roof built edges first', () => {
  const origin = { x: 10, y: 64, z: -5 }
  const plan = housePlan(origin, 7, 'south')
  const count = (kind: string) => plan.steps.filter((step) => step.kind === kind).length
  assert.equal(count('clear'), 5 * 5 * 3 + 2)
  assert.equal(count('floor'), 49)
  assert.equal(count('wall'), 24 * 3 - 2)
  assert.equal(count('roof'), 49)
  assert.deepEqual(plan.door, [{ x: 10, y: 64, z: -2 }, { x: 10, y: 65, z: -2 }])
  const walls = new Set(plan.steps.filter((step) => step.kind === 'wall').map((step) => `${step.position.x},${step.position.y},${step.position.z}`))
  assert.ok(!walls.has('10,64,-2') && !walls.has('10,65,-2') && walls.has('10,66,-2'), 'doorway is open two high, lintel above')
  const roof = plan.steps.filter((step) => step.kind === 'roof')
  assert.equal(Math.max(Math.abs(roof[0]!.position.x - 10), Math.abs(roof[0]!.position.z + 5)), 3, 'roof starts on the wall tops')
  assert.deepEqual(roof.at(-1)!.position, { x: 10, y: 67, z: -5 }, 'roof closes in the middle')
  const t = plan.torch
  assert.ok(Math.abs(t.x - 10) <= 2 && Math.abs(t.z + 5) <= 2 && t.y === 64, `torch inside the room: ${JSON.stringify(t)}`)
  assert.equal(housePlan(origin, 5, 'east').steps.filter((step) => step.kind === 'wall').length, 16 * 3 - 2)
})
