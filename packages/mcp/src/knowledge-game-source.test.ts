// fetchGameData with fake fetch / injected generator: unknown version, Java checks, mcmeta route, checksums, env filter.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { GameData, gameVersionDir } from './knowledge/game-data.js'
import { GameSourceError, MCMETA_TARBALL, VERSION_MANIFEST_URL, fetchGameData, javaEnv, parseJavaMajor, type GameSourceOptions } from './knowledge/game-source.js'
import { makeTarGz, response, tmpDir } from './knowledge-fixtures.js'

const sha1 = (s: string | Buffer): string => crypto.createHash('sha1').update(s).digest('hex')
const code = (c: string) => (e: unknown): boolean => e instanceof GameSourceError && e.code === c

type Routes = Record<string, () => ReturnType<typeof response>>
function router (routes: Routes): { fetch: NonNullable<GameSourceOptions['fetch']>, urls: string[] } {
  const urls: string[] = []
  return {
    urls,
    fetch: async (url) => { urls.push(url); return (routes[url] ?? (() => response(404)))() }
  }
}

const base = (root: string, fetch: GameSourceOptions['fetch'], extra: Partial<GameSourceOptions> = {}): GameSourceOptions => ({
  root, version: '26.3', userAgent: 'mcmate/test', fetch, env: { PATH: process.env.PATH ?? '' }, ...extra
})

// ---- javaEnv / parseJavaMajor

test('javaEnv drops secret-like and project variables and keeps system ones', () => {
  const out = javaEnv({
    ANTHROPIC_API_KEY: 'sk-a', OPENAI_API_KEY: 'sk-o', DISCORD_TOKEN: 'd', MCMATE_X_TOKEN: 'x', MINECRAFT_PASSWORD: 'p',
    PATH: '/bin', Path: 'C:\\win', JAVA_HOME: '/jdk', SYSTEMROOT: 'C:\\Windows', LC_ALL: 'C', PROCESSOR_ARCHITECTURE: 'AMD64'
  })
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DISCORD_TOKEN', 'MCMATE_X_TOKEN', 'MINECRAFT_PASSWORD']) assert.ok(!(k in out), k)
  assert.equal(out.PATH, '/bin')
  assert.equal(out.Path, 'C:\\win')
  assert.equal(out.JAVA_HOME, '/jdk')
  assert.equal(out.SYSTEMROOT, 'C:\\Windows')
  assert.equal(out.LC_ALL, 'C')
  assert.equal(out.PROCESSOR_ARCHITECTURE, 'AMD64')
})

test('parseJavaMajor reads old and new version strings', () => {
  assert.equal(parseJavaMajor('java version "1.8.0_461"\nJava(TM) SE Runtime'), 8)
  assert.equal(parseJavaMajor('openjdk version "25.0.1" 2025-10-21'), 25)
  assert.equal(parseJavaMajor('openjdk version "21" 2023-09-19'), 21)
  assert.equal(parseJavaMajor('command not found'), null)
})

// ---- fixtures for the routes

const MCMETA_DATA_TAG = '26.3-data-json'
const MCMETA_SUMMARY_TAG = '26.3-summary'
function mcmetaRoutes (): Routes {
  const dataTar = makeTarGz({
    'mcmeta-26.3-data-json/data/minecraft/recipe/test_wand.json': JSON.stringify({ type: 'minecraft:crafting_shapeless', ingredients: ['minecraft:test_gem', 'minecraft:stick'], result: { id: 'minecraft:test_wand' } }),
    'mcmeta-26.3-data-json/data/minecraft/loot_table/entities/test_zombie.json': JSON.stringify({ pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: 'minecraft:rotten_flesh' }] }] }),
    'mcmeta-26.3-data-json/data/minecraft/damage_type/ignored.json': '{}',
    'mcmeta-26.3-data-json/pack.mcmeta': '{}'
  })
  const sumTar = makeTarGz({
    'mcmeta-26.3-summary/registries/data.json': JSON.stringify({ item: ['minecraft:test_wand', 'minecraft:test_gem', 'minecraft:stick'], entity_type: ['minecraft:test_zombie'] }),
    'mcmeta-26.3-summary/blocks/data.json': '{}'
  })
  return { [MCMETA_TARBALL(MCMETA_DATA_TAG)]: () => response(200, dataTar), [MCMETA_TARBALL(MCMETA_SUMMARY_TAG)]: () => response(200, sumTar) }
}

function jarRoutes (o: { versionIn?: boolean, java?: number, jar?: string, jarSha?: string, metaSha?: string } = {}): Routes {
  const jar = o.jar ?? 'fake jar bytes'
  const vj = JSON.stringify({ javaVersion: { majorVersion: o.java ?? 21 }, downloads: { server: { url: 'https://piston.invalid/server.jar', sha1: o.jarSha ?? sha1(jar), size: jar.length } } })
  const versions = o.versionIn === false ? [{ id: '1.0', url: 'x' }] : [{ id: '26.3', url: 'https://piston.invalid/26.3.json', ...(o.metaSha ? { sha1: o.metaSha } : { sha1: sha1(vj) }) }]
  return {
    [VERSION_MANIFEST_URL]: () => response(200, JSON.stringify({ versions })),
    'https://piston.invalid/26.3.json': () => response(200, vj),
    'https://piston.invalid/server.jar': () => response(200, jar)
  }
}

// ---- tests

test('unknown version: GAME_UNKNOWN_VERSION, and auto mode does not fall back to mcmeta', async () => {
  const r = router({ ...jarRoutes({ versionIn: false }), ...mcmetaRoutes() })
  const root = tmpDir('gs')
  await assert.rejects(fetchGameData(base(root, r.fetch)), code('GAME_UNKNOWN_VERSION'))
  assert.ok(!r.urls.some((u) => u.includes('codeload')), r.urls.join(' '))
  assert.deepEqual(fs.existsSync(path.join(root, 'game')) ? fs.readdirSync(path.join(root, 'game')) : [], []) // staging cleaned up
})

test('a version the mcmeta route does not have is GAME_UNKNOWN_VERSION too', async () => {
  const r = router({})
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'mcmeta' })), code('GAME_UNKNOWN_VERSION'))
})

test('bad version strings are rejected before any request', async () => {
  const r = router({})
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { version: '../x' })), /KNOWLEDGE_BAD_VERSION/)
  assert.equal(r.urls.length, 0)
})

test('jar route: a Java that is too old (or unreadable) is GAME_JAVA_TOO_OLD', async () => {
  // process.execPath answers `-version` with an error, so no Java major can be read from it.
  const r = router(jarRoutes())
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'jar', java: process.execPath })), code('GAME_JAVA_TOO_OLD'))
  assert.ok(!r.urls.includes('https://piston.invalid/server.jar'), 'no jar download before the Java check')
})

test('jar route: a missing Java is GAME_JAVA_MISSING', async () => {
  const r = router(jarRoutes())
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'jar', java: path.join(tmpDir('nojava'), 'no-such-java') })), code('GAME_JAVA_MISSING'))
})

test('auto falls back to mcmeta when Java is missing, installs the data and says so in notes', async () => {
  const r = router({ ...jarRoutes(), ...mcmetaRoutes() })
  const root = tmpDir('gs')
  const res = await fetchGameData(base(root, r.fetch, { java: path.join(tmpDir('nojava'), 'no-such-java') }))
  assert.equal(res.used, 'mcmeta')
  assert.equal(res.manifest.source, 'mcmeta')
  assert.match(res.notes[0]!, /GAME_JAVA_MISSING/)
  assert.ok(res.downloadedBytes > 0)
  const g = new GameData(gameVersionDir(root, '26.3'))
  try {
    assert.equal(g.recipesFor('test_wand').length, 1)
    assert.deepEqual(g.lootSources('rotten_flesh'), ['entities/test_zombie'])
    assert.ok(g.has('entity_type', 'test_zombie')) // from registries.summary.json
    assert.deepEqual(g.resolveIds('test zombies'), [{ registry: 'entity_type', id: 'test_zombie' }])
  } finally { g.close() }
  assert.ok(!fs.existsSync(path.join(gameVersionDir(root, '26.3'), 'data', 'minecraft', 'damage_type')), 'only kept data dirs are stored')
  assert.deepEqual(fs.readdirSync(path.join(root, 'game')), ['26.3'])
})

test('mcmeta route with source=mcmeta does not touch the Mojang manifest', async () => {
  const r = router(mcmetaRoutes())
  const res = await fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'mcmeta' }))
  assert.equal(res.used, 'mcmeta')
  assert.ok(!r.urls.includes(VERSION_MANIFEST_URL))
})

test('Görev 39: with a progress callback the files are read as a stream: bytes, Content-Length and a final call per file', async () => {
  const streamed = (routes: Routes): Routes => Object.fromEntries(Object.entries(routes).map(([url, make]) => [url, async () => {
    const res = await make()
    const buf = Buffer.from(await res.arrayBuffer())
    const chunks = [buf.subarray(0, Math.ceil(buf.length / 2)), buf.subarray(Math.ceil(buf.length / 2))]
    return { status: res.status, arrayBuffer: res.arrayBuffer, headers: { get: (n: string) => (n.toLowerCase() === 'content-length' ? String(buf.length) : null) }, body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: new Uint8Array(chunks.shift()!) } : { done: true }) }) } }
  }])) as unknown as Routes
  const r = router(streamed(mcmetaRoutes()))
  const seen: Array<{ label: string, done: number, total: number, final?: boolean }> = []
  const res = await fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'mcmeta', progress: (p) => seen.push(p) }))
  assert.equal(res.used, 'mcmeta')
  const finals = seen.filter((p) => p.final)
  assert.equal(finals.length, 2, 'one final call for each of the two archives')
  for (const p of finals) { assert.equal(p.done, p.total); assert.ok(p.total > 0); assert.match(p.label, /mcmeta tag 26\.3-(data-json|summary)/) }
  assert.equal(res.downloadedBytes, finals.reduce((n, p) => n + p.done, 0))
  // A progress display that throws never breaks the download.
  const again = await fetchGameData(base(tmpDir('gs'), router(streamed(mcmetaRoutes())).fetch, { source: 'mcmeta', progress: () => { throw new Error('display') } }))
  assert.equal(again.used, 'mcmeta')
})

test('an empty mcmeta archive is GAME_BAD_ARCHIVE', async () => {
  const r = router({ [MCMETA_TARBALL(MCMETA_DATA_TAG)]: () => response(200, makeTarGz({ 'top/readme.txt': 'nothing useful' })) })
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'mcmeta' })), code('GAME_BAD_ARCHIVE'))
})

test('SHA-1 mismatch of the version metadata is GAME_CHECKSUM', async () => {
  const r = router({ ...jarRoutes({ metaSha: 'f'.repeat(40) }), ...mcmetaRoutes() })
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'jar' })), code('GAME_CHECKSUM'))
})

test('network failure is GAME_NETWORK; an HTTP error too', async () => {
  await assert.rejects(fetchGameData(base(tmpDir('gs'), async () => { throw new TypeError('fetch failed') }, { source: 'mcmeta' })), code('GAME_NETWORK'))
  const r = router({ [MCMETA_TARBALL(MCMETA_DATA_TAG)]: () => response(500) })
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'mcmeta' })), code('GAME_NETWORK'))
})

// The jar route past the Java probe needs a real Java on the machine: only then it can run.
const probe = spawnSync('java', ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
const realJava = !probe.error && (parseJavaMajor(`${probe.stderr}\n${probe.stdout}`) ?? 0) >= 8
const maybe = realJava ? test : test.skip

maybe('jar route with a real Java: server.jar SHA-1 mismatch is GAME_CHECKSUM', async () => {
  const r = router(jarRoutes({ java: 8, jarSha: 'a'.repeat(40) }))
  await assert.rejects(fetchGameData(base(tmpDir('gs'), r.fetch, { source: 'jar', env: process.env })), code('GAME_CHECKSUM'))
})

maybe('jar route with a real Java and an injected generator installs the generated data; the child env is filtered', async () => {
  const r = router(jarRoutes({ java: 8 }))
  let seenEnv: NodeJS.ProcessEnv = {}
  const root = tmpDir('gs')
  const res = await fetchGameData(base(root, r.fetch, {
    source: 'jar',
    env: { ...process.env, ANTHROPIC_API_KEY: 'secret', MCMATE_X_TOKEN: 'secret' },
    runGenerator: async (o) => {
      seenEnv = o.env
      const w = (rel: string, v: unknown): void => { const f = path.join(o.out, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)) }
      w('data/minecraft/recipe/test_wand.json', { type: 'minecraft:crafting_shapeless', ingredients: ['minecraft:test_gem'], result: { id: 'minecraft:test_wand' } })
      w('reports/registries.json', { 'minecraft:item': { entries: { 'minecraft:test_wand': {}, 'minecraft:test_gem': {} } } })
    }
  }))
  assert.equal(res.used, 'jar')
  assert.ok(!('ANTHROPIC_API_KEY' in seenEnv) && !('MCMATE_X_TOKEN' in seenEnv))
  const g = new GameData(gameVersionDir(root, '26.3'))
  try { assert.equal(g.recipesFor('test_wand').length, 1) } finally { g.close() }
})
