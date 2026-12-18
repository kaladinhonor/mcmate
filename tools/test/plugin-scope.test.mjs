// A33-1: 0.1.0 has no external plugin loader. The `create plugin` skeleton and doctor say so instead of promising
// a `plugins` list / MCMATE_PLUGINS switch that nothing reads.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pluginFiles } from '../mcmate/plugin.mjs'
import { runDoctor } from '../mcmate/doctor.mjs'

test('create plugin README does not promise runtime loading', () => {
  for (const kind of ['provider', 'channel', 'stt', 'tts', 'skills']) {
    const files = pluginFiles({ kind, name: 'demo' })
    const text = Object.values(files).join('\n')
    assert.doesNotMatch(text, /MCMATE_PLUGINS|"plugins"\s*:/, kind)
    assert.match(files['README.md'], /does not load external plugins/)
  }
})

test('doctor warns when config.plugins is set (ignored in 0.1.0)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-plugscope-'))
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, plugins: ['./plugins/x'] }))
  const rep = await runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true })
  const c = rep.checks.find((x) => x.id === 'plugins')
  assert.equal(c?.level, 'warn')
  assert.equal(c.key, 'doctor.plugins.notLoaded')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1 }))
  const rep2 = await runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true })
  assert.equal(rep2.checks.find((x) => x.id === 'plugins'), undefined)
})
