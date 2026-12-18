// Görev 29 (D1, Z04): the notebook must not leave a secret in the kernel's os.environ. load_secret returns the value;
// only the environment dictionary built for the bot process holds it. The cell code runs in a real Python 3 with fake
// values (no Drive, no Colab, no network); the part that starts the run is cut off and run_bot gets a fake Popen.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT } from './layout.mjs'

const NB = path.join(ROOT, 'colab', 'mcmate.ipynb')
const joined = (c) => (Array.isArray(c.source) ? c.source.join('') : String(c.source)).replace(/\r\n/g, '\n')
const code = () => joined(JSON.parse(fs.readFileSync(NB, 'utf8').replace(/\r\n/g, '\n')).cells.find((c) => c.cell_type === 'code'))

function python() {
  const tries = process.platform === 'win32' ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]]
  for (const [cmd, pre] of tries) {
    const v = spawnSync(cmd, [...pre, '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'], { encoding: 'utf8' })
    if (v.status === 0) return [cmd, pre]
  }
  return null
}

const HARNESS = String.raw`
import json, os, subprocess, sys
src = sys.stdin.read()
head = src.split("\ndef main():\n")[0]   # everything but the part that runs the whole flow
ns = {"__name__": "nbcell"}
exec(compile(head, "cell", "exec"), ns)
state = sys.argv[1]
ns["STATE_DIR"] = state
for k in ("FAKE_API", "FAKE_DISCORD"):
    os.environ.pop(k, None)
open(os.path.join(state, ".env"), "w").write("FAKE_API=fake-api-value-123\nFAKE_DISCORD=fake-discord-value-456\n")
out = {}
before = dict(os.environ)
got = [ns["load_secret"]("FAKE_API", required=True) for _ in range(2)]   # twice: the second run must not see the first
got_d = ns["load_secret"]("FAKE_DISCORD", required=False)
out["returned"] = [got[0], got[1], got_d]
out["environ_changed"] = dict(os.environ) != before
out["in_environ"] = [k for k in ("FAKE_API", "FAKE_DISCORD") if k in os.environ]
child = subprocess.run([sys.executable, "-c", "import os; print(sorted(k for k in ('FAKE_API','FAKE_DISCORD') if k in os.environ))"], capture_output=True, text=True)
out["child_sees"] = child.stdout.strip()
missing = ns["load_secret"]("FAKE_NOPE", required=False)
out["missing"] = missing
# run_bot: a fake Popen records the environment the bot process would get.
seen = {}
class P:
    returncode = 0
    stdout = iter(())
    pid = 1
    def __init__(self, cmd, **kw): seen["env"] = kw["env"]; seen["cmd"] = cmd
    def poll(self): return 0
    def wait(self): return 0
ns["subprocess"] = type("S", (), {"Popen": P, "PIPE": -1, "STDOUT": -2, "run": subprocess.run})
secrets = {"FAKE_API": got[0], "FAKE_DISCORD": got_d}
ns["run_bot"]("node", secrets)
out["bot_env"] = {k: seen["env"].get(k) for k in ("FAKE_API", "FAKE_DISCORD")}
out["environ_after_run_bot"] = [k for k in ("FAKE_API", "FAKE_DISCORD") if k in os.environ]
print(json.dumps(out))
`

test('Z04: the secret value is returned and goes only into the bot env; os.environ of the kernel stays clean', (t) => {
  const py = python()
  if (!py) return t.skip('no Python 3.9+ interpreter on PATH')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-nb-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const r = spawnSync(py[0], [...py[1], '-I', '-c', HARNESS, dir], { input: code(), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
  assert.equal(r.status, 0, `harness failed:\n${r.stderr}`)
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.deepEqual(out.returned, ['fake-api-value-123', 'fake-api-value-123', 'fake-discord-value-456'], 'load_secret returns the value (twice: same result)')
  assert.equal(out.environ_changed, false, 'os.environ is unchanged')
  assert.deepEqual(out.in_environ, [])
  assert.equal(out.child_sees, '[]', 'a child process (git, the next cell) does not see the secret')
  assert.ok(!out.missing, 'a missing optional secret returns a false value')
  assert.deepEqual(out.bot_env, { FAKE_API: 'fake-api-value-123', FAKE_DISCORD: 'fake-discord-value-456' }, 'the bot env holds both')
  assert.deepEqual(out.environ_after_run_bot, [], 'starting the bot does not touch os.environ either')
  assert.ok(!/fake-(api|discord)-value/.test(r.stdout.split('\n').slice(0, -2).join('\n')), 'no value in the printed lines')
})

test('Z04: the flow keeps the values in a dict, no os.environ assignment, and `finished` comes after the Drive flush line', () => {
  const src = code()
  assert.doesNotMatch(src, /os\.environ\[name\]\s*=(?!=)/, 'no secret assignment into os.environ')
  const main = src.slice(src.indexOf('\ndef main():\n'))
  assert.match(main, /anthropic = load_secret\("ANTHROPIC_API_KEY", required=True\)/)
  assert.match(main, /discord = load_secret\("DISCORD_TOKEN", required=False\)/)
  assert.match(main, /run_bot\(node, secrets\)/)
  assert.ok(main.indexOf('Google Drive flushed and unmounted') < main.indexOf('finished (exit code'), 'finished is written after the flush')
})

const HARNESS_GLOBALS = String.raw`
import json, sys
src = sys.stdin.read()
head = src.split("\ndef main():\n")[0]
tail = src[len(head):]
assert tail.rstrip().endswith("\nmain()"), "the cell ends by calling main()"
ns = {"__name__": "nbcell"}
exec(compile(head, "cell", "exec"), ns)
SECRETS = ("fake-api-value-123", "fake-discord-value-456")
ns["install_node"] = lambda: "node"
ns["get_source"] = lambda: None
ns["mount_drive"] = lambda: False
ns["write_answers"] = lambda d: None
ns["STATE_DIR"] = sys.argv[1]
ns["load_secret"] = lambda name, required: SECRETS[0] if name == "ANTHROPIC_API_KEY" else SECRETS[1]
seen = {}
def fake_run(node, secrets):
    seen["secrets"] = dict(secrets)
    return 0
ns["run_bot"] = fake_run
exec(compile(tail, "cell-main", "exec"), ns)   # runs the whole flow, like the cell does
def holds(v, depth=0):
    if isinstance(v, str): return any(x in v for x in SECRETS)
    if depth > 3: return False
    if isinstance(v, dict): return any(holds(k, depth + 1) or holds(x, depth + 1) for k, x in v.items())
    if isinstance(v, (list, tuple, set)): return any(holds(x, depth + 1) for x in v)
    return False
print(json.dumps({"ran": seen.get("secrets"), "leaking": sorted(k for k, v in ns.items() if holds(v) and k not in ("SECRETS",)), "names": sorted(k for k in ns if k in ("anthropic", "discord", "secrets"))}))
`

test('Z04: after the cell has run, no global (anthropic, discord, secrets or any other) holds a secret value', (t) => {
  const py = python()
  if (!py) return t.skip('no Python 3.9+ interpreter on PATH')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-nb-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const r = spawnSync(py[0], [...py[1], '-I', '-c', HARNESS_GLOBALS, dir], { input: code(), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
  assert.equal(r.status, 0, `harness failed:\n${r.stderr}`)
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.deepEqual(out.ran, { ANTHROPIC_API_KEY: 'fake-api-value-123', DISCORD_TOKEN: 'fake-discord-value-456' }, 'the flow handed both values to run_bot')
  assert.deepEqual(out.leaking, [], 'no global holds a value, so a later cell (print(secrets)) shows nothing')
  assert.deepEqual(out.names, [], 'the globals anthropic, discord and secrets do not exist after the cell')
})

test('Z04: the notebook text says the key values are not kept after the cell and counts the subscription logins and transcripts as plain files', () => {
  const md = joined(JSON.parse(fs.readFileSync(NB, 'utf8').replace(/\r\n/g, '\n')).cells[0])
  const privacy = md.slice(md.indexOf('**Privacy:**'))
  assert.match(privacy, /transcripts/)
  assert.match(privacy, /`secrets\/subscriptions\.json`/)
  assert.match(privacy, /contain tokens/)
  assert.match(privacy, /not kept in the notebook's Python variables after the cell ends/)
  assert.match(md, /if Google Drive is connected, wait for the\n`Google Drive flushed and unmounted` line/)
})

// V4 (last adversarial check): an exception inside run_bot (a second interrupt, a failing wait) used to leave the
// secret values in run_bot's frame of the saved traceback (IPython keeps sys.last_traceback).
const HARNESS_TRACEBACK = String.raw`
import json, sys
src = sys.stdin.read()
head = src.split("\ndef main():\n")[0]
tail = src[len(head):]
ns = {"__name__": "nbcell"}
exec(compile(head, "cell", "exec"), ns)
SECRETS = ("fake-api-value-123", "fake-discord-value-456")
ns["install_node"] = lambda: "node"
ns["get_source"] = lambda: None
ns["mount_drive"] = lambda: False
ns["write_answers"] = lambda d: None
ns["STATE_DIR"] = sys.argv[1]
ns["load_secret"] = lambda name, required: SECRETS[0] if name == "ANTHROPIC_API_KEY" else SECRETS[1]
def failing_run(node, secrets):
    env = dict(MCMATE_LANG="en", **secrets)
    raise KeyboardInterrupt("second interrupt")
ns["run_bot"] = failing_run
tb = None
try:
    exec(compile(tail, "cell-main", "exec"), ns)
except KeyboardInterrupt as e:
    tb = e.__traceback__
def holds(v, depth=0):
    if isinstance(v, str): return any(x in v for x in SECRETS)
    if depth > 3: return False
    if isinstance(v, dict): return any(holds(k, depth + 1) or holds(x, depth + 1) for k, x in v.items())
    if isinstance(v, (list, tuple, set)): return any(holds(x, depth + 1) for x in v)
    return False
frames = []
while tb is not None:
    f = tb.tb_frame
    # The harness's own frame (it holds SECRETS) is not part of the cell.
    if f.f_globals is not globals() and any(holds(v) for v in f.f_locals.values()): frames.append(f.f_code.co_name)
    tb = tb.tb_next
print(json.dumps({"raised": True, "leaking": frames}))
`

test('V4 Z04: an exception inside run_bot leaves no secret value in the frames of the saved traceback', (t) => {
  const py = python()
  if (!py) return t.skip('no Python 3.9+ interpreter on PATH')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-nb-tb-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const r = spawnSync(py[0], [...py[1], '-I', '-c', HARNESS_TRACEBACK, dir], { input: code(), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
  assert.equal(r.status, 0, `harness failed:\n${r.stderr}`)
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.deepEqual(out.leaking, [], 'no traceback frame keeps a secret value')
})
