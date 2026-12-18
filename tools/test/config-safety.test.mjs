// A35-3 / A35-4: `config set` cannot smuggle a secret inside a JSON value; locale names cannot walk out of locales/.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { main } from '../cli.mjs'
import { createI18n, loadLocale } from '../i18n.mjs'
import { secretPathIn } from '../mcmate/config-store.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

async function run(argv) {
  const out = [], err = []
  const code = await main(argv, { env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

test('config set: a nested apiKey / token inside a JSON object is refused like a direct key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-cfgsafe-'))
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1 }))
  const nested = await run(['--root', root, 'config', 'set', 'providers.x', '{"kind":"custom","adapter":"openai-compatible","baseUrl":"https://e.example/v1","api' + 'Key":"sk-test-value"}'])
  assert.equal(nested.code, 2)
  assert.match(nested.err, /providers\.x\.apiKey/)
  assert.match(nested.err, /looks like a secret/)
  const deep = await run(['--root', root, 'config', 'set', 'channels', '{"discord":{"token":"abc"}}'])
  assert.equal(deep.code, 2)
  const inArray = await run(['--root', root, 'config', 'set', 'people', '[{"minecraftName":"Alice","password":"x"}]'])
  assert.equal(inArray.code, 2)
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), /sk-test-value|"abc"/)
  // Names of variables stay allowed.
  assert.equal(secretPathIn({ apiKeyEnv: 'X', tokenEnv: 'Y', passwordFile: 'p' }, 'providers.x'), null)
  assert.equal(secretPathIn({ a: [{ b: { accessToken: 'v' } }] }, 'k'), 'k.a.0.b.accessToken')
})

test('loadLocale: only language codes are read (no path traversal); others fall back to English', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-loc-'))
  const locales = path.join(dir, 'locales')
  fs.mkdirSync(locales)
  fs.writeFileSync(path.join(locales, 'en.json'), JSON.stringify({ hello: 'Hello' }))
  fs.writeFileSync(path.join(dir, 'evil.json'), JSON.stringify({ hello: 'EVIL' }))
  assert.deepEqual(loadLocale('../evil', locales), {})
  assert.equal(createI18n('../evil', locales)('hello'), 'Hello')
  assert.equal(createI18n('../evil', locales).lang, 'en')
  assert.equal(loadLocale('en', locales).hello, 'Hello')
})
