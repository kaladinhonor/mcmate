// Görev 29 (Z08, Z09, Z10): damaged game index, interrupted install swap, reload after a new install, total answer budget.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { GameData, gameIndexProblem, gameVersionDir, installGameData, installedGameVersions, readGameManifest, recoverGameInstalls, repairGameIndex } from './knowledge/game-data.js'
import { KnowledgeLibrary } from './knowledge/library.js'
import { runKnowledgeCli } from './knowledge/cli.js'
import { writeDoc } from './knowledge/vault.js'
import { userAgentFor } from './knowledge/wiki-client.js'
import { FakeWiki, ZOMBIE_HTML, tmpDir, writeFakeGameTree } from './knowledge-fixtures.js'

const V = '26.3'
const UA = userAgentFor('0.0.1')
/** A pid far above any real one, so never a live process. */
const DEAD_PID = 2147483645

function install (root: string, label = 'a', extra?: (staged: string) => void): void {
  const staged = writeFakeGameTree(path.join(root, 'game', `.staging-${label}`))
  extra?.(staged)
  installGameData(root, V, staged, { source: 'mcmeta', sourceDetail: label })
}
const breakIndex = (root: string): void => fs.writeFileSync(path.join(gameVersionDir(root, V), 'index.sqlite'), 'this is not a database, only text that is long enough to fill a header page. '.repeat(20))
const lib = (dir: string, wiki?: FakeWiki): KnowledgeLibrary => new KnowledgeLibrary({ dir, userAgent: UA, ...(wiki ? { fetch: wiki.fetch } : {}), online: Boolean(wiki) })
const store = (dir: string, title: string, body: string): void => { writeDoc(dir, { title, kind: 'wiki', source: `https://example.invalid/w/${title.replace(/ /g, '_')}`, revision: 5, fetched: '2026-02-03T00:00:00.000Z', license: 'CC BY-NC-SA 3.0', minecraft_version: V }, body) }
const rm = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true })

// ------------------------------------------------------------------------- Z08/1 damaged index

test('Z08: GameData on a damaged index.sqlite throws GAME_INDEX_BROKEN; gameIndexProblem names it', () => {
  const root = tmpDir('g29-broken')
  try {
    install(root)
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
    breakIndex(root)
    assert.throws(() => new GameData(gameVersionDir(root, V)), /GAME_INDEX_BROKEN/)
    assert.match(String(gameIndexProblem(gameVersionDir(root, V))), /GAME_INDEX_BROKEN/)
    fs.rmSync(path.join(gameVersionDir(root, V), 'index.sqlite'))
    assert.match(String(gameIndexProblem(gameVersionDir(root, V))), /GAME_INDEX_BROKEN/)
  } finally { rm(root) }
})

test('Z08: lookup with a damaged game index rebuilds it from the local JSON and answers with a note', async () => {
  const root = tmpDir('g29-rebuild')
  const l = lib(root)
  try {
    install(root)
    breakIndex(root)
    const r = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    assert.deepEqual(r.game.map((g) => g.id), ['test_zombie'])
    assert.ok(r.notes.some((n) => /damaged/.test(n) && /rebuilt/.test(n)), r.notes.join(' | '))
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
    // The note is said once; the next lookup is a normal one.
    const again = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    assert.ok(!again.notes.some((n) => /damaged/.test(n)))
  } finally { l.close(); rm(root) }
})

test('Z08: damaged index that cannot be rebuilt: the wiki still answers (stored and fetched) with a warning', async () => {
  const root = tmpDir('g29-norebuild')
  const wiki = new FakeWiki({ pages: { 'Test Zombie': { html: ZOMBIE_HTML, revision: 11 } } })
  const l = lib(root, wiki)
  try {
    install(root)
    breakIndex(root)
    fs.writeFileSync(path.join(gameVersionDir(root, V), 'data', 'minecraft', 'recipe', 'test_wand.json'), '{ not json')
    const r = await l.lookup({ query: 'test zombie', version: V })
    assert.deepEqual(r.game, [])
    assert.ok(r.sections.some((s) => s.page === 'Test Zombie'), 'the wiki page is fetched and returned')
    assert.ok(r.notes.some((n) => /damaged/.test(n) && /wiki/.test(n)), r.notes.join(' | '))
    assert.match(r.library.gameData, /damaged/)
    // `mcmate knowledge update` (another process) repairs it: the running library uses it without a restart.
    fs.writeFileSync(path.join(gameVersionDir(root, V), 'data', 'minecraft', 'recipe', 'test_wand.json'), '{}')
    repairGameIndex(gameVersionDir(root, V))
    const fixed = await l.lookup({ query: 'test zombie', version: V, online: false })
    assert.deepEqual(fixed.game.map((g) => g.id), ['test_zombie'])
  } finally { l.close(); rm(root) }
})

test('Z08: cli status sees a damaged index (exit 1); update without --force rebuilds it without downloading', async () => {
  const root = tmpDir('g29-cli')
  try {
    install(root)
    breakIndex(root)
    const out: string[] = []
    const err: string[] = []
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { MCMATE_KNOWLEDGE_OFFLINE: '1' } }
    assert.equal(await runKnowledgeCli(['status', '--dir', root], io), 1)
    assert.match([...out, ...err].join('\n'), /26\.3.*(damaged|GAME_INDEX_BROKEN)/)
    out.length = 0
    assert.equal(await runKnowledgeCli(['status', '--json', '--dir', root], io), 1)
    const s = JSON.parse(out.at(-1)!) as { game: Array<{ version: string, index: string }> }
    assert.match(s.game[0]!.index, /GAME_INDEX_BROKEN/)
    out.length = 0
    assert.equal(await runKnowledgeCli(['update', '--version', V, '--skip-wiki', '--dir', root], io), 0, err.join('\n'))
    assert.match(out.join('\n'), /rebuilt/)
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
    out.length = 0
    assert.equal(await runKnowledgeCli(['status', '--json', '--dir', root], io), 0)
    assert.equal((JSON.parse(out.at(-1)!) as { game: Array<{ index: string }> }).game[0]!.index, 'ok')
  } finally { rm(root) }
})

test('Z08: a manifest that is not JSON does not crash status or lookup', async () => {
  const root = tmpDir('g29-badmanifest')
  const l = lib(root)
  try {
    install(root)
    fs.writeFileSync(path.join(gameVersionDir(root, V), 'manifest.json'), '{ broken')
    const st = l.status()
    assert.match(st.game[0]!.index, /manifest/i)
    const r = await l.lookup({ query: 'test zombie', version: V, online: false })
    assert.deepEqual(r.game, [])
    assert.ok(r.notes.some((n) => /damaged/.test(n)), r.notes.join(' | '))
  } finally { l.close(); rm(root) }
})

// ------------------------------------------------------------------------- Z08/2 interrupted swap

test('Z08: a failing second rename puts the old install back (no lone .old-<pid> folder)', (t) => {
  const root = tmpDir('g29-swap')
  try {
    install(root, 'first')
    const staged = writeFakeGameTree(path.join(root, 'game', '.staging-second'))
    const real = fs.renameSync
    const target = gameVersionDir(root, V)
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === staged && String(to) === target) throw Object.assign(new Error('EIO: injected i/o error'), { code: 'EIO' })
      return real(from, to)
    })
    assert.throws(() => installGameData(root, V, staged, { source: 'jar', sourceDetail: 'second' }), /EIO/)
    mock.restoreAll()
    assert.equal(readGameManifest(target)?.sourceDetail, 'first')
    assert.deepEqual(fs.readdirSync(path.join(root, 'game')).filter((n) => !n.startsWith('.')), ['26.3'])
    const g = new GameData(target)
    g.close()
  } finally { mock.restoreAll(); rm(root) }
})

test('Z08: temporary folders are never installed versions; a sound .old copy without its version is put back', () => {
  const root = tmpDir('g29-recover')
  try {
    install(root)
    const game = path.join(root, 'game')
    for (const n of ['26.3.tmp', '26.3.new', '26.3.part', '26.3.tmp-12', '26.3.new-7', '26.3.bak']) fs.cpSync(path.join(game, V), path.join(game, n), { recursive: true })
    fs.renameSync(path.join(game, V), path.join(game, `${V}.old-${DEAD_PID}`))
    assert.deepEqual(installedGameVersions(root), [])
    const actions = recoverGameInstalls(root)
    assert.ok(actions.some((a) => /restored 26\.3/.test(a)), actions.join(' | '))
    assert.deepEqual(installedGameVersions(root), ['26.3'])
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
  } finally { rm(root) }
})

test('Z08: the library recovers an interrupted swap when it opens; a stale .old beside a good install is removed', async () => {
  const root = tmpDir('g29-recover-lib')
  try {
    install(root)
    const game = path.join(root, 'game')
    fs.renameSync(path.join(game, V), path.join(game, `${V}.old-${DEAD_PID}`))
    const l = lib(root)
    try {
      const r = await l.lookup({ query: 'test zombie', version: V, online: false })
      assert.deepEqual(r.game.map((g) => g.id), ['test_zombie'])
    } finally { l.close() }
    fs.cpSync(path.join(game, V), path.join(game, `${V}.old-${DEAD_PID}`), { recursive: true })
    recoverGameInstalls(root)
    assert.deepEqual(fs.readdirSync(game), ['26.3'])
  } finally { rm(root) }
})

test('Z08: an .old copy of a live installer process is left alone', () => {
  const root = tmpDir('g29-live')
  try {
    install(root)
    const game = path.join(root, 'game')
    fs.renameSync(path.join(game, V), path.join(game, `${V}.old-${process.ppid}`))
    assert.deepEqual(recoverGameInstalls(root), [])
    assert.deepEqual(fs.readdirSync(game), [`${V}.old-${process.ppid}`])
  } finally { rm(root) }
})

// ------------------------------------------------------------------------- Z09 reload

test('Z09: a running library sees game data installed (and reinstalled) after it started', async () => {
  const root = tmpDir('g29-reload')
  const l = lib(root)
  try {
    const before = await l.lookup({ query: 'test zombie', version: V, online: false })
    assert.match(before.library.gameData, /not installed/)
    install(root, 'first')
    const after = await l.lookup({ query: 'test zombie', version: V, online: false })
    assert.deepEqual(after.game.map((g) => g.id), ['test_zombie'])
    assert.match(after.library.gameData, /mcmeta/)
    // A second install (new manifest) with an extra recipe is seen too.
    install(root, 'second', (staged) => fs.writeFileSync(path.join(staged, 'data', 'minecraft', 'recipe', 'flesh.json'), JSON.stringify({ type: 'minecraft:smelting', ingredient: 'minecraft:test_gem', result: { id: 'minecraft:rotten_flesh' } })))
    const third = await l.lookup({ query: 'rotten flesh', version: V, online: false })
    assert.ok(third.game.some((g) => g.facts.some((f) => /recipe: rotten_flesh <- test_gem \(furnace/.test(f))), JSON.stringify(third.game))
  } finally { l.close(); rm(root) }
})

// ------------------------------------------------------------------------- Z10 total budget

test('Z10: maxChars bounds the whole answer text (game facts + all sections)', async () => {
  const root = tmpDir('g29-budget')
  const l = lib(root)
  try {
    install(root)
    const para = (w: string): string => Array.from({ length: 40 }, (_, i) => `The test zombie ${w} line ${i} drops rotten flesh.`).join('\n')
    store(root, 'Test Zombie', `# Test Zombie\n\n${para('intro')}\n\n## Behavior\n\n${para('behavior')}\n\n## Drops\n\n${para('drops')}\n`)
    store(root, 'Zombie Drops', `# Zombie Drops\n\n${para('other')}\n`)
    for (const maxChars of [500, 1200, 3000]) {
      const r = await l.lookup({ query: 'test zombie drops rotten flesh', version: V, online: false, maxChars })
      const used = r.game.reduce((n, g) => n + g.facts.join('\n').length, 0) + r.sections.reduce((n, s) => n + s.text.length, 0)
      assert.ok(r.sections.length >= 1, `maxChars ${maxChars}: at least one section`)
      assert.ok(r.game.length >= 1, `maxChars ${maxChars}: game facts kept`)
      assert.ok(used <= maxChars, `maxChars ${maxChars}: used ${used}`)
      for (const s of r.sections) if (s.more) assert.ok(s.more.offset > 0)
    }
  } finally { l.close(); rm(root) }
})
