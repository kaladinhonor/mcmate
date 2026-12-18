// The knowledge CLI as a child process (dist/knowledge/cli.js). Only paths that never touch the network are run.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpDir } from './knowledge-fixtures.js'

const CLI = fileURLToPath(new URL('./knowledge/cli.js', import.meta.url))

function cli (args: string[], extraEnv: Record<string, string> = {}): { code: number | null, out: string, err: string } {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MCMATE_KNOWLEDGE_OFFLINE: '1', ...extraEnv }
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 30_000, windowsHide: true })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test('cli status --json on an empty folder reports an empty library and exits 0', () => {
  const dir = tmpDir('cli')
  const r = cli(['status', '--json', '--dir', dir])
  assert.equal(r.code, 0, r.err)
  const s = JSON.parse(r.out.trim().split('\n').at(-1)!)
  assert.equal(s.dir, dir)
  assert.deepEqual(s.game, [])
  assert.equal(s.wiki.pages, 0)
  assert.equal(s.wiki.packUpdatedAt, null)
})

test('cli status (text) names the folder', () => {
  const dir = tmpDir('cli')
  const r = cli(['status', '--dir', dir])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /game data: none/)
  assert.match(r.out, /wiki: 0 pages/)
})

test('cli lookup --offline on an empty library: exit 0, notes say nothing is installed, no network', () => {
  const dir = tmpDir('cli')
  const r = cli(['lookup', 'x', '--offline', '--dir', dir])
  assert.equal(r.code, 0, r.err)
  const res = JSON.parse(r.out)
  assert.match(res.library.gameData, /not installed/)
  assert.deepEqual(res.sections, [])
  assert.ok(res.notes.some((n: string) => /No game data/.test(n)))
})

test('cli lookup with MCMATE_KNOWLEDGE_OFFLINE=1 stays local even without --offline', () => {
  const dir = tmpDir('cli')
  const r = cli(['lookup', 'zombie drops', '--dir', dir, '--json'])
  assert.equal(r.code, 0, r.err)
  assert.ok(JSON.parse(r.out).notes.length > 0)
})

test('cli update --skip-wiki without a version reports GAME_VERSION_UNKNOWN and exits 1 (no request made)', () => {
  const dir = tmpDir('cli')
  const r = cli(['update', '--skip-wiki', '--dir', dir, '--json'])
  assert.equal(r.code, 1)
  assert.match(r.err, /GAME_VERSION_UNKNOWN/)
  const report = JSON.parse(r.out.trim().split('\n').at(-1)!)
  assert.match(report.game.error, /GAME_VERSION_UNKNOWN/)
  assert.ok(!fs.existsSync(path.join(dir, 'game')) || fs.readdirSync(path.join(dir, 'game')).length === 0)
})

test('cli update --game skip --skip-wiki does nothing and exits 0', () => {
  const r = cli(['update', '--game', 'skip', '--skip-wiki', '--dir', tmpDir('cli')])
  assert.equal(r.code, 0, r.err)
})

test('cli update keeps an installed version of the game data unless --force (no download)', () => {
  const dir = tmpDir('cli')
  const v = path.join(dir, 'game', '9.9')
  fs.mkdirSync(v, { recursive: true })
  fs.writeFileSync(path.join(v, 'manifest.json'), JSON.stringify({ version: '9.9', source: 'mcmeta', generatedAt: '2026-01-01T00:00:00.000Z', files: 3, bytes: 10, counts: {} }))
  // A fetch would fail: the child gets an unusable proxy-free env and no network is needed on this path.
  const r = cli(['update', '--version', '9.9', '--skip-wiki', '--dir', dir, '--json'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /9\.9: already installed \(mcmeta, 2026-01-01T00:00:00\.000Z\); --force generates it again/)
  const report = JSON.parse(r.out.trim().split('\n').at(-1)!)
  assert.equal(report.game.unchanged, true)
  assert.equal(report.game.source, 'mcmeta')
})

test('cli usage errors exit 2', () => {
  assert.equal(cli(['--dir', tmpDir('cli')]).code, 2)
  assert.equal(cli(['bogus', '--dir', tmpDir('cli')]).code, 2)
  const bad = cli(['update', '--game', 'bogus', '--dir', tmpDir('cli')])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /USAGE/)
  const missing = cli(['status', '--dir'])
  assert.equal(missing.code, 2)
  assert.match(missing.err, /needs a value/)
})
