// Görev 27 (B4): colab/mcmate.ipynb — the one-cell Colab entry point. Checks the file as published: valid nbformat 4
// JSON without outputs or personal metadata, small, read the same with CRLF line ends (a Windows checkout), the repo
// paths it names exist, the `mcmate colab run` flags it passes are the ones the CLI accepts, the leak gate finds
// nothing, and secret values only go into os.environ (never printed). No Python kernel and no network are used; the
// Python syntax check runs only when a Python 3 interpreter is on PATH.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { ROOT } from './layout.mjs'

const NB = path.join(ROOT, 'colab', 'mcmate.ipynb')
const REL = 'colab/mcmate.ipynb'
/** `mcmate colab run` flags of the design contract (Görev 27 TASARIM §4). */
const RUN_FLAGS = ['--state-dir', '--save-min', '--max-hours', '--answers', '--keep', '--no-restore', '--force-restore', '--no-build', '--real', '--stdin-guard']

const raw = () => fs.readFileSync(NB, 'utf8')
/** CRLF-safe: a checkout with core.autocrlf turns the file into CRLF; the content must read the same. */
const parse = (text) => JSON.parse(text.replace(/\r\n/g, '\n'))
const joined = (cell) => (Array.isArray(cell.source) ? cell.source.join('') : String(cell.source)).replace(/\r\n/g, '\n')
const nb = () => parse(raw())
const codeCell = () => nb().cells.find((c) => c.cell_type === 'code')
const code = () => joined(codeCell())

test('the notebook is nbformat 4 JSON with one markdown and one code cell, no outputs and no personal metadata', () => {
  const n = nb()
  assert.equal(n.nbformat, 4)
  assert.deepEqual(n.cells.map((c) => c.cell_type), ['markdown', 'code'])
  for (const c of n.cells.filter((x) => x.cell_type === 'code')) {
    assert.deepEqual(c.outputs, [])
    assert.equal(c.execution_count, null)
  }
  const meta = JSON.stringify([n.metadata, ...n.cells.map((c) => c.metadata ?? {})])
  for (const k of ['executionInfo', 'authorship_tag', 'userId', 'displayName', 'photoUrl', 'user', 'outputId', 'colab_type', 'accelerator', 'gpuClass'])
    assert.doesNotMatch(meta, new RegExp(`"${k}"`), `metadata holds no ${k}`)
  assert.deepEqual(n.metadata.colab?.provenance ?? [], [])
})

test('size, line ends and CRLF robustness', () => {
  const buf = fs.readFileSync(NB)
  assert.ok(buf.length < 256 * 1024, `under 256 KB (the leak gate reads it as text): ${buf.length}`)
  assert.ok(!buf.includes(0), 'no NUL byte')
  const lf = raw()
  const crlf = lf.replace(/\r?\n/g, '\r\n')
  assert.deepEqual(parse(crlf), parse(lf), 'a CRLF checkout parses to the same notebook')
  assert.equal(joined(parse(crlf).cells[1]), code())
  assert.ok(!code().includes('\r'), 'cell source has no carriage returns')
})

test('the code cell is valid Python (when a Python 3 interpreter is available)', (t) => {
  const tries = process.platform === 'win32' ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]]
  const script = 'import ast,sys; ast.parse(sys.stdin.read())'
  for (const [cmd, pre] of tries) {
    const v = spawnSync(cmd, [...pre, '-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)'], { encoding: 'utf8' })
    if (v.status !== 0) continue
    const r = spawnSync(cmd, [...pre, '-c', script], { input: code(), encoding: 'utf8' })
    assert.equal(r.status, 0, `Python syntax error:\n${r.stderr}`)
    return
  }
  t.skip('no Python 3 interpreter on PATH')
})

test('repository paths named in the notebook exist in this tree', () => {
  const text = nb().cells.map(joined).join('\n')
  const refs = new Set(text.match(/\b(?:tools|colab|docs|packages|locales|config|scripts)\/[\w./-]*\w\.(?:mjs|cjs|js|json|md|ipynb|sh|py)\b/g) ?? [])
  assert.ok(refs.has('tools/cli.mjs'), 'the notebook starts tools/cli.mjs')
  for (const r of refs) assert.ok(fs.existsSync(path.join(ROOT, ...r.split('/'))), `${r} named in the notebook exists`)
})

test('`colab run` is called with the contract flags (and the CLI table, when it has the command)', async () => {
  const src = code()
  const m = src.match(/cmd = \[\s*([\s\S]*?)\n\s*\]/)
  assert.ok(m, 'the command list is found')
  assert.match(m[1], /"tools\/cli\.mjs", "colab", "run"/)
  // The flags of the command list plus the ones appended to it later (cmd.append / cmd += ...).
  const added = [...src.matchAll(/^\s*cmd(?:\.append\(|\s*\+=\s*\[)(.*)$/gm)].map((x) => x[1]).join(' ')
  const used = new Set([...`${m[1]} ${added}`.matchAll(/"(--[a-z][a-z-]*)"/g)].map((x) => x[1]))
  for (const f of ['--state-dir', '--save-min', '--max-hours', '--answers', '--stdin-guard', '--real']) assert.ok(used.has(f), `passes ${f}`)
  for (const f of used) assert.ok(RUN_FLAGS.includes(f), `${f} is a \`colab run\` flag of the design contract`)
  const { COMMANDS } = await import(pathToFileURL(path.join(ROOT, 'tools', 'cli-args.mjs')).href)
  if (COMMANDS.colab) {
    assert.ok(COMMANDS.colab.subs.includes('run'))
    for (const f of used) assert.ok(f in COMMANDS.colab.flags, `${f} is accepted by tools/cli-args.mjs`)
    for (const f of RUN_FLAGS) assert.ok(f in COMMANDS.colab.flags, `the CLI keeps the contract flag ${f}`)
    for (const f of ['--save-min', '--max-hours', '--state-dir', '--answers']) assert.notEqual(COMMANDS.colab.flags[f], null, `${f} takes a value`)
    for (const f of ['--stdin-guard', '--real']) assert.equal(COMMANDS.colab.flags[f], null, `${f} is a switch`)
  }
})

test('process handling: own session, stdin pipe, live output, SIGTERM to the mcmate process on interrupt, Drive flushed at the end', () => {
  const src = code()
  assert.match(src, /subprocess\.Popen\([\s\S]*?stdin=subprocess\.PIPE[\s\S]*?start_new_session=True/)
  assert.match(src, /stdout=subprocess\.PIPE/)
  // SIGTERM goes to the mcmate process only (it forwards to the supervisor); the group gets SIGKILL only after the wait.
  assert.match(src, /except KeyboardInterrupt:[\s\S]*?p\.send_signal\(signal\.SIGTERM\)/)
  assert.doesNotMatch(src, /os\.killpg\(p\.pid, signal\.SIGTERM\)/)
  // The wait after the interrupt catches a second interrupt instead of ending.
  assert.match(src, /while p\.poll\(\) is None and time\.monotonic\(\) < deadline:[\s\S]*?except KeyboardInterrupt:/)
  assert.match(src, /finally:[\s\S]*drive\.flush_and_unmount\(\)/)
  assert.doesNotMatch(src, /^\s*!/m, 'no `!command` shell escapes (they kill the child 0.5 s after a second interrupt)')
  // Node: pinned version, checksum from nodejs.org SHASUMS256.txt.
  assert.match(src, /^NODE_VERSION = "24\.\d+\.\d+"$/m)
  assert.match(src, /SHASUMS256\.txt/)
  assert.match(src, /hashlib\.sha256\(\)/)
  // An existing checkout is kept (no pull, no second clone); a failed Drive mount stops with a message.
  assert.match(src, /keeping the existing checkout/)
  assert.doesNotMatch(src, /git", "pull"|git pull/)
  assert.match(src, /drive\.mount\([\s\S]*?except Exception as e:\s*\n\s*fail\(/)
})

test('secrets: userdata errors handled one by one, fallbacks named, values never in os.environ and never printed', () => {
  const src = code()
  // G27: outside a Colab page kernel userdata raises other errors (AttributeError from the CLI); named, then the fallbacks.
  assert.match(src, /except userdata\.TimeoutException:[\s\S]*?except Exception as e:\s*\n(?:\s*#.*\n)*\s*say\(f"Colab Secret \{name\} could not be read \(\{type\(e\)\.__name__\}\)/)
  for (const e of ['SecretNotFoundError', 'NotebookAccessError', 'TimeoutException']) assert.match(src, new RegExp(`except userdata\\.${e}:`), `handles ${e}`)
  assert.match(src, /userdata\.get\(name\)/)
  assert.match(src, /load_secret\("ANTHROPIC_API_KEY", required=True\)/)
  assert.match(src, /load_secret\("DISCORD_TOKEN", required=False\)/)
  assert.match(src, /plain text file on Google Drive/, 'the .env fallback warns about plain text on Drive')
  // G29 (Z04): the value is returned, never assigned into the kernel's os.environ (tools/test/g29-colab-notebook.test.mjs).
  assert.doesNotMatch(src, /os\.environ\[name\] = /)
  const fn = src.slice(src.indexOf('def load_secret'), src.indexOf('\ndef ', src.indexOf('def load_secret') + 1))
  for (const line of fn.split('\n').filter((l) => /\b(print|say|fail)\(/.test(l))) {
    assert.doesNotMatch(line, /\bfound\b|userdata\.get|environ\[/, `no secret value in a message: ${line.trim()}`)
  }
  for (const line of src.split('\n').filter((l) => /\bprint\(/.test(l))) assert.doesNotMatch(line, /environ|found|userdata/, `print shows no value: ${line.trim()}`)
  // The answers file holds no secret.
  const answers = src.slice(src.indexOf('def write_answers'), src.indexOf('\ndef ', src.indexOf('def write_answers') + 1))
  assert.doesNotMatch(answers, /environ|found|userdata|apiKey|"token"/)
  assert.match(answers, /"tokenEnv": "DISCORD_TOKEN"/, 'only the variable name of the Discord token')
})

test('leak gate: the notebook has no finding', async (t) => {
  // tools/leak-gate.mjs in the open-source tree; oss/overlay/tools/leak-gate.mjs in the private repository.
  const gateRoot = [ROOT, path.join(ROOT, 'oss', 'overlay')].find((d) => fs.existsSync(path.join(d, 'tools', 'leak-gate.mjs')) && fs.existsSync(path.join(d, '.leak-gate')))
  if (!gateRoot) return t.skip('the release gates are not part of this checkout')
  const leak = await import(pathToFileURL(path.join(gateRoot, 'tools', 'leak-gate.mjs')).href)
  const lists = leak.loadLists(gateRoot)
  const found = leak.scanText(REL, raw(), lists).map((f) => `${f.at} ${f.category} ${f.kind}`)
  assert.deepEqual(found, [])
  // CRLF reads the same.
  assert.deepEqual(leak.scanText(REL, raw().replace(/\r?\n/g, '\r\n'), lists).length, 0)
})

test('G27: MONTHLY_BUDGET_USD goes into the answers as budget.monthlyUsd, which setup turns into budgets.monthlyUsd', async () => {
  const src = code()
  assert.match(src, /^MONTHLY_BUDGET_USD = 0\s+#@param \{type:"number"\}$/m, 'form field, default 0 = no limit')
  assert.match(src, /if float\(MONTHLY_BUDGET_USD or 0\) > 0:\s*\n\s*answers\["budget"\] = \{"monthlyUsd": float\(MONTHLY_BUDGET_USD\)\}/)
  const { buildConfig } = await import('../mcmate/setup.mjs')
  assert.deepEqual(buildConfig({ providers: ['anthropic'], budget: { monthlyUsd: 7.5 } }).config.budgets, { monthlyUsd: 7.5 })
})
