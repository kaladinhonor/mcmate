// Task 26 (B8, Y17): plugin install steps that go through a Windows shell keep their argument boundaries and refuse
// values cmd.exe would expand; the DSH "pinned" wording matches the accepted range and the installer checks the
// version of the dsh CLI it is about to run. No DSH, no network; the one real spawn is a local `.cmd` that prints argv.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { CMD_UNSAFE, ShellArgError, cmdShellArg, cmdShellSafe, shellStep } from '../platform.mjs'
import * as dsh from '../plugin-harness/dsh.mjs'
import * as cc from '../plugin-harness/commandcode.mjs'
import { ROOT } from './layout.mjs'

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name))
const noDsh = { PATH: '' }

test('cmdShellArg: plain values pass, spaces are quoted, expansion characters are refused', () => {
  assert.equal(cmdShellArg('plugin'), 'plugin')
  assert.equal(cmdShellArg('C:\\npm\\dsh.cmd'), 'C:\\npm\\dsh.cmd')
  assert.equal(cmdShellArg('C:\\My Plugins\\dsh'), '"C:\\My Plugins\\dsh"')
  assert.equal(cmdShellArg('C:\\R&D (x86)\\dsh'), '"C:\\R&D (x86)\\dsh"', '& and parentheses are literal inside quotes')
  assert.equal(cmdShellArg('C:\\My Plugins\\'), '"C:\\My Plugins\\\\"', 'a trailing backslash must not escape the closing quote')
  for (const bad of ['a"b', '%PATH%', 'a%b', 'x!y', 'a^b', 'a<b', 'a>b', 'a|b', 'a\nb', 'a\rb', 'a\0b', '']) {
    assert.throws(() => cmdShellArg(bad), (e) => e instanceof ShellArgError && e.code === 'UNSAFE_SHELL_ARG' && e.key === 'shell.unsafeArg', JSON.stringify(bad))
    assert.equal(cmdShellSafe(bad), false)
  }
  assert.ok(CMD_UNSAFE.test('%'))
  // Without a shell nothing is parsed, so nothing is quoted or refused.
  assert.deepEqual(shellStep('node', ['a b', '%x%']), { command: 'node', args: ['a b', '%x%'] })
  assert.deepEqual(shellStep('C:\\p q\\dsh.cmd', ['add', 'C:\\x y'], { shell: true }), { command: '"C:\\p q\\dsh.cmd"', args: ['add', '"C:\\x y"'], shell: true })
})

test('B8: dsh shell step quotes a folder with spaces; the profile name and unsafe paths are refused', () => {
  const dir = 'D:\\Game Tools\\mcmate\\dist\\plugin\\dsh'
  const [step] = dsh.installSteps({ dir, env: noDsh, platform: 'win32', exists: () => false, probe: false })
  assert.equal(step.shell, true)
  assert.equal(step.command, 'dsh')
  assert.deepEqual(step.args, ['plugin', '--profile', 'web', 'add', `"${dir}"`])
  assert.equal(step.display, `dsh plugin --profile web add ${dir}`)
  // The reported injection: a profile that carries a second command.
  assert.throws(() => dsh.installSteps({ dir, env: { ...noDsh, MCMATE_DSH_PROFILE: 'web & echo INJECTED' }, platform: 'win32', exists: () => false, probe: false }), (e) => e.code === 'BAD_PROFILE' && e.key === 'plugin.dsh.badProfile')
  // ... also refused in the node form (no shell): a profile is a folder name.
  assert.throws(() => dsh.installSteps({ dir: '/x', execPath: '/usr/bin/node', env: { MCMATE_DSH_BIN: '/opt/dsh/lib/bin.js', MCMATE_DSH_PROFILE: '../x' }, platform: 'linux', probe: false }), (e) => e.code === 'BAD_PROFILE')
  assert.throws(() => dsh.installSteps({ dir: 'C:\\x\\%APPDATA%\\dsh', env: noDsh, platform: 'win32', exists: () => false, probe: false }), ShellArgError)
  // MCMATE_DSH_BIN as a .cmd path with spaces: the command itself is quoted.
  const bin = 'C:\\Program Files\\pnpm\\dsh.cmd'
  const [viaBin] = dsh.installSteps({ dir, env: { MCMATE_DSH_BIN: bin }, platform: 'win32', probe: false })
  assert.equal(viaBin.command, `"${bin}"`)
  assert.equal(viaBin.shell, true)
  assert.throws(() => dsh.installSteps({ dir, env: { MCMATE_DSH_BIN: 'C:\\x\\a"&calc&"\\dsh.cmd' }, platform: 'win32', probe: false }), ShellArgError)
  // The node form (no shell) passes the folder untouched.
  const [plain] = dsh.installSteps({ dir, execPath: 'C:\\node\\node.exe', env: { MCMATE_DSH_BIN: 'C:\\npm\\lib\\bin.js' }, platform: 'win32', probe: false })
  assert.equal(plain.shell, undefined)
  assert.equal(plain.args.at(-1), dir)
})

test('B8: commandcode uses the same helper (command path quoted, % refused)', () => {
  const dir = 'C:\\My Plugins\\commandcode'
  const cli = 'C:\\Program Files\\cc\\cmdc.cmd'
  const steps = cc.installSteps({ dir, env: { MCMATE_COMMANDCODE_CLI: cli }, platform: 'win32' })
  assert.ok(steps.every((s) => s.shell === true && s.command === `"${cli}"`))
  assert.equal(steps[0].args.at(-1), `"${dir}"`)
  assert.throws(() => cc.installSteps({ dir: 'C:\\x %TEMP%\\cc', env: { Path: '' }, platform: 'win32', exists: () => false }), ShellArgError)
  assert.throws(() => cc.installSteps({ dir, env: { MCMATE_COMMANDCODE_CLI: 'cmdc" & echo x & "' }, platform: 'win32' }), ShellArgError)
})

test('B8: a real cmd.exe run keeps the argument boundaries (folder with spaces, & and parentheses)', { skip: process.platform !== 'win32' ? 'cmd.exe only' : false }, () => {
  const base = tmp('mcmate g26 dsh spaced & (x86) ')
  try {
    fs.writeFileSync(path.join(base, 'argv.mjs'), 'process.stdout.write("ARGV=" + JSON.stringify(process.argv.slice(2)))\n')
    const bin = path.join(base, 'dsh.cmd')
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "%~dp0argv.mjs" %*\r\n`)
    const dir = path.join(base, 'dist plugin', 'dsh')
    const [step] = dsh.installSteps({ dir, env: { MCMATE_DSH_BIN: bin }, platform: 'win32', probe: false })
    assert.equal(step.shell, true)
    // Same call shape as the CLI: spawnSync(step.command, step.args, { shell }).
    const r = spawnSync(step.command, step.args, { shell: true, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.equal(r.status, 0, r.stderr)
    const argv = JSON.parse(/ARGV=(.*)/.exec(r.stdout)[1])
    assert.deepEqual(argv, ['plugin', '--profile', 'web', 'add', dir])
    // The version probe goes through the same quoting.
    fs.writeFileSync(bin, `@echo off\r\necho 0.3.0-rc.4\r\n`)
    assert.deepEqual(dsh.dshVersion({ env: { ...process.env, MCMATE_DSH_BIN: bin } }), { version: '0.3.0-rc.4', inRange: true })
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('Y17: accepted range, version probe and the install note', () => {
  assert.equal(dsh.ENGINES_DSH, `>=${dsh.TESTED_DSH} <0.4.0`)
  for (const [v, ok] of [['0.3.0-rc.4', true], ['0.3.0-rc.5', true], ['0.3.0', true], ['0.3.7', true], ['v0.3.1', true], ['0.3.0-rc.3', false], ['0.3.0-beta.9', false], ['0.2.9', false], ['0.4.0', false], ['0.4.0-rc.1', false], ['1.0.0', false], ['', false], ['dsh', false]]) {
    assert.equal(dsh.versionInRange(v), ok, v)
  }
  const fake = (out, status = 0) => { const calls = []; const run = (command, args, opts) => { calls.push({ command, args, opts }); return { status, stdout: out, stderr: '' } }; run.calls = calls; return run }
  const env = { MCMATE_DSH_BIN: '/opt/dsh/lib/bin.js', PATH: '/usr/bin', OPENAI_API_KEY: 'k', MCMATE_EVENT_HUB_KEY_FILE: '/x' }
  const run = fake('dsh 0.4.0\n')
  assert.deepEqual(dsh.dshVersion({ env, execPath: '/usr/bin/node', platform: 'linux', run }), { version: '0.4.0', inRange: false })
  assert.deepEqual(run.calls[0].args, ['/opt/dsh/lib/bin.js', '--version'])
  assert.equal(run.calls[0].opts.env.OPENAI_API_KEY, undefined, 'the probe gets no model key')
  assert.equal(run.calls[0].opts.env.PATH, '/usr/bin')
  assert.deepEqual(dsh.dshVersion({ env, execPath: 'node', platform: 'linux', run: fake('', 1) }), { version: null, inRange: null })
  assert.deepEqual(dsh.dshVersion({ env, execPath: 'node', platform: 'linux', run: () => { throw new Error('ENOENT') } }), { version: null, inRange: null })
  const note = (out, extra = {}) => dsh.installSteps({ dir: '/x/dsh', execPath: '/usr/bin/node', env, platform: 'linux', run: fake(out), ...extra })[0].note
  assert.match(note('0.4.0'), /WARNING: this dsh is 0\.4\.0, outside the range/)
  assert.match(note('0.4.0'), />=0\.3\.0-rc\.4 <0\.4\.0/)
  assert.doesNotMatch(note('0.3.0-rc.4'), /WARNING|Could not read/)
  assert.match(note(''), /Could not read the dsh version/)
  assert.match(note('0.3.0-rc.4'), /Links this folder into the DSH profile "web"/)
  // `t` localizes the warning.
  assert.match(note('0.5.1', { t: (key, vars) => `${key}:${vars.version}:${vars.range}` }), /^plugin\.dsh\.versionOutside:0\.5\.1:>=0\.3\.0-rc\.4 <0\.4\.0/)
})

test('Y17: no text says DSH is pinned to one version; the range is stated where the version is', () => {
  assert.doesNotMatch(dsh.INSTALL, /pinned/i)
  assert.ok(dsh.INSTALL.includes(dsh.ENGINES_DSH) && dsh.INSTALL.includes(dsh.TESTED_DSH))
  const pinned = /pinned to|pins DSH|sabittir|sabitler|sürümüne sabit|sabitlenen/i
  for (const lang of ['en', 'tr']) {
    const L = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))
    for (const key of ['plugin.recommended.dsh', 'setup.deepseekHint']) {
      assert.doesNotMatch(L[key], pinned, `${lang} ${key}`)
      assert.ok(L[key].includes('>=0.3.0-rc.4 <0.4.0'), `${lang} ${key} states the range`)
    }
    for (const key of ['plugin.dsh.versionOutside', 'plugin.dsh.versionUnknown', 'plugin.dsh.badProfile', 'shell.unsafeArg']) assert.equal(typeof L[key], 'string', `${lang} ${key}`)
  }
  for (const f of ['dsh.md', 'dsh.tr.md', 'README.md', 'README.tr.md']) {
    const text = fs.readFileSync(path.join(ROOT, 'docs', 'plugins', f), 'utf8')
    assert.doesNotMatch(text, pinned, f)
    assert.ok(text.includes('>=0.3.0-rc.4 <0.4.0'), `${f} states the range`)
  }
})
