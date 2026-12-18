// Gorev 18 (#375 follow-up): short-range gotos give up after only empty 'partial' slices.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyPartialGiveUpMs, emptyPartialTracker } from './body/navigation.js'

test('only short-range opportunistic labels give up; env tunes or disables it', () => {
  assert.equal(emptyPartialGiveUpMs('drop_pickup_xyz', {}), 600)
  assert.equal(emptyPartialGiveUpMs('mine_view', {}), 600)
  assert.equal(emptyPartialGiveUpMs('mine_approach', {}), 0, 'long-range approach keeps waiting (its NoPath is handled by the caller)')
  assert.equal(emptyPartialGiveUpMs('goto_xz', {}), 0)
  assert.equal(emptyPartialGiveUpMs('drop_pickup_xz', { MCAI_GOTO_EMPTY_PARTIAL_MS: '0' }), 0)
  assert.equal(emptyPartialGiveUpMs('drop_pickup_xz', { MCAI_GOTO_EMPTY_PARTIAL_MS: '900' }), 900)
})

test('tracker: empty partial slices for giveUpMs -> true; a real path or success resets it', () => {
  let t = 0
  const stuck = emptyPartialTracker(600, () => t)
  assert.equal(stuck({ status: 'partial', path: [] }), false)
  t = 400; assert.equal(stuck({ status: 'partial', path: [] }), false)
  t = 450; assert.equal(stuck({ status: 'partial', path: [{}] }), false, 'progress resets')
  t = 500; assert.equal(stuck({ status: 'partial', path: [] }), false)
  t = 1099; assert.equal(stuck({ status: 'partial', path: [] }), false)
  t = 1100; assert.equal(stuck({ status: 'partial', path: [] }), true)
  const off = emptyPartialTracker(0, () => t)
  t = 99_999; assert.equal(off({ status: 'partial', path: [] }), false)
})
