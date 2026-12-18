// Release fix 26 (class 5, silent fallbacks on a policy path): an invalid MCMATE_TIMEZONE still falls back to the
// system zone, but the first use in a process says so once. Play hours and the budget's day / month keys follow this
// zone, so a typo used to move them without a word.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { policyTimeZone, policyTimeZoneProblem } from '../play-hours.js'

const BAD = 'Europe/Not-A-City'

test('class 5: invalid MCMATE_TIMEZONE -> system zone AND a notice; valid / unset -> no notice', () => {
  const alinan: string[] = []
  const sink = (m: string) => void alinan.push(m)
  assert.equal(policyTimeZone({ MCMATE_TIMEZONE: BAD }, sink), undefined)
  assert.equal(alinan.length, 1)
  assert.match(alinan[0]!, /MCMATE_TIMEZONE "Europe\/Not-A-City" is not a valid IANA time zone/)
  assert.match(alinan[0]!, /system time zone/)
  assert.equal(policyTimeZone({ MCMATE_TIMEZONE: 'Europe/Istanbul' }, sink), 'Europe/Istanbul')
  assert.equal(policyTimeZone({ MCMATE_TIMEZONE: '  ' }, sink), undefined)
  assert.equal(policyTimeZone({}, sink), undefined)
  assert.equal(alinan.length, 1, 'only the invalid value is reported')
  // A sink that throws does not change the decision.
  assert.equal(
    policyTimeZone({ MCMATE_TIMEZONE: BAD }, () => {
      throw new Error('sink')
    }),
    undefined,
  )
})

test('class 5: the notice text is short and safe (control characters and quotes of the value are not echoed)', () => {
  assert.equal(policyTimeZoneProblem({}), null)
  assert.equal(policyTimeZoneProblem({ MCMATE_TIMEZONE: 'UTC' }), null)
  const p = policyTimeZoneProblem({ MCMATE_TIMEZONE: `Bad"Zone\u001b[31m${'x'.repeat(200)}` })
  assert.ok(p)
  assert.equal(p.includes('\u001b'), false)
  assert.equal(/"Bad"/.test(p), false)
  assert.ok(p.length < 260)
})

test('class 5: the default sink warns once per process for the same value', async () => {
  const gelen: Error[] = []
  const dinle = (w: Error) => {
    if ((w as { code?: string }).code === 'POLICY_TIMEZONE_WARNING') gelen.push(w)
  }
  process.on('warning', dinle)
  try {
    const env = { MCMATE_TIMEZONE: 'Mars/Olympus-Mons' }
    assert.equal(policyTimeZone(env), undefined)
    assert.equal(policyTimeZone(env), undefined)
    assert.equal(policyTimeZone(env), undefined)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
  } finally {
    process.off('warning', dinle)
  }
  assert.equal(gelen.length, 1)
  assert.match(gelen[0]!.message, /Mars\/Olympus-Mons/)
})
