// Task 12 Stage B: cli-subprocess adapter with a fake CLI (node script). No real CLI, no tokens.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProviderRegistry } from '../provider/builtin.js'
import { CliSubprocessProvider, buildStdin, filterCliEnv, parseClaudeJson, parseCodexJsonl, resolveCommand } from '../provider/cli-subprocess.js'
import { loadCliPresets, type CliPreset } from '../provider/presets.js'
import { ProviderError } from '../provider/types.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE_CLI = path.resolve(HERE, '../../src/test/fixtures/fake-cli.mjs')
const SECRET = 'sk-cli-SECRET-0123456789abcdef'
const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  OPENAI_API_KEY: SECRET,
  ANTHROPIC_API_KEY: SECRET,
  CLAUDE_CODE_OAUTH_TOKEN: SECRET,
  GEMINI_API_KEY: SECRET,
  MY_SERVICE_TOKEN: SECRET,
  MCMATE_EVENT_KEY: SECRET,
  MCAI_OLAY_ANAHTARI: SECRET,
  MCMATE_TEST_HARMLESS: 'x',
  KEEP_ME: 'yes',
}

function preset(mode: string, o: Partial<CliPreset> = {}): CliPreset {
  return { id: 'fake', label: 'fake', command: process.execPath, args: [FAKE_CLI, mode], parser: 'text', verified: true, timeoutSec: 20, ...o }
}
const cli = (p: CliPreset) => new CliSubprocessProvider({ id: 'fake-cli', preset: p, env: ENV })
const req = (o: Record<string, unknown> = {}) => ({ system: 'Be brief.', prompt: 'What now?', model: 'claude-sonnet-test', signal: new AbortController().signal, ...o })

test('cli-subprocess claude-json: stdin prompt, model/effort args, provider cost, usage, filtered env', async () => {
  const p = cli(preset('claude-json', { parser: 'claude-json', modelArgs: ['--model', '{model}'], effortArgs: ['--effort', '{effort}'] }))
  const r = await p.complete(req({ effort: 'high', jsonSchema: { type: 'object' } }))
  const echo = JSON.parse(r.text)
  assert.deepEqual(echo.args, ['--model', 'claude-sonnet-test', '--effort', 'high'])
  assert.equal(echo.stdin, buildStdin({ system: 'Be brief.', prompt: 'What now?', jsonSchema: { type: 'object' } }))
  assert.match(echo.stdin, /^<system>\nBe brief\.\n<\/system>\n\nWhat now\?/)
  assert.match(echo.stdin, /Respond with JSON only/)
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'MY_SERVICE_TOKEN', 'MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI', 'MCMATE_TEST_HARMLESS']) assert.ok(!echo.envKeys.includes(k), `${k} not passed`)
  assert.ok(echo.envKeys.includes('KEEP_ME'))
  assert.ok(!r.text.includes(SECRET))
  assert.deepEqual(r.end.usage, { input: 11, output: 7, cacheRead: 3, cacheWrite: 2 })
  assert.equal(r.end.costSource, 'provider')
  assert.equal(r.end.costUsd, 0.0042)
  assert.equal(r.end.model, 'claude-sonnet-test')
  assert.equal(r.end.apiCalls, 1)
})

test('cli-subprocess codex-jsonl: last agent message, usage from turn.completed, cost unknown', async () => {
  const r = await cli(preset('codex-jsonl', { parser: 'codex-jsonl', modelArgs: ['--model', '{model}'] })).complete(req({ model: 'gpt-codex-test' }))
  const echo = JSON.parse(r.text)
  assert.deepEqual(echo.args, ['--model', 'gpt-codex-test'])
  assert.deepEqual(r.end.usage, { input: 60, output: 9, cacheRead: 40, cacheWrite: 0 })
  assert.equal(r.end.costSource, 'unknown')
  assert.equal(r.end.costUsd, null)
  // 'auto' model → no model args.
  const r2 = await cli(preset('codex-jsonl', { parser: 'codex-jsonl', modelArgs: ['--model', '{model}'] })).complete(req({ model: 'auto' }))
  assert.deepEqual(JSON.parse(r2.text).args, [])
})

test('cli-subprocess text parser and error classification (auth / rate_limit / exit code)', async () => {
  const t = await cli(preset('text')).complete(req())
  assert.match(t.text, /^plain answer: \d+ chars$/)
  assert.equal(t.end.costSource, 'unknown')
  await assert.rejects(cli(preset('claude-error', { parser: 'claude-json' })).complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && /Invalid API key/.test(e.message))
  await assert.rejects(cli(preset('codex-failed', { parser: 'codex-jsonl' })).complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'rate_limit')
  await assert.rejects(cli(preset('not-logged-in')).complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && /code 1/.test(e.message))
  await assert.rejects(cli(preset('text', { command: 'definitely-not-a-cli-xyz' })).complete(req()), (e: unknown) => e instanceof ProviderError && /not found/.test(e.message))
  // Unsafe model id never reaches the command line.
  await assert.rejects(cli(preset('text', { modelArgs: ['--model', '{model}'] })).complete(req({ model: 'x & calc' })), /invalid model/)
  // Tools: web only with webArgs (the request type has no MCP field since release fix 26).
  await assert.rejects(cli(preset('text')).complete(req({ tools: { web: true, maxTurns: 1 } })), /web research is not supported/)
})

test('cli-subprocess: timeout kills the process (tree) and reports a timeout', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcai-cli-'))
  try {
    const pidFile = path.join(dir, 'pid')
    const t0 = Date.now()
    await assert.rejects(cli(preset('tree', { args: [FAKE_CLI, 'tree', pidFile], timeoutSec: 2 })).complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'other' && /timed out/.test(e.message))
    assert.ok(Date.now() - t0 < 15_000)
    await assertGone(pidFile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cli-subprocess: abort cancels and kills the process tree', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcai-cli-'))
  try {
    const pidFile = path.join(dir, 'pid')
    const ac = new AbortController()
    const pr = cli(preset('tree', { args: [FAKE_CLI, 'tree', pidFile] })).complete(req({ signal: ac.signal }))
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50))
    ac.abort()
    await assert.rejects(pr, (e: unknown) => e instanceof ProviderError && e.kind === 'aborted')
    await assertGone(pidFile)
    // Already-aborted signal: never spawns.
    await assert.rejects(cli(preset('sleep')).complete(req({ signal: AbortSignal.abort() })), (e: unknown) => e instanceof ProviderError && e.kind === 'aborted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Linux: `/proc/<pid>/stat` is "pid (comm) S ..."; state Z (zombie) or X (dead) means the process is gone. comm may contain spaces/parens. */
function statIsDead(stat: string): boolean {
  const state = stat.slice(stat.lastIndexOf(')') + 1).trim().charAt(0)
  return state === 'Z' || state === 'X'
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform === 'linux') {
    try {
      return !statIsDead(readFileSync(`/proc/${pid}/stat`, 'utf8'))
    } catch {
      return false
    }
  }
  return true
}

test('statIsDead: zombie and dead states are not alive', () => {
  assert.equal(statIsDead('123 (node) Z 1 123 123 0 -1'), true)
  assert.equal(statIsDead('123 (a b) c) X 1 2'), true)
  assert.equal(statIsDead('123 (node) S 1 123 123 0 -1'), false)
  assert.equal(statIsDead('123 (we ) Z) R 1 2'), false)
})

async function assertGone(pidFile: string): Promise<void> {
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.ok(pid > 0)
  for (let i = 0; i < 60; i++) {
    if (!isAlive(pid)) return
    await new Promise((r) => setTimeout(r, 100))
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* ignore */
  }
  assert.fail(`grandchild ${pid} survived`)
}

test('cli-subprocess listModels via modelsCommand (lines); none → []', async () => {
  const p = cli(preset('text', { modelsCommand: { args: [FAKE_CLI, 'models'], parser: 'lines' } }))
  assert.deepEqual((await p.listModels()).map((m) => m.id), ['model-a', 'model-b'])
  assert.deepEqual(await cli(preset('text')).listModels(), [])
})

test('cli-subprocess: Windows .cmd shims run through cmd.exe with quoted safe args', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcai-cli-'))
  try {
    writeFileSync(path.join(dir, 'fakecli.cmd'), `@"${process.execPath}" "${FAKE_CLI}" %*\r\n`)
    // Windows env keys keep their original case ('Path' on CI runners, 'PATH' under Git Bash). Adding a second 'PATH'
    // key left the original first, so the shim was not found. Override whichever key exists.
    const pathKey = Object.keys(ENV).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const env = { ...ENV, [pathKey]: `${dir};${ENV[pathKey] ?? ''}` }
    assert.deepEqual(resolveCommand('fakecli', filterCliEnv(env)), { file: path.join(dir, 'fakecli.cmd'), viaShell: true })
    const p = new CliSubprocessProvider({ preset: { id: 'cmd', label: 'cmd', command: 'fakecli', args: ['claude-json', '--tools', ''], modelArgs: ['--model', '{model}'], parser: 'claude-json', verified: true, timeoutSec: 20 }, env })
    const r = await p.complete(req({ prompt: 'quotes " & | ^ % stay in stdin' }))
    const echo = JSON.parse(r.text)
    assert.deepEqual(echo.args, ['--tools', '', '--model', 'claude-sonnet-test'])
    assert.match(echo.stdin, /quotes " & \| \^ % stay in stdin/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cli parsers: tolerant claude json, codex legacy format, missing answer', () => {
  assert.equal(parseClaudeJson('warning line\n{"type":"result","subtype":"success","result":"hi","usage":{}}').text, 'hi')
  assert.equal(parseClaudeJson('{"type":"result","subtype":"success","result":"x","total_cost_usd":0.1}').costUsd, 0.1)
  assert.throws(() => parseClaudeJson('nope'), /no JSON result/)
  assert.equal(parseCodexJsonl('{"id":"0","msg":{"type":"agent_message","message":"legacy"}}').text, 'legacy')
  assert.throws(() => parseCodexJsonl('{"type":"turn.started"}'), /no agent message/)
})

test('cli presets: claude / codex / agy load; agy and codex marked unverified; plugin builds from preset', () => {
  const all = loadCliPresets()
  assert.deepEqual([...all.keys()].sort(), ['agy', 'claude', 'codex'])
  const claude = all.get('claude')!
  assert.deepEqual(claude.args.slice(0, 3), ['-p', '--output-format', 'json'])
  assert.equal(claude.parser, 'claude-json')
  assert.equal(claude.verified, true)
  assert.deepEqual(all.get('codex')!.args.slice(0, 2), ['exec', '--json'])
  assert.equal(all.get('codex')!.parser, 'codex-jsonl')
  assert.equal(all.get('codex')!.verified, false)
  assert.equal(all.get('agy')!.verified, false)
  const reg = createProviderRegistry()
  const plugin = reg.require('cli-subprocess')
  assert.equal(plugin.manifest.stability, 'experimental')
  const p = plugin.create({ id: 'my-claude', kind: 'anthropic', adapter: 'cli-subprocess', preset: 'claude', cli: { timeoutSec: 30 } }) as CliSubprocessProvider
  assert.equal(p.preset.command, 'claude')
  assert.equal(p.preset.timeoutSec, 30)
  assert.equal(p.capabilities.webSearch, true)
  assert.equal((p as { startAgent?: unknown }).startAgent, undefined, 'never a player')
  assert.throws(() => plugin.create({ id: 'nope', kind: 'custom', adapter: 'cli-subprocess' }), /cli preset 'nope' not found/)
})
