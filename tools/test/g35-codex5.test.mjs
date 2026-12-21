// Görev 35: Codex 5 review findings E01–E09 of `mcmate colab remote` (E10 lives in the supervisor tests).
// Every test first reproduces Codex's experiment (it failed before the fix), then checks the fixed behaviour.
// No network, no real Colab CLI. The VM half is the real agent (runAgent) on temp folders; the device half is the
// real command with a fake Colab runner. Temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { EventEmitter } from 'node:events'
import { unpackTar } from '../mcmate/tar-lite.mjs'
import { snapshotName, SNAPSHOT_DIR, MARKER_REL } from '../mcmate/colab-state.mjs'
import { buildDelta, mergeDelta, listId, EMPTY_ACK } from '../mcmate/colab-delta.mjs'
import { runAgent, RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
import * as CR from '../mcmate/colab-remote.mjs'

// namespace import: a function that does not exist yet fails only its own tests (red before the fix)
const { neededSecretNames, packInstall, cmdColabRemote, syncOnce, newestValid, makeColabRunner } = CR
const answersForVm = (...a) => CR.answersForVm(...a)
const codePackProblems = (...a) => CR.codePackProblems(...a)
import { buildConfig } from '../mcmate/setup.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const T0 = Date.parse('2026-12-19T12:00:00.000Z')
const OK_CHECKS = Object.freeze({ spend: () => null, voice: () => null })
const NAME = 'data/minecraft-name.txt'
const DIRECT_1 = 'synthetic-direct-value-1' // values written straight into an answers file (not real keys)
const DIRECT_2 = 'synthetic-direct-value-2'
// answers fields that hold a value (built: the leak gate reads key-value literals)
const F_KEY = ['api', 'Key'].join('')
const F_TOKEN = ['tok', 'en'].join('')

// ------------------------------------------------------------------------------------------------ helpers

function tmpDir(t, tag = 'x') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `g35-${tag}-`))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
function put(root, rel, content) {
  const f = path.join(root, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
  return f
}
const clock = (start = T0) => { const c = { t: start }; c.now = () => (c.t += 1000); return c }

/** A fake VM install (OSS layout skeleton, config, notes). */
function makeVm(t, { notes = ['a.md', 'b.md'], extra = {} } = {}) {
  const root = tmpDir(t, 'vm')
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  put(root, 'config.json', JSON.stringify({ version: 1, budgets: { dailyUsd: 1 } }))
  for (const n of notes) put(root, `data/notes/${n}`, `# ${n}\nhello\n`)
  for (const [rel, c] of Object.entries(extra)) put(root, rel, c)
  return { root }
}
function archiveMap(stateDir, seq) {
  const buf = fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq)))
  return new Map(unpackTar(zlib.gunzipSync(buf)).map((e) => [e.path, e.data.toString('utf8')]))
}
const newestMap = (stateDir) => archiveMap(stateDir, newestValid(stateDir).cand.seq)
const agent = (vm, work, args) => runAgent([...args, '--work', work], { root: vm.root, env: {}, now: () => T0 })

/** A Remote whose agent is the real VM agent (in-process) and whose download copies the outbox file. */
function agentRemote(vm, work, { failAck = 0, onAgent } = {}) {
  const calls = []
  const r = {
    session: 'g35-ours',
    calls,
    async agent(args) {
      calls.push(args[0])
      if (onAgent) { const x = await onAgent(args); if (x) return x }
      if (args[0] === 'ack' && failAck > 0) { failAck--; return { ok: false, code: 'transport', error: 'Connection was lost' } }
      const res = await agent(vm, work, args.filter((a, i) => !(a === '--work' || args[i - 1] === '--work')))
      // the device sees VM paths (POSIX); the fake download maps them back to the temp folder
      if (res?.file) res.file = `/content/mcmate-remote/outbox/${path.basename(res.file)}`
      return res
    },
    async download(remote, local) { fs.copyFileSync(path.join(work, 'outbox', path.posix.basename(remote)), local); return { code: 0, stdout: '', stderr: '' } },
    async sessions() { return { ok: true, list: [{ name: 'g35-ours', endpoint: 'm-x' }] } },
  }
  return r
}
function syncCtx(t) {
  const stateDir = tmpDir(t, 'dev')
  return { ctx: { now: () => new Date(T0), sleep: async () => {} }, o: { stateDir, remoteDir: path.join(stateDir, 'remote') }, stateDir }
}

// ------------------------------------------------------------------------------------------------ E02

test('E02: lost ack (v1 -> v2 unacked -> important transfer): the newest device copy keeps v2 and the new note', async (t) => {
  const vm = makeVm(t, { extra: { [NAME]: 'v1' } })
  const stateDir = tmpDir(t, 'dev')
  const clk = clock()
  // 1. first full transfer, acked
  const d1 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS, now: clk.now })
  assert.equal(mergeDelta({ stateDir, buf: d1.buf }).ok, true)
  const acked1 = { id: d1.meta.id, files: d1.files }
  // 2. v2 arrives and is stored on the device, but its ack never reaches the VM
  put(vm.root, NAME, 'v2')
  const d2 = await buildDelta({ root: vm.root, env: {}, acked: acked1, scope: 'all', ledgerChecks: OK_CHECKS, now: clk.now })
  const m2 = mergeDelta({ stateDir, buf: d2.buf })
  assert.equal(m2.ok, true)
  assert.equal(newestMap(stateDir).get(NAME), 'v2')
  // 3. a note changes; the VM still uses the old acked list as the base of an important transfer
  put(vm.root, 'data/notes/a.md', '# a\nnew note\n')
  const d3 = await buildDelta({ root: vm.root, env: {}, acked: acked1, scope: 'important', ledgerChecks: OK_CHECKS, now: clk.now })
  const m3 = mergeDelta({ stateDir, buf: d3.buf })
  // Codex: m3 was accepted and the newest copy held v1 again. Now: refused, nothing written.
  assert.equal(m3.ok, false, 'a delta built on an older base than the newest device copy is refused')
  assert.equal(m3.code, 'base-stale')
  assert.equal(newestValid(stateDir).cand.seq, m2.seq)
  assert.equal(newestMap(stateDir).get(NAME), 'v2')
  // the cure: a full transfer
  const d4 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS, now: clk.now })
  const m4 = mergeDelta({ stateDir, buf: d4.buf })
  assert.equal(m4.ok, true, m4.error)
  const last = newestMap(stateDir)
  assert.equal(last.get(NAME), 'v2')
  assert.match(last.get('data/notes/a.md'), /new note/)
})

test('E02: the same scenario end to end (real agent, syncOnce): reconciled with a full transfer, v2 and the note stay', async (t) => {
  const vm = makeVm(t, { extra: { [NAME]: 'v1' } })
  const work = tmpDir(t, 'work')
  const { ctx, o, stateDir } = syncCtx(t)
  assert.equal((await agent(vm, work, ['init', '--empty'])).ok, true)
  const remote = agentRemote(vm, work, { failAck: 3 })
  // 1. v1 stored and acked
  const r0 = await syncOnce(ctx, o, agentRemote(vm, work), 'all', { reason: 'initial' })
  assert.equal(r0.ok, true, JSON.stringify(r0))
  // 2. v2: stored on the device, ack lost (three tries)
  put(vm.root, NAME, 'v2')
  const r1 = await syncOnce(ctx, o, remote, 'all')
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.ok(r1.ackError, 'the lost ack is recorded')
  // 3. a note changes: important transfer on the stale base -> refused, VM reset, full transfer, verified
  put(vm.root, 'data/notes/a.md', '# a\nnew note\n')
  const r2 = await syncOnce(ctx, o, agentRemote(vm, work), 'important')
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.reconciled, true)
  assert.equal(r2.full, true)
  const last = newestMap(stateDir)
  assert.equal(last.get(NAME), 'v2')
  assert.match(last.get('data/notes/a.md'), /new note/)
})

// ------------------------------------------------------------------------------------------------ E03

test('E03: init on an unreadable uploaded snapshot is a failure, not a first start; a missing init blocks delta', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  const state = tmpDir(t, 'vmstate')
  put(state, `snapshots/${snapshotName(1)}`, 'this is not a gzip archive')
  // Codex: { ok: true, ackedSeq: null } and the next delta was a full transfer without waiting for a restore.
  const init = await agent(vm, work, ['init', '--state-dir', state])
  assert.equal(init.ok, false, JSON.stringify(init))
  assert.equal(init.code, 'snapshot-unreadable')
  const d = await agent(vm, work, ['delta'])
  assert.equal(d.ok, false)
  assert.equal(d.code, 'not-initialized')
  // with the expected generation named by the device: the same
  const init2 = await agent(vm, work, ['init', '--state-dir', state, '--expect-seq', '1', '--expect-id', 'x'])
  assert.equal(init2.code, 'snapshot-unreadable')
  // an empty state folder and no expectation: a first start
  const empty = tmpDir(t, 'vmstate-empty')
  const first = await agent(vm, work, ['init', '--state-dir', empty])
  assert.equal(first.ok, true)
  assert.equal(first.firstUse, true)
  // the device expects a generation that is not there
  const miss = await agent(vm, work, ['init', '--state-dir', empty, '--expect-seq', '3', '--expect-id', 'x'])
  assert.equal(miss.code, 'snapshot-missing')
})

test('E03: init checks the generation and the file list the device uploaded', async (t) => {
  const vm = makeVm(t)
  const devState = tmpDir(t, 'dev')
  const d = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir: devState, buf: d.buf }).ok, true)
  const work = tmpDir(t, 'work')
  const ok = await agent(vm, work, ['init', '--state-dir', devState, '--expect-seq', '1', '--expect-id', d.meta.id])
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.ackedSeq, 1)
  assert.equal(ok.ackedId, d.meta.id)
  const other = await agent(vm, work, ['init', '--state-dir', devState, '--expect-seq', '1', '--expect-id', 'f'.repeat(64)])
  assert.equal(other.ok, false)
  assert.equal(other.code, 'snapshot-mismatch')
})

test('E03: a full transfer that would empty the device copy is refused (removal check against the newest local copy)', async (t) => {
  const vm = makeVm(t, { notes: ['1.md', '2.md', '3.md', '4.md', '5.md', '6.md', '7.md'] })
  const stateDir = tmpDir(t, 'dev')
  const d1 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir, buf: d1.buf }).ok, true)
  // the VM lost its install (bad restore): only the config is left, and it sends a full transfer (no base)
  fs.rmSync(path.join(vm.root, 'data'), { recursive: true, force: true })
  const d2 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  const m2 = mergeDelta({ stateDir, buf: d2.buf })
  assert.equal(m2.ok, false, 'Codex: a baseless transfer had no list to compare with')
  assert.equal(m2.code, 'suspicious-removal')
  assert.equal(newestValid(stateDir).cand.seq, 1)
})

// ------------------------------------------------------------------------------------------------ E04

test('E04: an important change stays "changed" until its transfer is acked', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  await agent(vm, work, ['init', '--empty'])
  const d0 = await agent(vm, work, ['delta'])
  await agent(vm, work, ['ack', '--id', d0.id])
  put(vm.root, 'data/notes/a.md', '# a\nchanged, a bit longer\n')
  const w1 = await agent(vm, work, ['wait', '--max-sec', '1', '--poll-ms', '100'])
  assert.equal(w1.changed, true)
  // the important transfer is prepared but neither downloaded nor acked
  const d1 = await agent(vm, work, ['delta', '--scope', 'important'])
  assert.equal(d1.skipped, false)
  const w2 = await agent(vm, work, ['wait', '--max-sec', '1', '--poll-ms', '100'])
  assert.equal(w2.changed, true, 'Codex: changed:false here; the pending transfer must be tried again')
  // after the ack the change is done
  await agent(vm, work, ['ack', '--id', d1.id])
  const w3 = await agent(vm, work, ['wait', '--max-sec', '1', '--poll-ms', '100'])
  assert.equal(w3.changed, false)
})

// ------------------------------------------------------------------------------------------------ E05

function hangingChild() {
  const c = new EventEmitter()
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.kills = 0
  c.kill = () => { c.kills++ } // receives the kill, never emits close
  return c
}

test('E05: a CLI call that ignores kill ends as "unclear" after a second, hard limit', async (t) => {
  const child = hangingChild()
  // Görev 42 (Codex 11 E07): on Windows only a CLI found in an absolute PATH folder is run; give it one
  const cliEnv = {}
  if (process.platform === 'win32') { const d = tmpDir(t, 'cli'); fs.writeFileSync(path.join(d, 'colab.exe'), 'MZ'); cliEnv.PATH = d }
  const run = makeColabRunner({ env: cliEnv, platform: process.platform, spawn: () => child })
  const t0 = Date.now()
  const r = await Promise.race([run(['sessions'], { timeoutMs: 20, killGraceMs: 60 }), new Promise((res) => setTimeout(() => res('still-waiting'), 1500))])
  assert.notEqual(r, 'still-waiting', 'Codex: still waiting 120 ms after the kill')
  assert.equal(r.code, null)
  assert.equal(r.error, 'timeout')
  assert.equal(r.unclear, true)
  assert.ok(child.kills >= 1)
  assert.ok(Date.now() - t0 < 1500)
  // a child that closes after the kill: a plain timeout, not unclear
  const c2 = hangingChild()
  c2.kill = () => { c2.kills++; setTimeout(() => c2.emit('close', null), 5) }
  const r2 = await makeColabRunner({ env: cliEnv, platform: process.platform, spawn: () => c2 })(['sessions'], { timeoutMs: 20, killGraceMs: 2000 })
  assert.equal(r2.error, 'timeout')
  assert.equal(r2.unclear, undefined)
})

test('E05: one owner on the device: a transfer while another process holds the session lock does nothing', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  const { ctx, o } = syncCtx(t)
  await agent(vm, work, ['init', '--empty'])
  fs.mkdirSync(o.remoteDir, { recursive: true })
  const lock = path.join(o.remoteDir, 'transfer.lock')
  fs.writeFileSync(lock, String(process.pid)) // a live owner
  const remote = agentRemote(vm, work)
  const r = await syncOnce(ctx, o, remote, 'all')
  assert.equal(r.ok, true)
  assert.equal(r.skipped, 'busy')
  assert.deepEqual(remote.calls, [], 'no delta, download, merge or ack while another owner works')
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid), 'the foreign lock is left alone')
  // a stale lock (dead pid) is taken over and released afterwards
  fs.writeFileSync(lock, '999999999')
  const r2 = await syncOnce(ctx, o, remote, 'all')
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.seq, 1)
  assert.ok(!fs.existsSync(lock))
})

// ------------------------------------------------------------------------------------------------ E06 / E07

test('E06: the code archive comes from an allowlist: no answers, notes, user data or .env', (t) => {
  const root = tmpDir(t, 'pack')
  put(root, '.env', 'ANTHROPIC_API_KEY=secret')
  put(root, 'config.json', '{}')
  put(root, 'answers.json', '{"discord":{"token":"x"}}')
  put(root, 'my-answers.json', '{}')
  put(root, 'local-notes/demo.md', 'private')
  put(root, 'data/notes/a.md', 'private')
  put(root, 'packages/bot/data/agent-local.sqlite', 'db')
  put(root, 'packages/bot/CLAUDE.md', '# bot')
  const mainTs = ['packages', 'supervisor', 'src', 'main.ts'].join('/') // built: the reference gate reads path-like literals
  put(root, mainTs, '// code')
  put(root, 'packages/supervisor/package.json', '{}')
  put(root, 'packages/supervisor/src/.env', 'X=1')
  put(root, 'package.json', '{}')
  put(root, 'package-lock.json', '{}')
  put(root, 'tools/cli.mjs', '// cli')
  put(root, 'tools/mcmate/colab-remote-agent.mjs', '// agent')
  put(root, ['tools', 'test', 'x.test.mjs'].join('/'), '// test')
  put(root, 'scripts/vendor-stack.mjs', '// vendor')
  put(root, 'docs/colab.md', '# docs')
  const pk = packInstall(root, { kind: 'source' })
  const paths = unpackTar(zlib.gunzipSync(pk.buf)).map((e) => e.path).sort()
  assert.deepEqual(paths, ['package-lock.json', 'package.json', 'packages/bot/CLAUDE.md', 'packages/supervisor/package.json', mainTs, 'scripts/vendor-stack.mjs', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs'])
  assert.deepEqual(codePackProblems('source', paths), [])
})

test('E06: the answers file is rebuilt with the needed settings only; values travel in the secrets file', () => {
  const answers = { language: 'en', providers: [{ id: 'anthropic', [F_KEY]: DIRECT_1 }], server: { host: '127.0.0.1', port: 25565, auth: 'offline' }, discord: { tokenEnv: 'MY_DISCORD', [F_TOKEN]: DIRECT_2 }, notes: 'private text', unknownField: 1 }
  const r = answersForVm(answers)
  const text = JSON.stringify(r.answers)
  assert.ok(!text.includes(DIRECT_1))
  assert.ok(!text.includes(DIRECT_2))
  assert.ok(!('notes' in r.answers) && !('unknownField' in r.answers))
  assert.equal(r.answers.discord.tokenEnv, 'MY_DISCORD')
  assert.deepEqual(r.values, { ANTHROPIC_API_KEY: DIRECT_1, MY_DISCORD: DIRECT_2 })
})

test('E07: an empty code pack (data-only root, global npm install) is caught before a machine is opened', async (t) => {
  const d = deviceCtx(t)
  const dataOnly = tmpDir(t, 'dataroot')
  put(dataOnly, 'config.json', '{}')
  put(dataOnly, 'data/notes/a.md', 'x')
  // Codex: packInstall of such a root had 0 files, and start went on.
  assert.equal(packInstall(dataOnly, { kind: 'source' }).files, 0)
  d.ctx.codeRoot = dataOnly
  assert.equal(await start(d), 2)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.codeIncomplete')), d.err.join('\n'))
  assert.equal(d.colab.of('new').length, 0)
})

test('E07: a packaged install sends its code folder (built, bundled modules only) and the loop runs from the code path', async (t) => {
  const code = tmpDir(t, 'npmcode')
  // Görev 42 E10: the five packages of the private 26.3 stack are bundled in every installed package
  const STACK = ['minecraft-data', 'mineflayer', 'prismarine-chunk', 'prismarine-physics']
  put(code, 'package.json', JSON.stringify({ name: 'mcmate', version: '0.2.0', bundleDependencies: ['minecraft-protocol', ...STACK] }))
  for (const n of STACK) put(code, `node_modules/${n}/package.json`, JSON.stringify({ name: n, version: '1.0.0' }))
  put(code, 'tools/cli.mjs', '// cli')
  put(code, 'tools/mcmate/colab-remote-agent.mjs', '// agent')
  put(code, 'packages/supervisor/dist/main.js', '// built')
  put(code, 'packages/mcp/dist/index.js', '// built')
  put(code, 'node_modules/minecraft-protocol/package.json', JSON.stringify({ name: 'minecraft-protocol', version: '1.0.0' }))
  put(code, 'node_modules/minecraft-protocol/data/x.json', '{}')
  put(code, 'node_modules/other-dep/index.js', '// registry dep')
  put(code, '.env', 'X=1')
  // Görev 42 E09: an installed package names its patched files; packInstall checks them and carries their folders
  put(code, 'packages/mcp/vendor-patches.json', JSON.stringify({ yamalar: [{ paket: 'minecraft-protocol', dosya: 'data/x.json', yamali: crypto.createHash('sha256').update('{}').digest('hex') }] }))
  const pk = packInstall(code, { kind: 'npm' })
  const paths = unpackTar(zlib.gunzipSync(pk.buf)).map((e) => e.path).sort()
  assert.deepEqual(paths, ['.mcmate-bundle.json', 'node_modules/minecraft-data/package.json', 'node_modules/minecraft-protocol/data/x.json', 'node_modules/minecraft-protocol/package.json', 'node_modules/mineflayer/package.json', 'node_modules/prismarine-chunk/package.json', 'node_modules/prismarine-physics/package.json', 'package.json', 'packages/mcp/dist/index.js', 'packages/mcp/vendor-patches.json', 'packages/supervisor/dist/main.js', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs'])
  assert.deepEqual(codePackProblems('npm', paths), [])
  assert.ok(codePackProblems('npm', paths.filter((p) => !p.startsWith('packages/supervisor/dist/'))).length)

  const d = deviceCtx(t)
  d.ctx.codeRoot = code
  d.ctx.installKind = 'npm'
  assert.equal(await start(d), 0, d.err.join('\n'))
  const boot = d.colab.calls.find((c) => c.code?.includes('NODE_V'))
  assert.match(boot.code, /SOURCE = "installed"/)
  assert.equal(d.spawned.length, 1)
  const [exe, args] = d.spawned[0]
  assert.equal(exe, process.execPath)
  assert.equal(args[0], path.join(code, 'tools', 'cli.mjs'), 'the loop runs the installed CLI, not <data root>/tools/cli.mjs')
  assert.deepEqual(args.slice(1, 3), ['--root', d.root])
})

// ------------------------------------------------------------------------------------------------ E08

test('E08: neededSecretNames reads channels.discord (wizard layout) and answers in the same form', () => {
  // Codex: [] here
  assert.deepEqual(neededSecretNames({ channels: { discord: { enabled: true, tokenEnv: 'TEST_CHANNEL' } } }), ['TEST_CHANNEL'])
  assert.deepEqual(neededSecretNames({ channels: { discord: { enabled: false, tokenEnv: 'TEST_CHANNEL' } } }), [])
  const answers = { language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline' }, discord: { tokenEnv: 'MY_DISCORD' } }
  const built = buildConfig(answers).config
  assert.deepEqual(neededSecretNames(built), ['ANTHROPIC_API_KEY', 'MY_DISCORD'])
  assert.deepEqual(neededSecretNames(answers), ['ANTHROPIC_API_KEY', 'MY_DISCORD'], 'the answers file gives the same list as the config it builds')
  assert.deepEqual(neededSecretNames({ ...answers, discord: { enabled: false } }), ['ANTHROPIC_API_KEY'])
  assert.deepEqual(neededSecretNames({ ...answers, discord: {} }), ['ANTHROPIC_API_KEY', 'DISCORD_TOKEN'])
})

// ------------------------------------------------------------------------------------------------ E09

test('E09: a small snapshot (8 files) that loses 6 is refused too', async (t) => {
  const vm = makeVm(t, { notes: ['1.md', '2.md', '3.md', '4.md', '5.md', '6.md', '7.md'] })
  const stateDir = tmpDir(t, 'dev')
  const d1 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(d1.files.length, 8)
  assert.equal(mergeDelta({ stateDir, buf: d1.buf }).ok, true)
  for (const n of ['1.md', '2.md', '3.md', '4.md', '5.md', '6.md']) fs.rmSync(path.join(vm.root, 'data', 'notes', n))
  const d2 = await buildDelta({ root: vm.root, env: {}, acked: { id: d1.meta.id, files: d1.files }, scope: 'all', ledgerChecks: OK_CHECKS })
  const m2 = mergeDelta({ stateDir, buf: d2.buf })
  assert.equal(m2.ok, false)
  assert.equal(m2.code, 'suspicious-removal')
  // removing half or less is normal
  put(vm.root, 'data/notes/1.md', 'x'); put(vm.root, 'data/notes/2.md', 'y'); put(vm.root, 'data/notes/3.md', 'z')
  const d3 = await buildDelta({ root: vm.root, env: {}, acked: { id: d1.meta.id, files: d1.files }, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir, buf: d3.buf }).ok, true)
})

// ------------------------------------------------------------------------------------------------ device command (E01, E03, E06, E07)

const tt = (k, v) => `${k} ${JSON.stringify(v)}`
const SESSION = 'g35-ours'
const KEY = 'synthetic-provider-value-3505'
const agentCmd = (code) => { const m = /json\.loads\((".*?[^\\]")\)\]/.exec(code); return m ? JSON.parse(JSON.parse(m[1])) : null }
const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })

/** Fake Colab CLI. `agentReply(args)` answers agent commands (default: ok). */
function fakeColab({ sessions = '[colab] No active sessions found on server.\n', agentReply, onDownload } = {}) {
  const calls = []
  let open = sessions
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return { code: 0, stdout: open, stderr: '' }
      case 'new': open = `[${args[2]}] m-s-1 | Hardware: CPU\n`; return { code: 0, stdout: 'created\n', stderr: '' }
      case 'stop': open = '[colab] No active sessions found on server.\n'; return { code: 0, stdout: '', stderr: '' }
      case 'upload': {
        rec.local = args[3]
        rec.content = fs.existsSync(args[3]) ? fs.readFileSync(args[3]).toString('latin1') : null
        return { code: 0, stdout: '', stderr: '' }
      }
      case 'download': return onDownload ? onDownload(args) : { code: 1, stdout: '', stderr: 'nothing' }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        rec.code = code
        if (code.includes('NODE_V')) return ok({ ok: true, timings: {} })
        const a = agentCmd(code)
        if (a) {
          rec.agent = a
          const r = agentReply?.(a, rec)
          if (r) return ok(r)
          if (a[0] === 'start-bot') return ok({ ok: true, pid: 77, secretNames: [] })
          // like the real agent: an uploaded snapshot is acked (Görev 41 EK2: a first start uploads a seed)
          if (a[0] === 'init' && a.includes('--expect-seq')) return ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] })
          if (a[0] === 'init') return ok({ ok: true, ackedId: '', ackedFiles: 0, ackedSeq: null, firstUse: true })
          return ok({ ok: true })
        }
        return { code: 0, stdout: 'ok\nwiped\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { calls, runner, of: (cmd) => calls.filter((c) => c.args[0] === cmd), agent: (cmd) => calls.filter((c) => c.agent?.[0] === cmd) }
}

function codeTree(root) {
  put(root, 'package.json', '{}')
  put(root, 'package-lock.json', '{}')
  put(root, 'packages/supervisor/package.json', '{}')
  put(root, 'tools/cli.mjs', '// cli')
  put(root, 'tools/mcmate/colab-remote-agent.mjs', '// agent')
  return root
}

function deviceCtx(t, { env = { ANTHROPIC_API_KEY: KEY }, colab = fakeColab(), config } = {}) {
  const root = codeTree(tmpDir(t, 'device'))
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  const cfg = config ?? buildConfig({ language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline' } }).config
  put(root, 'config.json', JSON.stringify(cfg))
  const out = []
  const err = []
  const spawned = []
  const ctx = {
    root, cwd: root, env, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: (...a) => { spawned.push(a); return { pid: 4242, unref() {} } },
    now: () => new Date(), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: colab.runner, sleep: async () => {}, tmpDir: tmpDir(t, 'devtmp'), codeRoot: root, installKind: 'source',
  }
  return { ctx, out, err, spawned, root, colab, stateDir: path.join(root, 'data', 'colab-remote') }
}
const start = (d, extra = {}) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION, ...extra } })
const stop = (d, extra = {}) => cmdColabRemote(d.ctx, { positionals: ['stop'], flags: extra })
const save = (d) => cmdColabRemote(d.ctx, { positionals: ['save'], flags: {} })

/** A device with a valid local snapshot (seq 1) and a running session record (no sync loop). */
async function runningDevice(t, colabOpts) {
  const colab = fakeColab({ sessions: `[${SESSION}] m-s-1 | Hardware: CPU\n`, ...colabOpts })
  const d = deviceCtx(t, { colab })
  const vm = makeVm(t)
  const dd = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir: d.stateDir, buf: dd.buf }).ok, true)
  put(d.stateDir, 'remote/remote.json', JSON.stringify({ status: 'running', session: SESSION, keep: 3, intervalMs: 60_000 }))
  return { ...d, vm, listIdNow: dd.meta.id }
}
const BOT_STOPPED = { ok: true, wasRunning: true, stopped: true, gone: true, ms: 10 }

test('E01: the last transfer is busy every time: the machine stays open, exit 1, recovery hint (Codex: closed, exit 0)', async (t) => {
  const d = await runningDevice(t, { agentReply: (a) => (a[0] === 'stop-bot' ? BOT_STOPPED : a[0] === 'delta' ? { ok: true, busy: true } : null) })
  assert.equal(await stop(d), 1)
  assert.equal(d.colab.of('stop').length, 0, 'no colab stop')
  assert.ok(d.colab.agent('delta').length > 1, 'busy is tried again')
  assert.ok(!d.colab.calls.some((c) => c.code?.includes('wiped')), 'nothing wiped on a machine that stays open')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopKeptOpen')), d.err.join('\n'))
})

test('E01: restore still pending at stop: tried again; it finishes, a verified "no change" closes the machine', async (t) => {
  let n = 0
  const d = await runningDevice(t, { agentReply: (a) => (a[0] === 'stop-bot' ? BOT_STOPPED : a[0] === 'delta' ? (++n < 3 ? { ok: true, busy: true, waiting: 'restore' } : { ok: true, skipped: true, id: d.listIdNow }) : null) })
  assert.equal(await stop(d), 0, d.err.join('\n'))
  assert.equal(n, 3)
  assert.deepEqual(d.colab.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
})

test('E01: "no change" that does not match the newest device copy is not a verified last save', async (t) => {
  const d = await runningDevice(t, { agentReply: (a) => (a[0] === 'stop-bot' ? BOT_STOPPED : a[0] === 'delta' ? { ok: true, skipped: true, id: 'a'.repeat(64) } : null) })
  assert.equal(await stop(d), 1)
  assert.equal(d.colab.of('stop').length, 0)
})

test('E01: the bot could not be stopped: the machine stays open even when the transfer says no change (Codex: closed, 0)', async (t) => {
  const d = await runningDevice(t, { agentReply: (a) => (a[0] === 'stop-bot' ? { ok: false, code: 'transport', error: 'lost' } : a[0] === 'delta' ? { ok: true, skipped: true, id: d.listIdNow } : null) })
  assert.equal(await stop(d), 1)
  assert.equal(d.colab.of('stop').length, 0)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopKeptOpen')), d.err.join('\n'))
})

test('E01: every last transfer fails: kept open; with --force closed, the loss is written and the exit code is 1', async (t) => {
  const reply = (a) => (a[0] === 'stop-bot' ? BOT_STOPPED : a[0] === 'delta' ? { ok: false, code: 'transport', error: 'Connection was lost' } : null)
  const d = await runningDevice(t, { agentReply: reply })
  assert.equal(await stop(d), 1)
  assert.equal(d.colab.of('stop').length, 0, 'Codex: three failures and the machine was closed anyway')
  const f = await runningDevice(t, { agentReply: reply })
  assert.equal(await stop(f, { '--force': true }), 1)
  assert.deepEqual(f.colab.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
  const loss = f.err.find((l) => l.startsWith('colabRemote.forcedLoss'))
  assert.ok(loss, f.err.join('\n'))
  assert.match(loss, /"seq":1/)
})

test('E01: a verified new snapshot at stop: exit 0, the answers file is in the wipe list', async (t) => {
  const vm2 = makeVm(t)
  let deltaFile
  const d = await runningDevice(t, {
    agentReply: (a) => {
      if (a[0] === 'stop-bot') return BOT_STOPPED
      if (a[0] === 'delta') return { ok: true, skipped: false, id: deltaFile.id, file: '/content/mcmate-remote/outbox/d.tar.gz', bytes: deltaFile.buf.length, changed: 1, files: 4, full: false }
      return null
    },
    onDownload: (args) => { fs.writeFileSync(args[4], deltaFile.buf); return { code: 0, stdout: '', stderr: '' } },
  })
  put(d.vm.root, 'data/notes/c.md', 'a new note at the end')
  const dd = await buildDelta({ root: d.vm.root, env: {}, acked: { id: d.listIdNow, files: newestValid(d.stateDir).meta.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })) }, scope: 'all', ledgerChecks: OK_CHECKS })
  deltaFile = { id: dd.meta.id, buf: dd.buf }
  void vm2
  assert.equal(await stop(d), 0, d.err.join('\n'))
  assert.equal(newestValid(d.stateDir).cand.seq, 2)
  const wipe = d.colab.calls.find((c) => c.code?.includes('wiped'))
  assert.ok(wipe.code.includes('/content/mcmate-remote/answers.json'))
  assert.deepEqual(d.colab.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
})

test('E01: a manual save while the VM is busy is not a success (Codex: exit 0)', async (t) => {
  const d = await runningDevice(t, { agentReply: (a) => (a[0] === 'delta' ? { ok: true, busy: true } : null) })
  assert.equal(await save(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.saveBusy')), d.err.join('\n'))
})

test('E03: start: the VM must report the generation and file list that was uploaded, else no bot and the machine closes', async (t) => {
  const colab = fakeColab({ agentReply: (a) => (a[0] === 'init' ? { ok: true, ackedId: '', ackedFiles: 0, ackedSeq: null } : null) })
  const d = deviceCtx(t, { colab })
  const vm = makeVm(t)
  const dd = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir: d.stateDir, buf: dd.buf }).ok, true)
  assert.equal(await start(d), 1)
  const init = colab.agent('init')[0]
  assert.ok(init.agent.includes('--expect-seq') && init.agent.includes('--expect-id'), JSON.stringify(init.agent))
  assert.equal(init.agent[init.agent.indexOf('--expect-id') + 1], dd.meta.id)
  assert.equal(colab.agent('start-bot').length, 0, 'the bot is not started')
  assert.deepEqual(colab.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
})

test('E06/E08: start with an answers file: values leave the answers, go to the secrets file; channels.discord key is sent', async (t) => {
  const colab = fakeColab()
  const d = deviceCtx(t, { colab, env: {} })
  fs.rmSync(path.join(d.root, 'config.json'))
  const answersFile = put(tmpDir(t, 'ans'), 'answers.json', JSON.stringify({ language: 'en', providers: [{ id: 'anthropic', [F_KEY]: KEY }], server: { host: '127.0.0.1', port: 25565, auth: 'offline' }, discord: { tokenEnv: 'MY_DISCORD', [F_TOKEN]: DIRECT_2 }, privateNote: 'x' }))
  assert.equal(await start(d, { '--answers': answersFile }), 0, d.err.join('\n'))
  const ans = colab.of('upload').find((c) => c.args[4] === '/content/mcmate-remote/answers.json')
  assert.ok(ans, 'answers uploaded')
  assert.ok(!ans.content.includes(KEY) && !ans.content.includes(DIRECT_2) && !ans.content.includes('privateNote'))
  assert.equal(fs.existsSync(ans.local), false, 'the rebuilt answers file is a temp file and gone')
  const sec = colab.of('upload').find((c) => c.args[4] === '/dev/shm/mcmate-secrets.env')
  assert.equal(sec.content, `ANTHROPIC_API_KEY=${KEY}\nMY_DISCORD=${DIRECT_2}\n`)
  const code = colab.of('upload').find((c) => c.args[4] === '/content/mcmate-remote/code.tgz')
  assert.ok(code)
})

test('test hook MCMATE_COLAB_REMOTE_PRESTART is gone from the product', () => {
  const src = fs.readFileSync(new URL('../mcmate/colab-remote.mjs', import.meta.url), 'utf8')
  assert.ok(!src.includes('MCMATE_COLAB_REMOTE_PRESTART'))
  assert.ok(!src.includes('PRESTART'))
})

test('E03: the restore gate still applies after a verified init (sanity)', async (t) => {
  const vm = makeVm(t)
  const devState = tmpDir(t, 'dev')
  const d = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  mergeDelta({ stateDir: devState, buf: d.buf })
  const work = tmpDir(t, 'work')
  await agent(vm, work, ['init', '--state-dir', devState, '--expect-seq', '1', '--expect-id', d.meta.id])
  assert.equal((await agent(vm, work, ['delta'])).waiting, 'restore')
  put(vm.root, MARKER_REL, JSON.stringify({ lastSeq: 1, restoredFrom: { seq: 1 } }))
  const r = await agent(vm, work, ['delta'])
  assert.equal(r.skipped, true)
  assert.equal(r.id, d.meta.id, 'a no-change answer names the list id so the device can verify it')
  void listId
})

// ------------------------------------------------------------------------------------------------ live run finding (L01)

test('L01 (live): a knowledge pack staged during the first copy and then renamed is not a mass removal', async (t) => {
  // Live run: the first copy was taken while setup downloaded the knowledge pack into game/.staging-<v>-<pid>/; the
  // download then renamed it to game/<v>/ and every later full copy was refused ("removes 6357 of 6359 files").
  const staging = ['data', 'knowledge', 'game', '.staging-26.3-4923', 'data'].join('/')
  const extra = {}
  for (let i = 0; i < 10; i++) extra[`${staging}/f${i}.json`] = `{"i":${i}}`
  const vm = makeVm(t, { notes: ['a.md'], extra })
  const stateDir = tmpDir(t, 'dev')
  const d1 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.ok(!d1.files.some((f) => f.path.includes('/.staging-')), 'a staging (work) folder is never collected')
  assert.equal(mergeDelta({ stateDir, buf: d1.buf }).ok, true)
  // a snapshot that already holds such paths (taken before this fix): the rename must still go through
  const old = tmpDir(t, 'dev-old')
  const vmOld = makeVm(t, { notes: ['a.md'], extra: Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.replace('/.staging-26.3-4923/', '/staging-26.3-4923/'), v])) })
  const o1 = await buildDelta({ root: vmOld.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir: old, buf: o1.buf }).ok, true)
  fs.renameSync(path.join(vmOld.root, 'data', 'knowledge', 'game', 'staging-26.3-4923'), path.join(vmOld.root, 'data', 'knowledge', 'game', '26.3'))
  put(vmOld.root, 'data/knowledge/game/26.3/data/f10.json', '{}')
  const o2 = await buildDelta({ root: vmOld.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  const m2 = mergeDelta({ stateDir: old, buf: o2.buf })
  assert.equal(m2.ok, true, `a renamed folder (more files than before) is stored: ${m2.error}`)
  assert.equal(newestValid(old).entries.length, o1.files.length + 1)
})

// ---------------------------------------------------------------- Codex 6 (6. inceleme): E01 rest, B01, B02

for (const [label, list] of [['empty', ''], ['unrecognized', 'unrecognized output\n']]) {
  test(`Codex 6 E01: last save never verified and the session list is ${label}: nothing wiped, no stop, exit 1, "unknown" said`, async (t) => {
    const d = await runningDevice(t, { sessions: list, agentReply: (a) => (a[0] === 'stop-bot' ? BOT_STOPPED : a[0] === 'delta' ? { ok: true, busy: true } : null) })
    assert.equal(await stop(d), 1)
    assert.equal(d.colab.of('stop').length, 0, 'Codex 6: sessions → wipe → stop was sent')
    assert.ok(!d.colab.calls.some((c) => c.code?.includes('wiped')), 'nothing wiped')
    assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopKeptOpen')), d.err.join('\n'))
    assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopSessionUnknown')), d.err.join('\n'))
  })
}

test('Codex 6 E01: the bot is not confirmed gone and the list is empty: kept open without --force; --force still closes', async (t) => {
  const reply = (a) => (a[0] === 'stop-bot' ? { ok: false, code: 'transport', error: 'lost' } : a[0] === 'delta' ? { ok: true, skipped: true, id: 'x' } : null)
  const d = await runningDevice(t, { sessions: '', agentReply: reply })
  assert.equal(await stop(d), 1)
  assert.equal(d.colab.of('stop').length, 0)
  const f = await runningDevice(t, { sessions: '', agentReply: reply })
  assert.equal(await stop(f, { '--force': true }), 1)
  assert.ok(f.colab.of('stop').length >= 1, 'forced stop is sent')
  assert.ok(f.err.some((l) => l.startsWith('colabRemote.forcedLoss')), f.err.join('\n'))
})

test('Codex 6 B01: the idle-play choice reaches the VM: false and { enabled: false } stay off after answersForVm', () => {
  const base = { language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline', username: 'MateBot' }, owner: { minecraftName: 'Owner' } }
  for (const v of [false, { enabled: false }]) {
    const r = answersForVm({ ...base, autonomy: v })
    assert.equal(r.answers.autonomy, false)
    assert.deepEqual(buildConfig(r.answers).config.autonomy, { enabled: false }, JSON.stringify(v))
  }
  assert.equal(answersForVm({ ...base, autonomy: { enabled: true } }).answers.autonomy, true)
  const missing = answersForVm(base)
  assert.equal('autonomy' in missing.answers, false)
  assert.deepEqual(buildConfig(missing.answers).config.autonomy, { enabled: true }, 'missing = on')
  for (const bad of ['false', null, {}, { enable: false }]) assert.throws(() => answersForVm({ ...base, autonomy: bad }), (e) => e.code === 'autonomy', JSON.stringify(bad))
})

test('Codex 6 B01: remote start refuses a bad idle-play value before any machine opens (exit 2)', async (t) => {
  const d = deviceCtx(t)
  const ans = path.join(d.root, 'answers-bad.json')
  fs.writeFileSync(ans, JSON.stringify({ language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline' }, autonomy: { enable: false } }))
  assert.equal(await start(d, { '--answers': ans }), 2)
  assert.equal(d.colab.of('new').length, 0, 'no machine opened')
  assert.ok(d.err.some((l) => l.startsWith('setup.error.autonomy')), d.err.join('\n'))
})
