// Görev 42 E10 (Codex 11 ek, 0.2.2 yayın engeli; gerçek Colab denemesi, E09'dan sonra): the patch check passed on the
// VM, the bot still never joined: prismarine-chunk "chunkImplementations[version.type][version.majorVersion] is not a
// function" for 26.3. The installed npm package carries private copies of the 26.3 PrismarineJS stack (same version
// numbers as the registry); the Colab code archive carried only bundleDependencies (+ E09's patched folders), so the
// VM's `npm install` fetched registry copies of minecraft-protocol / prismarine-chunk that do not know 26.3.
//   (1) the archive carries every package the installed package bundles (bundleDependencies and all their
//       dependencies inside its node_modules, nested ones too) and a manifest with their content digests;
//   (2) after the VM setup the agent checks the carried packages (unchanged, no registry copy of a vendor stack
//       package) and loads 26.3; a mismatch stops the start before the bot, the machine closes.
// E11: the VM (`colab run`, source layout) looks for the speech model in packages/voice/modeller; the device's model
// (data/voice/modeller of an npm install) is never in a snapshot (model folders are excluded). `colab run` installs
// the missing model where the VM's voice bridge looks, before the bot starts.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { RESULT_PREFIX, runAgent } from '../mcmate/colab-remote-agent.mjs'
import { JOIN_MARK, packInstall, codePackProblems, cmdColabRemote } from '../mcmate/colab-remote.mjs'
import { unpackTar } from '../mcmate/tar-lite.mjs'
import { buildConfig } from '../mcmate/setup.mjs'
import { main } from '../cli.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g42e10-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const pj = (name, version, dependencies = {}) => JSON.stringify({ name, version, main: 'index.js', dependencies })
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`

// prismarine-chunk as the vendored copy knows 26.3, and as the registry copy fails (the error seen on the VM)
const CHUNK_VENDORED = "module.exports = (v) => { const d = require('minecraft-data')(v); if (!d) throw new Error('no data'); return class Chunk {} }\n"
const CHUNK_REGISTRY = "module.exports = (v) => { const impl = { pc: {} }; return impl.pc['26.3'](v) }\n"
const MCDATA = "module.exports = (v) => (v === '26.3' || v === '1.21.4' ? { version: { majorVersion: v, type: 'pc' } } : null)\n"

/**
 * An installed npm package of mcmate as `npm i mcmate` lays it out: bundleDependencies mineflayer and minecraft-data;
 * minecraft-protocol, prismarine-chunk and prismarine-physics are dependencies of mineflayer hoisted next to it (not in
 * the list); prismarine-chunk has a nested dependency; left-pad is an unrelated registry dependency.
 */
function installedPackage({ stack = true } = {}) {
  const root = path.join(tmp('npm'), 'node_modules', 'mcmate')
  put(root, 'package.json', JSON.stringify({ name: 'mcmate', version: '0.2.2', bundleDependencies: ['mineflayer', 'minecraft-data'], dependencies: { mineflayer: '4.39.0', 'minecraft-data': '3.120.0', 'left-pad': '1.0.0' } }))
  for (const f of ['tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs', 'packages/supervisor/dist/index.js', 'packages/mcp/dist/mcp-server.js']) put(root, f, '// x\n')
  put(root, 'packages/mcp/package.json', JSON.stringify({ name: '@mcmate/mcp', dependencies: { mineflayer: '4.39.0' } }))
  put(root, 'packages/mcp/vendor-patches.json', JSON.stringify({ yamalar: [{ paket: 'prismarine-physics', kimden: 'mineflayer', dosya: 'index.js', yamali: crypto.createHash('sha256').update('// physics\n').digest('hex') }] }))
  put(root, 'node_modules/mineflayer/package.json', pj('mineflayer', '4.39.0', stack ? { 'minecraft-protocol': '1.68.0', 'prismarine-chunk': '1.41.0', 'prismarine-physics': '1.11.1', 'minecraft-data': '3.120.0' } : { 'minecraft-data': '3.120.0' }))
  put(root, 'node_modules/mineflayer/index.js', "module.exports = { testedVersions: ['1.21.4', '26.3'] }\n")
  put(root, 'node_modules/minecraft-data/package.json', pj('minecraft-data', '3.120.0'))
  put(root, 'node_modules/minecraft-data/index.js', MCDATA)
  put(root, 'node_modules/minecraft-data/data/pc/26.3/protocol.json', '{"v":"26.3"}')
  if (stack) {
    put(root, 'node_modules/minecraft-protocol/package.json', pj('minecraft-protocol', '1.68.0', { 'minecraft-data': '3.120.0' }))
    put(root, 'node_modules/minecraft-protocol/src/version.js', '// 26.3 = 777\n')
    put(root, 'node_modules/prismarine-chunk/package.json', pj('prismarine-chunk', '1.41.0', { 'minecraft-data': '3.120.0', 'prismarine-nbt': '2.0.0' }))
    put(root, 'node_modules/prismarine-chunk/index.js', CHUNK_VENDORED)
    put(root, 'node_modules/prismarine-chunk/node_modules/prismarine-nbt/package.json', pj('prismarine-nbt', '2.0.0'))
    put(root, 'node_modules/prismarine-chunk/node_modules/prismarine-nbt/index.js', '// nbt\n')
    put(root, 'node_modules/prismarine-physics/package.json', pj('prismarine-physics', '1.11.1'))
    put(root, 'node_modules/prismarine-physics/index.js', '// physics\n')
  }
  put(root, 'node_modules/left-pad/package.json', pj('left-pad', '1.0.0'))
  return root
}

/** The archive unpacked into a folder without node_modules above it (the VM's /content/mcmate). */
function unpackTo(buf) {
  const dir = tmp('vm')
  for (const e of unpackTar(zlib.gunzipSync(buf))) put(dir, e.path, e.data)
  return dir
}

test('E10 (1): the code archive carries every bundled package: transitive and nested ones too, not registry-only ones', () => {
  const pk = packInstall(installedPackage(), { kind: 'npm' })
  for (const p of ['node_modules/minecraft-protocol/src/version.js', 'node_modules/prismarine-chunk/index.js', 'node_modules/prismarine-chunk/node_modules/prismarine-nbt/index.js', 'node_modules/prismarine-physics/index.js', 'node_modules/minecraft-data/data/pc/26.3/protocol.json', 'node_modules/mineflayer/index.js']) {
    assert.ok(pk.paths.includes(p), `${p} in the archive`)
  }
  assert.ok(!pk.paths.some((p) => p.startsWith('node_modules/left-pad/')), 'a dependency npm did not bundle stays out (the VM installs it)')
  assert.ok(pk.paths.includes('.mcmate-bundle.json'), 'the archive has the manifest of the carried packages')
  const m = JSON.parse(unpackTar(zlib.gunzipSync(pk.buf)).find((e) => e.path === '.mcmate-bundle.json').data.toString())
  const names = m.packages.map((p) => p.name)
  for (const n of ['minecraft-data', 'minecraft-protocol', 'mineflayer', 'prismarine-chunk', 'prismarine-physics', 'prismarine-nbt']) assert.ok(names.includes(n), `${n} in the manifest`)
  assert.ok(m.packages.every((p) => /^[a-f0-9]{64}$/.test(p.digest) && p.files > 0))
  assert.deepEqual(codePackProblems('npm', pk.paths, pk.patchProblems), [])
})

test('E10 (1): an install that lacks a vendor stack package stops the start before a machine opens', () => {
  const pk = packInstall(installedPackage({ stack: false }), { kind: 'npm' })
  const problems = codePackProblems('npm', pk.paths, pk.patchProblems)
  for (const n of ['minecraft-protocol', 'prismarine-chunk', 'prismarine-physics']) assert.ok(problems.some((p) => p.includes(n)), `${n}: ${problems.join('; ')}`)
})

test('E10 (2): VM check: the carried stack passes; a registry copy (replaced or added nested) and 26.3 that does not load fail', async () => {
  const { checkBundle, smokeStack } = await import('../mcmate/bundle-stack.mjs')
  const pk = packInstall(installedPackage(), { kind: 'npm' })
  const good = unpackTo(pk.buf)
  const ok = checkBundle(good)
  assert.equal(ok.ok, true, ok.problems.join('; '))
  assert.ok(ok.checked >= 6)
  // npm replaced the carried prismarine-chunk by the registry one (same version number)
  const replaced = unpackTo(pk.buf)
  put(replaced, 'node_modules/prismarine-chunk/index.js', CHUNK_REGISTRY)
  const r1 = checkBundle(replaced)
  assert.equal(r1.ok, false)
  assert.ok(r1.problems.some((p) => p.startsWith('node_modules/prismarine-chunk:') && p.includes('content differs')), r1.problems.join('; '))
  // npm put a registry copy under mineflayer (the carried top-level one untouched)
  const nested = unpackTo(pk.buf)
  put(nested, 'node_modules/mineflayer/node_modules/prismarine-chunk/package.json', pj('prismarine-chunk', '1.41.0'))
  put(nested, 'node_modules/mineflayer/node_modules/prismarine-chunk/index.js', CHUNK_REGISTRY)
  const r2 = checkBundle(nested)
  assert.equal(r2.ok, false)
  assert.ok(r2.problems.some((p) => p.includes('node_modules/mineflayer/node_modules/prismarine-chunk') && p.includes('registry')), r2.problems.join('; '))
  // the smoke test itself: the registry loader throws the VM's error for 26.3
  const s = smokeStack(nested)
  assert.equal(s.ok, false)
  assert.ok(s.problems.some((p) => p.startsWith('prismarine-chunk(26.3)') && /not a function/.test(p)), s.problems.join('; '))
  // no manifest: never passes
  assert.equal(checkBundle(tmp('bare')).ok, false)
})

test('E10 (2): the VM agent `stack` reports the check as is', async () => {
  const work = tmp('work')
  const bare = await runAgent(['stack', '--work', work], { root: tmp('noroot') })
  assert.equal(bare.ok, false)
  assert.equal(bare.code, 'stack-mismatch')
  const good = unpackTo(packInstall(installedPackage(), { kind: 'npm' }).buf)
  const r = await runAgent(['stack', '--work', work], { root: good })
  assert.equal(r.ok, true, JSON.stringify(r))
})

test('E10 (1): a git spec of a carried package on a carried package is pinned to its version (npm keeps the copy)', async () => {
  const { checkBundle } = await import('../mcmate/bundle-stack.mjs')
  const root = installedPackage()
  // the vendored mineflayer asks for the 26.3 branch of minecraft-protocol on GitHub; uuid is an ordinary dependency
  put(root, 'node_modules/mineflayer/package.json', pj('mineflayer', '4.39.0', { 'minecraft-protocol': 'github:PrismarineJS/node-minecraft-protocol#pc26_3', 'prismarine-chunk': '1.41.0', 'prismarine-physics': '1.11.1', 'minecraft-data': '3.120.0', uuid: '^11.0.0' }))
  put(root, 'node_modules/uuid/package.json', pj('uuid', '11.1.1'))
  put(root, 'node_modules/uuid/index.js', '// uuid\n')
  const pk = packInstall(root, { kind: 'npm' })
  const entries = unpackTar(zlib.gunzipSync(pk.buf))
  const mf = JSON.parse(entries.find((e) => e.path === 'node_modules/mineflayer/package.json').data.toString())
  assert.equal(mf.dependencies['minecraft-protocol'], '1.68.0', 'the archive copy names the carried version')
  assert.equal(mf.dependencies.uuid, '^11.0.0', 'version ranges stay')
  assert.ok(pk.pinnedSpecs.some((x) => x.includes('minecraft-protocol')), pk.pinnedSpecs.join('; '))
  const m = JSON.parse(entries.find((e) => e.path === '.mcmate-bundle.json').data.toString())
  assert.equal(m.packages.find((p) => p.name === 'minecraft-protocol').pinned, true)
  assert.equal(m.packages.find((p) => p.name === 'uuid').pinned, false)
  // npm moving an ordinary carried package (uuid) is listed, not a failure; a changed stack package is a failure
  const vm = unpackTo(pk.buf)
  fs.rmSync(path.join(vm, 'node_modules', 'uuid'), { recursive: true })
  const r = checkBundle(vm)
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.ok(r.rearranged.some((x) => x.startsWith('node_modules/uuid')), r.rearranged.join('; '))
  put(vm, 'node_modules/minecraft-protocol/src/version.js', '// branch head\n')
  assert.equal(checkBundle(vm).ok, false)
})

/** The lock lives in oss/overlay/scripts (private repository) or scripts/ (open-source tree). */
const LOCK_FILE = [path.join(HERE, '..', '..', 'oss', 'overlay', 'scripts', 'vendor-stack.lock.json'), path.join(HERE, '..', '..', 'scripts', 'vendor-stack.lock.json')].find((f) => fs.existsSync(f))

test('E10: VENDOR_STACK is the package list of scripts/vendor-stack.lock.json', async () => {
  const { VENDOR_STACK } = await import('../mcmate/bundle-stack.mjs')
  const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
  assert.deepEqual([...VENDOR_STACK].sort(), lock.packages.map((p) => p.name).sort())
})

// ---- the start of an npm install (fake Colab CLI)

function fakeVm({ stack = { ok: true, checked: 9, problems: [] } } = {}) {
  const calls = []
  const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return { code: 0, stdout: '[colab] No active sessions found on server.\n', stderr: '' }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        if (code.split('\n').some((l) => l.startsWith(JOIN_MARK))) return ok({ ok: true })
        if (code.includes('NODE_V')) { rec.op = 'bootstrap'; return ok({ ok: true, timings: {} }) }
        const am = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code)
        const a = am ? JSON.parse(JSON.parse(am[1])) : null
        if (!a) return { code: 0, stdout: 'ok\n', stderr: '' }
        rec.op = a[0]
        if (a[0] === 'init') return a.includes('--expect-seq') ? ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] }) : ok({ ok: true, firstUse: true })
        if (a[0] === 'patches') return ok({ ok: true, checked: 8, problems: [] })
        if (a[0] === 'stack') return ok(stack)
        if (a[0] === 'start-bot') return ok({ ok: true, pid: 77, secretNames: [] })
        if (a[0] === 'status') return ok({ ok: true, bot: { pid: 77, running: true }, health: { ok: true, httpOk: true, body: { ok: true, sorunlar: [], mcp: { connected: true, connectionState: 'connected' } } } })
        return ok({ ok: true })
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { calls, runner, ops: () => calls.map((c) => c.op ?? c.args[0]) }
}

function npmDevice(vm) {
  const codeRoot = installedPackage()
  const root = tmp('data')
  put(root, 'config.json', JSON.stringify(buildConfig({ language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } }).config))
  const out = []
  const err = []
  let clock = Date.parse('2026-12-20T12:00:00Z')
  const ctx = {
    root, cwd: root, env: { ANTHROPIC_API_KEY: 'synthetic-e10-value' }, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: () => ({ pid: 4242, unref() {} }), now: () => new Date(clock += 10_000), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: vm.runner, sleep: async () => {}, tmpDir: tmp('t'), codeRoot, installKind: 'npm',
    ui: { progress: () => ({ update() {}, stop() {}, fail() {} }) }, ledgerChecks: { spend: () => null, voice: () => null },
  }
  return { ctx, out, err, start: () => cmdColabRemote(ctx, { positionals: ['start'], flags: { '--session': 'g42-e10' } }) }
}

test('E10 (2): a vendor stack mismatch on the VM after its setup stops the start before the bot, the machine closes', async () => {
  const vm = fakeVm({ stack: { ok: false, code: 'stack-mismatch', checked: 9, problems: ['node_modules/prismarine-chunk: content differs (12 files, expected 14)', 'prismarine-chunk(26.3): x is not a function'] } })
  const d = npmDevice(vm)
  assert.equal(await d.start(), 1)
  const ops = vm.ops()
  assert.ok(ops.indexOf('stack') > ops.indexOf('patches') && ops.indexOf('patches') > ops.indexOf('bootstrap'), ops.join(' '))
  assert.ok(!ops.includes('start-bot'), 'the bot is not started')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.stackMismatch') && l.includes('node_modules/prismarine-chunk: content differs')), d.err.join('\n'))
  assert.ok(ops.includes('stop'), 'our machine is closed')
})

test('E10 (2): a matching stack lets the start go on to the bot', async () => {
  const vm = fakeVm()
  const d = npmDevice(vm)
  assert.equal(await d.start(), 0, d.err.join('\n'))
  const ops = vm.ops()
  assert.ok(ops.indexOf('stack') >= 0 && ops.indexOf('stack') < ops.indexOf('start-bot'), ops.join(' '))
})

// ---- E11: the speech model on the VM

const SPEECH_FILES = ['encoder.int8.onnx', 'decoder.onnx', 'joiner.int8.onnx', 'tokens.txt']
const VOICE_CONFIG = { version: 1, server: { auth: 'offline' }, channels: { discord: { enabled: true, guildId: '1'.repeat(18), voiceChannelId: '2'.repeat(18), textChannelId: '3'.repeat(18) } } }

async function colabRunVoice(config, { fetchStatus = 404 } = {}) {
  const root = tmp('vmroot')
  put(root, 'packages/supervisor/dist/index.js', '// fake supervisor\n')
  put(root, 'config.json', JSON.stringify(config))
  // the VM is a source layout: the bridge looks in packages/voice/modeller (settings.js voiceDataDir)
  const modelDir = path.join(root, 'packages', 'voice', 'modeller', 'seda-v0.2')
  const readiness = () => ({ stt: { needed: true, ok: false, model: 'seda-v0.2', path: modelDir, missing: SPEECH_FILES.map((f) => path.join(modelDir, f)) }, kws: { needed: false }, tts: { needed: false } })
  const order = []
  const fetched = []
  const fetchImpl = async (url) => { order.push('fetch'); fetched.push(String(url)); return { ok: false, status: fetchStatus, headers: new Map(), body: null } }
  const out = [], err = []
  const code = await main(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--no-restore'], {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux',
    portCheck: async () => true, now: () => new Date('2026-12-20T10:00:00.000Z'), signals: new EventEmitter(),
    timers: { setTimeout: () => 1, clearTimeout: () => {} },
    env: { MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'Europe/Istanbul' },
    colabState: { DEFAULT_KEEP: 3, probeStateDir: () => ({ ok: true }), saveSnapshot: async () => ({ ok: true, seq: 1, files: 1, bytes: 1, warnings: [] }), restoreSnapshot: async () => ({ restored: false }), stateStatus: () => ({}) },
    colabStart: async () => { order.push('start'); return 0 },
    voiceReadiness: readiness, fetch: fetchImpl,
  })
  return { code, out: out.join('\n'), err: err.join('\n'), order, fetched, modelDir }
}

test('E11: colab run installs the missing speech model where the VM voice bridge looks, before the bot starts', async () => {
  const r = await colabRunVoice(VOICE_CONFIG)
  assert.ok(r.fetched.some((u) => u.includes('seda-v0.2') && u.endsWith('encoder.int8.onnx')), `downloads: ${r.fetched.join(', ')}`)
  assert.ok(r.order.indexOf('fetch') >= 0 && r.order.indexOf('fetch') < r.order.indexOf('start'), r.order.join(' '))
  assert.ok(r.out.includes(r.modelDir), `names the folder: ${r.out}`)
  // a failed download is a warning: the bot starts without local voice input
  assert.equal(r.code, 0, r.err)
  assert.match(r.err, /speech/i)
})

test('E11: without Discord voice colab run downloads nothing', async () => {
  const r = await colabRunVoice({ version: 1, server: { auth: 'offline' } })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(r.fetched, [])
  assert.deepEqual(r.order, ['start'])
})
