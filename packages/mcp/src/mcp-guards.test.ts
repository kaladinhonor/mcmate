import test from 'node:test'
import assert from 'node:assert/strict'
import { FailureLedger, NetProgress, ledgerShouldRemember } from './mcp-guards.js'

test('ledger: progress codes and login silence are not remembered as failures (A03-2)', () => {
  assert.equal(ledgerShouldRemember({ ok: false, code: 'ESCAPE_PROGRESS', retryable: true }), false)
  assert.equal(ledgerShouldRemember({ ok: false, code: 'PILLAR_PROGRESS', retryable: true }), false)
  assert.equal(ledgerShouldRemember({ ok: false, code: 'LOGIN_QUIET', retryable: true }), false)
  assert.equal(ledgerShouldRemember({ ok: true, code: 'ESCAPE_PROGRESS', retryable: true }), false)
  assert.equal(ledgerShouldRemember({ ok: false, code: 'PATH_NOT_FOUND', retryable: true }), true)
  assert.equal(ledgerShouldRemember({ ok: false, code: 'NO_PICKAXE', retryable: false }), false)
  // Before the change two ESCAPE_PROGRESS legs in one 2x2x2 cell blocked the third call.
  const ledger = new FailureLedger()
  for (const code of ['ESCAPE_PROGRESS', 'ESCAPE_PROGRESS', 'LOGIN_QUIET', 'LOGIN_QUIET']) {
    const result = { ok: false, code, message: code, retryable: true }
    if (ledgerShouldRemember(result)) ledger.remember('k', result)
  }
  assert.equal(ledger.shouldBlock('k'), undefined)
  for (let i = 0; i < 2; i++) ledger.remember('k', { code: 'PATH_NOT_FOUND', message: 'x' })
  assert.ok(ledger.shouldBlock('k'), 'real failures still block after two')
})

test('net progress: legs at the same height stop a climb job after 3; gains reset it', () => {
  const progress = new NetProgress(34)
  assert.equal(progress.record(34.2), true)
  assert.equal(progress.record(34.0), true)
  assert.equal(progress.record(34.4), false, 'third idle leg at y34 stops the job')
  const climbing = new NetProgress(40)
  for (const y of [41, 42.5, 43.4, 44.6]) assert.equal(climbing.record(y), true)
  assert.equal(climbing.best, 44.6)
  // Small wobbles (jump apex, 0.5 block) are not progress.
  const wobble = new NetProgress(10)
  assert.equal(wobble.record(10.5), true)
  assert.equal(wobble.record(10.5), true)
  assert.equal(wobble.record(10.5), false)
})

test('net progress: real work without height only slows the idle count', () => {
  const hand = new NetProgress(100)
  // Hand stair: three digs (advanced) then the step up, repeatedly.
  for (let step = 1; step <= 4; step++) {
    for (let dig = 0; dig < 3; dig++) assert.equal(hand.record(100 + step - 1, true), true)
    assert.equal(hand.record(100 + step), true)
  }
  const digForever = new NetProgress(5)
  let legs = 0
  while (digForever.record(5, true) && legs < 100) legs++
  assert.ok(legs >= 7 && legs <= 9, `digging without rising ends after ~9 legs, got ${legs}`)
})
