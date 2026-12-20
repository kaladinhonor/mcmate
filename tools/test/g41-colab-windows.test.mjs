// Görev 41: `mcmate colab remote` on Windows (bug fixes only).
//   B1  big uploads go in 4 MiB parts: one `colab upload` per part with its own retries, then one exec on the VM joins
//       them, checks the sha256 computed here and removes the parts (secrets: parts 0600 here, joined file 0600 there).
//   B2  win32: `colab` / MCMATE_COLAB_CLI found through PATH + PATHEXT; .exe/.com run directly, .cmd/.bat through
//       `cmd.exe /d /s /c` with cmd meta characters escaped; a real .cmd shim receives every argument unchanged.
//   B3  clearer routing: `colab start|stop` → `colab remote ...`, `colab run` off Colab, short menus, grouped help.
// No network, no real Colab CLI. Temp folders only. The only child processes: the Python join script (when a Python
// is installed) and, on Windows, a .cmd shim that runs node.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { main } from '../cli.mjs'
import { RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
import { CHUNK_BYTES, JOIN_MARK, joinScript, Remote, makeColabRunner, cmdColabRemote, classifyCliFailure, parseAgentResult } from '../mcmate/colab-remote.mjs'
import { resolveWindowsCommand, quoteCmdArg, cmdShimCommand } from '../mcmate/win-command.mjs'
import { isColabVm } from '../mcmate/colab.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g41-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`
const SESSION = 'g41-ours'
const KEY = 'synthetic-provider-value-4101'
const POSIX = process.platform !== 'win32'

// ------------------------------------------------------------------------------------------------ fake VM

/**
 * A fake Colab CLI with a fake VM disk (Map remote path → Buffer). `upload` stores the local file, `exec` of a join
 * script does what the script does (spec in its JOIN_MARK line). Hooks: failUpload(args, n) → result or null,
 * corrupt(remotePath, buf) → stored buffer.
 */
function fakeVm({ failUpload, corrupt, handler } = {}) {
  const disk = new Map()
  const calls = []
  const tries = new Map()
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    if (handler) { const r = handler(args, rec); if (r) return r }
    switch (args[0]) {
      case 'sessions': return { code: 0, stdout: '[colab] No active sessions found on server.\n', stderr: '' }
      case 'new': return { code: 0, stdout: 'created\n', stderr: '' }
      case 'upload': {
        const [, , , local, remote] = args
        const n = (tries.get(remote) ?? 0) + 1
        tries.set(remote, n)
        rec.local = local
        rec.localExisted = fs.existsSync(local)
        rec.localMode = rec.localExisted ? fs.statSync(local).mode & 0o777 : null
        rec.size = rec.localExisted ? fs.statSync(local).size : null
        const f = failUpload?.(args, n)
        if (f) return f
        const buf = fs.readFileSync(local)
        disk.set(remote, corrupt ? corrupt(remote, buf) : buf)
        return { code: 0, stdout: '', stderr: '' }
      }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        rec.code = code
        const m = code.split('\n').find((l) => l.startsWith(JOIN_MARK))
        if (m) return { code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(fakeJoin(disk, JSON.parse(m.slice(JOIN_MARK.length))))}\n`, stderr: '' }
        if (code.includes('NODE_V')) return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true,"timings":{"nodeSec":1}}\n`, stderr: '' }
        if (code.includes('colab-remote-agent')) {
          if (code.includes('start-bot')) return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true,"pid":77,"secretNames":["ANTHROPIC_API_KEY"]}\n`, stderr: '' }
          if (code.includes('\\"init\\"')) {
            // like the real agent: an uploaded snapshot (--expect-seq/--expect-id) is acked, else a first use (Görev 41 EK2: a first start now uploads a seed)
            const m = /\\"--expect-seq\\",\\"(\d+)\\",\\"--expect-id\\",\\"([^\\"]*)\\"/.exec(code)
            if (m) return { code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify({ ok: true, ackedSeq: Number(m[1]), ackedId: m[2] })}\n`, stderr: '' }
            return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true,"ackedId":"","ackedFiles":0,"ackedSeq":null,"firstUse":true}\n`, stderr: '' }
          }
          return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true}\n`, stderr: '' }
        }
        return { code: 0, stdout: 'ok\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { disk, calls, runner, of: (c) => calls.filter((x) => x.args[0] === c) }
}

/** What the join script does on the VM, on the fake disk (the real script is run by Python further below). */
function fakeJoin(disk, s) {
  const clean = () => { for (const p of s.parts) disk.delete(p) }
  try {
    const missing = s.parts.map((p, i) => (disk.has(p) ? null : i + 1)).filter(Boolean)
    if (missing.length) return { ok: false, code: 'part-missing', parts: missing }
    const bad = s.parts.map((p, i) => (sha(disk.get(p)) === s.partSha[i] ? null : i + 1)).filter(Boolean)
    if (bad.length) return { ok: false, code: 'part-mismatch', parts: bad }
    const all = Buffer.concat(s.parts.map((p) => disk.get(p)))
    if (all.length !== s.size || sha(all) !== s.sha256) return { ok: false, code: 'sha-mismatch' }
    disk.set(s.target, all)
    disk.set(`${s.target}#mode`, s.mode)
    return { ok: true }
  } finally { clean() }
}

function remoteCtx(vm, extra = {}) {
  const tmpDir = tmp('rtmp')
  return { ctx: { env: {}, platform: process.platform, colabRunner: vm.runner, sleep: async () => {}, tmpDir, t: tt, out: () => {}, err: () => {}, ...extra }, tmpDir }
}

// ------------------------------------------------------------------------------------------------ B1

test('B1: CHUNK_BYTES is 4 MiB', () => {
  assert.equal(CHUNK_BYTES, 4 * 1024 * 1024)
})

test('B1: a small file is still one `colab upload` and no join', async () => {
  const vm = fakeVm()
  const { ctx } = remoteCtx(vm)
  const f = put(tmp('small'), 'a.bin', crypto.randomBytes(1000))
  const r = await new Remote(ctx, SESSION).upload(f, '/content/mcmate-remote/a.bin')
  assert.equal(r.code, 0)
  assert.deepEqual(vm.of('upload').map((c) => c.args.slice(3)), [[f, '/content/mcmate-remote/a.bin']])
  assert.equal(vm.of('exec').length, 0)
})

test('B1: a big file goes in 4 MiB parts, joined on the VM with the local sha256; parts and local temp files are gone', async () => {
  const vm = fakeVm()
  const { ctx, tmpDir } = remoteCtx(vm)
  const data = crypto.randomBytes(2 * CHUNK_BYTES + 12345)
  const f = put(tmp('big'), 'code.tgz', data)
  const progress = []
  const r = await new Remote(ctx, SESSION).upload(f, '/content/mcmate-remote/code.tgz', { onProgress: (p) => progress.push(p) })
  assert.equal(r.code, 0, JSON.stringify(r))
  const ups = vm.of('upload')
  assert.equal(ups.length, 3)
  assert.deepEqual(ups.map((c) => c.size), [CHUNK_BYTES, CHUNK_BYTES, 12345])
  for (const u of ups) {
    assert.equal(u.args[2], SESSION)
    assert.notEqual(u.args[4], '/content/mcmate-remote/code.tgz', 'parts never overwrite the target')
    assert.ok(u.args[4].startsWith('/content/mcmate-remote/'), u.args[4])
  }
  const joins = vm.of('exec').filter((c) => c.code.includes(JOIN_MARK))
  assert.equal(joins.length, 1, 'one exec joins all parts')
  assert.ok(joins[0].code.includes(sha(data)), 'the sha256 computed here is checked there')
  assert.ok(vm.disk.get('/content/mcmate-remote/code.tgz').equals(data))
  assert.deepEqual([...vm.disk.keys()].filter((k) => !k.includes('#')), ['/content/mcmate-remote/code.tgz'], 'the parts are removed on the VM')
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'no local part files left')
  assert.deepEqual(progress.map((p) => [p.part, p.parts, p.done, p.total]), [[1, 3, CHUNK_BYTES, data.length], [2, 3, 2 * CHUNK_BYTES, data.length], [3, 3, data.length, data.length]])
})

test('B1: a part that times out is sent again on its own; the other parts are sent once', async () => {
  const timeout = { code: 1, stdout: '', stderr: "[colab] Upload failed: ('Connection aborted.', TimeoutError('The write operation timed out'))" }
  const vm = fakeVm({ failUpload: (args, n) => (args[4].endsWith('2') && n <= 2 ? timeout : null) })
  const { ctx } = remoteCtx(vm)
  const data = crypto.randomBytes(2 * CHUNK_BYTES + 10)
  const f = put(tmp('retry'), 'code.tgz', data)
  const r = await new Remote(ctx, SESSION).upload(f, '/content/mcmate-remote/code.tgz')
  assert.equal(r.code, 0, JSON.stringify(r))
  const per = {}
  for (const u of vm.of('upload')) per[u.args[4]] = (per[u.args[4]] ?? 0) + 1
  assert.deepEqual(Object.values(per).sort(), [1, 1, 3], JSON.stringify(per))
  assert.ok(vm.disk.get('/content/mcmate-remote/code.tgz').equals(data))
})

test('B1: a part that keeps failing ends the upload with the part named; no join is run', async () => {
  const vm = fakeVm({ failUpload: (args) => (args[4].endsWith('2') ? { code: 1, stdout: '', stderr: 'write operation timed out' } : null) })
  const { ctx, tmpDir } = remoteCtx(vm)
  const f = put(tmp('fail'), 'code.tgz', crypto.randomBytes(CHUNK_BYTES + 10))
  const r = await new Remote(ctx, SESSION).upload(f, '/content/mcmate-remote/code.tgz')
  assert.notEqual(r.code, 0)
  assert.equal(r.part, 2)
  assert.equal(r.parts, 2)
  assert.ok(vm.of('upload').filter((c) => c.args[4].endsWith('2')).length >= 3, 'the part is tried more than once')
  assert.equal(vm.of('exec').filter((c) => c.code.includes(JOIN_MARK)).length, 0)
  assert.deepEqual(fs.readdirSync(tmpDir), [])
})

test('B1: a part that arrives changed: sha mismatch, a clear error, the parts are removed, nothing is joined', async () => {
  const vm = fakeVm({ corrupt: (remote, buf) => (remote.endsWith('1') ? Buffer.concat([buf.subarray(0, 10), Buffer.from('X'), buf.subarray(11)]) : buf) })
  const { ctx } = remoteCtx(vm)
  const f = put(tmp('bad'), 'code.tgz', Buffer.alloc(CHUNK_BYTES + 100, 7))
  const r = await new Remote(ctx, SESSION).upload(f, '/content/mcmate-remote/code.tgz')
  assert.notEqual(r.code, 0)
  assert.equal(r.verify?.code, 'part-mismatch')
  assert.deepEqual(r.verify.parts, [1])
  assert.equal(vm.disk.has('/content/mcmate-remote/code.tgz'), false)
  assert.equal(vm.disk.size, 0, 'the parts are removed')
})

test('B1: secrets in parts: local parts 0600 and removed, joined with mode 0600, the value is in no argument or script', async () => {
  const vm = fakeVm()
  const { ctx, tmpDir } = remoteCtx(vm)
  const value = `${KEY}${'z'.repeat(CHUNK_BYTES)}`
  const f = put(tmp('sec'), 'mcmate-secrets.env', `ANTHROPIC_API_KEY=${value}\n`)
  const r = await new Remote(ctx, SESSION).upload(f, '/dev/shm/mcmate-secrets.env', { secret: true })
  assert.equal(r.code, 0, JSON.stringify(r))
  const ups = vm.of('upload')
  assert.equal(ups.length, 2)
  for (const u of ups) {
    assert.equal(u.localExisted, true)
    if (POSIX) assert.equal(u.localMode, 0o600, 'local part file is 0600')
    assert.equal(fs.existsSync(u.local), false, 'local part file removed')
  }
  assert.equal(vm.disk.get('/dev/shm/mcmate-secrets.env#mode'), 0o600)
  const text = JSON.stringify(vm.calls.map((c) => [c.args, c.code ?? '']))
  assert.ok(!text.includes(KEY), 'the secret is not in any CLI argument or exec script')
  assert.deepEqual(fs.readdirSync(tmpDir), [])
})

/** A Python 3 on this machine, or null. */
function findPython() {
  for (const [cmd, pre] of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const r = spawnSync(cmd, [...pre, '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0 && r.stdout.trim() === '3') return [cmd, pre]
  }
  return null
}
const PY = findPython()

function runJoin(spec) {
  const dir = tmp('pyjoin')
  const f = path.join(dir, 'join.py')
  fs.writeFileSync(f, joinScript(spec))
  const r = spawnSync(PY[0], [...PY[1], f], { encoding: 'utf8', windowsHide: true })
  return { res: parseAgentResult(r.stdout), out: r.stdout + r.stderr }
}

test('B1: the real join script (Python): joins, checks sha256, removes the parts; secret mode 0600', { skip: PY ? false : 'no Python 3 here' }, () => {
  const dir = tmp('vmdisk')
  const a = crypto.randomBytes(1000)
  const b = crypto.randomBytes(777)
  const p1 = put(dir, 'x.env.mcmate-part1', a)
  const p2 = put(dir, 'x.env.mcmate-part2', b)
  const target = path.join(dir, 'x.env')
  const all = Buffer.concat([a, b])
  const { res, out } = runJoin({ target, parts: [p1, p2], size: all.length, sha256: sha(all), partSha: [sha(a), sha(b)], secret: true })
  assert.equal(res?.ok, true, out)
  assert.ok(fs.readFileSync(target).equals(all))
  assert.equal(fs.existsSync(p1) || fs.existsSync(p2), false, 'parts removed')
  if (POSIX) assert.equal(fs.statSync(target).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(dir), ['x.env'], 'no temp file left')
  // run again after a lost connection: the parts are gone, the target is already right
  const again = runJoin({ target, parts: [p1, p2], size: all.length, sha256: sha(all), partSha: [sha(a), sha(b)], secret: true })
  assert.equal(again.res?.ok, true, again.out)
})

test('B1: the real join script (Python): a changed part or a wrong total is refused and the parts are removed', { skip: PY ? false : 'no Python 3 here' }, () => {
  const dir = tmp('vmdisk2')
  const a = crypto.randomBytes(500)
  const p1 = put(dir, 'c.tgz.mcmate-part1', a)
  const target = path.join(dir, 'c.tgz')
  const r1 = runJoin({ target, parts: [p1], size: a.length, sha256: sha(a), partSha: ['0'.repeat(64)], secret: false })
  assert.equal(r1.res?.ok, false, r1.out)
  assert.equal(r1.res.code, 'part-mismatch')
  assert.deepEqual(r1.res.parts, [1])
  assert.equal(fs.existsSync(p1), false)
  assert.equal(fs.existsSync(target), false)
  put(dir, 'c.tgz.mcmate-part1', a)
  const r2 = runJoin({ target, parts: [p1], size: a.length, sha256: '1'.repeat(64), partSha: [sha(a)], secret: false })
  assert.equal(r2.res?.code, 'sha-mismatch', r2.out)
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing left: no target, no temp, no part')
})

// ---- the start command

function deviceCtx(vm, { codeBytes = 0, ui } = {}) {
  const root = tmp('device')
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  put(root, 'config.json', JSON.stringify(buildConfig({ language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline' } }).config))
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  if (codeBytes) put(root, 'tools/mcmate/big-random.bin', crypto.randomBytes(codeBytes))
  const out = []
  const err = []
  const tmpDir = tmp('devtmp')
  const ctx = {
    root, cwd: root, env: { ANTHROPIC_API_KEY: KEY }, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: () => ({ pid: 4242, unref() {} }), now: () => new Date(), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: vm.runner, sleep: async () => {}, tmpDir, codeRoot: root, installKind: 'source', ...(ui ? { ui } : {}),
  }
  return { ctx, out, err, root, tmpDir }
}
const start = (d) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION } })

function recordingUi() {
  const ev = []
  return { ev, progress: () => ({ update: (st) => ev.push(['update', st]), stop: (m) => ev.push(['stop', m]), fail: (m) => ev.push(['fail', m]) }) }
}

test('B1: `colab remote start` sends a big code archive in parts and shows part progress', async () => {
  const vm = fakeVm()
  const ui = recordingUi()
  const d = deviceCtx(vm, { codeBytes: 2 * CHUNK_BYTES + 5000, ui })
  assert.equal(await start(d), 0, d.err.join('\n'))
  const codeParts = vm.of('upload').filter((c) => c.args[4].startsWith('/content/mcmate-remote/code.tgz'))
  assert.equal(codeParts.length, 3)
  assert.ok(vm.disk.has('/content/mcmate-remote/code.tgz'))
  const updates = ui.ev.filter((e) => e[0] === 'update').map((e) => e[1])
  assert.ok(updates.length >= 3, JSON.stringify(ui.ev))
  assert.ok(updates.some((u) => String(u.label).includes('"part":2') && String(u.label).includes('"parts":3')), JSON.stringify(updates.map((u) => u.label)))
  assert.equal(updates[updates.length - 1].done, updates[updates.length - 1].total)
  assert.ok(ui.ev.some((e) => e[0] === 'stop'), 'the bar ends')
  // the secrets file still goes through the same upload (small: one call) and the local file is gone
  const sec = vm.of('upload').find((c) => c.args[4] === '/dev/shm/mcmate-secrets.env')
  assert.ok(sec)
  assert.equal(fs.existsSync(sec.local), false)
  assert.deepEqual(fs.readdirSync(d.tmpDir), [])
})

test('B1: `colab remote start` with a changed code part: a clear error, our machine is stopped', async () => {
  const vm = fakeVm({ corrupt: (remote, buf) => (remote.includes('code.tgz.mcmate-part2') ? Buffer.from('broken') : buf) })
  const ui = recordingUi()
  const d = deviceCtx(vm, { codeBytes: CHUNK_BYTES + 5000, ui })
  assert.equal(await start(d), 1)
  const msg = d.err.find((l) => l.startsWith('colabRemote.uploadVerifyFailed'))
  assert.ok(msg, d.err.join('\n'))
  assert.ok(msg.includes('part-mismatch'), msg)
  assert.ok(ui.ev.some((e) => e[0] === 'fail'), 'the bar ends as failed')
  assert.deepEqual(vm.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
  assert.deepEqual(fs.readdirSync(d.tmpDir), [])
})

// ------------------------------------------------------------------------------------------------ B2

test('B2: resolveWindowsCommand: PATH + PATHEXT, PATH order, explicit names and paths, the Path spelling', () => {
  const a = tmp('patha')
  const b = tmp('pathb with space')
  put(a, 'colab.cmd', '@echo off\n')
  put(b, 'colab.exe', 'MZ')
  put(b, 'other.bat', '@echo off\n')
  const env = { PATH: `${a};${b}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  // Görev 41 EK: a bare name prefers an .exe/.com anywhere on PATH over an earlier .cmd/.bat (was: first folder wins)
  assert.deepEqual(resolveWindowsCommand('colab', env), { file: path.join(b, 'colab.exe'), shell: false }, '.exe later on PATH beats an earlier .cmd')
  assert.deepEqual(resolveWindowsCommand('colab', { PATH: a }), { file: path.join(a, 'colab.cmd'), shell: true }, 'a .cmd only when no .exe/.com is on PATH')
  assert.deepEqual(resolveWindowsCommand('colab', { ...env, PATH: `${b};${a}` }), { file: path.join(b, 'colab.exe'), shell: false })
  put(a, 'colab.exe', 'MZ')
  assert.deepEqual(resolveWindowsCommand('colab', env), { file: path.join(a, 'colab.exe'), shell: false }, 'PATHEXT order inside one folder')
  assert.deepEqual(resolveWindowsCommand('other', { Path: `${a};${b}` }), { file: path.join(b, 'other.bat'), shell: true }, 'Path and the default PATHEXT')
  assert.deepEqual(resolveWindowsCommand('colab.cmd', env), { file: path.join(a, 'colab.cmd'), shell: true }, 'a name with its extension')
  assert.deepEqual(resolveWindowsCommand(path.join(b, 'colab.exe'), {}), { file: path.join(b, 'colab.exe'), shell: false }, 'a full path with spaces')
  assert.deepEqual(resolveWindowsCommand(path.join(a, 'colab'), {}), { file: path.join(a, 'colab.exe'), shell: false }, 'a full path without extension')
  assert.equal(resolveWindowsCommand('colab', { PATH: '' }), null)
  assert.equal(resolveWindowsCommand('missing', env), null)
  assert.deepEqual(resolveWindowsCommand('colab', { PATH: `"${b}"` }), { file: path.join(b, 'colab.exe'), shell: false }, 'a quoted PATH entry')
})

test('B2 EK (user report): a WSL wrapper colab.cmd earlier on PATH does not hide the pip colab.exe later on PATH', async () => {
  const hermes = tmp('hermes-bin')
  const scripts = tmp('Python314-Scripts')
  put(hermes, 'colab.cmd', '@wsl.exe -d Ubuntu -- colab %*\r\n')
  put(hermes, 'colab.ps1', 'wsl.exe -d Ubuntu -- colab @args\n')
  put(scripts, 'colab.exe', 'MZ')
  put(scripts, 'pip.exe', 'MZ')
  const env = { Path: `${hermes};${scripts}`, PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1' }
  assert.deepEqual(resolveWindowsCommand('colab', env), { file: path.join(scripts, 'colab.exe'), shell: false })
  // the runner spawns colab.exe directly (no cmd.exe, so no WSL)
  const s = spawnSpy()
  await makeColabRunner({ env, platform: 'win32', spawn: s.fn })(['sessions'])
  assert.equal(s.calls[0].cmd, path.join(scripts, 'colab.exe'))
  assert.deepEqual(s.calls[0].args, ['sessions'])
  assert.notEqual(s.calls[0].opts.windowsVerbatimArguments, true)
  // a .ps1 is never chosen; without the .exe the .cmd is the fallback
  fs.rmSync(path.join(scripts, 'colab.exe'))
  assert.deepEqual(resolveWindowsCommand('colab', env), { file: path.join(hermes, 'colab.cmd'), shell: true })
  // a full path or a name with its extension stays as given (MCMATE_COLAB_CLI too)
  put(scripts, 'colab.exe', 'MZ')
  assert.deepEqual(resolveWindowsCommand('colab.cmd', env), { file: path.join(hermes, 'colab.cmd'), shell: true })
  assert.deepEqual(resolveWindowsCommand(path.join(hermes, 'colab.cmd'), env), { file: path.join(hermes, 'colab.cmd'), shell: true })
  const s2 = spawnSpy()
  await makeColabRunner({ env: { ...env, MCMATE_COLAB_CLI: path.join(hermes, 'colab.cmd') }, platform: 'win32', spawn: s2.fn })(['sessions'])
  assert.equal(s2.calls[0].cmd, 'cmd.exe')
})

test('B2: quoteCmdArg escapes cmd meta characters twice (cmd /c, then the %* line of the .cmd) and quotes for argv', () => {
  assert.equal(quoteCmdArg('abc'), '^^^"abc^^^"')
  assert.equal(quoteCmdArg('a b'), '^^^"a^^^ b^^^"')
  assert.equal(quoteCmdArg('a&b'), '^^^"a^^^&b^^^"')
  assert.equal(quoteCmdArg(''), '^^^"^^^"')
  assert.equal(quoteCmdArg('say "hi"'), '^^^"say^^^ \\^^^"hi\\^^^"^^^"')
  assert.equal(quoteCmdArg('C:\\dir\\'), '^^^"C:\\dir\\\\^^^"', 'a trailing backslash is doubled before the closing quote')
  for (const ch of ['^', '&', '|', '<', '>', '(', ')', '%', '!', '"', ';', ',', '`', '*', '?', '[', ']']) {
    const q = quoteCmdArg(`x${ch}y`)
    assert.ok(q.includes(`^^^${ch}`), `${ch}: ${q}`)
    assert.ok(!new RegExp(`(^|[^^])\\${ch}`).test(q.replace(/\^\^\^./g, '')), `${ch} never bare: ${q}`)
  }
  assert.throws(() => quoteCmdArg('a\nb'), /line break/)
})

test('B2: cmdShimCommand runs cmd.exe /d /s /c with verbatim arguments; the program path is escaped', () => {
  const c = cmdShimCommand('C:\\Program Files\\Py (x)\\colab.cmd', ['upload', 'C:\\A B\\x.tgz'], { ComSpec: 'C:\\Windows\\system32\\cmd.exe' })
  assert.equal(c.command, 'C:\\Windows\\system32\\cmd.exe')
  assert.deepEqual(c.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(c.args[3], '"C:\\Program^ Files\\Py^ ^(x^)\\colab.cmd ^^^"upload^^^" ^^^"C:\\A^^^ B\\x.tgz^^^""')
  assert.equal(c.options.windowsVerbatimArguments, true)
  assert.equal(cmdShimCommand('C:\\x\\colab.cmd', [], {}).command, 'cmd.exe')
})

function spawnSpy(exitCode = 0) {
  const calls = []
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const child = { pid: 99, stdout: { on() {} }, stderr: { on() {} }, on: (ev, h) => { if (ev === 'close') setImmediate(() => h(exitCode)); return child }, kill() {} }
    return child
  }
  return { calls, fn }
}

/** A spawn whose program does not exist (what Node does for an unknown name). */
function enoentSpawn() {
  const child = { pid: undefined, stdout: { on() {} }, stderr: { on() {} }, on: (ev, h) => { if (ev === 'error') setImmediate(() => h(Object.assign(new Error('spawn colab ENOENT'), { code: 'ENOENT' }))); return child }, kill() {} }
  return child
}

test('B2: makeColabRunner on win32: .cmd through cmd.exe, .exe directly, not found = the name as before', async () => {
  const a = tmp('runa')
  put(a, 'colab.cmd', '@echo off\n')
  const s1 = spawnSpy()
  const r1 = await makeColabRunner({ env: { PATH: a, ComSpec: 'cmd.exe' }, platform: 'win32', spawn: s1.fn })(['sessions'])
  assert.equal(r1.code, 0)
  assert.equal(s1.calls.length, 1)
  assert.equal(s1.calls[0].cmd, 'cmd.exe')
  assert.ok(s1.calls[0].args[3].includes('colab.cmd ^^^"sessions^^^"'), s1.calls[0].args[3])
  assert.equal(s1.calls[0].opts.windowsVerbatimArguments, true)
  assert.notEqual(s1.calls[0].opts.shell, true)

  const b = tmp('runb')
  put(b, 'colab.exe', 'MZ')
  const s2 = spawnSpy()
  await makeColabRunner({ env: { PATH: `${b};${a}` }, platform: 'win32', spawn: s2.fn })(['sessions'])
  assert.equal(s2.calls[0].cmd, path.join(b, 'colab.exe'))
  assert.deepEqual(s2.calls[0].args, ['sessions'])
  assert.notEqual(s2.calls[0].opts.windowsVerbatimArguments, true)

  // not found: the bare name goes to Node as before (no cmd.exe); Node's ENOENT is 'cli-missing'
  const s3 = spawnSpy()
  await makeColabRunner({ env: { PATH: tmp('empty') }, platform: 'win32', spawn: s3.fn })(['sessions'])
  assert.equal(s3.calls[0].cmd, 'colab')
  assert.deepEqual(s3.calls[0].args, ['sessions'])
  const r3 = await makeColabRunner({ env: { PATH: tmp('empty') }, platform: 'win32', spawn: enoentSpawn })(['sessions'])
  assert.equal(r3.error, 'ENOENT')
  assert.equal(classifyCliFailure(r3), 'cli-missing')

  const s4 = spawnSpy()
  await makeColabRunner({ env: { PATH: '', MCMATE_COLAB_CLI: path.join(a, 'colab.cmd') }, platform: 'win32', spawn: s4.fn })(['sessions'])
  assert.equal(s4.calls[0].cmd, 'cmd.exe', 'MCMATE_COLAB_CLI with a full .cmd path')

  // other platforms: unchanged (the name, no shell)
  const s5 = spawnSpy()
  await makeColabRunner({ env: {}, platform: 'linux', spawn: s5.fn })(['sessions'])
  assert.equal(s5.calls[0].cmd, 'colab')
  assert.deepEqual(s5.calls[0].args, ['sessions'])
})

test('B2: no Colab CLI on Windows: the message names pip in Windows and says a WSL colab cannot be used', async () => {
  const d = deviceCtx(fakeVm())
  delete d.ctx.colabRunner
  Object.assign(d.ctx, { platform: 'win32', env: { ...d.ctx.env, PATH: tmp('nocli') }, spawn: enoentSpawn })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.cliMissingWindows')), d.err.join('\n'))
  const en = JSON.parse(fs.readFileSync(new URL('../../locales/en.json', import.meta.url), 'utf8'))
  const tr = JSON.parse(fs.readFileSync(new URL('../../locales/tr.json', import.meta.url), 'utf8'))
  for (const text of [en['colabRemote.cliMissingWindows'], tr['colabRemote.cliMissingWindows']]) {
    assert.ok(text.includes('pip install google-colab-cli'), text)
    assert.ok(text.includes('WSL'), text)
    assert.ok(text.includes('MCMATE_COLAB_CLI'), text)
  }
})

test('B2 (Windows): a real .cmd shim in a folder with spaces receives every argument unchanged', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const dir = tmp('shim dir (x) & y')
  put(dir, 'echo-args.mjs', "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n")
  put(dir, 'colab.cmd', `@"${process.execPath}" "%~dp0echo-args.mjs" %*\r\n`)
  const sys32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const env = { ...process.env, PATH: `${dir};${sys32}` }
  delete env.Path
  const run = makeColabRunner({ env, platform: 'win32', spawn })
  const args = [
    'upload', '-s', 'g41', 'D:\\Work Dir\\A B\\code.tgz', '/content/mcmate remote/code.tgz', 'a&b', 'p|q', '<in>', '(x)', 'x^y',
    '100%', '%PATH%', '!x!', 'say "hi" & bye', 'trail\\', 'tr ail\\\\', '', 'semi;colon', 'comma,x', 'star*?', '`tick`', '[br]', 'ü ş ğ',
  ]
  const r = await run(args, { timeoutMs: 30_000 })
  assert.equal(r.code, 0, `${r.stderr}${r.error ?? ''}`)
  assert.deepEqual(JSON.parse(r.stdout), args)
})

// ------------------------------------------------------------------------------------------------ B3

async function cli(argv, { env = {}, platform = 'win32', lang } = {}) {
  const root = tmp('cli')
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  const out = []
  const err = []
  const code = await main(['--root', root, ...(lang ? ['--lang', lang] : []), ...argv], {
    out: (s) => out.push(s), err: (s) => err.push(s), env: { MCMATE_ROOT: root, ...env }, delegates: null, platform, interactive: false,
    colabRunner: async () => ({ code: null, stdout: '', stderr: '', error: 'ENOENT' }), now: () => new Date('2026-12-20T10:00:00.000Z'),
  })
  return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n') }
}

test('B3: `colab start` / `colab stop` point to `mcmate colab remote start|stop` (en, tr)', async () => {
  for (const sub of ['start', 'stop']) {
    const r = await cli(['colab', sub])
    assert.equal(r.code, 2)
    assert.ok(r.err.includes(`mcmate colab remote ${sub}`), r.err)
    assert.ok(/Did you mean/.test(r.err), r.err)
    const tr = await cli(['colab', sub], { lang: 'tr' })
    assert.ok(tr.err.includes(`mcmate colab remote ${sub}`) && /Bunu mu demek istedin/.test(tr.err), tr.err)
  }
  const other = await cli(['colab', 'nope'])
  assert.ok(!other.err.includes('remote nope'), other.err)
})

test('B3: isColabVm: COLAB_RELEASE_TAG or /content on Linux', () => {
  assert.equal(isColabVm({ COLAB_RELEASE_TAG: 'release-colab_2026' }, { platform: 'linux', exists: () => false }), true)
  assert.equal(isColabVm({}, { platform: 'linux', exists: (p) => p === '/content' }), true)
  assert.equal(isColabVm({}, { platform: 'linux', exists: () => false }), false)
  assert.equal(isColabVm({}, { platform: 'win32', exists: () => true }), false, 'a C:\\content folder is not Colab')
  assert.equal(isColabVm({ COLAB_RELEASE_TAG: '' }, { platform: 'darwin', exists: () => false }), false)
})

test('B3: `colab run` without a state folder off Colab says it runs inside Colab and names `colab remote start`', async () => {
  const r = await cli(['colab', 'run'])
  assert.equal(r.code, 2)
  assert.ok(r.err.includes('mcmate colab remote start'), r.err)
  assert.ok(/inside the Colab machine/.test(r.err), r.err)
  assert.ok(!r.err.includes('Google Drive'), 'not the in-Colab hint')
  const tr = await cli(['colab', 'run'], { lang: 'tr' })
  assert.ok(tr.err.includes('mcmate colab remote start') && /Colab makinesinin içinde/.test(tr.err), tr.err)
  // on the Colab VM the old hint stays
  const vm = await cli(['colab', 'run'], { env: { COLAB_RELEASE_TAG: 'release-colab_x' }, platform: 'linux' })
  assert.equal(vm.code, 2)
  assert.ok(vm.err.includes('--state-dir') && !vm.err.includes('remote start'), vm.err)
})

const lineIndex = (text, re) => text.split('\n').findIndex((l) => re.test(l))

test('B3: `mcmate colab` alone: a short list, `remote start` first as "run on Colab from this computer"', async () => {
  const r = await cli(['colab'])
  assert.equal(r.code, 2)
  const s = r.all
  for (const sub of ['remote start', 'remote status', 'remote stop', 'remote save', 'run', 'save', 'restore', 'status']) assert.ok(lineIndex(s, new RegExp(`^\\s+${sub}\\s{2,}\\S`)) >= 0, `${sub}:\n${s}`)
  const first = s.split('\n').find((l) => /^\s{4}\S/.test(l))
  assert.ok(/^\s+remote start\s+.*from this computer/i.test(first), first)
  assert.ok(lineIndex(s, /^\s+remote stop\s/) < lineIndex(s, /^\s+run\s/), s)
  const tr = await cli(['colab'], { lang: 'tr' })
  assert.ok(/^\s+remote start\s+.*bu bilgisayardan/i.test(tr.all.split('\n').find((l) => /^\s{4}\S/.test(l))), tr.all)
})

test('B3: `mcmate colab remote` alone: start, status, stop, save with one line each, start first', async () => {
  const r = await cli(['colab', 'remote'])
  assert.equal(r.code, 2)
  const lines = r.all.split('\n').filter((l) => /^\s+remote (start|status|stop|save)\s{2,}\S/.test(l))
  assert.deepEqual(lines.map((l) => l.trim().split(/\s+/)[1]), ['start', 'status', 'stop', 'save'], r.all)
  assert.ok(!/^\s+run\s/m.test(r.all), 'only the remote commands')
})

test('B3: `mcmate help colab`: "From this computer (recommended)" with the remote lines above "Inside the Colab machine"', async () => {
  for (const [lang, fromRe, insideRe] of [[undefined, /From this computer \(recommended\)/, /Inside the Colab machine/], ['tr', /Bu bilgisayardan \(önerilen\)/, /Colab içinde/]]) {
    const r = await cli(['help', 'colab'], { lang })
    assert.equal(r.code, 0)
    const s = r.out
    const from = lineIndex(s, fromRe)
    const inside = lineIndex(s, insideRe)
    assert.ok(from >= 0 && inside > from, s)
    for (const sub of ['start', 'status', 'stop', 'save']) {
      const i = lineIndex(s, new RegExp(`^\\s+remote ${sub}\\s{2,}\\S`))
      assert.ok(i > from && i < inside, `remote ${sub} in the first group:\n${s}`)
    }
    for (const sub of ['run', 'save', 'restore', 'status']) assert.ok(lineIndex(s, new RegExp(`^\\s+${sub}\\s{2,}\\S`)) > inside, `${sub} in the second group:\n${s}`)
    assert.ok(lineIndex(s, /--state-dir/) > inside, 'the options follow')
  }
})

// ------------------------------------------------------------------------------------------------ EK2
// Görev 41 Ek düzeltme 2 (found in a real Colab run): (a) a first start seeds the VM with this device's state (the
// Microsoft sign-in cache, notes, ledger, settings: a one-way copy, the device's own files untouched); (b) a device-code
// sign-in that is still needed on the VM is shown in this terminal and waited for; `remote status` says so too.

const EN = JSON.parse(fs.readFileSync(new URL('../../locales/en.json', import.meta.url), 'utf8'))
const TR = JSON.parse(fs.readFileSync(new URL('../../locales/tr.json', import.meta.url), 'utf8'))
const fill = (tpl, v) => tpl.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? `{${k}}`)
const MS_TOKEN = 'synthetic-ms-cache-token-4102'
const OK_LEDGER = Object.freeze({ spend: () => null, voice: () => null })
const LINK = 'https://www.microsoft.com/link?otc=ABCD1234'

/** The agent args of an exec'd agent script (the JSON list inside it), or null. */
const agentArgsOf = (code) => { const m = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code ?? ''); try { return m ? JSON.parse(JSON.parse(m[1])) : null } catch { return null } }

/** fakeVm that answers init --expect-seq like the real agent, and `login` from a script of states. */
function fakeVm2({ logins = [], bootstrapOk = true } = {}) {
  let li = 0
  const vm = fakeVm({
    handler: (args, rec) => {
      if (args[0] !== 'exec') return null
      const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
      rec.code = code
      if (code.includes('NODE_V') && !bootstrapOk) return { code: 0, stdout: 'Connection was lost\n', stderr: '' }
      const a = agentArgsOf(code)
      if (!a || !code.includes('colab-remote-agent')) return null
      rec.agent = a
      if (a[0] === 'init' && a.includes('--expect-seq')) return { code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] })}\n`, stderr: '' }
      if (a[0] === 'login') { const r = logins[Math.min(li++, logins.length - 1)] ?? { state: 'none' }; return { code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify({ ok: true, ...r })}\n`, stderr: '' } }
      return null
    },
  })
  vm.agentCalls = (op) => vm.calls.filter((c) => c.agent?.[0] === op)
  return vm
}

/** A device install with local state: Microsoft cache, notes, ledger, a memory DB (not seeded), config. */
function deviceWithState(vm, { auth = 'offline', ui = recordingUi(), answers } = {}) {
  const d = deviceCtx(vm, { ui })
  const cfg = buildConfig({ language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth } }).config
  put(d.root, 'config.json', JSON.stringify(cfg))
  put(d.root, 'data/ms-cache/abc_live-cache.json', JSON.stringify({ accessToken: MS_TOKEN }))
  put(d.root, 'data/notes/plan.md', '# plan\n')
  put(d.root, 'data/spend-ledger.json', JSON.stringify({ version: 1, days: {}, months: {} }))
  put(d.root, 'bot/data/agent-local.sqlite', 'not-a-real-db')
  // a fake clock: every reading moves 10 s on, so wait loops end without real waiting
  let clockMs = Date.parse('2026-12-20T12:00:00.000Z')
  Object.assign(d.ctx, { ledgerChecks: OK_LEDGER, now: () => new Date(clockMs += 10_000) })
  if (answers) put(d.root, 'answers.json', JSON.stringify(answers))
  d.stateDir = path.join(d.root, 'data', 'colab-remote')
  d.snapshotFiles = () => { try { return fs.readdirSync(path.join(d.stateDir, 'snapshots')) } catch { return [] } }
  return d
}
const archiveOf = async (file) => {
  const { unpackTar } = await import('../mcmate/tar-lite.mjs')
  const zlib = await import('node:zlib')
  return unpackTar(zlib.gunzipSync(fs.readFileSync(file)))
}
const noToken = (vm, d) => {
  const seen = JSON.stringify(vm.calls.map((c) => [c.args, c.code ?? ''])) + d.out.join('\n') + d.err.join('\n')
  assert.ok(!seen.includes(MS_TOKEN), 'the Microsoft cache value is in no argument, script or output')
}

test('EK2 a: first start (no record on the device) seeds the VM with the device state, then starts the bot', async () => {
  const vm = fakeVm2()
  const d = deviceWithState(vm)
  const msBefore = fs.readFileSync(path.join(d.root, 'data/ms-cache/abc_live-cache.json'))
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.seeded')), d.out.join('\n'))
  // one snapshot made from the device, uploaded to the VM's state folder, accepted by init as seq 1
  assert.deepEqual(d.snapshotFiles(), ['snap-000001.tar.gz'])
  const up = vm.of('upload').find((c) => c.args[4].startsWith('/content/mcmate-state/snapshots/snap-000001.tar.gz'))
  assert.ok(up, 'the seed snapshot is uploaded')
  const init = vm.agentCalls('init')[0].agent
  assert.ok(init.includes('--expect-seq') && init[init.indexOf('--expect-seq') + 1] === '1', JSON.stringify(init))
  assert.ok(!vm.of('upload').some((c) => c.args[4] === '/content/mcmate/config.json'), 'no separate config upload any more')
  // the bot starts after the seed is in place
  const order = vm.calls.map((c) => (c.args[0] === 'upload' && c.args[4].includes('snap-000001') ? 'seed' : c.agent?.[0] ?? c.args[0]))
  assert.ok(order.indexOf('seed') < order.indexOf('init') && order.indexOf('init') < order.indexOf('start-bot'), order.join(' '))
  // what is in it: settings, Microsoft cache (0600), notes, ledger; not the memory DB (other folder on the VM)
  const entries = await archiveOf(path.join(d.stateDir, 'snapshots', 'snap-000001.tar.gz'))
  const paths = entries.map((e) => e.path)
  for (const p of ['config.json', 'data/ms-cache/abc_live-cache.json', 'data/notes/plan.md', 'data/spend-ledger.json']) assert.ok(paths.includes(p), `${p} in ${paths.join(', ')}`)
  assert.ok(!paths.some((p) => p.startsWith('bot/')), paths.join(', '))
  assert.equal(entries.find((e) => e.path === 'data/ms-cache/abc_live-cache.json').mode & 0o777, 0o600)
  // one-way: the device's own files are untouched, no restore marker is written there
  assert.ok(fs.readFileSync(path.join(d.root, 'data/ms-cache/abc_live-cache.json')).equals(msBefore))
  assert.equal(fs.existsSync(path.join(d.root, '.runtime', 'colab-state.json')), false)
  assert.equal(fs.existsSync(path.join(d.root, '.runtime', 'colab-stage')), false)
  noToken(vm, d)
})

test('EK2 a: a device that already has a record is not seeded again (behaviour unchanged)', async () => {
  const d1 = deviceWithState(fakeVm2())
  assert.equal(await start(d1), 0, d1.err.join('\n'))
  fs.writeFileSync(path.join(d1.root, 'data/notes/plan.md'), '# changed later on the device\n')
  const vm2 = fakeVm2()
  d1.ctx.colabRunner = vm2.runner
  d1.out.length = 0
  assert.equal(await start(d1), 0, d1.err.join('\n'))
  assert.ok(!d1.out.some((l) => l.startsWith('colabRemote.seeded')), d1.out.join('\n'))
  assert.deepEqual(d1.snapshotFiles(), ['snap-000001.tar.gz'], 'no new snapshot from the device')
})

test('EK2 a: with --answers the seed leaves the settings out (the answers file makes them) but carries the sign-in', async () => {
  const vm = fakeVm2()
  const d = deviceWithState(vm, { answers: { language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } } })
  assert.equal(await cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION, '--answers': path.join(d.root, 'answers.json') } }), 0, d.err.join('\n'))
  const paths = (await archiveOf(path.join(d.stateDir, 'snapshots', 'snap-000001.tar.gz'))).map((e) => e.path)
  assert.ok(!paths.includes('config.json'), paths.join(', '))
  assert.ok(paths.includes('data/ms-cache/abc_live-cache.json'))
  assert.ok(vm.of('upload').some((c) => c.args[4] === '/content/mcmate-remote/answers.json'))
})

test('EK2 a: a start that fails after the seed removes the seed again (the next start seeds afresh)', async () => {
  const vm = fakeVm2({ bootstrapOk: false })
  const d = deviceWithState(vm)
  assert.equal(await start(d), 1)
  assert.deepEqual(d.snapshotFiles(), [])
  assert.equal(fs.existsSync(path.join(d.stateDir, 'MANIFEST.json')), false)
  assert.deepEqual(vm.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
})

test('EK2 b: a sign-in needed on the VM is shown here (link and code) and waited for', async () => {
  const pending = { state: 'pending', link: LINK, code: 'ABCD1234', url: 'https://www.microsoft.com/link' }
  const vm = fakeVm2({ logins: [{ state: 'none' }, pending, pending, { state: 'done' }] })
  const d = deviceWithState(vm, { auth: 'microsoft' })
  assert.equal(await start(d), 0, d.err.join('\n'))
  const all = d.out.join('\n')
  const wait = d.out.filter((l) => l.startsWith('colabRemote.msLoginWaiting'))
  assert.equal(wait.length, 1, 'the link is printed once')
  assert.ok(wait[0].includes(LINK) && wait[0].includes('ABCD1234'), wait[0])
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.msLoginDone')), all)
  assert.ok(all.indexOf('colabRemote.msLoginDone') < all.indexOf('colabRemote.started'), 'started only after the sign-in')
  assert.equal(vm.agentCalls('login').length, 4)
  noToken(vm, d)
})

test('EK2 b: no sign-in prompt (the seeded cache works): no message, the start goes on', async () => {
  const vm = fakeVm2({ logins: [{ state: 'none' }] })
  const d = deviceWithState(vm, { auth: 'microsoft' })
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.ok(!d.out.concat(d.err).some((l) => /msLogin/.test(l)), d.out.join('\n'))
  assert.ok(vm.agentCalls('login').length >= 1)
})

test('EK2 b: a sign-in that is not done in time: the start says the bot keeps waiting and how to see the link again', async () => {
  const vm = fakeVm2({ logins: [{ state: 'pending', link: LINK, code: 'ABCD1234' }] })
  const d = deviceWithState(vm, { auth: 'microsoft' })
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.ok(d.err.concat(d.out).some((l) => l.startsWith('colabRemote.msLoginStillWaiting')), d.out.join('\n'))
})

test('EK2 b: a sign-in that failed on the VM: an error, exit 1, our machine is closed', async () => {
  const vm = fakeVm2({ logins: [{ state: 'pending', link: LINK, code: 'ABCD1234' }, { state: 'failed' }] })
  const d = deviceWithState(vm, { auth: 'microsoft' })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.msLoginFailed')), d.err.join('\n'))
  assert.deepEqual(vm.of('stop').map((c) => c.args), [['stop', '-s', SESSION]])
})

test('EK2 b: `remote status` says when the bot waits for a sign-in (from the loop, or asked on the VM)', async () => {
  const vm = fakeVm2({ logins: [{ state: 'pending', link: LINK, code: 'ABCD1234' }] })
  const d = deviceWithState(vm)
  vm.calls.length = 0
  const remoteDir = path.join(d.stateDir, 'remote')
  fs.mkdirSync(remoteDir, { recursive: true })
  fs.writeFileSync(path.join(remoteDir, 'remote.json'), JSON.stringify({ status: 'running', session: SESSION }))
  const sessionsListed = (args) => (args[0] === 'sessions' ? { code: 0, stdout: `[${SESSION}] m-1 | Hardware: CPU\n`, stderr: '' } : null)
  const inner = vm.runner
  d.ctx.colabRunner = async (args) => sessionsListed(args) ?? inner(args)
  // no loop running: one agent call on the VM
  assert.equal(await cmdColabRemote(d.ctx, { positionals: ['status'], flags: {} }), 0)
  const line = d.out.find((l) => l.startsWith('colabRemote.status.login'))
  assert.ok(line && line.includes(LINK) && line.includes('ABCD1234'), d.out.join('\n'))
  // the loop is running: its status file is used, no extra call
  fs.writeFileSync(path.join(remoteDir, 'status.json'), JSON.stringify({ pid: process.pid, login: { state: 'pending', link: LINK, code: 'ABCD1234' } }))
  const before = vm.agentCalls('login').length
  d.out.length = 0
  assert.equal(await cmdColabRemote(d.ctx, { positionals: ['status'], flags: {} }), 0)
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.status.login')), d.out.join('\n'))
  assert.equal(vm.agentCalls('login').length, before)
  const j = []
  d.ctx.out = (l) => j.push(l)
  await cmdColabRemote(d.ctx, { positionals: ['status'], flags: { '--json': true } })
  assert.equal(JSON.parse(j.join('\n')).login.state, 'pending')
})

test('EK2 b: the VM agent reads the sign-in state from bot.log in any language, never the cache', async () => {
  const { loginState, runAgent: agentRun } = await import('../mcmate/colab-remote-agent.mjs')
  const work = tmp('work')
  const log = path.join(work, 'bot.log')
  assert.deepEqual(loginState(work), { state: 'none' }, 'no log')
  fs.writeFileSync(log, `${fill(TR['colab.msLoginNeeded'], { dir: '/content/mcmate/data/ms-cache' })}\n${fill(TR['msLogin.start'], { dir: '/content/mcmate/data/ms-cache' })}\n`)
  assert.equal(loginState(work).state, 'none', 'no link yet')
  fs.appendFileSync(log, `${fill(TR['msLogin.code'], { link: LINK, url: 'https://www.microsoft.com/link', code: 'ABCD1234', expires: '12:30' })}\n`)
  const p = loginState(work)
  assert.equal(p.state, 'pending')
  assert.equal(p.link, LINK)
  assert.equal(p.code, 'ABCD1234')
  assert.equal(p.url, 'https://www.microsoft.com/link')
  fs.appendFileSync(log, `${fill(EN['msLogin.retry'], { attempt: 1, message: 'timeout' })}\n${fill(EN['msLogin.code'], { link: 'https://www.microsoft.com/link?otc=NEWCODE9', url: 'https://www.microsoft.com/link', code: 'NEWCODE9', expires: '12:45' })}\n`)
  assert.equal(loginState(work).code, 'NEWCODE9', 'the newest code')
  fs.appendFileSync(log, `${fill(TR['msLogin.done'], { name: 'Mate', dir: '/content/mcmate/data/ms-cache' })}\n`)
  assert.deepEqual(loginState(work), { state: 'done' })
  fs.writeFileSync(log, `${fill(EN['msLogin.code'], { link: LINK, url: 'u', code: 'ABCD1234', expires: 'x' })}\n${EN['colab.msLoginFailed']}\n`)
  assert.deepEqual(loginState(work), { state: 'failed' })
  const r = await agentRun(['login', '--work', work], { root: tmp('agentroot') })
  assert.equal(r.ok, true)
  assert.equal(r.state, 'failed')
})

test('EK2 a: the VM agent tightens its state folder on init (a small snapshot arrives as a single upload)', { skip: POSIX ? false : 'file modes are POSIX only' }, async () => {
  const { lockStateDir } = await import('../mcmate/colab-remote-agent.mjs')
  const state = tmp('vmstate')
  fs.mkdirSync(path.join(state, 'snapshots'), { recursive: true })
  const f = path.join(state, 'snapshots', 'snapshot-000001.tar.gz')
  fs.writeFileSync(f, 'x', { mode: 0o644 })
  fs.chmodSync(state, 0o755)
  lockStateDir(state)
  assert.equal(fs.statSync(state).mode & 0o777, 0o700)
  assert.equal(fs.statSync(f).mode & 0o777, 0o600)
  lockStateDir(path.join(state, 'nothing-here'))
})
