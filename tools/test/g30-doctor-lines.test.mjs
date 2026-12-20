// Görev 30 (contract §1, §3, §5): the new doctor lines: install kind + roots, update, voice native modules.
// The native-module probe really runs a child Node process against fake modules in a temp folder (no network).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { doctorJson, formatDoctor, installCheck, probeNativeModules, runDoctor, updateCheckLine, voiceNativeCheck, voiceNativeBases, VOICE_NATIVE_MODULES } from '../mcmate/doctor.mjs'
import { createI18n } from '../i18n.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g30-doc-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const en = createI18n('en')
const tr = createI18n('tr')

test('install line: packaged installs name the data root, checkouts the checkout; always OK', () => {
  const p = installCheck({ kind: 'npm', root: '/home/user/.local/share/mcmate', codeRoot: '/usr/lib/node_modules/mcmate', version: '0.1.1' })
  assert.deepEqual(p, { id: 'install', level: 'ok', key: 'doctor.install.packaged', vars: { kind: 'npm', root: '/home/user/.local/share/mcmate', codeRoot: '/usr/lib/node_modules/mcmate', version: '0.1.1' } })
  assert.equal(en(p.key, p.vars), 'Install: npm package 0.1.1 in /usr/lib/node_modules/mcmate; settings and data in /home/user/.local/share/mcmate')
  assert.equal(installCheck({ kind: 'npx', root: '/r', codeRoot: '/c' }).key, 'doctor.install.packaged')
  const g = installCheck({ kind: 'git', root: '/src/mcmate', codeRoot: '/src/mcmate', version: null })
  assert.equal(g.key, 'doctor.install.source')
  assert.equal(en(g.key, g.vars), 'Install: git checkout /src/mcmate (version -); settings and data in /src/mcmate')
  assert.match(tr(g.key, g.vars), /^Kurulum: git klasörü/)
})

test('update line: newer = WARN, current = OK, off or unknown = SKIP, private = none', () => {
  const base = { enabled: true, current: '0.1.1', source: 'npm', checkedAt: '2026-12-19T10:00:00.000Z' }
  const a = updateCheckLine({ ...base, latest: '0.2.0', available: true })
  assert.equal(a.level, 'warn')
  assert.equal(en(a.key, a.vars), 'Update: mcmate 0.2.0 is available (installed: 0.1.1). Run `mcmate update`.')
  const c = updateCheckLine({ ...base, latest: '0.0.1', available: false })
  assert.deepEqual([c.level, c.key], ['ok', 'doctor.update.current'])
  const u = updateCheckLine({ ...base, latest: null, available: false })
  assert.deepEqual([u.level, u.key], ['skip', 'doctor.update.unknown'])
  const d = updateCheckLine({ enabled: false, reason: 'CI', current: '0.1.1' })
  assert.deepEqual([d.level, d.key, d.vars.reason], ['skip', 'doctor.update.disabled', 'CI'])
  assert.equal(en(d.key, d.vars), 'Update: the update check is off (CI); installed: 0.1.1')
  assert.equal(updateCheckLine({ enabled: false, reason: 'private', current: null }), null)
  assert.equal(updateCheckLine(null), null)
})

const probe = (modules) => () => ({ modules })
const OK = VOICE_NATIVE_MODULES.map((name) => ({ name, found: true, loaded: true, error: null }))
const NO_OPUS = [{ name: 'opusscript', found: true, loaded: false, error: "Cannot find module '/x/opusscript_native_wasm.js'" }, { name: 'sherpa-onnx-node', found: true, loaded: true, error: null }]
const NONE = VOICE_NATIVE_MODULES.map((name) => ({ name, found: false, loaded: false, error: 'MODULE_NOT_FOUND' }))
const VOICE_CFG = { channels: { discord: { enabled: true, voiceChannelId: '222222222222222222' } } }

test('voice native line: OK when both load; missing is WARN with voice on, SKIP without; never FAIL', () => {
  const ok = voiceNativeCheck({ cfg: VOICE_CFG, kind: 'npm', probe: probe(OK) })
  assert.deepEqual([ok.id, ok.level, ok.key, ok.vars.modules], ['voice.native', 'ok', 'doctor.voiceNative.ok', 'opusscript, sherpa-onnx-node'])

  const w = voiceNativeCheck({ cfg: VOICE_CFG, kind: 'npm', probe: probe(NO_OPUS) })
  assert.deepEqual([w.level, w.key, w.vars.missing, w.vars.hint], ['warn', 'doctor.voiceNative.missing.packaged', 'opusscript', 'npm i -g mcmate'])
  // Görev 38: no voice module needs an install script any more, so a plain reinstall is the hint.
  assert.match(en(w.key, w.vars), /Reinstall with `npm i -g mcmate`/)
  assert.doesNotMatch(en(w.key, w.vars), /allow-scripts/)
  assert.match(en(w.key, w.vars), /Voice does not work .*\(the rest of mcmate works\)/)

  const s = voiceNativeCheck({ cfg: { voice: { provider: 'local' } }, kind: 'git', codeRoot: '/src/mcmate', probe: probe(NONE) })
  assert.deepEqual([s.level, s.key, s.vars.hint], ['warn', 'doctor.voiceNative.missing.source', 'npm install'], 'a voice section counts as configured')
  assert.match(en(s.key, s.vars), /Run `npm install` in \/src\/mcmate/)
  assert.match(s.vars.errors, /sherpa-onnx-node: not installed/)

  for (const cfg of [null, {}, { channels: { discord: { enabled: false, voiceChannelId: '222222222222222222' } } }]) {
    const i = voiceNativeCheck({ cfg, kind: 'npm', probe: probe(NO_OPUS) })
    assert.deepEqual([i.level, i.key], ['skip', 'doctor.voiceNative.unused.packaged'], JSON.stringify(cfg))
  }
  assert.equal(voiceNativeCheck({ cfg: {}, kind: 'source', probe: probe(NONE) }).key, 'doctor.voiceNative.unused.source')
  const un = voiceNativeCheck({ cfg: VOICE_CFG, kind: 'npm', probe: () => ({ error: 'ETIMEDOUT' }) })
  assert.deepEqual([un.level, un.key, un.vars.reason], ['warn', 'doctor.voiceNative.unchecked', 'ETIMEDOUT'])
  assert.equal(voiceNativeCheck({ cfg: {}, kind: 'npm', probe: () => null }).level, 'skip')
})

test('voice native probe: resolves from the package folders and loads in a child process', () => {
  const base = tmp()
  const mod = (name, body) => {
    const dir = path.join(base, 'node_modules', ...name.split('/'))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
    fs.writeFileSync(path.join(dir, 'index.js'), body)
  }
  fs.writeFileSync(path.join(base, 'package.json'), '{"name":"fake-voice"}')
  // A module whose load leaves a mark: the mark must not appear in THIS process.
  mod('@fake/good', 'globalThis.__g30Loaded = true; module.exports = 1')
  mod('fake-broken', "throw new Error('Cannot find module ' + JSON.stringify('/x/prebuild/addon.node'))")
  const r = probeNativeModules({ bases: [path.join(base, 'missing-folder'), base], modules: ['@fake/good', 'fake-broken', 'fake-absent'] })
  assert.ok(Array.isArray(r.modules), JSON.stringify(r))
  const by = Object.fromEntries(r.modules.map((m) => [m.name, m]))
  assert.deepEqual([by['@fake/good'].found, by['@fake/good'].loaded], [true, true])
  assert.deepEqual([by['fake-broken'].found, by['fake-broken'].loaded], [true, false])
  assert.match(by['fake-broken'].error, /Cannot find module/)
  assert.deepEqual([by['fake-absent'].found, by['fake-absent'].loaded], [false, false])
  assert.equal(globalThis.__g30Loaded, undefined, 'loaded in a child process, not here')
  // An injected runner that fails gives an error result, not a throw.
  assert.ok(probeNativeModules({ bases: [base], run: () => ({ status: 1, stdout: '' }) }).error)
  assert.ok(probeNativeModules({ bases: [base], run: () => { throw new Error('spawn EPERM') } }).error)
})

test('voice native bases: the voice package of either layout and the code folder, only existing ones', () => {
  const code = tmp()
  fs.mkdirSync(path.join(code, 'packages', 'voice'), { recursive: true })
  const data = tmp()
  const b = voiceNativeBases(data, code)
  assert.ok(b.includes(path.join(code, 'packages', 'voice')))
  assert.ok(b.includes(code))
  assert.ok(!b.includes(path.join(code, 'ses')))
})

test('runDoctor: the new lines only when asked; order node, install, update; JSON shape', async () => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1 }))
  const common = { root, configFile: path.join(root, 'config.json'), env: { MCMATE_DOCTOR_KNOWLEDGE: '0' }, home: root, quick: true, portCheck: async () => true, procs: { isAlive: () => false } }
  const plain = await runDoctor(common)
  assert.equal(plain.checks.some((c) => ['install', 'update', 'voice.native'].includes(c.id)), false, 'old callers (start gate, tests) are unchanged')

  let resolveUpdate
  const pending = new Promise((r) => { resolveUpdate = r })
  const run = runDoctor({
    ...common,
    install: { kind: 'npm', root, codeRoot: '/pkg/mcmate', version: '0.1.1' },
    update: pending,
    voiceNative: probe(NO_OPUS),
  })
  setTimeout(() => resolveUpdate({ enabled: true, current: '0.1.1', latest: '0.2.0', source: 'npm', checkedAt: '2026-12-19T10:00:00.000Z', available: true }), 20)
  const r = await run
  assert.deepEqual(r.checks.slice(0, 3).map((c) => c.id), ['node', 'install', 'update'])
  assert.equal(r.checks.find((c) => c.id === 'voice.native').level, 'skip', 'voice not configured')
  assert.equal(r.ok, true, 'none of the new lines fails the doctor')
  const j = doctorJson(en, r)
  const u = j.checks.find((c) => c.id === 'update')
  assert.deepEqual(u, { current: '0.1.1', latest: '0.2.0', source: 'npm', checkedAt: '2026-12-19T10:00:00.000Z', available: true, reason: '-', id: 'update', level: 'warn', message: 'Update: mcmate 0.2.0 is available (installed: 0.1.1). Run `mcmate update`.' })
  const lines = formatDoctor(en, r)
  assert.ok(lines.includes('[WARN] Update: mcmate 0.2.0 is available (installed: 0.1.1). Run `mcmate update`.'), lines.join('\n'))

  // A rejected update promise is ignored (no line, no crash).
  const bad = await runDoctor({ ...common, update: Promise.reject(new Error('x')) })
  assert.equal(bad.checks.some((c) => c.id === 'update'), false)
})
