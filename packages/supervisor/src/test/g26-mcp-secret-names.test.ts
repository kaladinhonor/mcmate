// Release fix 26, class 3 (environment forwarding), remaining gap found by the independent check (K2 B4b):
// the `mcp` role passes project-prefixed names (MCMATE_*, MCAI_*, MINECRAFT_*, MCP_*). A provider key the settings keep
// under such a name, with no secret shape (apiKeyEnv: "MCMATE_G26ROUTER"), reached the stdio MCP server because the
// gateway did not hand the configured key names to childEnv. Synthetic names and values; the child is a local fake.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TEST_SETTINGS, TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { setInstallSettings } from '../config.js'
import { configuredSecretNames } from '../env.js'
import { McpGateway, stdioUpstreamEnv } from '../provider/harness/mcp-gateway.js'
import { parseSettings } from '../settings/schema.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENV_REPORT_MCP = path.resolve(HERE, '../../src/test/fixtures/g26-env-report-mcp.mjs')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-mcp-names-'))
after(() => {
  setInstallSettings(TEST_SETTINGS)
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

/** Key names without a secret shape, as a settings file may choose them. */
const PREFIXED = 'MCMATE_G26ROUTER'
const CHANNEL = 'MCAI_G26CHAT'
const PLAIN_FLAG = 'MCMATE_G26_FLAG'
const WITH_KEYS = parseSettings({
  ...TEST_SETTINGS_INPUT,
  providers: { ...TEST_SETTINGS_INPUT.providers, router: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: PREFIXED } },
  channels: { telegram: { enabled: false, tokenEnv: CHANNEL } },
})

test('unit: stdioUpstreamEnv drops the configured key names, keeps the role own keys, flags and the spec env', () => {
  const base = { PATH: '/synthetic/bin', [PREFIXED]: 'syn-1', [CHANNEL]: 'syn-2', [PLAIN_FLAG]: '1', MINECRAFT_HOST: '127.0.0.1', MCMATE_EVENT_KEY: 'syn-3' }
  const names = configuredSecretNames(WITH_KEYS)
  assert.ok(names.includes(PREFIXED) && names.includes(CHANNEL), names.join(','))
  const out = stdioUpstreamEnv({ MCMATE_CANCEL_KEY: 'syn-4' }, base, names)
  assert.equal(PREFIXED in out, false, 'a provider key under a project-prefixed name reached the MCP server')
  assert.equal(CHANNEL in out, false, 'a channel token under a project-prefixed name reached the MCP server')
  assert.equal(out[PLAIN_FLAG], '1')
  assert.equal(out.MINECRAFT_HOST, '127.0.0.1')
  assert.equal(out.MCMATE_EVENT_KEY, 'syn-3', 'the role own key is not affected by the list')
  assert.equal(out.MCMATE_CANCEL_KEY, 'syn-4', 'the spec env is applied last')
  // Control: without the list (the call before this fix) the value passes. This is the defect.
  assert.equal(stdioUpstreamEnv({}, base, [])[PREFIXED], 'syn-1')
  // Görev 31: the removed MCMATE_MCP_ENV_LEGACY=1 is not a way back.
  assert.equal(PREFIXED in stdioUpstreamEnv({}, { ...base, MCMATE_MCP_ENV_LEGACY: '1' }, names), false)
})

/** Runs the real McpGateway against the reporting fake and returns which of `names` the child saw. */
async function childReport(processEnv: Record<string, string>, names: string[]): Promise<Record<string, string>> {
  const out = path.join(TMP, `report-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(processEnv)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  const gw = new McpGateway({
    upstreams: { fake: { type: 'stdio', command: process.execPath, args: [ENV_REPORT_MCP, out, JSON.stringify(names)], env: {} } },
    guard: { before: async (_n, input) => ({ allow: true, input }) },
  })
  try {
    await gw.start()
    assert.deepEqual(gw.status(), [{ name: 'fake', status: 'connected' }])
    return JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, string>
  } finally {
    await gw.close()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('real stdio child: the gateway reads the key names from the settings in use (call site, not only the helper)', async () => {
  const probe = [PREFIXED, CHANNEL, PLAIN_FLAG]
  const env = { [PREFIXED]: 'syn-1', [CHANNEL]: 'syn-2', [PLAIN_FLAG]: '1' }
  setInstallSettings(WITH_KEYS)
  assert.deepEqual(await childReport(env, probe), { [PLAIN_FLAG]: 'set' })
  // The removed MCMATE_MCP_ENV_LEGACY=1: the same selection.
  assert.deepEqual(await childReport({ ...env, MCMATE_MCP_ENV_LEGACY: '1' }, probe), { [PLAIN_FLAG]: 'set' })
  // Control: settings that do not name these variables. They are ordinary project-prefixed settings then, and pass.
  setInstallSettings(TEST_SETTINGS)
  assert.deepEqual(await childReport(env, probe), { [PREFIXED]: 'set', [CHANNEL]: 'set', [PLAIN_FLAG]: 'set' })
})
