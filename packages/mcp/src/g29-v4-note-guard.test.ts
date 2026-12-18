// Görev 29 V4 (last adversarial check): the thousands-separator rule must not hide a position written without spaces
// ("at 120,100,340"). All numbers are invented test data. Pure functions only (no files, no network).
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasCoordinates } from './knowledge/note-guard.js'

test('V4 Z06: a comma position without spaces after a position word or a bracket is still a position', () => {
  for (const text of ['Base at 120,100,340', 'base at 250,100,300', 'portal (250,100,300)', 'home at -120,100,340']) {
    assert.equal(hasCoordinates(text), true, text)
  }
})

test('V4 Z06: large numbers with thousands separators stay game facts, also after "at"', () => {
  for (const text of ['The world border is at X/Z ±29,999,984', 'The world is 60,000,000 blocks wide', 'The border at 30,000,000 blocks', 'Costs 1,500 emeralds']) {
    assert.equal(hasCoordinates(text), false, text)
  }
})
