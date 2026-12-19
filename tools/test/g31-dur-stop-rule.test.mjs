// Görev 31 M1/M7: one model-free "stop" rule in four places, one corpus.
// The rule lives in four packages that do not import each other: the voice bridge (ses/src/stop.js, the reference),
// the supervisor (supervisor/src/status.ts durIstegiMi), the MCP plugin mode (minecraft-agent-mcp/src/plugin-mode-events.ts
// isStopRequest) and the harness waker core (plugin/shared/waker-core.js isStop). Each keeps its own copy (twin);
// this test is the contract: the word lists are the same text and every copy decides the shared corpus
// (ses/test/stop-corpus.json) the same way. Before Görev 31 the plugin copy took "ağacı kes" as a lasting stop and
// missed "iptal" and "yeter".
// Works in both layouts: private repository (ses/, supervisor/, minecraft-agent-mcp/) and open-source tree (packages/).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, MCP_DIST, SUP_DIST, VOICE_SRC, importSup, importVoice } from './layout.mjs'

const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/')
const text = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const CORPUS = path.join(path.dirname(VOICE_SRC), 'test', 'stop-corpus.json')
const WAKER = path.join(ROOT, 'plugin', 'shared', 'waker-core.js')
const SOURCES = {
  voice: path.join(VOICE_SRC, 'stop.js'),
  supervisor: path.join(path.dirname(SUP_DIST), 'src', 'status.ts'),
  mcp: path.join(path.dirname(MCP_DIST), 'src', 'plugin-mode-events.ts'),
  waker: WAKER
}
// Wake names as the bridge passes them (bot name variants, secondary words) plus a game name.
const NAMES = ['botley', 'bötley', 'botleyim', 'bot ley', 'botlay', 'botle', 'bot', 'botum', 'Madenci42']
// Extra sentences beyond the corpus: wake names, English words, long and empty messages.
const EXTRA = ['Botley dur', 'botleyim dur', 'madenci42 iptal et', 'hey bot dur artık', 'vazgeç', 'durdur', 'stop it', 'please stop',
  'cancel', 'abort', 'halt', 'freeze', 'stop playing', 'keep playing', 'stopwatch time', 'stop sign', 'bırak şunu, gel', 'dur dur dur dur',
  'Bot stop!', 'x'.repeat(100) + ' stop', '', '!!!', 'şu ağacı kes', 'dursana be', 'iptal', 'yeter']

async function importMcp(rel) {
  const f = path.join(MCP_DIST, rel)
  if (fs.existsSync(f)) return import(pathToFileURL(f).href)
  if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${f} (run npm run build)`)
  return null
}

/** The four classifiers as (text, names) => boolean; a compiled one is null when it is not built. */
async function classifiers() {
  const voice = await importVoice('stop.js')
  const waker = await import(pathToFileURL(WAKER).href)
  const sup = await importSup('status.js')
  const mcp = await importMcp('plugin-mode.js')
  return {
    voice: (s, names) => voice.durIstegiMi(s, names, {}),
    waker: (s, names) => waker.isStop({ source: 'voice', role: 'friend', text: s }, names),
    supervisor: sup ? (s, names) => sup.durIstegiMi(s, names, {}) : null,
    mcp: mcp ? (s, names) => mcp.isStopRequest(s, names) : null
  }
}

test('G31 stop rule: the corpus file is there and the voice bridge (reference) passes it', async () => {
  assert.ok(fs.existsSync(CORPUS), `missing ${rel(CORPUS)}`)
  const corpus = JSON.parse(fs.readFileSync(CORPUS, 'utf8'))
  const { voice } = await classifiers()
  for (const s of corpus.dur) assert.equal(voice(s, NAMES), true, `stop: "${s}"`)
  for (const s of corpus.degil) assert.equal(voice(s, NAMES), false, `not a stop: "${s}"`)
})

test('G31 stop rule: every copy decides the corpus and the extra sentences like the voice bridge', async (t) => {
  const corpus = JSON.parse(fs.readFileSync(CORPUS, 'utf8'))
  const c = await classifiers()
  const report = {}
  for (const [name, decide] of Object.entries(c)) {
    if (!decide) { t.diagnostic(`${name}: build missing, skipped`); continue }
    const wrong = []
    for (const s of corpus.dur) if (decide(s, NAMES) !== true) wrong.push(`missed stop "${s}"`)
    for (const s of corpus.degil) if (decide(s, NAMES) !== false) wrong.push(`false stop "${s}"`)
    for (const s of EXTRA) for (const names of [NAMES, []]) if (decide(s, names) !== c.voice(s, names)) wrong.push(`differs on "${s}" (names ${names.length})`)
    if (wrong.length) report[name] = { missed: wrong.filter((w) => w.startsWith('missed')).length, falseStops: wrong.filter((w) => w.startsWith('false')).length, differs: wrong.filter((w) => w.startsWith('differs')).length, first: wrong.slice(0, 6) }
  }
  assert.deepEqual(report, {}, `copies that decide differently: ${JSON.stringify(report)}`)
})

// V-FIX-UYUM: before Görev 31 plugin mode and the waker took any short message holding "stop" as a stop. The shared
// rule keeps the short English forms of 0.1.0 ("stop now", "ok stop", a repeated "STOP STOP STOP STOP") without
// taking a longer sentence. Görev 33 (D03): an explicit action cancel ("stop following me", "stop mining", "kazmayı
// bırak") and a short wait ("dur bir dakika", "wait a minute") are stops too.
test('G31 stop rule: every copy keeps the short English stops of plugin mode with the bot name (Steve)', async (t) => {
  const c = await classifiers()
  const names = ['Steve']
  const stops = ['Steve, stop it now', 'steve stop', 'stop now steve', 'Steve, just stop', 'STOP STOP STOP STOP', 'Steve stop stop stop stop stop stop stop', 'Steve, stop following me', 'steve stop mining', 'Steve, wait a minute']
  const notStops = ['Steve', 'steve stop by later', 'okay steve now build a house', "steve don't stop"]
  const wrong = []
  for (const [name, decide] of Object.entries(c)) {
    if (!decide) { t.diagnostic(`${name}: build missing, skipped`); continue }
    for (const s of stops) if (decide(s, names) !== true) wrong.push(`${name} missed stop "${s}"`)
    for (const s of notStops) if (decide(s, names) !== false) wrong.push(`${name} false stop "${s}"`)
  }
  assert.deepEqual(wrong, [])
})

test('G31 stop rule: the four source copies carry the same word lists', () => {
  const lines = ['DUR_SOZ', 'DUR_DOLGU', 'DUR_DOLGU_EK', 'DUR_BOT', 'AD_EKI', 'BEKLE_SOZ', 'SURE_SOZ', 'TUT_SOZ', 'EYLEM_ISIM', 'EYLEM_BIRAK', 'GERUND', 'GERUND_DEGIL']
  const pick = (src, name) => new RegExp(`^(?:export )?const ${name}(?:: [^=]+)? = (.+?);?\\s*$`, 'm').exec(src)?.[1]
  const found = {}
  for (const [name, file] of Object.entries(SOURCES)) {
    assert.ok(fs.existsSync(file), `missing ${rel(file)}`)
    const src = text(file)
    found[name] = Object.fromEntries(lines.map((l) => [l, pick(src, l)]))
    for (const l of lines) assert.ok(found[name][l], `${rel(file)}: const ${l} not found`)
  }
  for (const name of Object.keys(SOURCES)) assert.deepEqual(found[name], found.voice, `${rel(SOURCES[name])} differs from ${rel(SOURCES.voice)}`)
  // No legacy word list or switch is left in any copy (Görev 31: MCMATE_STOP_LEGACY / MCMATE_STOP_WORDS_LEGACY removed).
  for (const file of Object.values(SOURCES)) assert.doesNotMatch(text(file), /process\.env\.MCMATE_STOP(_WORDS)?_LEGACY|env\??\.MCMATE_STOP(_WORDS)?_LEGACY/, rel(file))
})
