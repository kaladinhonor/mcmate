#!/usr/bin/env node
// Knowledge library command line (Görev 28), started by `mcmate knowledge ...` and `mcmate setup`:
//   node dist/knowledge/cli.js update [--version V] [--game auto|jar|mcmeta|skip] [--skip-wiki] [--java PATH] [--force] [--json]
//   node dist/knowledge/cli.js status [--json]
//   node dist/knowledge/cli.js lookup <question> [--version V] [--page T] [--section S] [--offline] [--json]
// Exit codes: 0 ok, 1 something failed (named in the output), 2 usage error.
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { GAME_DIR, gameIndexProblem, readGameManifest, repairGameIndex } from './game-data.js'
import { fetchGameData, type DownloadProgress } from './game-source.js'
import { KnowledgeLibrary } from './library.js'
import { knowledgeDir, mcmateVersion, safeVersion } from './paths.js'
import { userAgentFor } from './wiki-client.js'
import { CORE_WIKI_PACK_VERSION, CORE_WIKI_PAGES } from './wiki-pages.js'

export interface CliIo { out: (s: string) => void, err: (s: string) => void, env: NodeJS.ProcessEnv }

function flags (argv: string[]): { pos: string[], f: Record<string, string | true> } {
  const pos: string[] = []
  const f: Record<string, string | true> = {}
  const valued = new Set(['--version', '--game', '--java', '--page', '--section', '--dir', '--pages'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (valued.has(a)) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`USAGE: ${a} needs a value`)
      f[a] = v
      i++
    } else if (a.startsWith('--')) f[a] = true
    else pos.push(a)
  }
  return { pos, f }
}

/**
 * The installed manifest of a version when its game data is usable as it is or after rebuilding a damaged index from
 * the local JSON (report.game says which); undefined when it must be downloaded again (missing, bad manifest, rebuild failed);
 * 'busy' when the index is locked or not permitted (Görev 29): then it is neither rebuilt nor downloaded again.
 */
function readInstalled (vdir: string, version: string, report: Record<string, unknown>, io: CliIo): ReturnType<typeof readGameManifest> | 'busy' {
  let m: ReturnType<typeof readGameManifest>
  try { m = readGameManifest(vdir) } catch (error) {
    io.err(`[game] ${version}: manifest.json unreadable (${(error as Error).message}); downloading again`)
    return undefined
  }
  if (!m) return undefined
  const problem = gameIndexProblem(vdir)
  if (problem?.startsWith('GAME_INDEX_BUSY')) {
    report.game = { version, error: problem }
    io.err(`[game] ${version}: ${problem}. Close the other mcmate process (or fix the folder permissions) and run the update again.`)
    return 'busy'
  }
  if (!problem) {
    report.game = { version, source: m.source, files: m.files, generatedAt: m.generatedAt, unchanged: true }
    return m
  }
  try {
    repairGameIndex(vdir)
    report.game = { version, source: m.source, files: m.files, generatedAt: m.generatedAt, unchanged: true, repaired: problem }
    io.out(`[game] ${version}: the index was damaged (${problem}); rebuilt from the local JSON files`)
    return m
  } catch (error) {
    // Locked while it was swapped in (a reader, antivirus): the JSON is fine, so it is not downloaded again (Görev 29 F2).
    if ((error as { code?: unknown }).code === 'GAME_INDEX_BUSY') {
      report.game = { version, error: (error as Error).message }
      io.err(`[game] ${version}: ${(error as Error).message}. Close the other mcmate process and run the update again.`)
      return 'busy'
    }
    io.err(`[game] ${version}: the index is damaged and rebuilding it failed (${(error as Error).message}); downloading again`)
    return undefined
  }
}

export async function runKnowledgeCli (argv: string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof flags>
  try { parsed = flags(argv) } catch (error) { io.err((error as Error).message); return 2 }
  const { pos, f } = parsed
  const cmd = pos[0]
  const dir = typeof f['--dir'] === 'string' ? f['--dir'] : knowledgeDir(io.env)
  const ua = userAgentFor(mcmateVersion())
  const json = f['--json'] === true
  const version = typeof f['--version'] === 'string' ? f['--version'] : (io.env.MINECRAFT_VERSION?.trim() || '')
  const lib = new KnowledgeLibrary({ dir, userAgent: ua, online: io.env.MCMATE_KNOWLEDGE_OFFLINE !== '1' })
  try {
    if (cmd === 'status') {
      const s = lib.status()
      const damaged = s.game.filter((g) => g.index !== 'ok')
      if (json) io.out(JSON.stringify(s))
      else {
        io.out(`library: ${s.dir}`)
        for (const g of s.game) io.out(`game data ${g.version}: ${g.source}, ${g.files} files, ${(g.bytes / 1048576).toFixed(1)} MB, ${g.generatedAt}`)
        if (!s.game.length) io.out('game data: none')
        io.out(`wiki: ${s.wiki.pages} pages, ${s.wiki.notes} web notes, ${s.wiki.sections} sections, ${s.wiki.links} links; pack updated ${s.wiki.packUpdatedAt ?? 'never'}`)
      }
      for (const g of damaged) {
        io.err(g.index.startsWith('GAME_INDEX_BUSY') ? `game data ${g.version} is in use or locked by another program (${g.index}); retry when it is done`
          : `game data ${g.version} is damaged (${g.index}); run: mcmate knowledge update`)
      }
      return damaged.length ? 1 : 0
    }
    if (cmd === 'update') {
      const game = typeof f['--game'] === 'string' ? f['--game'] : 'auto'
      if (!['auto', 'jar', 'mcmeta', 'skip'].includes(game)) { io.err('USAGE: --game auto|jar|mcmeta|skip'); return 2 }
      let failed = false
      let installed: ReturnType<typeof readGameManifest> | 'busy' | undefined
      const report: Record<string, unknown> = { dir }
      if (game !== 'skip') {
        if (!version) {
          failed = true
          report.game = { error: 'GAME_VERSION_UNKNOWN: no Minecraft version known (no --version, no server version in the settings); game data not updated' }
          io.err(String((report.game as { error: string }).error))
        } else if (f['--force'] !== true && (installed = readInstalled(path.join(dir, GAME_DIR, safeVersion(version)), version, report, io)) === 'busy') {
          failed = true
        } else if (installed && installed !== 'busy') {
          // A release's game data never changes: an installed version is kept (a damaged index is rebuilt from its
          // JSON by readInstalled); --force generates it again.
          io.out(`[game] ${version}: already installed (${installed.source}, ${installed.generatedAt}); --force generates it again`)
        } else {
          try {
            const r = await fetchGameData({
              root: dir, version, source: game as 'auto' | 'jar' | 'mcmeta', userAgent: ua, log: (s) => io.out(`[game] ${s}`),
              // Görev 39: MCMATE_PROGRESS=1 (set by `mcmate setup`): one '@progress {json}' line per update for a progress bar.
              ...(io.env.MCMATE_PROGRESS === '1' ? { progress: (p: DownloadProgress) => io.out(`@progress ${JSON.stringify(p)}`) } : {}),
              ...(typeof f['--java'] === 'string' ? { java: f['--java'] } : io.env.MCMATE_JAVA ? { java: io.env.MCMATE_JAVA } : {})
            })
            report.game = { version, source: r.used, seconds: r.seconds, downloadedBytes: r.downloadedBytes, files: r.manifest.files, bytes: r.manifest.bytes, counts: r.manifest.counts, notes: r.notes }
            io.out(`[game] ${version}: ${r.used}, ${r.manifest.files} files in ${r.seconds.toFixed(1)} s`)
          } catch (error) {
            failed = true
            report.game = { error: (error as Error).message }
            io.err(`[game] ${(error as Error).message}`)
          }
        }
      }
      if (f['--skip-wiki'] !== true) {
        try {
          const r = await lib.updateWikiPack(CORE_WIKI_PAGES, {
            version: version || null, force: f['--force'] === true, packVersion: CORE_WIKI_PACK_VERSION, log: (s) => io.out(`[wiki] ${s}`),
            ...(io.env.MCMATE_PROGRESS === '1' ? { progress: (done: number, total: number) => io.out(`@progress ${JSON.stringify({ label: 'wiki', done, total, unit: 'count', final: done >= total })}`) } : {})
          })
          report.wiki = r
          io.out(`[wiki] ${r.fetched} fetched, ${r.unchanged} unchanged, ${r.failed.length} failed; ${r.requests} requests, ${(r.bytes / 1048576).toFixed(1)} MB, ${r.seconds.toFixed(1)} s`)
          if (r.failed.length) {
            failed = true
            for (const x of r.failed.slice(0, 5)) io.err(`[wiki] ${x.title}: ${x.error}`)
          }
        } catch (error) {
          failed = true
          report.wiki = { error: (error as Error).message }
          io.err(`[wiki] ${(error as Error).message}`)
        }
      }
      if (json) io.out(JSON.stringify(report))
      return failed ? 1 : 0
    }
    if (cmd === 'lookup') {
      const q = pos.slice(1).join(' ')
      const r = await lib.lookup({
        query: q || undefined,
        version: version || '26.3',
        ...(typeof f['--page'] === 'string' ? { page: f['--page'] } : {}),
        ...(typeof f['--section'] === 'string' ? { section: f['--section'] } : {}),
        online: f['--offline'] !== true
      })
      io.out(json ? JSON.stringify(r) : JSON.stringify(r, null, 2))
      return 0
    }
    io.err('USAGE: knowledge update|status|lookup')
    return 2
  } finally {
    lib.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runKnowledgeCli(process.argv.slice(2), { out: (s) => console.log(s), err: (s) => console.error(s), env: process.env })
    .then((code) => { process.exitCode = code }, (error) => { console.error(error instanceof Error ? error.stack ?? error.message : error); process.exitCode = 1 })
}
