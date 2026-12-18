// Gorev 20 A46(2): the generated-skill sandbox gets its (possibly large) input on stdin, not as one
// argv entry (Linux E2BIG above 128 KiB; argv is also visible in the process list).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { GeneratedSkillSandbox, generatedRunnerSource } from './generated-sandbox.js'

test('A46(2): sandbox input goes to stdin, argv stays small', async () => {
  const seen: Array<{ args: string[]; input: string }> = []
  const sandbox = new GeneratedSkillSandbox({}, () => ({ supported: true }), async (_file, args, options) => {
    seen.push({ args, input: options.input })
    return { stdout: '[]', stderr: '' }
  })
  const big = { observation: { blocks: 'b'.repeat(200 * 1024) }, params: { n: 1 } }
  assert.deepEqual(await sandbox.run('() => []', big), [])
  assert.equal(seen.length, 1)
  assert.ok(seen[0]!.args.every((a) => a.length < 1024), 'no argv entry carries the input')
  assert.deepEqual(JSON.parse(seen[0]!.input), big)
})

test('A46(2): the runner reads stdin under the Node permission model', () => {
  // real path: macOS os.tmpdir() is under /var, a symlink the permission model does not let Node resolve
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-runner-')))
  const file = path.join(dir, 'runner.mjs')
  fs.writeFileSync(file, generatedRunnerSource('(input) => [{ skillId: "social.chat", params: { message: String(input.params.n) } }]'))
  const r = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${file}`, file], { input: JSON.stringify({ params: { n: 7 } }), encoding: 'utf8', timeout: 10_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), [{ skillId: 'social.chat', params: { message: '7' } }])
})
