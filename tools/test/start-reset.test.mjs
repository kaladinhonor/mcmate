// C40-c: `mcmate start --reset-connection` works in the open-source layout too: it deletes the persisted connection
// stop (MCMATE_STATE_FILE or <AGENT_DB>.baglanti.json of the selected profile) before the start, instead of being ignored.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { main } from '../cli.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

test('start --reset-connection --dry-run reports, --reset-connection deletes the state file (open-source layout)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-reset-'))
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text) }
  w('packages/supervisor/dist/index.js', '')
  // Görev 38 EK: `start` without a settings file stops (non-interactive) or offers the setup; this test starts.
  w('config.json', '{}')
  w('packages/mcp/dist/mcp-server.js', '')
  w('packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent.sqlite' } } }))
  const state = path.join(root, 'packages', 'bot', 'data', 'agent.sqlite.baglanti.json')
  w('packages/bot/data/agent.sqlite.baglanti.json', JSON.stringify({ state: 'stopped_other_login', permanent: true }))
  const out = [], err = []
  const io = { env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null }
  const dry = await main(['--root', root, 'start', '--reset-connection', '--dry-run'], io)
  assert.equal(dry, 0, err.join('\n'))
  assert.ok(fs.existsSync(state), 'dry run keeps the file')
  assert.doesNotMatch(out.join('\n'), /--reset-connection.*(ignored|only)/i)
  assert.match(out.join('\n'), /baglanti\.json/)
  const spawned = []
  const fakeSpawn = (...a) => { spawned.push(a); const c = new EventEmitter(); process.nextTick(() => c.emit('exit', 0)); return c }
  const code = await main(['--root', root, 'start', '--reset-connection', '--force'], { ...io, spawn: fakeSpawn })
  assert.equal(code, 0, err.join('\n'))
  assert.ok(!fs.existsSync(state), 'state file deleted')
  assert.ok(!spawned[0][1].includes('--reset-connection'), 'not passed to the supervisor')
})
