// CLI entry point (A10 / C03): `mcmate` must run as an npm bin on every OS.
// - first line is a node shebang (Linux/macOS run the bin file directly),
// - the file is executable in git (mode 100755; the OSS export keeps the bit),
// - the "run main() when executed" guard also works through a symlink / junction (npm links bins on POSIX).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const CLI = path.join(ROOT, 'tools', 'cli.mjs')

test('cli.mjs starts with a node shebang', () => {
  const first = fs.readFileSync(CLI, 'utf8').split(/\r?\n/)[0]
  assert.equal(first, '#!/usr/bin/env node')
})

test('cli.mjs is executable in git (100755)', (t) => {
  let line = ''
  try { line = execFileSync('git', ['ls-files', '-s', 'tools/cli.mjs'], { cwd: ROOT, encoding: 'utf8' }).trim() } catch {}
  if (!line) return t.skip('not a git checkout')
  assert.match(line, /^100755 /)
})

test('entry guard runs main() when started through a symlinked folder', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-entry-'))
  const link = path.join(dir, 'tools-link')
  try {
    // A directory junction needs no extra rights on Windows; POSIX gets a normal symlink.
    fs.symlinkSync(path.join(ROOT, 'tools'), link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (e) {
    return t.skip(`cannot create a link here: ${e.code}`)
  }
  try {
    const r = spawnSync(process.execPath, [path.join(link, 'cli.mjs'), '--help'], { encoding: 'utf8', env: { ...process.env, MCMATE_LANG: 'en' }, timeout: 30000 })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /mcmate/)
    assert.match(r.stdout, /setup/)
  } finally {
    // Remove the link itself first (never recurse through it into the real tools folder).
    try { fs.unlinkSync(link) } catch { try { fs.rmdirSync(link) } catch {} }
    if (!fs.existsSync(link)) fs.rmSync(dir, { recursive: true, force: true })
  }
})
