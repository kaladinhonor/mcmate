// A47-2 / C38: 0.1.0 is installed from a clone, so `mcmate plugin build` defaults to this checkout (local launcher),
// never to `npx -y mcmate` (an npm package that is not published).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function readAll(dir) {
  let text = ''
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    text += e.isDirectory() ? readAll(p) : fs.readFileSync(p, 'utf8')
  }
  return text
}

test('plugin build without --launcher writes local (checkout) commands, not npx', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-plug-'))
  const lines = []
  const code = await main(['--root', ROOT, 'plugin', 'build', '--harness', 'claude', '--out', out], { env: { MCMATE_LANG: 'en' }, out: (s) => lines.push(s), err: (s) => lines.push(s), interactive: false, delegates: null })
  assert.equal(code, 0, lines.join('\n'))
  const text = readAll(out)
  assert.doesNotMatch(text, /npx -y mcmate|"command": "npx"/)
  assert.ok(text.includes('cli.mjs'))
})
