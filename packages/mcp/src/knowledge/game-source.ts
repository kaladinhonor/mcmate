// Getting the vanilla game data for one version onto the user's machine (Görev 28). Nothing is copied into the
// repository. Two ways, tried in this order with source 'auto':
//   jar:    Mojang's official version manifest (piston-meta) -> the version's server.jar (SHA-1 checked) -> the
//           built-in data generator: java -DbundlerMainClass=net.minecraft.data.Main -jar server.jar --reports --server
//   mcmeta: the same generator output as published by misode/mcmeta, tags <version>-data-json and <version>-summary
//           (used when Java is missing/too old or the generator fails).
// An unknown version is reported as such (GAME_UNKNOWN_VERSION), never guessed.
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GAME_DIR, installGameData, keptDataPath, type GameManifest } from './game-data.js'
import { safeVersion } from './paths.js'
import { forEachTarEntry, gunzipTar, stripFirstComponent } from './tar.js'

export const VERSION_MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
export const MCMETA_TARBALL = (tag: string): string => `https://codeload.github.com/misode/mcmeta/tar.gz/refs/tags/${encodeURIComponent(tag)}`

export class GameSourceError extends Error {
  constructor (readonly code: 'GAME_UNKNOWN_VERSION' | 'GAME_NETWORK' | 'GAME_JAVA_MISSING' | 'GAME_JAVA_TOO_OLD' | 'GAME_DATAGEN_FAILED' | 'GAME_CHECKSUM' | 'GAME_BAD_ARCHIVE', message: string) {
    super(`${code}: ${message}`)
  }
}

type Fetch = (url: string, init?: { headers?: Record<string, string>, signal?: AbortSignal }) => Promise<{ status: number, arrayBuffer(): Promise<ArrayBuffer>, body?: { getReader(): { read(): Promise<{ done: boolean, value?: Uint8Array }> } } | null, headers?: { get(name: string): string | null } }>

/** Görev 39: download progress of one file (bytes; total 0 when the server sends no length). */
export interface DownloadProgress { label: string, done: number, total: number, rate: number, final?: boolean }

export interface GameSourceOptions {
  root: string
  version: string
  source?: 'auto' | 'jar' | 'mcmeta'
  java?: string
  userAgent: string
  fetch?: Fetch
  log?: (line: string) => void
  /** Environment the Java child is started from (default process.env); javaEnv() keeps only system names. */
  env?: NodeJS.ProcessEnv
  /** Tests: replaces the data generator run. */
  runGenerator?: (o: { java: string, jar: string, cwd: string, out: string, env: NodeJS.ProcessEnv }) => Promise<void>
  timeoutMs?: number
  /** Görev 39: called while a file downloads (at most every 250 ms, and once at the end with final: true). */
  progress?: (p: DownloadProgress) => void
}

export interface GameSourceResult { manifest: GameManifest, used: 'jar' | 'mcmeta', notes: string[], seconds: number, downloadedBytes: number }

/**
 * Environment of the Java data generator: an allowlist of system names only (fail closed). Provider keys, tokens and
 * every project setting stay out, whatever the parent had.
 */
export function javaEnv (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allow = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'JAVA_HOME', 'LANG', 'TZ', 'NUMBER_OF_PROCESSORS', 'OS', 'USER', 'USERNAME', 'LOGNAME'])
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    const up = k.toUpperCase()
    if (v !== undefined && (allow.has(up) || up.startsWith('LC_') || up.startsWith('PROCESSOR_'))) out[k] = v
  }
  return out
}

/** Major Java version from `java -version` output ("25.0.1", "1.8.0_431" -> 8); null when unreadable. */
export function parseJavaMajor (text: string): number | null {
  const m = /version "(\d+)(?:\.(\d+))?[^"]*"/.exec(text)
  if (!m) return null
  const a = Number(m[1])
  return a === 1 && m[2] ? Number(m[2]) : a
}

const sha1 = (b: Buffer): string => crypto.createHash('sha1').update(b).digest('hex')

/** Reads a response body chunk by chunk and reports bytes, total (Content-Length, 0 when unknown) and speed. */
async function readWithProgress (res: Awaited<ReturnType<Fetch>>, label: string, progress: (p: DownloadProgress) => void): Promise<Buffer> {
  const total = Number(res.headers?.get('content-length') ?? 0) || 0
  const reader = res.body!.getReader()
  const parts: Uint8Array[] = []
  const started = Date.now()
  let done = 0
  let last = 0
  const report = (final: boolean): void => {
    const secs = Math.max(0.001, (Date.now() - started) / 1000)
    try { progress({ label, done, total, rate: done / secs, ...(final ? { final: true } : {}) }) } catch { /* a progress display never breaks the download */ }
  }
  for (;;) {
    const { done: end, value } = await reader.read()
    if (end) break
    if (!value) continue
    parts.push(value)
    done += value.length
    const now = Date.now()
    if (now - last >= 250) { last = now; report(false) }
  }
  report(true)
  return Buffer.concat(parts)
}

export async function fetchGameData (o: GameSourceOptions): Promise<GameSourceResult> {
  const version = safeVersion(o.version)
  const log = o.log ?? (() => undefined)
  const fetchImpl: Fetch = o.fetch ?? (globalThis.fetch as unknown as Fetch)
  const started = Date.now()
  let downloaded = 0
  const get = async (url: string, what: string): Promise<Buffer> => {
    let res: Awaited<ReturnType<Fetch>>
    try {
      res = await fetchImpl(url, { headers: { 'User-Agent': o.userAgent }, signal: AbortSignal.timeout(o.timeoutMs ?? 300_000) })
    } catch (error) {
      throw new GameSourceError('GAME_NETWORK', `${what} unreachable (${String((error as { cause?: { code?: string } })?.cause?.code ?? (error as Error).name)})`)
    }
    if (res.status === 404) throw new GameSourceError('GAME_UNKNOWN_VERSION', `${what}: not found (${url})`)
    if (res.status !== 200) throw new GameSourceError('GAME_NETWORK', `${what}: HTTP ${res.status}`)
    const b = o.progress && res.body ? await readWithProgress(res, what, o.progress) : Buffer.from(await res.arrayBuffer())
    downloaded += b.length
    return b
  }
  const staged = path.join(o.root, GAME_DIR, `.staging-${version}-${process.pid}`)
  const notes: string[] = []
  const source = o.source ?? 'auto'

  const viaJar = async (): Promise<void> => {
    const list = JSON.parse((await get(VERSION_MANIFEST_URL, 'Mojang version manifest')).toString('utf8')) as { versions?: Array<{ id: string, url: string, sha1?: string }> }
    const entry = list.versions?.find((v) => v.id === version)
    if (!entry) throw new GameSourceError('GAME_UNKNOWN_VERSION', `Mojang's version manifest has no version "${version}"`)
    const vjBuf = await get(entry.url, `version ${version} metadata`)
    if (entry.sha1 && sha1(vjBuf) !== entry.sha1) throw new GameSourceError('GAME_CHECKSUM', `version ${version} metadata SHA-1 mismatch`)
    const vj = JSON.parse(vjBuf.toString('utf8')) as { downloads?: { server?: { url: string, sha1: string, size?: number } }, javaVersion?: { majorVersion?: number } }
    const server = vj.downloads?.server
    if (!server) throw new GameSourceError('GAME_UNKNOWN_VERSION', `version ${version} has no server download`)
    const need = vj.javaVersion?.majorVersion ?? 21
    const java = o.java || 'java'
    const probe = spawnSync(java, ['-version'], { encoding: 'utf8', env: javaEnv(o.env ?? process.env), windowsHide: true, timeout: 30_000 })
    if (probe.error) throw new GameSourceError('GAME_JAVA_MISSING', `cannot run "${java}" (${(probe.error as NodeJS.ErrnoException).code ?? probe.error.message}); install Java ${need}+ or pass --java <path>`)
    const major = parseJavaMajor(`${probe.stderr}\n${probe.stdout}`)
    if (major === null || major < need) throw new GameSourceError('GAME_JAVA_TOO_OLD', `"${java}" is Java ${major ?? '?'}; Minecraft ${version} needs Java ${need}+ (pass --java <path>)`)
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-datagen-'))
    try {
      log(`downloading server.jar ${version} (${Math.round((server.size ?? 0) / 1048576)} MB)`)
      const jar = await get(server.url, 'server.jar')
      if (sha1(jar) !== server.sha1) throw new GameSourceError('GAME_CHECKSUM', 'server.jar SHA-1 mismatch')
      fs.writeFileSync(path.join(work, 'server.jar'), jar)
      log(`running the data generator with Java ${major}`)
      const out = path.join(work, 'generated')
      const env = javaEnv(o.env ?? process.env)
      if (o.runGenerator) await o.runGenerator({ java, jar: path.join(work, 'server.jar'), cwd: work, out, env })
      else await runDataGenerator(java, work, out, env, o.timeoutMs ?? 900_000)
      copyGenerated(out, staged)
    } finally {
      fs.rmSync(work, { recursive: true, force: true })
    }
  }

  const viaMcmeta = async (): Promise<void> => {
    log(`downloading misode/mcmeta ${version}-data-json`)
    const data = gunzipTar(await get(MCMETA_TARBALL(`${version}-data-json`), `mcmeta tag ${version}-data-json`))
    let kept = 0
    forEachTarEntry(data, (e) => {
      const rel = e.type === 'file' ? stripFirstComponent(e.path) : null
      if (rel && keptDataPath(rel)) { writeStaged(staged, rel, e.data); kept++ }
    })
    if (!kept) throw new GameSourceError('GAME_BAD_ARCHIVE', `mcmeta ${version}-data-json had no data files`)
    log(`downloading misode/mcmeta ${version}-summary`)
    const sum = gunzipTar(await get(MCMETA_TARBALL(`${version}-summary`), `mcmeta tag ${version}-summary`))
    forEachTarEntry(sum, (e) => {
      const rel = e.type === 'file' ? stripFirstComponent(e.path) : null
      if (rel === 'blocks/data.json') writeStaged(staged, 'reports/blocks.summary.json', e.data)
      if (rel === 'registries/data.json') writeStaged(staged, 'reports/registries.summary.json', e.data)
    })
  }

  fs.rmSync(staged, { recursive: true, force: true })
  try {
    let used: 'jar' | 'mcmeta'
    if (source === 'mcmeta') { await viaMcmeta(); used = 'mcmeta' } else {
      try {
        await viaJar()
        used = 'jar'
      } catch (error) {
        const code = (error as GameSourceError).code
        if (source === 'jar' || code === 'GAME_UNKNOWN_VERSION') throw error
        notes.push(`server.jar route failed, used misode/mcmeta instead: ${(error as Error).message}`)
        log(notes.at(-1)!)
        fs.rmSync(staged, { recursive: true, force: true })
        await viaMcmeta()
        used = 'mcmeta'
      }
    }
    const manifest = installGameData(o.root, version, staged, {
      source: used,
      sourceDetail: used === 'jar' ? `Mojang server.jar ${version} data generator (--reports --server)` : `misode/mcmeta tags ${version}-data-json + ${version}-summary`
    })
    return { manifest, used, notes, seconds: (Date.now() - started) / 1000, downloadedBytes: downloaded }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true })
  }
}

function writeStaged (staged: string, rel: string, data: Buffer): void {
  const file = path.join(staged, ...rel.split('/'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}

/** Copies the kept part of the generator output (generated/data/minecraft/..., generated/reports/...) into `staged`. */
export function copyGenerated (out: string, staged: string): number {
  let n = 0
  const walkCopy = (dir: string, rel: string): void => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walkCopy(path.join(dir, e.name), r)
      else if (e.isFile() && keptDataPath(r)) { writeStaged(staged, r, fs.readFileSync(path.join(dir, e.name))); n++ }
    }
  }
  walkCopy(path.join(out, 'data'), 'data')
  for (const f of ['blocks.json', 'registries.json']) {
    const src = path.join(out, 'reports', f)
    if (fs.existsSync(src)) { writeStaged(staged, `reports/${f}`, fs.readFileSync(src)); n++ }
  }
  if (!n) throw new GameSourceError('GAME_DATAGEN_FAILED', `the data generator wrote no data under ${out}`)
  return n
}

function runDataGenerator (java: string, cwd: string, out: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(java, ['-DbundlerMainClass=net.minecraft.data.Main', '-jar', 'server.jar', '--reports', '--server', '--output', out], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = ''
    const keep = (b: Buffer): void => { tail = (tail + b.toString('utf8')).slice(-2000) }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = setTimeout(() => { child.kill(); reject(new GameSourceError('GAME_DATAGEN_FAILED', `timed out after ${timeoutMs / 1000} s`)) }, timeoutMs)
    child.on('error', (error) => { clearTimeout(timer); reject(new GameSourceError('GAME_DATAGEN_FAILED', error.message)) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new GameSourceError('GAME_DATAGEN_FAILED', `exit ${code}: ${tail.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 400)}`))
    })
  })
}
