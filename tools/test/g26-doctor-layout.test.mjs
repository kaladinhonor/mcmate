// Task 26 (class 2): tools that only knew the private checkout layout resolve the open-source layout too
// (packages/mcp, packages/bot, packages/supervisor, packages/voice). Everything runs in temp folders: copies of the
// two scripts, fake trees, a fake login flow. No network, no real account, no fixed developer path.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { deleteOldLogs, listLogFiles, logDirs, mcpLogDirs, pickLogFile } from '../mcmate/logs.mjs'
import { resolveMsPaths, runMicrosoftLogin } from '../mcmate/ms-login.mjs'
import { ROOT } from './layout.mjs'

const require = createRequire(import.meta.url)
const paths = require('../paths.cjs')
const mk = (name = 'mcmate-g26-layout-') => fs.mkdtempSync(path.join(os.tmpdir(), name))
const dirs = (root, ...list) => { for (const d of list) fs.mkdirSync(path.join(root, ...d.split('/')), { recursive: true }) }

test('paths.cjs layout(): private names when they exist, packages/... in the open-source tree', () => {
  const priv = mk()
  dirs(priv, 'bot', 'minecraft-agent-mcp', 'supervisor', 'ses')
  const p = paths.layout(priv)
  assert.deepEqual([p.OSS, p.BOT, p.MCP, p.SUP, p.SES], [false, path.join(priv, 'bot'), path.join(priv, 'minecraft-agent-mcp'), path.join(priv, 'supervisor'), path.join(priv, 'ses')])
  assert.equal(p.SUP_LOG, path.join(priv, 'supervisor', 'loglar'))
  assert.equal(p.MCP_LOG, path.join(priv, 'loglar', 'mcp'))
  assert.equal(p.PAKET_KOK, priv)
  assert.equal(p.OYUN_ADI, path.join(priv, 'gizli', 'oyun-adi.txt'))

  const oss = mk()
  dirs(oss, 'packages/bot', 'packages/mcp', 'packages/supervisor', 'packages/voice', 'data')
  const o = paths.layout(oss)
  assert.deepEqual([o.OSS, o.BOT, o.MCP, o.SUP, o.SES], [true, path.join(oss, 'packages', 'bot'), path.join(oss, 'packages', 'mcp'), path.join(oss, 'packages', 'supervisor'), path.join(oss, 'packages', 'voice')])
  assert.equal(o.MCP_NM, path.join(oss, 'packages', 'mcp', 'node_modules'))
  assert.equal(o.SUP_LOG, path.join(oss, 'packages', 'supervisor', 'loglar'))
  assert.equal(o.MCP_LOG, path.join(oss, 'packages', 'loglar', 'mcp'), 'the MCP default: <mcp package>/../loglar/mcp')
  assert.equal(o.PAKET_KOK, path.join(oss, 'packages'), 'profile-relative paths (AGENT_DB) resolve against packages/')
  assert.equal(o.OYUN_ADI, path.join(oss, 'data', 'minecraft-name.txt'))

  // An empty folder (fake roots in older tests) keeps the private names.
  const empty = mk()
  assert.equal(paths.layout(empty).BOT, path.join(empty, 'bot'))
  assert.equal(paths.layout(empty).OSS, false)
  // The module's own constants describe the checkout this test runs in.
  assert.equal(paths.BOT, paths.layout(paths.KOK).BOT)
  assert.ok(fs.existsSync(paths.MCP), `MCP package folder resolves in this checkout: ${paths.MCP}`)
})

test('`mcmate login` writes the in-game name where the tools read it in the open-source layout', async () => {
  const root = mk()
  dirs(root, 'packages/mcp', 'packages/bot')
  const p = resolveMsPaths({ root, config: {}, env: {} })
  assert.equal(p.nameFile, path.join(root, 'data', 'minecraft-name.txt'))
  class Authflow { async getMinecraftJavaToken() { return { profile: { name: 'McmateBot' } } } }
  const code = await runMicrosoftLogin({ t: (k) => k, out: () => {}, err: () => {}, root, config: {}, env: {}, auth: { Authflow, Titles: { MinecraftJava: 'java', MinecraftNintendoSwitch: 'switch' } } })
  assert.equal(code, 0)
  assert.equal(fs.readFileSync(p.nameFile, 'utf8'), 'McmateBot')
  assert.equal(paths.layout(root).OYUN_ADI, p.nameFile, 'paths.cjs reads the file the login wrote')
})

test('session-summary: an open-source tree without the measurement tool gives a summary, not an error', () => {
  const root = mk()
  dirs(root, 'tools', 'packages/bot', 'packages/mcp', 'packages/supervisor/loglar', 'packages/loglar/mcp')
  for (const f of ['session-summary.cjs', 'paths.cjs']) fs.copyFileSync(path.join(ROOT, 'tools', f), path.join(root, 'tools', f))
  fs.writeFileSync(path.join(root, 'packages', 'bot', 'mcp-profiles.json'), JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  fs.mkdirSync(path.join(root, 'packages', 'bot', 'data'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'bot', 'data', 'agent-local.sqlite.baglanti.json'), JSON.stringify({ state: 'connected' }))
  // Relative times: the MCP log reader skips files last written before the range starts.
  const now = Date.now()
  const at = new Date(now - 60_000).toISOString()
  const day = at.slice(0, 10)
  fs.writeFileSync(path.join(root, 'packages', 'loglar', 'mcp', `mcp-${day}.jsonl`), `${JSON.stringify({ t: at, ev: 'login_attempt' })}\n${JSON.stringify({ t: at, ev: 'conn_lost', category: 'network', reason: 'x' })}\n`)
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'loglar', `supervisor-${day}.jsonl`), `${JSON.stringify({ ts: at, t: 'modelsiz_dur' })}\n`)
  const env = { ...process.env, MCAI_KOK: root }
  for (const k of ['MCMATE_ROOT', 'MCMATE_LOG_DIR', 'MCAI_LOG_DIR', 'MCMATE_SUPERVISOR_LOG', 'MCAI_SUP_LOG', 'BOT_ADI']) delete env[k]
  const run = (...args) => spawnSync(process.execPath, [path.join(root, 'tools', 'session-summary.cjs'), '--profil', 'yerel', '--bas', new Date(now - 1_800_000).toISOString(), '--bit', new Date(now + 60_000).toISOString(), ...args], { encoding: 'utf8', env, timeout: 60_000 })
  const j = run('--json')
  assert.equal(j.status, 0, j.stderr)
  assert.equal(j.stderr, '')
  const z = JSON.parse(j.stdout)
  assert.equal(z.olcum, null, 'measurement section left out')
  assert.equal(z.mcp.girisDenemesi, 1, 'MCP log read from packages/loglar/mcp')
  assert.equal(z.supervizor.modelsizDur, 1, 'supervisor log read from packages/supervisor/loglar')
  assert.equal(z.baglantiDurumu.durum, 'connected', 'connection state resolved against packages/')
  const text = run()
  assert.equal(text.status, 0, text.stderr)
  assert.doesNotMatch(text.stdout, /Ölçüm aracı hatası|olcum calismadi|undefined/)
  assert.ok(text.stdout.includes(path.join(root, 'packages', 'loglar', 'mcp')), 'the hint names the resolved MCP log folder')
  assert.doesNotMatch(text.stdout, /MCP logu: loglar\/mcp\//)
})

test('mcmate logs --delete also cleans the MCP server log; the default tail does not pick it', () => {
  const root = mk()
  dirs(root, '.runtime/logs', 'packages/supervisor/loglar', 'packages/loglar/mcp')
  const old = Date.now() - 40 * 86_400_000
  const put = (rel, mtime) => { const f = path.join(root, ...rel.split('/')); fs.writeFileSync(f, 'x\n'); if (mtime) fs.utimesSync(f, mtime / 1000, mtime / 1000); return f }
  const mcpOld = put('packages/loglar/mcp/mcp-2026-11-01.jsonl', old)
  const mcpNew = put('packages/loglar/mcp/mcp-2026-12-18.jsonl')
  const supOld = put('packages/supervisor/loglar/supervisor-2026-11-01.jsonl', old)
  const supNew = put('packages/supervisor/loglar/supervisor-2026-12-17.jsonl', Date.now() - 3_600_000)
  assert.deepEqual(mcpLogDirs(root), [path.join(root, 'packages', 'loglar', 'mcp')])
  assert.ok(!logDirs(root).includes(path.join(root, 'packages', 'loglar', 'mcp')))
  assert.equal(pickLogFile(root).file, supNew, 'the newest supervisor file, not the always-newer MCP log')
  assert.equal(pickLogFile(root, 'mcp').file, mcpNew, '--file mcp finds it')
  assert.equal(listLogFiles(root, { mcp: true }).length, 4)
  // Return path first (older scope), then the default.
  assert.deepEqual(deleteOldLogs(root, { days: 14, dryRun: true, env: { MCMATE_LOGS_DELETE_MCP: '0' } }), [supOld])
  assert.deepEqual(deleteOldLogs(root, { days: 14 }).sort(), [mcpOld, supOld].sort())
  assert.equal(fs.existsSync(mcpOld), false)
  assert.equal(fs.existsSync(mcpNew), true)
  // MCMATE_LOG_DIR is honoured only when the caller passes its environment.
  const moved = mk()
  const movedOld = path.join(moved, 'mcp-2026-10-01.jsonl')
  fs.writeFileSync(movedOld, 'x\n')
  fs.utimesSync(movedOld, old / 1000, old / 1000)
  assert.deepEqual(deleteOldLogs(root, { days: 14, dryRun: true }), [])
  assert.deepEqual(deleteOldLogs(root, { days: 14, dryRun: true, env: { MCMATE_LOG_DIR: moved } }), [movedOld])
  assert.deepEqual(mcpLogDirs(root, { MCMATE_LOG_DIR: 'off' }), [path.join(root, 'packages', 'loglar', 'mcp')])
  // Görev 31: the older name MCAI_LOG_DIR still works for one release; the new name wins.
  assert.deepEqual(deleteOldLogs(root, { days: 14, dryRun: true, env: { MCAI_LOG_DIR: moved } }), [movedOld])
  assert.deepEqual(deleteOldLogs(root, { days: 14, dryRun: true, env: { MCMATE_LOG_DIR: 'off', MCAI_LOG_DIR: moved } }), [])
})
