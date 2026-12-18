// Görev 29 F2 (Z06 after the adversarial check): wiki facts with number lists are not coordinates; positions written
// with context, "/" or hidden characters are; a name in Markdown italics or in the URL host is still a name.
// All names and numbers are invented test data. Pure functions only (no files, no network).
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkNoteText, hasCoordinates } from './knowledge/note-guard.js'

test('F2 Z06: wiki facts with numbers are not coordinates (thousands separators, lists, comma lists without context)', () => {
  for (const text of [
    'The world border is at X/Z ±29,999,984',
    'The world is 60,000,000 blocks wide',
    'Stack sizes are 1, 16, 64',
    '16 32 64',
    'Ores at levels 16, 48, 112',
    'Costs 10, 20, 30 XP levels',
    'Beacon pyramid levels 9 25 49 81',
    'Stacks of 16/32/64 items'
  ]) assert.equal(hasCoordinates(text), false, `should allow: ${text}`)
})

test('F2 Z06: positions are still refused (context, brackets, unordered triples, labels, /tp, F3)', () => {
  for (const text of [
    '100 64 -200',
    'x=55 y=66 z=77',
    'X: 55 Y: 66 Z: 77',
    '(120, 70, -340)',
    '[120, 70, -340]',
    'at 1200 64 -300',
    'base coords 55, 66, 77',
    '/tp 10 64 10',
    'XYZ: 1 / 2 / 3'
  ]) assert.equal(hasCoordinates(text), true, `should refuse: ${text}`)
  // "TestUser 55 66 77": the known name refuses it, and without names the name-shaped word before the numbers does;
  // an ascending bare triple alone ("55 66 77") now passes (decision F2), as does "portal: 55, 66, 77" (":" is no context).
  assert.equal(checkNoteText({ title: 'Topic', text: 'TestUser 55 66 77', names: ['TestUser'] })?.found, 'player_name')
  assert.equal(hasCoordinates('TestUser 55 66 77'), true)
  assert.equal(hasCoordinates('Steve_99: 55 66 77'), true)
  assert.equal(hasCoordinates('55 66 77'), false)
  assert.equal(hasCoordinates('portal: 55, 66, 77.'), false)
})

test('F2 Z06: "/" separators, NFKC look-alikes and zero-width characters do not hide a position', () => {
  for (const text of [
    '100/64/-200',
    '100 6\u200b4 -200',
    'x\u200d=55 z\u2060=77',
    '\uff11\uff10\uff10 64 -200', // full-width digits
    '(120,\ufeff 70, -340)'
  ]) assert.equal(hasCoordinates(text), true, `should refuse: ${JSON.stringify(text)}`)
})

test('F2 Z06: a name in Markdown italics, with hidden characters or in the URL host is found', () => {
  const names = ['TestUser']
  assert.equal(checkNoteText({ title: 'Piglins', text: 'as _TestUser_ found, piglins barter', names })?.found, 'player_name')
  assert.equal(checkNoteText({ title: 'Piglins', text: 'as __TestUser__ found', names })?.found, 'player_name')
  assert.equal(checkNoteText({ title: 'Piglins', text: 'Test\u200bUser found it', names })?.found, 'player_name')
  assert.equal(checkNoteText({ title: '\uff34estUser trades', text: 'gold', names })?.field, 'title')
  assert.equal(checkNoteText({ title: 'Piglins', text: 'gold', url: 'https://testuser.example.invalid/piglins', names })?.field, 'url')
  // A different player whose name only contains it, and a name that itself has underscores, are told apart.
  assert.equal(checkNoteText({ title: 'Piglins', text: 'TestUser_2 and xTestUser are other words', names }), null)
  assert.equal(checkNoteText({ title: 'Piglins', text: 'met _Steve_ there', names: ['_Steve_'] })?.found, 'player_name')
})
