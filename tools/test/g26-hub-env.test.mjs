// Release fix 26 (Y03, class 3): which environment reaches the plugin-mode service.
//   - plugin/shared/waker-core.js serviceSpawn(): the harness's own secrets are not handed to the mcmate CLI the
//     service hook starts. The in-file secret tables must equal tools/child-env.mjs (the plugin cannot import it).
//   - tools/mcmate/event-hub.mjs --env-file: only the advisor provider's key and plain settings are loaded from the
//     install's .env, not the whole file; the hub process still starts (no import deadlock).
// Every "secret" here is a made-up marker value; nothing is read from the developer's environment files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as core from '../../plugin/shared/waker-core.js'
import * as master from '../child-env.mjs'
import { KEY_HEADER, runHubProcess, selectEnvFile } from '../mcmate/event-hub.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HUB_SCRIPT = path.resolve(HERE, '..', 'mcmate', 'event-hub.mjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-env-'))
const MARK = 'marker-value-not-a-real-secret'

// A harness process as a plugin sees it: its own model keys, a chat token, plain settings.
const HARNESS_ENV = {
  PATH: '/usr/bin',
  HOME: '/home/someone',
  OPENAI_API_KEY: MARK,
  ANTHROPIC_API_KEY: MARK,
  DEEPSEEK_API_KEY: MARK,
  MY_PROVIDER_TOKEN: MARK,
  GITHUB_PAT: MARK,
  DISCORD_TOKEN: MARK,
  MCMATE_EVENT_KEY: MARK,
  MCAI_OLAY_ANAHTARI: MARK,
  MCMATE_LANG: 'tr',
  MCMATE_EVENT_HUB_KEY_FILE: '/x/key',
  MAX_THINKING_TOKENS: '2000',
  HTTPS_PROXY: 'http://127.0.0.1:9',
}
const SECRETS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'MY_PROVIDER_TOKEN', 'GITHUB_PAT', 'DISCORD_TOKEN', 'MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI']
const PLAIN = ['PATH', 'HOME', 'MCMATE_LANG', 'MCMATE_EVENT_HUB_KEY_FILE', 'MAX_THINKING_TOKENS', 'HTTPS_PROXY']

test('service hook: the harness\'s secrets do not reach the mcmate CLI; settings, switches and system names do', () => {
  const s = core.serviceSpawn({ command: 'node', args: ['cli.mjs', 'plugin', 'service', 'start'], env: { MCMATE_ROOT: '/install' } }, 'linux', HARNESS_ENV)
  for (const n of SECRETS) assert.equal(s.options.env[n], undefined, `${n} must not be inherited`)
  for (const n of PLAIN) assert.equal(s.options.env[n], HARNESS_ENV[n], `${n} must pass`)
  assert.equal(s.options.env.MCMATE_ROOT, '/install', 'the service\'s own env is applied on top')
  assert.ok(!JSON.stringify(s.options.env).includes(MARK), 'no marker value anywhere in the child env')
  // What the service entry sets on purpose wins, even when it is secret-shaped (the caller's deliberate value).
  assert.equal(core.serviceSpawn({ command: 'node', args: [], env: { SOME_TOKEN: 'given' } }, 'linux', HARNESS_ENV).options.env.SOME_TOKEN, 'given')
})

test('service hook: lower-case names are filtered too; the removed MCMATE_SERVICE_HOOK_FULL_ENV=1 changes nothing', () => {
  const out = core.serviceHookEnv({ openai_api_key: MARK, Path: 'C:\\Windows', mcmate_event_hub_key_file: '/x/key' })
  assert.deepEqual(out, { Path: 'C:\\Windows', mcmate_event_hub_key_file: '/x/key' })
  // Görev 31: the switch was removed; defined or not, the secrets stay out of the service hook's child.
  const full = core.serviceHookEnv({ ...HARNESS_ENV, MCMATE_SERVICE_HOOK_FULL_ENV: '1' })
  for (const n of SECRETS) assert.equal(full[n], undefined, `${n} must not be inherited, switch or not`)
  assert.deepEqual(core.serviceHookEnv({ A: undefined, B: 'x' }), { B: 'x' })
})

test('contract: the plugin\'s in-file secret tables equal tools/child-env.mjs, and classify names the same way', () => {
  assert.equal(core.SECRET_NAME.source, master.SECRET_NAME.source)
  assert.equal(core.SECRET_NAME.flags, master.SECRET_NAME.flags)
  assert.deepEqual([...core.NOT_SECRET].sort(), [...master.NOT_SECRET].sort())
  assert.deepEqual([...core.KNOWN_SECRETS].sort(), [...master.KNOWN_SECRETS].sort())
  const names = [...Object.keys(HARNESS_ENV), ...master.KNOWN_SECRETS, ...master.NOT_SECRET, 'MY_OPENROUTER', 'TOKENIZERS_PARALLELISM', 'SSH_AUTH_SOCK', 'KEYS_DIR', 'X_KEY', 'api-key']
  for (const n of names) {
    const kept = Object.prototype.hasOwnProperty.call(core.serviceHookEnv({ [n]: 'v' }), n)
    assert.equal(kept, !master.isSecretName(n, 'linux'), `${n}: the plugin filter and child-env disagree`)
  }
})

// ---------------------------------------------------------------- the hub's --env-file

const FILE_ENV = {
  OPENROUTER_API_KEY: MARK, // the advisor's provider
  ANTHROPIC_API_KEY: MARK,
  DISCORD_TOKEN: MARK,
  MCMATE_TELEGRAM_TOKEN: MARK,
  ELEVENLABS_API_KEY: MARK,
  MY_OPENROUTER: MARK, // a configured key under a name that does not look like one
  MCMATE_PLUGIN_IDLE_NUDGE: '0',
  MCMATE_TIMEZONE: 'Europe/Istanbul',
}

test('hub env file: only the advisor provider\'s key and plain settings are selected', () => {
  const out = selectEnvFile(FILE_ENV, { allow: ['OPENROUTER_API_KEY'], secretNames: ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'MY_OPENROUTER'], env: {}, platform: 'linux' })
  assert.deepEqual(out, { OPENROUTER_API_KEY: MARK, MCMATE_PLUGIN_IDLE_NUDGE: '0', MCMATE_TIMEZONE: 'Europe/Istanbul' })
  // No advisor provider configured: no secret at all.
  assert.deepEqual(Object.keys(selectEnvFile(FILE_ENV, { env: {}, platform: 'linux' })).sort(), ['MCMATE_PLUGIN_IDLE_NUDGE', 'MCMATE_TIMEZONE', 'MY_OPENROUTER'].sort(), 'without the configured names an unusual name cannot be recognised (the service passes them)')
  // Görev 31: MCMATE_HUB_FULL_ENV was removed; in the hub's environment or in the file, the selection is the same.
  assert.deepEqual(selectEnvFile(FILE_ENV, { allow: ['OPENROUTER_API_KEY'], secretNames: ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'MY_OPENROUTER'], env: { MCMATE_HUB_FULL_ENV: '1' }, platform: 'linux' }), out)
  assert.deepEqual(selectEnvFile({ ...FILE_ENV, MCMATE_HUB_FULL_ENV: '1' }, { allow: ['OPENROUTER_API_KEY'], secretNames: ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'MY_OPENROUTER'], platform: 'linux' }), { ...out, MCMATE_HUB_FULL_ENV: '1' })
  assert.deepEqual(selectEnvFile({ A: 1, B: 'x' }, { env: {} }), { B: 'x' }, 'non-string values are ignored')
})

test('hub process: --env-file loads the advisor key into the process and leaves the other secrets out', async () => {
  // Names unique to this test, so nothing of the developer's environment is touched or read.
  const ADVISOR = 'MCMATE_TEST_G26_ADVISOR_API_KEY'
  const OTHER = 'MCMATE_TEST_G26_OTHER_API_KEY'
  const CHAT = 'MCMATE_TEST_G26_CHAT_TOKEN'
  const PLAIN_NAME = 'MCMATE_TEST_G26_PLAIN'
  const envFile = path.join(dir, 'in-process.env')
  const cfgFile = path.join(dir, 'in-process.json')
  fs.writeFileSync(envFile, `${ADVISOR}=${MARK}\n${OTHER}=${MARK}\n${CHAT}=${MARK}\n${PLAIN_NAME}=yes\n`)
  fs.writeFileSync(cfgFile, JSON.stringify({ roles: { advisor: { provider: 'adv', model: 'm' } }, providers: { adv: { adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: ADVISOR }, other: { adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: OTHER } }, channels: { telegram: { tokenEnv: CHAT } } }))
  const names = [ADVISOR, OTHER, CHAT, PLAIN_NAME]
  for (const n of names) assert.equal(process.env[n], undefined)
  const errors = []
  const hub = await runHubProcess(['--port', '0', '--key-file', path.join(dir, 'in-process.key'), '--config', cfgFile, '--env-file', envFile], { signals: { once() {} }, exit: () => {}, stderr: (s) => errors.push(s) })
  try {
    assert.equal(process.env[ADVISOR], MARK, 'the advisor provider\'s key is there')
    assert.equal(process.env[PLAIN_NAME], 'yes', 'plain settings are there')
    assert.equal(process.env[OTHER], undefined, 'an unused provider key is not loaded')
    assert.equal(process.env[CHAT], undefined, 'a chat token is not loaded')
    assert.ok(!errors.join('').includes(MARK), 'no value in the hub\'s log')
  } finally {
    await hub.close()
    for (const n of names) delete process.env[n]
  }
})

test('hub process: starts as its own process with --env-file and --config (no import deadlock), then shuts down', async () => {
  const keyFile = path.join(dir, 'child.key')
  const envFile = path.join(dir, 'child.env')
  const cfgFile = path.join(dir, 'child.json')
  fs.writeFileSync(envFile, 'MCMATE_TEST_G26_CHILD_API_KEY=x\n')
  fs.writeFileSync(cfgFile, JSON.stringify({ roles: { advisor: { provider: 'adv', model: 'm' } }, providers: { adv: { adapter: 'openai-compatible', apiKeyEnv: 'MCMATE_TEST_G26_CHILD_API_KEY' } } }))
  const child = spawn(process.execPath, [HUB_SCRIPT, '--port', '0', '--key-file', keyFile, '--config', cfgFile, '--env-file', envFile], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  let err = ''
  child.stderr.on('data', (c) => { err += c })
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the hub did not start listening: ${err.slice(0, 300)}`)), 15_000)
      const look = () => { const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(err); if (m) { clearTimeout(timer); resolve(m[1]) } }
      child.stderr.on('data', look)
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`the hub exited with ${code}: ${err.slice(0, 300)}`)) })
    })
    const key = fs.readFileSync(keyFile, 'utf8').trim()
    const health = await (await fetch(`${url}/health`)).json()
    assert.equal(health.ok, true)
    assert.equal((await fetch(`${url}/shutdown`, { method: 'POST', headers: { [KEY_HEADER]: key } })).status, 202)
    assert.equal(await exited, 0)
    assert.equal(fs.existsSync(keyFile), false, 'the key file is removed on shutdown')
  } finally {
    if (child.exitCode === null) child.kill()
  }
})
