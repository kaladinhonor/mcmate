// Görev 50 (Codex 17 B): `colab remote start` shows the --reset-connection hint only for permanent stops. The CLI keeps
// a twin of the MCP server's PERMANENT_STOP_STATES (minecraft-agent-mcp src/kick-policy.ts); this test keeps them equal.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PERMANENT_STOP_STATES, isPermanentStop } from '../mcmate/colab-remote.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('G50: permanent stops: transient ones get no reset hint', () => {
  for (const s of ['stopped_verification', 'stopped_banned', 'stopped_duplicate_login', 'stopped_whitelist']) assert.equal(isPermanentStop(s), true, s)
  for (const s of ['stopped_queue_timeout', 'stopped_reconnect_limit', 'stopped_throttled', 'stopped_patches_missing', 'connected', '', undefined, null]) assert.equal(isPermanentStop(s), false, String(s))
})

test('G50: same permanent-stop list as the MCP server (when its dist is built)', async (t) => {
  const dist = [path.join(ROOT, 'minecraft-agent-mcp', 'dist', 'kick-policy.js'), path.join(ROOT, 'packages', 'mcp', 'dist', 'kick-policy.js')].find((f) => fs.existsSync(f))
  if (!dist) {
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') assert.fail('MCP dist is not built (MCMATE_TEST_REQUIRE_BUILD=1): run npm run build')
    return t.skip('MCP dist not built')
  }
  const mcp = await import(pathToFileURL(dist).href)
  assert.deepEqual([...PERMANENT_STOP_STATES].sort(), [...mcp.PERMANENT_STOP_STATES].sort())
})
