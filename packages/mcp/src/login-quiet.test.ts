import test from 'node:test'
import assert from 'node:assert/strict'
import { loginQuietWaterBreak } from './login-quiet.js'

test('giris sessizligi: suda ve hava < 10 iken delinir', () => {
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 9000, inWater: true, air: 9, lifeState: 'alive' }, {}), true)
})

test('giris sessizligi: hava dolu, kuru, sessizlik bitmis, olu ya da bayrak kapaliyken delinmez', () => {
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 9000, inWater: true, air: 20, lifeState: 'alive' }, {}), false)
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 9000, inWater: false, air: 3, lifeState: 'alive' }, {}), false)
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 0, inWater: true, air: 3, lifeState: 'alive' }, {}), false)
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 9000, inWater: true, air: 3, lifeState: 'respawning' }, {}), false)
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 9000, inWater: true, air: undefined, lifeState: 'alive' }, {}), false)
  assert.equal(loginQuietWaterBreak({ quietLeftMs: 9000, inWater: true, air: 3, lifeState: 'alive' }, { MCMATE_LOGIN_QUIET_WATER_ESCAPE: '0' }), false)
})
