// Release fix 26 (second round, adversarial check K6 / B11a): in the container the session summary was written to
// /app/loglar/oturumlar: not created, not owned by the node user, outside the data volume. The write failed with
// EACCES and nobody saw it. The folder now follows the moved supervisor log in the open-source layout.
// Temp folders; the summary tool runs as a short child process on empty logs. No network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { ROOT } from './layout.mjs'

const require = createRequire(import.meta.url)
const paths = require('../paths.cjs')
const TOOL = fileURLToPath(new URL('../session-summary.cjs', import.meta.url))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-sessionlog-'))
/** The Dockerfile: oss/overlay/docker in the private checkout, docker/ in the open-source tree. */
const DOCKERFILE = [path.join(ROOT, 'oss', 'overlay', 'docker', 'Dockerfile'), path.join(ROOT, 'docker', 'Dockerfile')].find((f) => fs.existsSync(f))

test('oturumLog: the default is unchanged; a moved supervisor log takes the summaries with it in the open-source layout', () => {
  const kok = path.join(os.tmpdir(), 'install')
  assert.equal(paths.oturumLog({ kok, oss: false, env: {} }), path.join(kok, 'loglar', 'oturumlar'))
  assert.equal(paths.oturumLog({ kok, oss: true, env: {} }), path.join(kok, 'loglar', 'oturumlar'), 'no moved log: as before')
  const moved = path.join(kok, 'data', 'logs', 'supervisor')
  assert.equal(paths.oturumLog({ kok, oss: true, env: { MCMATE_SUPERVISOR_LOG: moved } }), path.join(kok, 'data', 'logs', 'sessions'))
  assert.equal(paths.oturumLog({ kok, oss: true, env: { MCMATE_SUPERVISOR_LOG: 'data/logs/supervisor' } }), path.join(kok, 'data', 'logs', 'sessions'), 'a relative value resolves against the root')
  assert.equal(paths.oturumLog({ kok, oss: false, env: { MCMATE_SUPERVISOR_LOG: moved } }), path.join(kok, 'loglar', 'oturumlar'), 'the private layout keeps its folder')
  // the explicit folder wins everywhere (and is the way back to the old place)
  const own = path.join(kok, 'loglar', 'oturumlar')
  assert.equal(paths.oturumLog({ kok, oss: true, env: { MCMATE_SUPERVISOR_LOG: moved, MCMATE_SESSION_SUMMARY_DIR: own } }), own)
  assert.equal(paths.oturumLog({ kok, oss: false, env: { MCMATE_SESSION_SUMMARY_DIR: 'elsewhere' } }), path.join(kok, 'elsewhere'))
})

/** Runs the summary tool on an empty open-source style root; returns the child result. */
function runTool(kok, env, extra = []) {
  return spawnSync(process.execPath, [TOOL, '--profil', 'yerel', '--bas', '2026-12-18T10:00:00.000Z', '--bit', '2026-12-18T10:05:00.000Z', '--yaz', ...extra], {
    encoding: 'utf8', timeout: 60_000, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MCAI_KOK: kok, MCMATE_LOG_DIR: path.join(kok, 'data', 'logs', 'mcp'), ...env },
  })
}
function ossRoot() {
  const kok = tmp()
  for (const d of ['packages/mcp', 'packages/bot', 'packages/supervisor', 'packages/voice']) fs.mkdirSync(path.join(kok, ...d.split('/')), { recursive: true })
  return kok
}

test('the summary tool writes beside the moved supervisor log (the container case), not into <root>/loglar', () => {
  const kok = ossRoot()
  const supLog = path.join(kok, 'data', 'logs', 'supervisor')
  fs.mkdirSync(supLog, { recursive: true })
  const r = runTool(kok, { MCMATE_SUPERVISOR_LOG: supLog }, ['--sup-log', supLog])
  assert.equal(r.status, 0, r.stderr)
  const dir = path.join(kok, 'data', 'logs', 'sessions')
  const files = fs.readdirSync(dir).sort()
  assert.equal(files.length, 2, files.join(', '))
  assert.ok(files[0].endsWith('-yerel.json') && files[1].endsWith('-yerel.md'))
  assert.equal(fs.existsSync(path.join(kok, 'loglar')), false, 'nothing in the folder the container cannot write to')
})

test('without a moved log the old folder is used; --out-dir and MCMATE_SESSION_SUMMARY_DIR name another one', () => {
  const kok = ossRoot()
  assert.equal(runTool(kok, {}).status, 0)
  assert.equal(fs.readdirSync(path.join(kok, 'loglar', 'oturumlar')).length, 2)
  const a = path.join(kok, 'a')
  assert.equal(runTool(kok, { MCMATE_SESSION_SUMMARY_DIR: a }).status, 0)
  assert.equal(fs.readdirSync(a).length, 2)
  const b = path.join(kok, 'b')
  assert.equal(runTool(kok, { MCMATE_SESSION_SUMMARY_DIR: a }, ['--out-dir', b]).status, 0)
  assert.equal(fs.readdirSync(b).length, 2)
})

test('a folder that cannot be written is reported (stderr + exit code 1), not passed over', () => {
  const kok = ossRoot()
  const blocker = path.join(kok, 'not-a-folder')
  fs.writeFileSync(blocker, 'x') // a file where the folder should be: mkdir fails on every platform
  const r = runTool(kok, { MCMATE_SESSION_SUMMARY_DIR: path.join(blocker, 'sessions') })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /yazilamadi \((ENOTDIR|EEXIST|ENOENT)\)/)
  assert.match(r.stderr, /MCMATE_SESSION_SUMMARY_DIR/)
})

test('Docker image: the summaries land on the data volume, and every folder the image creates is handed to the node user', (t) => {
  if (!DOCKERFILE) return t.skip('no Dockerfile in this tree')
  // A Windows checkout has CRLF line ends (text=auto); '.' does not match '\r', so the text is read as LF.
  const text = fs.readFileSync(DOCKERFILE, 'utf8').replace(/\r\n/g, '\n').replace(/\\\n/g, ' ')
  const env = Object.fromEntries([...text.matchAll(/\b([A-Z][A-Z0-9_]*)=(\S+)/g)].map((m) => [m[1], m[2]]))
  assert.equal(env.MCMATE_ROOT, '/app')
  // the rule of paths.cjs with the image's own variables (POSIX paths)
  const p = path.posix
  const sessions = p.join(p.dirname(env.MCMATE_SUPERVISOR_LOG), 'sessions')
  const volumes = JSON.parse(/VOLUME\s+(\[[^\]]*\])/.exec(text)[1])
  assert.ok(volumes.some((v) => sessions.startsWith(`${v}/`)), `${sessions} is inside a volume (${volumes.join(', ')})`)
  const mkdir = /mkdir -p\s+(.*?)\s+&&/.exec(text)[1].split(/\s+/).filter(Boolean)
  const chown = /chown -R node:node\s+(.*?)(?:\n|$)/.exec(text)[1].split(/\s+/).filter(Boolean)
  const owned = (dir) => chown.some((c) => dir === c || dir.startsWith(`${c}/`))
  for (const d of mkdir) assert.ok(owned(d), `${d} is created but not handed to the node user`)
  assert.ok(owned(sessions), 'the summaries folder is writable by the node user')
  // the fallback (a process that did not get the variables): the default folder exists and is writable too
  assert.ok(mkdir.includes('/app/loglar') && owned('/app/loglar'), 'default summary folder of the image')
})
