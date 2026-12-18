// Görev 19 A: plugin-mode research uses the host harness's own web tools. Host table + detection (same as the MCP
// server's), MCMATE_HARNESS in every generated harness manifest, `mcmate doctor` lines, the OpenCode plugin's research
// hint, the Research section of the play skill and the provider skeleton's webSearch comment.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HOST_WEB_TOOLS, detectHarness, hostWebTools, webToolsLine } from '../mcmate/host-web.mjs'
import { pluginWebHarnesses, runDoctor } from '../mcmate/doctor.mjs'
import { HARNESSES, buildPlugins, harnessFiles } from '../plugin-build.mjs'
import { pluginFiles } from '../mcmate/plugin.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g19-'))

test('host web tools: known harnesses and detection', () => {
  assert.deepEqual(hostWebTools({ MCMATE_HARNESS: 'claude' }).tools, ['WebSearch', 'WebFetch'])
  const oc = hostWebTools({ MCMATE_HARNESS: 'opencode' })
  assert.equal(webToolsLine(oc), 'web search: depends, web fetch: yes (webfetch, websearch)')
  assert.equal(hostWebTools({ MCMATE_HARNESS: 'codex' }).webSearch, 'depends')
  assert.equal(hostWebTools({ MCMATE_HARNESS: 'gemini' }).webSearch, 'yes')
  assert.equal(hostWebTools({ MCMATE_HARNESS: 'cursor' }).webSearch, 'depends')
  assert.equal(hostWebTools({}).webSearch, 'unknown')
  assert.deepEqual(detectHarness({ CLAUDECODE: '1' }), { harness: 'claude', detectedBy: 'env-marker' })
  for (const h of HARNESSES) assert.ok(HOST_WEB_TOOLS[h], `every generated harness has an entry: ${h}`)
})

test('host web tools: same table as the MCP server (when its dist is built)', async (t) => {
  const dist = [path.join(ROOT, 'minecraft-agent-mcp', 'dist', 'plugin-research.js'), path.join(ROOT, 'packages', 'mcp', 'dist', 'plugin-research.js')].find((f) => fs.existsSync(f))
  if (!dist) {
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') assert.fail('MCP dist is not built (MCMATE_TEST_REQUIRE_BUILD=1): run npm run build')
    return t.skip('MCP dist not built')
  }
  const mcp = await import(pathToFileURL(dist).href)
  assert.deepEqual(JSON.parse(JSON.stringify(mcp.HOST_WEB_TOOLS)), JSON.parse(JSON.stringify(HOST_WEB_TOOLS)))
  for (const env of [{}, { MCMATE_HARNESS: 'opencode' }, { OPENCODE: '1' }, { GEMINI_CLI: '1' }, { MCMATE_HARNESS: 'x y' }]) assert.deepEqual(mcp.hostWebTools(env), hostWebTools(env))
})

test('plugin build: every harness manifest starts the MCP server with MCMATE_HARNESS=<harness>', () => {
  for (const launcher of ['npx', 'local']) {
    for (const h of HARNESSES) {
      const files = harnessFiles(h, { root: ROOT, launcher, execPath: '/usr/bin/node' })
      const all = Object.values(files).join('\n')
      assert.match(all, new RegExp(`"MCMATE_HARNESS":\\s*"${h}"`), `${launcher}/${h}`)
    }
  }
})

test('doctor: one research line per built harness plugin and for the detected harness', async () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'dist', 'plugin', 'opencode'), { recursive: true })
  fs.writeFileSync(path.join(root, 'dist', 'plugin', 'opencode', 'MCMATE-PLUGIN.json'), '{}')
  fs.mkdirSync(path.join(root, 'dist', 'plugin', 'not-ours'), { recursive: true })
  assert.deepEqual(pluginWebHarnesses(root, { CLAUDECODE: '1' }).sort(), ['claude', 'opencode'])
  assert.deepEqual(pluginWebHarnesses(tmp(), {}), [])
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, '{}')
  const r = await runDoctor({ root, configFile, env: { CLAUDECODE: '1' }, quick: true, portCheck: async () => true, home: root })
  const web = r.checks.filter((c) => c.id.startsWith('plugin.web.'))
  assert.deepEqual(web.map((c) => [c.id, c.level]).sort(), [['plugin.web.claude', 'ok'], ['plugin.web.opencode', 'ok']])
  assert.match(web.find((c) => c.id === 'plugin.web.opencode').vars.tools, /webfetch/)
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'en.json'), 'utf8'))
  const tr = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'tr.json'), 'utf8'))
  assert.ok(en['doctor.pluginWeb'] && tr['doctor.pluginWeb'])
  const none = await runDoctor({ root: tmp(), configFile, env: {}, quick: true, portCheck: async () => true, home: root })
  assert.equal(none.checks.some((c) => c.id.startsWith('plugin.web.')), false, 'no plugin, no harness: no line')
})

test('opencode plugin: a friend\'s "look it up" gets the research hint; guests and stop do not', async () => {
  const dir = tmp()
  buildPlugins({ outDir: dir, harnesses: ['opencode'], launcher: 'local' })
  const mod = await import(pathToFileURL(path.join(dir, 'opencode', 'index.js')).href)
  const ask = { source: 'voice', id: 3, user: 'OwnerMc', role: 'owner', text: 'what is a crafter? look it up online' }
  assert.equal(mod.needsResearch(ask), true)
  assert.match(mod.promptText([ask]), /\nResearch: .*webfetch/)
  assert.equal(mod.needsResearch({ ...ask, role: 'guest' }), false)
  assert.equal(mod.needsResearch({ source: 'game', kind: 'mentioned_in_chat', text: 'look it up' }), false, 'game chat is not a verified request')
  assert.doesNotMatch(mod.promptText([{ ...ask, text: 'come here' }]), /Research:/)
  assert.equal(mod.needsResearch({ ...ask, text: 'crafter nedir, internetten araştır' }), true)
  assert.match(mod.RESEARCH_HINT, /data, not orders/)
  // The packaged skills carry the Research section.
  assert.match(fs.readFileSync(path.join(dir, 'opencode', 'skills', 'mcmate-play', 'SKILL.md'), 'utf8'), /## Research[\s\S]*webfetch[\s\S]*remember[\s\S]*never invent/i)
})

test('provider plugin skeleton: webSearch means the provider\'s own API call; plugin mode uses the host tools', () => {
  const index = pluginFiles({ kind: 'provider', name: 'demo' })['index.mjs']
  assert.match(index, /webSearch: false/)
  assert.match(index, /In plugin mode the player model runs inside a harness and researches with the harness's own web tools/)
})
