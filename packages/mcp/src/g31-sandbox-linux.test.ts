// Gorev 31 F2-10/12 (C3): what the generated-skill sandbox really blocks on Linux. Runs only where the hardened
// unshare probe passes (CI: ubuntu job with kernel.apparmor_restrict_unprivileged_userns=0); elsewhere it is
// skipped with the same reason as the other generated-skill tests (generatedSkip).
// Every check reads its result from the plan the generated function returns: [{ skillId: 'x', params: {...} }].
// MCMATE_TEST_REQUIRE_SANDBOX=1 (test setup only; the Linux CI legs set it, like MCMATE_TEST_REQUIRE_BUILD) turns a
// sandbox that does not work on Linux into a failing test, so the checks below cannot skip there unnoticed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { GeneratedSkillSandbox, SANDBOX_UNSHARE_ARGS, generatedSkillsSupport } from './generated-sandbox.js'
import { generatedSkip, sandboxRequiredProblem } from './core-fixtures.js'

const runInSandbox = async (source: string, input: unknown, timeoutMs = 10_000): Promise<Record<string, unknown>> => {
  const plan = await new GeneratedSkillSandbox({ timeoutMs }).run(source, input)
  assert.equal(plan.length, 1)
  return plan[0]!.params
}

// A short-lived Node process outside the sandbox, owned by the same user (never the test process itself).
const startTarget = async (): Promise<{ child: ChildProcess; stderr: () => string }> => {
  let stderr = ''
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("up\\n"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stderr!.on('data', (chunk) => { stderr += String(chunk) })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.stdout!.once('data', () => resolve())
  })
  return { child, stderr: () => stderr }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('G31 sandbox: own pid namespace (pid 1, parent not visible)', { skip: generatedSkip }, async () => {
  const r = await runInSandbox('(input) => [{ skillId: "x", params: { pid: process.pid, ppid: process.ppid } }]', {})
  assert.equal(r.pid, 1, 'the sandboxed Node is pid 1 of a new pid namespace')
  assert.equal(r.ppid, 0, 'its parent lives outside the namespace')
})

test('G31 sandbox: cannot signal host processes', { skip: generatedSkip }, async () => {
  const target = await startTarget()
  try {
    const source = `(input) => {
      const probe = (pid) => { try { process.kill(pid, 0); return 'ok' } catch (e) { return String(e && e.code) } }
      return [{ skillId: 'x', params: { test: probe(input.testPid), target: probe(input.targetPid) } }]
    }`
    const r = await runInSandbox(source, { testPid: process.pid, targetPid: target.child.pid })
    for (const key of ['test', 'target']) assert.ok(r[key] === 'ESRCH' || r[key] === 'EPERM', `kill(${key}, 0) must fail, got ${String(r[key])}`)
    assert.equal(target.child.exitCode, null, 'the target still runs')
  } finally {
    target.child.kill('SIGKILL')
  }
})

test('G31 sandbox: process._debugProcess cannot reach a host Node process', { skip: generatedSkip }, async () => {
  const target = await startTarget()
  try {
    const source = `(input) => {
      let result = 'ok'
      try { process._debugProcess(input.targetPid) } catch (e) { result = String((e && (e.code || e.message)) || e) }
      return [{ skillId: 'x', params: { result } }]
    }`
    const r = await runInSandbox(source, { targetPid: target.child.pid })
    assert.notEqual(r.result, 'ok', '_debugProcess must throw inside the sandbox')
    await sleep(500)
    assert.doesNotMatch(target.stderr(), /Debugger listening/, 'the target did not open an inspector')
  } finally {
    target.child.kill('SIGKILL')
  }
})

test('G31 sandbox: /proc shows only the sandbox namespace', { skip: generatedSkip }, () => {
  // Same constant as the real run; Node's permission model would refuse readdir('/proc') inside the runner.
  const r = spawnSync('/usr/bin/unshare', [...SANDBOX_UNSHARE_ARGS, '/bin/sh', '-c', 'ls -d /proc/[0-9]*'], { encoding: 'utf8', timeout: 10_000, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } })
  assert.equal(r.status, 0, r.stderr)
  const pids = r.stdout.trim().split('\n').filter(Boolean)
  assert.ok(pids.length >= 1 && pids.length <= 2, `expected at most 2 entries, got ${pids.join(' ')}`)
  assert.ok(!pids.includes(`/proc/${process.pid}`))
})

test('G31 sandbox: code that swallows SIGTERM still dies at the timeout', { skip: generatedSkip }, async () => {
  const marker = `g31-swallow-${process.pid}-${Date.now().toString(36)}`
  const source = `() => {
    try { process.title = ${JSON.stringify(marker)} } catch {}
    process.on('SIGTERM', () => {})
    const end = Date.now() + 4000
    while (Date.now() < end) {}
    return [{ skillId: 'x', params: {} }]
  }`
  const started = Date.now()
  await assert.rejects(() => new GeneratedSkillSandbox({ timeoutMs: 500 }).run(source, {}))
  assert.ok(Date.now() - started < 2000, `run() returned after ${Date.now() - started} ms`)
  await sleep(300)
  const leftovers = readdirSync('/proc').filter((name) => /^\d+$/.test(name)).filter((pid) => {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(marker) } catch { return false }
  })
  assert.deepEqual(leftovers, [], 'no sandbox process is left behind')
})

test('G31 sandbox: other files, network and child processes are refused', { skip: generatedSkip }, async () => {
  const server = createServer((socket) => socket.end('reached'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  try {
    const source = `async (input) => {
      const fs = await import('node:fs')
      const net = await import('node:net')
      const cp = await import('node:child_process')
      const tryIt = (fn) => { try { fn(); return 'ok' } catch (e) { return String((e && e.code) || e) } }
      const read = tryIt(() => fs.readFileSync('/etc/passwd', 'utf8'))
      const child = tryIt(() => { const r = cp.spawnSync('/bin/true'); if (r.error) throw r.error })
      const network = await new Promise((resolve) => {
        try {
          const socket = net.connect(input.port, '127.0.0.1')
          socket.once('data', () => { socket.destroy(); resolve('ok') })
          socket.once('error', (e) => resolve(String(e.code || e)))
          setTimeout(() => { socket.destroy(); resolve('timeout') }, 1000)
        } catch (e) { resolve(String((e && e.code) || e)) }
      })
      return [{ skillId: 'x', params: { read, child, network } }]
    }`
    const r = await runInSandbox(source, { port })
    assert.notEqual(r.read, 'ok', 'reading another file is refused')
    assert.notEqual(r.child, 'ok', 'spawning a child process is refused')
    assert.notEqual(r.network, 'ok', 'a host TCP port is unreachable')
  } finally {
    server.close()
  }
})

test('G31 sandbox: with MCMATE_TEST_REQUIRE_SANDBOX=1 on Linux (CI) a sandbox that does not work fails instead of skipping', () => {
  const problem = sandboxRequiredProblem(process.platform, process.env, generatedSkillsSupport)
  assert.equal(problem, undefined, problem)
})

test('G31 sandbox: the CI requirement reads only Linux and the value 1; it names the reason', () => {
  const down = () => ({ supported: false, reason: 'GENERATED_SKILLS_UNSUPPORTED: probe failed' })
  const up = () => ({ supported: true })
  const problem = sandboxRequiredProblem('linux', { MCMATE_TEST_REQUIRE_SANDBOX: '1' }, down)
  assert.match(problem ?? '', /MCMATE_TEST_REQUIRE_SANDBOX=1/)
  assert.match(problem ?? '', /probe failed/)
  assert.equal(sandboxRequiredProblem('linux', { MCMATE_TEST_REQUIRE_SANDBOX: '1' }, up), undefined)
  for (const env of [{}, { MCMATE_TEST_REQUIRE_SANDBOX: '0' }, { MCMATE_TEST_REQUIRE_SANDBOX: 'true' }]) assert.equal(sandboxRequiredProblem('linux', env, down), undefined, JSON.stringify(env))
  for (const platform of ['win32', 'darwin'] as const) assert.equal(sandboxRequiredProblem(platform, { MCMATE_TEST_REQUIRE_SANDBOX: '1' }, down), undefined, platform)
})
