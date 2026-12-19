// Gorev 31 F2-10/12 (C3): the generated-skill sandbox command adds a pid namespace, a fresh /proc and a hard
// kill, the probe uses the very same unshare arguments, and the tool/capability text is honest. Runs on every
// platform (fake exec/spawn); the Linux behaviour itself is in g31-sandbox-linux.test.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { GeneratedSkillSandbox, SANDBOX_UNSHARE_ARGS, annotateGeneratedSkillsCapability, generatedSkillsSupport, probeUserNamespacesWith } from './generated-sandbox.js'
import { registerLearningTools } from './mcp/tools-learning.js'
import type { McpContext } from './mcp/context.js'

const captureRun = async () => {
  const seen: Array<{ file: string; args: string[]; killSignal: unknown }> = []
  const sandbox = new GeneratedSkillSandbox({}, () => ({ supported: true }), async (file, args, options) => {
    seen.push({ file, args, killSignal: (options as { killSignal?: unknown }).killSignal })
    return { stdout: '[]', stderr: '' }
  })
  await sandbox.run('() => []', {})
  assert.equal(seen.length, 1)
  return seen[0]!
}

test('G31 sandbox argv: pid namespace, fork, kill-child, mount-proc, SIGKILL', async () => {
  assert.ok(Array.isArray(SANDBOX_UNSHARE_ARGS), 'SANDBOX_UNSHARE_ARGS is exported')
  for (const flag of ['--user', '--map-root-user', '--net', '--pid', '--fork', '--kill-child=SIGKILL', '--mount-proc']) {
    assert.ok(SANDBOX_UNSHARE_ARGS.includes(flag), `unshare args include ${flag}`)
  }
  assert.equal(SANDBOX_UNSHARE_ARGS.at(-1), '--', 'the unshare options end with --')
  const run = await captureRun()
  assert.equal(run.file, '/usr/bin/unshare')
  assert.deepEqual(run.args.slice(0, SANDBOX_UNSHARE_ARGS.length), [...SANDBOX_UNSHARE_ARGS], 'run() uses the shared constant')
  assert.equal(run.args[SANDBOX_UNSHARE_ARGS.length], process.execPath)
  assert.ok(run.args.includes('--permission'))
  assert.equal(run.killSignal, 'SIGKILL', 'the timeout kill is SIGKILL (SIGTERM can be swallowed, and with --fork it only reaches unshare)')
})

test('G31 sandbox probe uses the same unshare arguments as the real run', async () => {
  assert.equal(typeof probeUserNamespacesWith, 'function', 'probeUserNamespacesWith is exported')
  const probes: Array<{ file: string; args: string[]; killSignal: unknown }> = []
  const ok = probeUserNamespacesWith((file, args, options) => {
    probes.push({ file, args, killSignal: options.killSignal })
    return { status: 0, stderr: '' }
  })
  assert.equal(ok, null)
  assert.equal(probes.length, 1)
  const run = await captureRun()
  assert.equal(probes[0]!.file, run.file)
  assert.deepEqual(probes[0]!.args.slice(0, SANDBOX_UNSHARE_ARGS.length), run.args.slice(0, SANDBOX_UNSHARE_ARGS.length))
  assert.equal(probes[0]!.killSignal, 'SIGKILL')
  // A failing hardened probe (e.g. --mount-proc refused in a nested container) turns the feature off with a reason.
  const failed = probeUserNamespacesWith(() => ({ status: 1, stderr: 'unshare: mount /proc failed: Operation not permitted\n' }))
  assert.match(failed ?? '', /mount \/proc failed/)
  const support = generatedSkillsSupport('linux', () => true, () => failed)
  assert.equal(support.supported, false)
  assert.match(support.reason ?? '', /GENERATED_SKILLS_UNSUPPORTED.*--pid.*not permitted/)
})

test('G31 capability output says whether generated skills are enabled here and why not', () => {
  const entries = [{ id: 'learning.generated_code', group: 'learning', notes: 'x' }, { id: 'other', group: 'g', notes: 'y' }]
  annotateGeneratedSkillsCapability(entries, { supported: true })
  assert.equal((entries[0] as Record<string, unknown>).availability, 'enabled on this machine')
  assert.equal((entries[1] as Record<string, unknown>).availability, undefined)
  annotateGeneratedSkillsCapability(entries, generatedSkillsSupport('win32'))
  const line = String((entries[0] as Record<string, unknown>).availability)
  assert.match(line, /^disabled on this machine: GENERATED_SKILLS_UNSUPPORTED: .*win32/)
  assert.ok(!line.includes('\n'), 'one line')
})

test('G31 generated skill tool description does not promise filesystem isolation', () => {
  const descriptions = new Map<string, string>()
  const ctx = { registerTool: (name: string, def: { description: string }) => { descriptions.set(name, def.description) } } as unknown as McpContext
  registerLearningTools(ctx)
  const text = descriptions.get('learning_create_generated_skill') ?? ''
  assert.ok(text.length > 0)
  assert.doesNotMatch(text, /no general filesystem access/)
  assert.match(text, /not a security boundary/)
  assert.match(text, /namespace/)
  assert.match(text, /Windows/)
})
