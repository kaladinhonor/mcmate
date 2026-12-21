// Görev 42 E09 (Codex 11 ek, 0.2.2 yayın engeli): the Colab code archive of an npm install left out the patched
// prismarine-physics (a dependency of the bundled mineflayer, hoisted to the top of node_modules but not in
// bundleDependencies); the VM's npm install then fetched an unpatched copy of the same version and the MCP server
// refused to log in (stopped_patches_missing) while `remote start` reported success.
//   (1) packInstall carries the package folder of every vendor-patches.json target as it really resolves;
//   (2) right after the VM setup the agent runs the MCP patch check; a mismatch stops the start before the bot;
//   (3) the start reads /health (mcp.connected, mcp.connectionState, sorunlar): a stopped_* state is exit 1, "in the
//       game" only with connected: true, a bounded wait otherwise ("could not verify").
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
import { JOIN_MARK, packInstall, codePackProblems, cmdColabRemote } from '../mcmate/colab-remote.mjs'
import { unpackTar } from '../mcmate/tar-lite.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g42e09-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`
const SESSION = 'g42-e09'
const PHYS = '// patched physics\n'

/**
 * An installed npm package of mcmate, like `npm i mcmate` lays it out: bundled mineflayer and mineflayer-pathfinder
 * (bundleDependencies), prismarine-physics hoisted next to them (a dependency of mineflayer, NOT in the list),
 * prismarine-world nested under mineflayer.
 */
function installedPackage({ physics = PHYS } = {}) {
  const root = tmp('npm')
  const pkg = { name: 'mcmate', version: '0.2.2', bundleDependencies: ['mineflayer', 'mineflayer-pathfinder'], dependencies: { mineflayer: '1.0.0', 'mineflayer-pathfinder': '1.0.0' } }
  put(root, 'package.json', JSON.stringify(pkg))
  for (const f of ['tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs', 'packages/supervisor/dist/index.js', 'packages/mcp/dist/mcp-server.js']) put(root, f, '// x\n')
  put(root, 'packages/mcp/package.json', JSON.stringify({ name: '@mcmate/mcp', dependencies: { mineflayer: '1.0.0', 'mineflayer-pathfinder': '1.0.0' } }))
  const files = {
    'node_modules/mineflayer/lib/plugins/physics.js': '// mf physics\n',
    'node_modules/mineflayer-pathfinder/index.js': '// pf\n',
    'node_modules/prismarine-physics/index.js': physics,
    'node_modules/mineflayer/node_modules/prismarine-world/src/iterators.js': '// iter\n',
  }
  for (const [rel, body] of Object.entries(files)) put(root, rel, body)
  put(root, 'node_modules/mineflayer/package.json', JSON.stringify({ name: 'mineflayer', version: '1.0.0', dependencies: { 'prismarine-physics': '1.0.0', 'prismarine-world': '1.0.0', 'minecraft-data': '1.0.0', 'minecraft-protocol': '1.0.0', 'prismarine-chunk': '1.0.0' } }))
  // Görev 42 E10: the rest of the private 26.3 stack (dependencies of mineflayer, hoisted)
  for (const n of ['minecraft-data', 'minecraft-protocol', 'prismarine-chunk']) put(root, `node_modules/${n}/package.json`, JSON.stringify({ name: n, version: '1.0.0' }))
  put(root, 'node_modules/mineflayer-pathfinder/package.json', JSON.stringify({ name: 'mineflayer-pathfinder', version: '1.0.0' }))
  put(root, 'node_modules/prismarine-physics/package.json', JSON.stringify({ name: 'prismarine-physics', version: '1.0.0' }))
  put(root, 'node_modules/mineflayer/node_modules/prismarine-world/package.json', JSON.stringify({ name: 'prismarine-world', version: '1.0.0' }))
  // an unrelated registry dependency the VM installs itself: never in the archive
  put(root, 'node_modules/left-pad/package.json', JSON.stringify({ name: 'left-pad', version: '1.0.0' }))
  const yamalar = [
    { paket: 'mineflayer', dosya: 'lib/plugins/physics.js', yamali: sha(Buffer.from('// mf physics\n')) },
    { paket: 'prismarine-physics', kimden: 'mineflayer', dosya: 'index.js', yamali: sha(Buffer.from(PHYS)) },
    { paket: 'mineflayer-pathfinder', dosya: 'index.js', yamali: sha(Buffer.from('// pf\n')) },
    { paket: 'prismarine-world', kimden: 'mineflayer', dosya: 'src/iterators.js', yamali: sha(Buffer.from('// iter\n')) },
  ]
  put(root, 'packages/mcp/vendor-patches.json', JSON.stringify({ yamalar }))
  return root
}

test('E09 (1): the code archive of an npm install carries every patched package folder as it resolves', () => {
  const root = installedPackage()
  const pk = packInstall(root, { kind: 'npm' })
  for (const p of ['node_modules/prismarine-physics/index.js', 'node_modules/prismarine-physics/package.json', 'node_modules/mineflayer/node_modules/prismarine-world/src/iterators.js', 'node_modules/mineflayer/lib/plugins/physics.js']) {
    assert.ok(pk.paths.includes(p), `${p} in the archive`)
  }
  assert.ok(!pk.paths.some((p) => p.startsWith('node_modules/left-pad/')), 'other registry dependencies stay out')
  const entries = unpackTar(zlib.gunzipSync(pk.buf))
  assert.equal(entries.find((e) => e.path === 'node_modules/prismarine-physics/index.js').data.toString(), PHYS)
  assert.deepEqual(codePackProblems('npm', pk.paths, pk.patchProblems), [])
})

test('E09 (1): an install whose patched file is not the patched one stops the start before a machine opens', () => {
  const root = installedPackage({ physics: '// vanilla physics\n' })
  const pk = packInstall(root, { kind: 'npm' })
  const problems = codePackProblems('npm', pk.paths, pk.patchProblems)
  assert.ok(problems.some((p) => p.includes('prismarine-physics/index.js')), problems.join('; '))
})

// ---- the start (fake Colab CLI)

function fakeVm({ patches = { ok: true, checked: 8, problems: [] }, statuses = [] } = {}) {
  const calls = []
  const disk = new Map()
  let si = 0
  const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return { code: 0, stdout: '[colab] No active sessions found on server.\n', stderr: '' }
      case 'upload': disk.set(args[4], fs.readFileSync(args[3])); return { code: 0, stdout: '', stderr: '' }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        const m = code.split('\n').find((l) => l.startsWith(JOIN_MARK))
        if (m) return ok({ ok: true })
        if (code.includes('NODE_V')) { rec.op = 'bootstrap'; return ok({ ok: true, timings: {} }) }
        const am = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code)
        const a = am ? JSON.parse(JSON.parse(am[1])) : null
        if (!a) return { code: 0, stdout: 'ok\n', stderr: '' }
        rec.op = a[0]
        if (a[0] === 'init') return a.includes('--expect-seq') ? ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] }) : ok({ ok: true, firstUse: true })
        if (a[0] === 'patches') return ok(patches)
        if (a[0] === 'start-bot') return ok({ ok: true, pid: 77, secretNames: [] })
        if (a[0] === 'status') return ok({ ok: true, ...(statuses[Math.min(si++, statuses.length - 1)] ?? {}) })
        return ok({ ok: true })
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { calls, runner, ops: () => calls.map((c) => c.op ?? c.args[0]) }
}

function device(vm) {
  const root = tmp('dev')
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  put(root, 'config.json', JSON.stringify(buildConfig({ language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } }).config))
  const out = []
  const err = []
  let clock = Date.parse('2026-12-20T12:00:00Z')
  const ctx = {
    root, cwd: root, env: { ANTHROPIC_API_KEY: 'synthetic-e09-value' }, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: () => ({ pid: 4242, unref() {} }), now: () => new Date(clock += 10_000), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: vm.runner, sleep: async () => {}, tmpDir: tmp('t'), codeRoot: root, installKind: 'source',
    ui: { progress: () => ({ update() {}, stop() {}, fail() {} }) }, ledgerChecks: { spend: () => null, voice: () => null },
  }
  return { ctx, out, err, start: () => cmdColabRemote(ctx, { positionals: ['start'], flags: { '--session': SESSION } }) }
}
const bot = { pid: 77, running: true }
const health = (h) => ({ bot, health: { ok: true, httpOk: true, body: h } })

test('E09 (2): a patch mismatch on the VM after its setup stops the start before the bot, with file and state', async () => {
  const vm = fakeVm({ patches: { ok: false, checked: 8, problems: [{ file: 'prismarine-physics/index.js', status: 'unknown' }] } })
  const d = device(vm)
  assert.equal(await d.start(), 1)
  const ops = vm.ops()
  assert.ok(ops.indexOf('patches') > ops.indexOf('bootstrap') && ops.indexOf('patches') >= 0, ops.join(' '))
  assert.ok(!ops.includes('start-bot'), 'the bot is not started')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.patchesMismatch') && l.includes('prismarine-physics/index.js') && l.includes('unknown')), d.err.join('\n'))
  assert.ok(ops.includes('stop'), 'our machine is closed')
})

test('E09 (3): HTTP 200 with ok:false and mcp_durdu:stopped_patches_missing is a failed start, with the reason', async () => {
  const stopped = health({ ok: false, sorunlar: ['mcp_durdu:stopped_patches_missing'], mcp: { connected: false, connectionState: 'stopped_patches_missing' } })
  const vm = fakeVm({ statuses: [health({ ok: true, sorunlar: [], mcp: { yasSn: null, connectionState: 'henuz_yoklanmadi' } }), stopped] })
  const d = device(vm)
  assert.equal(await d.start(), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameStopped') && l.includes('stopped_patches_missing')), d.err.join('\n'))
  assert.ok(!d.out.some((l) => l.startsWith('colabRemote.gameConnected')), d.out.join('\n'))
  // Görev 45 (Codex 13 #2): the bot had started; without a verified last record the machine stays open (shown to the user).
  assert.ok(!vm.ops().includes('stop'))
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.failureKeptOpen')), d.err.join('\n'))
})

test('E09 (3): "in the game" only with mcp.connected true', async () => {
  const vm = fakeVm({ statuses: [health({ ok: true, sorunlar: [], mcp: { connected: false, connectionState: 'connecting' } }), health({ ok: true, sorunlar: [], mcp: { connected: true, connectionState: 'connected' } })] })
  const d = device(vm)
  assert.equal(await d.start(), 0, d.err.join('\n'))
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.gameConnected')), d.out.join('\n'))
})

test('E09 (3): no connection within the bounded wait: "could not verify", the start goes on', async () => {
  const vm = fakeVm({ statuses: [health({ ok: true, sorunlar: [], mcp: { connected: false, connectionState: 'connecting' } })] })
  const d = device(vm)
  assert.equal(await d.start(), 0, d.err.join('\n'))
  assert.ok(d.err.concat(d.out).some((l) => l.startsWith('colabRemote.gameUnverified')), d.out.join('\n'))
  assert.ok(!d.out.some((l) => l.startsWith('colabRemote.gameConnected')))
})

test('E09 (3): the VM agent reads the /health body (HTTP 200 + ok:false is not "healthy")', async () => {
  const { healthProbe } = await import('../mcmate/colab-remote-agent.mjs')
  const body = { ok: false, sorunlar: ['mcp_durdu:stopped_patches_missing'], state: 'idle', mcp: { yasSn: 1, connected: false, connectionState: 'stopped_patches_missing', activity: null } }
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const root = tmp('agent')
    const { processFile } = await import('../mcmate/runtime.mjs')
    fs.mkdirSync(path.dirname(processFile(root)), { recursive: true })
    fs.writeFileSync(processFile(root), JSON.stringify({ supervisor: { pid: process.pid, port: srv.address().port } }))
    const h = await healthProbe(root)
    assert.equal(h.httpOk, true)
    assert.equal(h.ok, false, 'ok follows the body, not the HTTP status')
    assert.deepEqual(h.body.sorunlar, body.sorunlar)
    assert.equal(h.body.mcp.connectionState, 'stopped_patches_missing')
  } finally { await new Promise((r) => srv.close(r)) }
})

test('E09 (2): the VM agent `patches` never passes without the MCP checker, and reports file and state', async () => {
  const { runAgent } = await import('../mcmate/colab-remote-agent.mjs')
  const work = tmp('work')
  const bare = await runAgent(['patches', '--work', work], { root: tmp('noroot') })
  assert.equal(bare.ok, false)
  assert.equal(bare.code, 'patch-check-missing')
  // a stub checker in the install's packages/mcp/dist: its result comes back as is
  const root = tmp('withchecker')
  put(root, 'packages/mcp/dist/patch-integrity.js', `export const patchListFile = () => 'x'
export const loadPatchList = () => [1]
export const checkPatches = () => ({ ok: false, checked: 8, problems: [{ file: 'prismarine-physics/index.js', status: 'unknown' }] })
`)
  const r = await runAgent(['patches', '--work', work], { root })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'patches-mismatch')
  assert.equal(r.checked, 8)
  assert.deepEqual(r.problems, [{ file: 'prismarine-physics/index.js', status: 'unknown' }])
})
