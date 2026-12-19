// Release fix 26, wave 2: CLI call sites left over from wave 1.
//   class 3  helper processes the CLI runs (private tool scripts, npm test, a harness's `plugin add`, icacls, the
//            service manager tools) no longer receive the secrets of the caller's shell
//   B8/Y17   `plugin install`: localized notes and errors, the readable command line, one-line shell steps
//   Y15      setup: the wizard sees the cloud voice keys of .env; `setup --answers` lists missing voice parts
//   logs     log folders moved with MCMATE_LOG_DIR / MCMATE_SUPERVISOR_LOG are cleaned and searched
//   Y07      doctor: the ledger's own fault code (spendSummary().fault) is an error line, with any spend limit
//   plugin service: reads the CLI's environment (ctx.env), not process.env
//   incident (wave 3): the private bridge is used only for the checkout it belongs to, never for another --root
// Temp folders, fake spawns. No network, no real keys.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { main } from '../cli.mjs'
import { privateDelegates } from '../cli-commands.mjs'
import { ledgerFaultReason, ledgerWriteProblem, runDoctor, voiceChecks } from '../mcmate/doctor.mjs'
import { restrictToOwner, writeEnvSecrets } from '../mcmate/config-store.mjs'
import { applyPlan } from '../mcmate/service.mjs'
import { readProcesses } from '../mcmate/runtime.mjs'
import { ROOT } from './layout.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const tmp = (p = 'mcmate-g26-cli-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
// Secret-shaped NAMES with made-up values, joined at run time (no secret-looking literal in this file).
const FAKE = ['fake', 'value', 'only'].join('-')
const SECRET_ENV = { PROVIDER_API_KEY: FAKE, DISCORD_TOKEN: FAKE, MY_DB_PASSWORD: FAKE }
const PLAIN_ENV = { MCMATE_LANG: 'en', MCMATE_TEST_MARK: '1', HARNESS_HOME: 'somewhere' }
const hasSecret = (env) => Object.keys(SECRET_ENV).some((k) => env?.[k] !== undefined)

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null,
    portCheck: async () => true, now: () => new Date('2026-12-18T10:00:00.000Z'), ...io,
    env: { ...PLAIN_ENV, ...(io.env ?? {}) },
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

/** A recording spawnSync. */
function recorder(status = 0) {
  const calls = []
  return { calls, spawnSync: (file, args, opts) => { calls.push({ file, args, opts }); return { status, stdout: '{}' } } }
}

// ---------------------------------------------------------------- class 3: helper environment

test('class 3: `mcmate test` (open-source layout) runs npm without the secrets of the shell; the legacy flag restores them', async () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages'), { recursive: true })
  const r = recorder()
  assert.equal((await run(['--root', root, 'test'], { env: SECRET_ENV, spawnSync: r.spawnSync })).code, 0)
  assert.equal(r.calls.length, 1)
  const call = r.calls[0]
  assert.match([call.file, ...call.args].join(' '), /npm(\.cmd)? test --workspaces --if-present/)
  // a shell call is one fixed line (no args array next to shell: true)
  if (call.opts.shell) assert.deepEqual(call.args, [])
  assert.equal(hasSecret(call.opts.env), false, 'before the fix the whole environment (keys, tokens) went to npm and every test process')
  assert.equal(call.opts.env.MCMATE_TEST_MARK, '1', 'plain settings still arrive')
  // rollback
  const old = recorder()
  await run(['--root', root, 'test'], { env: { ...SECRET_ENV, MCMATE_CHILD_ENV_LEGACY: '1' }, spawnSync: old.spawnSync })
  assert.equal(old.calls[0].opts.env.PROVIDER_API_KEY, FAKE)
})

test('class 3: private tool scripts get the helper environment; the launcher (start) and the test runner keep the whole one', async () => {
  const root = tmp()
  const script = path.join(root, 'tool.mjs')
  fs.writeFileSync(script, '')
  // ROOT: the checkout this bridge belongs to (the bridge is used for its own root only, see the incident test below)
  const delegates = { ROOT: root, translate: (command, raw) => ({ script, argv: [command, ...raw] }), MS_LOGIN: undefined }
  const envOf = async (argv) => {
    const r = recorder()
    await run(['--root', root, ...argv], { env: SECRET_ENV, spawnSync: r.spawnSync, delegates })
    return r.calls.map((c) => c.opts.env)
  }
  for (const argv of [['stop'], ['status', '--json'], ['watch'], ['login'], ['logs', '--delete']]) {
    const envs = await envOf(argv)
    assert.ok(envs.length >= 1, argv.join(' '))
    for (const e of envs) {
      assert.equal(hasSecret(e), false, `${argv.join(' ')}: no secret from the shell`)
      assert.equal(e.HARNESS_HOME, 'somewhere', 'everything else is inherited')
    }
  }
  // doctor: the CLI's own checks read ctx.env; the private deep check is a helper
  const doc = await envOf(['doctor', '--quick'])
  assert.ok(doc.length >= 1)
  assert.equal(hasSecret(doc.at(-1)), false)
  // the launcher hands each component the secrets of its role, so it must see them; the live suite uses real keys
  for (const argv of [['start'], ['test']]) {
    const envs = await envOf(argv)
    assert.equal(envs[0].PROVIDER_API_KEY, FAKE, `${argv[0]} keeps the caller's environment`)
  }
})

// ---------------------------------------------------------------- incident: the private bridge and --root

test('incident: the private bridge serves its own checkout only; with another --root its scripts never run', async () => {
  // What happened: in a private checkout `mcmate --root <temp folder> start|stop|status` ignored --root and ran the
  // private launcher on the real install (8 starts, 4 stops during a simulation).
  const home = tmp('mcmate-g26-home-')
  const other = tmp('mcmate-g26-other-')
  // Görev 38 EK: `start` without a settings file stops before the launcher; this root has one so the start goes on.
  fs.writeFileSync(path.join(other, 'config.json'), '{}')
  const script = path.join(home, 'launcher.mjs')
  fs.writeFileSync(script, '')
  const delegates = {
    ROOT: home, translate: (command, raw) => ({ script, argv: [command, ...raw] }),
    MS_LOGIN: { cacheDir: path.join(home, 'ms-cache') }, BOT_KEY_FILE: path.join(home, 'bot-key'),
  }
  const io = (r) => ({ spawnSync: r.spawnSync, delegates, spawn: () => { throw new Error('nothing may be spawned for another root') } })
  // its own root: delegated as before (also when the root is written differently)
  const spellings = [home, home + path.sep, ...(process.platform === 'win32' ? [home.toUpperCase(), home.toLowerCase()] : [])]
  for (const root of spellings) {
    for (const argv of [['start'], ['stop'], ['status', '--json']]) {
      const r = recorder()
      assert.equal((await run(['--root', root, ...argv], io(r))).code, 0, `${root} ${argv.join(' ')}`)
      assert.equal(r.calls.length, 1)
      assert.equal(r.calls[0].args[0], script)
    }
  }
  // another root: the launcher, the deep doctor and the log cleaner of the bridge are not run
  for (const argv of [['start'], ['start', '--detach', '--force'], ['stop'], ['stop', '--clean'], ['status', '--json'], ['logs', '--delete'], ['doctor', '--quick'], ['watch'], ['test']]) {
    const r = recorder()
    const res = await run(['--root', other, ...argv], io(r))
    assert.equal(r.calls.filter((c) => [c.file, ...(c.args ?? [])].includes(script)).length, 0, `${argv.join(' ')} ran the private script for another root`)
    if (argv[0] === 'start') { assert.equal(res.code, 1); assert.match(res.err, /packages.supervisor.dist.index\.js/, 'the open-source start of THAT root (not built there)') }
    if (argv[0] === 'watch' || argv[0] === 'test') { assert.equal(res.code, 1); assert.match(res.err, /not available in this build/) }
  }
  assert.equal(fs.existsSync(path.join(other, 'packages')), false)
  // the decision itself; a bridge without ROOT belongs to the checkout this CLI is in
  assert.equal(privateDelegates({ delegates, root: home }), delegates)
  assert.equal(privateDelegates({ delegates, root: other }), null)
  assert.equal(privateDelegates({ delegates: null, root: home }), null)
  assert.equal(privateDelegates({ delegates, root: undefined }), null)
  const bare = { translate: () => null }
  assert.equal(privateDelegates({ delegates: bare, root: ROOT }), bare)
  assert.equal(privateDelegates({ delegates: bare, root: other }), null)
  const link = path.join(other, 'link-to-home')
  let linked = true
  try { fs.symlinkSync(home, link, 'junction') } catch { linked = false }
  if (linked) assert.equal(privateDelegates({ delegates, root: link }), delegates, 'a link to the checkout is the checkout')
})

test('class 3: icacls and the service manager tools get the helper environment', () => {
  // restrictToOwner (Windows ACL of .env)
  const seen = []
  const env = { USERNAME: 'tester', SystemRoot: 'C:\\Windows', ...SECRET_ENV }
  const ok = restrictToOwner('C:\\x\\.env', { platform: 'win32', env, userInfo: () => ({ username: 'tester' }), canRead: () => true, run: (cmd, args, opts) => { seen.push({ cmd, opts }); return { status: 0 } } })
  assert.equal(ok, true)
  // wave 3: the account is asked from the system first (whoami), then icacls runs; both are helpers
  assert.deepEqual(seen.map((c) => c.cmd.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')), ['whoami', 'icacls'])
  for (const c of seen) {
    assert.equal(hasSecret(c.opts.env), false, 'the keys being written to .env are not handed to the system tools through the environment')
    assert.equal(c.opts.env.SystemRoot, 'C:\\Windows')
  }
  // applyPlan default runner
  const ran = []
  const err = applyPlan({ files: [], commands: [['systemctl', '--user', 'daemon-reload']], remove: [] }, { env: { XDG_RUNTIME_DIR: '/run/user/1000', ...SECRET_ENV }, exec: (cmd, args, opts) => { ran.push({ cmd, args, opts }) } })
  assert.equal(err, null)
  assert.deepEqual([ran[0].cmd, ...ran[0].args], ['systemctl', '--user', 'daemon-reload'])
  assert.equal(hasSecret(ran[0].opts.env), false)
  assert.equal(ran[0].opts.env.XDG_RUNTIME_DIR, '/run/user/1000', 'the session variables the tool needs stay')
  // an injected runner is still used as it is
  const custom = []
  applyPlan({ files: [], commands: [['a', 'b']], remove: [] }, { run: (c, a) => custom.push([c, ...a]) })
  assert.deepEqual(custom, [['a', 'b']])
})

test('class 5 (wave 1, verified): writeEnvSecrets treats only a missing file as empty', () => {
  const dir = tmp()
  // a directory in place of the file: the read fails with something other than ENOENT
  const file = path.join(dir, '.env')
  fs.mkdirSync(file)
  assert.throws(() => writeEnvSecrets(file, { SOME_NAME: 'x' }, { platform: 'linux' }), /cannot read .*the file was not changed/)
  assert.ok(fs.statSync(file).isDirectory())
  const fresh = path.join(dir, 'new', '.env')
  assert.deepEqual(writeEnvSecrets(fresh, { SOME_NAME: 'x' }, { platform: 'linux' }), ['SOME_NAME'])
})

// ---------------------------------------------------------------- plugin install

/** A stand-in dsh CLI (a .js file, so no shell is needed): answers `--version`. */
function fakeDsh(version) {
  const bin = path.join(tmp(), 'fake-dsh.js')
  fs.writeFileSync(bin, `if (process.argv.includes('--version')) console.log(${JSON.stringify(version)})\n`)
  return bin
}

test('plugin install: the step runs with the helper environment, the note is localized, the shown command is the readable form', async () => {
  const out = path.join(tmp(), 'plugin')
  const cfg = path.join(tmp(), 'config.json')
  const bin = fakeDsh('0.4.0') // outside the accepted range: the harness module adds a warning note
  const r = recorder()
  const en = await run(['--root', ROOT, '--config', cfg, 'plugin', 'install', '--harness', 'dsh', '--out', out], { env: { ...SECRET_ENV, MCMATE_DSH_BIN: bin, PATH: process.env.PATH ?? '' }, spawnSync: r.spawnSync })
  assert.equal(en.code, 0, en.err)
  assert.equal(r.calls.length, 1)
  assert.equal(hasSecret(r.calls[0].opts.env), false, 'the harness CLI does not get the keys of the shell')
  assert.equal(r.calls[0].opts.shell, false)
  assert.deepEqual(r.calls[0].args.slice(0, 2), [bin, 'plugin'])
  assert.match(en.out, /0\.4\.0/)
  // the same note in Turkish: before the fix `t` was not passed and the English fallback text was printed
  const tr = await run(['--root', ROOT, '--config', cfg, 'plugin', 'install', '--harness', 'dsh', '--out', out, '--dry-run'], { env: { MCMATE_LANG: 'tr', MCMATE_DSH_BIN: bin, PATH: process.env.PATH ?? '' }, spawnSync: () => { throw new Error('dry run must not spawn') } })
  assert.equal(tr.code, 0, tr.err)
  const enNote = en.out.split('\n').find((l) => l.includes('0.4.0'))
  const trNote = tr.out.split('\n').find((l) => l.includes('0.4.0'))
  assert.ok(enNote && trNote)
  assert.notEqual(trNote.trim(), enNote.trim(), 'the note follows the CLI language')
  assert.doesNotMatch(trNote, /WARNING: this dsh is/)
})

test('plugin install: a value the step cannot carry is refused with its own localized message (exit 1), nothing runs', async () => {
  const out = path.join(tmp(), 'plugin')
  const cfg = path.join(tmp(), 'config.json')
  const r = recorder()
  const bad = await run(['--root', ROOT, '--config', cfg, 'plugin', 'install', '--harness', 'dsh', '--out', out], { env: { MCMATE_DSH_BIN: fakeDsh('0.3.0'), MCMATE_DSH_PROFILE: 'web & echo INJECTED', PATH: process.env.PATH ?? '' }, spawnSync: r.spawnSync })
  assert.equal(bad.code, 1)
  assert.equal(r.calls.length, 0)
  assert.match(bad.err, /is not a DSH profile name/)
  assert.doesNotMatch(bad.err, /^Failed|cli\.failed/m, 'not the generic failure line')
  const badTr = await run(['--root', ROOT, '--config', cfg, 'plugin', 'install', '--harness', 'dsh', '--out', out], { env: { MCMATE_LANG: 'tr', MCMATE_DSH_BIN: fakeDsh('0.3.0'), MCMATE_DSH_PROFILE: '../x', PATH: process.env.PATH ?? '' }, spawnSync: r.spawnSync })
  assert.equal(badTr.code, 1)
  assert.doesNotMatch(badTr.err, /is not a DSH profile name/, 'Turkish text, not the English one')
})

test('plugin install: a shell step (Windows shim) is passed as one quoted line and shown in its readable form', async () => {
  const out = path.join(tmp(), 'plugin')
  const cfg = path.join(tmp(), 'config.json')
  // A .cmd path makes the DSH module build a shell step on win32 hosts; elsewhere the step needs no shell.
  const dir = tmp()
  const cmdBin = path.join(dir, 'dsh.cmd')
  fs.writeFileSync(cmdBin, '@echo 0.3.0-rc.4\r\n')
  const r = recorder()
  const res = await run(['--root', ROOT, '--config', cfg, 'plugin', 'install', '--harness', 'dsh', '--out', out], { env: { MCMATE_DSH_BIN: cmdBin, PATH: process.env.PATH ?? '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}) }, spawnSync: r.spawnSync })
  assert.equal(res.code, 0, res.err)
  const call = r.calls[0]
  if (call.opts.shell) {
    assert.deepEqual(call.args, [], 'no args array next to shell: true (DEP0190)')
    assert.match(call.file, /plugin --profile \S+ add /)
    const shown = res.out.split('\n').find((l) => l.includes(' add '))
    assert.doesNotMatch(shown, /\\"/, 'the shown command is the readable form, not a JSON-quoted copy of the quoted one')
  } else {
    assert.ok(call.args.includes('add'))
  }
})

// ---------------------------------------------------------------- logs

test('logs: folders moved with MCMATE_LOG_DIR / MCMATE_SUPERVISOR_LOG (shell or .env) are cleaned and searched', async () => {
  const root = tmp()
  const moved = path.join(root, 'elsewhere', 'mcp')
  const sup = path.join(root, 'elsewhere', 'sup')
  fs.mkdirSync(moved, { recursive: true })
  fs.mkdirSync(sup, { recursive: true })
  const old = new Date('2026-11-01T00:00:00Z')
  for (const f of [path.join(moved, 'mcp-old.log'), path.join(sup, 'supervisor-old.log')]) { fs.writeFileSync(f, 'x\n'); fs.utimesSync(f, old, old) }
  fs.writeFileSync(path.join(moved, 'mcp-new.log'), 'fresh line\n')
  // one folder named in the shell, the other in the install's .env
  fs.writeFileSync(path.join(root, '.env'), `MCMATE_SUPERVISOR_LOG=${sup.replace(/\\/g, '/')}\n`)
  const env = { MCMATE_LOG_DIR: moved }
  const found = await run(['--root', root, 'logs', '--file', 'mcp-new', '--lines', '5'], { env })
  assert.equal(found.code, 0, found.err)
  assert.match(found.out, /fresh line/)
  const none = await run(['--root', root, 'logs', '--file', 'no-such-name'], { env })
  assert.equal(none.code, 1)
  assert.ok(none.err.includes(moved), `the message lists the folders it looked in (${none.err})`)
  const del = await run(['--root', root, 'logs', '--delete', '--days', '14'], { env })
  assert.equal(del.code, 0, del.err)
  assert.equal(fs.existsSync(path.join(moved, 'mcp-old.log')), false, 'before the fix the moved folders were never cleaned')
  assert.equal(fs.existsSync(path.join(sup, 'supervisor-old.log')), false)
  assert.equal(fs.existsSync(path.join(moved, 'mcp-new.log')), true)
})

// ---------------------------------------------------------------- setup

test('Y15: `setup --answers` lists the selected voice parts that are not installed', async () => {
  const root = tmp()
  // A stand-in voice package for this install: its readiness says the local speech model is missing.
  const voice = path.join(root, 'packages', 'voice', 'src')
  fs.mkdirSync(voice, { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'voice', 'package.json'), '{"type":"commonjs"}')
  fs.writeFileSync(path.join(voice, 'model-files.js'), `exports.voiceReadiness = (cfg, root, o) => ({ voiceDir: o.voiceDir, provider: 'local', wakeMode: 'text', voiceInput: 'off',
    stt: { needed: true, ok: false, model: 'model-x', path: require('node:path').join(o.voiceDir, 'modeller', 'model-x'), missing: ['encoder.onnx'], hint: '' },
    kws: { needed: false }, tts: { needed: false }, cloud: { needed: false } })\n`)
  const id = (d) => String(d).repeat(18)
  const answers = {
    language: 'en', providers: [{ preset: 'ollama' }], roles: { player: { provider: 'ollama', model: 'qwen3:8b' } },
    server: { host: '127.0.0.1', auth: 'offline', username: 'MateBot' }, owner: { minecraftName: 'OwnerMc' },
    discord: { tokenEnv: 'DISCORD_TOKEN', guildId: id(1), voiceChannelId: id(2), textChannelId: id(3) },
  }
  fs.writeFileSync(path.join(root, 'answers.json'), JSON.stringify(answers))
  const r = await run(['--root', root, 'setup', '--answers', path.join(root, 'answers.json')])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /model-x/, 'before the fix the non-interactive setup said nothing about missing voice parts')
  assert.ok(r.out.includes(path.join(root, 'packages', 'voice', 'modeller', 'model-x')), 'with the path of this install')
  // no voice configured: nothing extra
  const plain = tmp()
  fs.writeFileSync(path.join(plain, 'answers.json'), JSON.stringify({ ...answers, discord: undefined }))
  const p = await run(['--root', plain, 'setup', '--answers', path.join(plain, 'answers.json')])
  assert.equal(p.code, 0, p.err)
  assert.doesNotMatch(p.out, /model-x|modeller/)
})

// ---------------------------------------------------------------- plugin service env

test('plugin service start reads the CLI environment: MCMATE_PLUGIN_BRIDGE=0 given to the CLI is honoured', async () => {
  const mk = () => {
    const root = tmp()
    const script = path.join(root, 'packages', 'voice', 'src', 'bridge.js')
    fs.mkdirSync(path.dirname(script), { recursive: true })
    fs.writeFileSync(script, '')
    fs.mkdirSync(path.join(root, 'node_modules', 'discord.js'), { recursive: true })
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ channels: { web: { enabled: true } } }))
    return root
  }
  const start = async (env) => {
    const root = mk()
    const table = {}
    const spawns = []
    const spawn = (cmd, args, opts) => {
      const pid = /bridge\.js$/.test(String(args[0])) ? 501 : 600
      spawns.push({ pid, env: opts?.env })
      table[pid] = { name: 'node', cmd: `node ${args.join(' ')}`, alive: true }
      return { pid, unref() {} }
    }
    const procs = {
      isAlive: (pid) => Boolean(table[pid]?.alive), processInfo: (pid) => (table[pid]?.alive ? { pid, name: 'node' } : null),
      sameImage: (a, e) => String(a).toLowerCase() === String(e).toLowerCase(),
      listProcesses: async () => Object.entries(table).map(([pid, p]) => ({ pid: Number(pid), cmd: p.cmd })), killTree: async () => true,
    }
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.includes(':47812/')) { if (!table[501]) throw new Error('refused'); return { ok: true, status: 200, json: async () => ({ ok: true, pid: 501 }) } }
      if (!table[600]) throw new Error('refused')
      return { ok: true, status: 200, json: async () => ({ ok: true, service: 'mcmate-event-hub', pid: 600 }) }
    }
    const r = await run(['--root', root, 'plugin', 'service', 'start', '--json'], { env, spawn, procs, fetch: fetchImpl, execPath: 'node', pollMs: 2 })
    return { r, spawns, root }
  }
  assert.notEqual(process.env.MCMATE_PLUGIN_BRIDGE, '0', 'this test needs the flag to be absent from the real environment')
  const on = await start({})
  assert.equal(on.r.code, 0, on.r.err)
  assert.deepEqual(on.spawns.map((s) => s.pid), [600, 501], 'hub and bridge')
  assert.equal(on.spawns[0].env.MCMATE_TEST_MARK, '1', 'the hub is started from the CLI environment (ctx.env), not process.env')
  const off = await start({ MCMATE_PLUGIN_BRIDGE: '0' })
  assert.equal(off.r.code, 0, off.r.err)
  assert.deepEqual(off.spawns.map((s) => s.pid), [600], 'before the fix the service looked at process.env and started the bridge anyway')
  assert.equal(readProcesses(off.root).voiceBridge, undefined)
})

// ---------------------------------------------------------------- Y07: the ledger's own fault

/** A stand-in compiled supervisor under the temp root: spendSummary answers `summary`. */
function fakeLedgerBuild(root, summary) {
  const dist = path.join(root, 'packages', 'supervisor', 'dist')
  fs.mkdirSync(dist, { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'package.json'), '{"type":"commonjs"}')
  fs.writeFileSync(path.join(dist, 'spend-ledger.js'), `exports.spendSummary = () => (${JSON.stringify(summary)})\n`)
  fs.writeFileSync(path.join(dist, 'play-hours.js'), 'exports.policyTimeZone = () => undefined\n')
}
async function doctorFor(root, budgets, env = {}) {
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, budgets }))
  const report = await runDoctor({ root, configFile, env, quick: true, portCheck: async () => true, nodeVersion: '24.17.0', voiceCheck: () => null, harnessCheck: () => ({ found: true, version: '1.0.0' }) })
  return { report, find: (id) => report.checks.find((c) => c.id === id) }
}
const TOTALS = { month: '2026-12', player: 0, advisor: 0, spent: 0, today: 0, monthlyUsd: 5, left: 5, dailyUsd: null, exists: true }

test('Y07: a fault the ledger reports itself is an error line and no "budget left", with a monthly or only a daily limit', async () => {
  for (const code of ['write-failed', 'unreadable', 'corrupt', 'invalid-shape']) {
    const root = tmp()
    fakeLedgerBuild(root, { ...TOTALS, fault: code })
    const month = await doctorFor(root, { monthlyUsd: 5 })
    assert.equal(month.find('budget.ledger')?.level, 'fail', code)
    // wave 3: a ledger that cannot be written has its own line (the advice differs: make it writable)
    assert.equal(month.find('budget.ledger').key, code === 'write-failed' ? 'doctor.budget.ledgerNotWritable' : 'doctor.budget.ledgerFault')
    assert.equal(month.find('budget.ledger').vars.reason, ledgerFaultReason(code))
    assert.equal(month.find('budget.month'), undefined, 'the totals of a faulty ledger are never shown as budget left')
    assert.equal(month.report.ok, false, '`mcmate start` stops on it unless --force')
    // only a daily limit: before this wave the ledger was not asked at all in this case
    const day = await doctorFor(root, { dailyUsd: 1 })
    assert.equal(day.find('budget.ledger')?.level, 'fail', `${code} with a daily limit only`)
    // rollback: a warning instead of an error
    assert.equal((await doctorFor(root, { monthlyUsd: 5 }, { MCMATE_LEDGER_FAIL_OPEN: '1' })).find('budget.ledger').level, 'warn')
  }
  assert.match(ledgerFaultReason('write-failed'), /not being recorded/)
  assert.equal(ledgerFaultReason('something-new'), 'something-new', 'an unknown code is shown as it is')
  // a build without the field (older supervisor) and a healthy ledger: the old lines, no fault
  const ok = tmp()
  fakeLedgerBuild(ok, TOTALS)
  const fine = await doctorFor(ok, { monthlyUsd: 5 })
  assert.equal(fine.find('budget.ledger'), undefined)
  assert.equal(fine.find('budget.month')?.key, 'doctor.budget.month')
  // no limit set: the ledger is not consulted
  const none = tmp()
  fakeLedgerBuild(none, { ...TOTALS, fault: 'corrupt' })
  assert.equal((await doctorFor(none, {})).find('budget.ledger'), undefined)
})

test('wave 3: doctor sees a ledger that cannot be WRITTEN (its read-only view never reports write-failed) and says how to fix that', async () => {
  // the check itself: nothing is written, the system is asked about the file and the nearest existing folder
  const dir = tmp()
  const file = path.join(dir, 'data', 'spend-ledger.json')
  assert.equal(ledgerWriteProblem(file), null, 'a fresh install: the folder can be created')
  assert.deepEqual(fs.readdirSync(dir), [], 'the check created nothing')
  const eacces = (target) => (p) => { if (path.resolve(p) === path.resolve(target)) throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
  assert.match(ledgerWriteProblem(file, { access: eacces(dir) }), /^the folder .* is not writable \(EACCES\)$/)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, '{}')
  assert.match(ledgerWriteProblem(file, { access: eacces(file) }), /^the file is not writable \(EACCES\)$/)
  assert.equal(ledgerWriteProblem(file), null)
  assert.equal(ledgerWriteProblem(path.join(dir, 'x', 'y', 'ledger.json'), { exists: () => false }), null, 'nothing of the path exists: no verdict')
  // in the report: a read-only ledger file with a limit set is an error with the write advice, and no "budget left"
  const root = tmp()
  fakeLedgerBuild(root, TOTALS)
  const ledger = path.join(root, 'data', 'spend-ledger.json')
  fs.mkdirSync(path.dirname(ledger), { recursive: true })
  fs.writeFileSync(ledger, JSON.stringify({ days: {}, months: {} }))
  fs.chmodSync(ledger, 0o444)
  let seen = true
  try { fs.accessSync(ledger, fs.constants.W_OK); seen = false } catch {}
  if (seen) { // root on POSIX may write anything: there the check has nothing to report
    const ro = await doctorFor(root, { dailyUsd: 2 })
    assert.equal(ro.find('budget.ledger')?.level, 'fail')
    assert.equal(ro.find('budget.ledger').key, 'doctor.budget.ledgerNotWritable')
    assert.match(ro.find('budget.ledger').vars.reason, /the file is not writable/)
    const withMonth = await doctorFor(root, { monthlyUsd: 5 })
    assert.equal(withMonth.find('budget.month'), undefined, 'no "budget left" next to it')
    assert.equal((await doctorFor(root, { monthlyUsd: 5 }, { MCMATE_LEDGER_FAIL_OPEN: '1' })).find('budget.ledger').level, 'warn')
    assert.equal((await doctorFor(root, { monthlyUsd: 5 }, { MCMATE_DOCTOR_LEDGER_WRITE_CHECK: '0' })).find('budget.ledger'), undefined, 'switch: the old report')
    assert.equal((await doctorFor(root, {})).find('budget.ledger'), undefined, 'no limit: not checked')
  }
  fs.chmodSync(ledger, 0o644)
  // the text names the fix for THIS fault and keeps the two ways to start anyway (both languages)
  for (const lang of ['en', 'tr']) {
    const text = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))['doctor.budget.ledgerNotWritable']
    assert.match(text, /\{file\}/)
    assert.match(text, /\{reason\}/)
    assert.match(text, /mcmate start --force/)
    assert.match(text, /MCMATE_LEDGER_FAIL_OPEN=1/)
  }
})

test('wave 3: doctor says when all channel speech goes to the cloud recogniser without that being the chosen setting', async () => {
  const cfg = { voice: { provider: 'cloud-free', wake: { mode: 'kws' } }, channels: {} }
  const kws = { needed: true, ok: false, model: 'wake-model', path: path.join('models', 'kws'), missing: ['tokens.txt'], cloudSttWithoutKws: false }
  const check = (extra) => () => ({ provider: 'cloud-free', kws: { ...kws, ...extra } })
  const unexpected = await voiceChecks({ cfg, root: tmp(), check: check({ allSpeechToCloud: 'kws-fallback-text', allSpeechToCloudUnexpected: true }) })
  const line = unexpected.find((c) => c.id === 'voice.kws')
  assert.equal(line.level, 'warn')
  assert.equal(line.key, 'doctor.voice.kws.allSpeechCloud')
  assert.equal(line.vars.cause, 'MCMATE_VOICE_KWS_FALLBACK=text')
  assert.equal(line.vars.missing, 'tokens.txt')
  const both = await voiceChecks({ cfg, root: tmp(), check: check({ allSpeechToCloud: 'wake-mode-both', allSpeechToCloudUnexpected: true }) })
  assert.equal(both.find((c) => c.id === 'voice.kws').vars.cause, 'voice.wake.mode "both"')
  // chosen in the settings (not "unexpected"), or an older voice package without the field: the earlier lines
  const chosen = await voiceChecks({ cfg, root: tmp(), check: check({ allSpeechToCloud: 'wake-mode-both', allSpeechToCloudUnexpected: false }) })
  assert.equal(chosen.find((c) => c.id === 'voice.kws').key, 'doctor.voice.kws.missing')
  const older = await voiceChecks({ cfg, root: tmp(), check: check({}) })
  assert.equal(older.find((c) => c.id === 'voice.kws').key, 'doctor.voice.kws.missing')
  for (const lang of ['en', 'tr']) {
    const text = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))['doctor.voice.kws.allSpeechCloud']
    for (const v of ['provider', 'model', 'path', 'missing', 'cause']) assert.ok(text.includes(`{${v}}`), `${lang}: {${v}}`)
  }
})
