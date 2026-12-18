// Release fix 26 (second round, adversarial check K6): tools/send-event.cjs looked people up only in
// <root>/bot/kisiler.json, a file of the private layout. The open-source tree keeps people in the settings file.
// Temp folders only; nothing is sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const sendEvent = require('../send-event.cjs')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-sendevent-'))
// Discord ids are 15-22 digits; built at run time (no id-shaped literal in this file).
const ID_A = '1'.repeat(18)
const ID_B = '2'.repeat(18)
const ID_C = '3'.repeat(17)

test('discordIdBul: the settings file (people[]) is the default source in any layout', () => {
  const kok = tmp()
  const botDizini = path.join(kok, 'packages', 'bot') // open-source layout: no kisiler.json anywhere
  fs.writeFileSync(path.join(kok, 'config.json'), JSON.stringify({ version: 1, people: [{ minecraftName: 'Alice', discordId: ID_A }, { minecraftName: 'NoId' }, { minecraftName: 'Bad', discordId: 'abc' }] }))
  const opts = { kok, env: {}, botDizini }
  assert.equal(sendEvent.discordIdBul('alice', undefined, opts), ID_A, 'case-insensitive, from people[]')
  assert.equal(sendEvent.discordIdBul('NoId', undefined, opts), null)
  assert.equal(sendEvent.discordIdBul('Bad', undefined, opts), null, 'an id that is not a Discord id is not used')
  assert.equal(sendEvent.discordIdBul('Nobody', undefined, opts), null)
  // config.local.json wins over config.json; MCMATE_CONFIG names the file
  fs.writeFileSync(path.join(kok, 'config.local.json'), `﻿${JSON.stringify({ people: [{ minecraftName: 'Alice', discordId: ID_B }] })}`)
  assert.equal(sendEvent.discordIdBul('Alice', undefined, opts), ID_B)
  assert.equal(sendEvent.ayarDosyasi(kok, {}), path.join(kok, 'config.local.json'))
  assert.equal(sendEvent.discordIdBul('Alice', undefined, { ...opts, env: { MCMATE_CONFIG: 'config.json' } }), ID_A)
  // the request body uses it
  const body = sendEvent.istekGovdesi('yazi', 'Alice', 'hello', { discordId: sendEvent.discordIdBul('Alice', undefined, opts) })
  assert.equal(body.discordId, ID_B)
  assert.equal(body.source, 'discord_text')
})

test('discordIdBul: the older kisiler.json still works (bot folder of this checkout, or an explicit path)', () => {
  const kok = tmp()
  const botDizini = path.join(kok, 'bot')
  fs.mkdirSync(botDizini)
  fs.writeFileSync(path.join(botDizini, 'kisiler.json'), JSON.stringify({ kisiler: [{ mc: 'Bob', discordId: ID_C }] }))
  const opts = { kok, env: {}, botDizini }
  assert.equal(sendEvent.discordIdBul('bob', undefined, opts), ID_C, 'no settings file: the old list')
  // settings first, the list for names the settings do not have
  fs.writeFileSync(path.join(kok, 'config.json'), JSON.stringify({ people: [{ minecraftName: 'Alice', discordId: ID_A }] }))
  assert.equal(sendEvent.discordIdBul('Alice', undefined, opts), ID_A)
  assert.equal(sendEvent.discordIdBul('Bob', undefined, opts), ID_C)
  // an explicit file is read alone, as before the fix
  assert.equal(sendEvent.discordIdBul('Bob', path.join(botDizini, 'kisiler.json'), opts), ID_C)
  assert.equal(sendEvent.discordIdBul('Alice', path.join(botDizini, 'kisiler.json'), opts), null)
  assert.equal(sendEvent.discordIdBul('Bob', path.join(kok, 'missing.json'), opts), null)
})

test('discordIdBul: an unknown person is an error that names both sources, not a private folder only', () => {
  const kok = tmp()
  assert.throws(() => sendEvent.istekGovdesi('ses', 'Nobody', 'x', { discordId: sendEvent.discordIdBul('Nobody', undefined, { kok, env: {}, botDizini: path.join(kok, 'bot') }) }), /people\[\]/)
})
