// Görev 48: server resource packs, answered like the vanilla client that accepts them.
//
// The proxy's verification plugin sends a server resource pack right after login ("Kaynak paketi doğrulanamadı.
// Değiştirilmiş istemciler desteklenmez." is the kick when it is not answered). 26.3 protocol (minecraft-data
// 3.120 / minecraft-protocol 1.68, both states): `add_resource_pack` {uuid, url, hash, forced, promptMessage} and
// `remove_resource_pack` {uuid?} to the client (configuration 0x09/0x08, play 0x52/0x51); `resource_pack_receive`
// {uuid, result: varint} to the server (configuration 0x06, play 0x32). There is no legacy `resource_pack_send`
// in 26.3; it is still handled (answer carries the hash instead of a uuid) for older versions.
//
// mineflayer 4.39 (lib/plugins/resource_pack.js) answers in the configuration state only, at once, with
// ACCEPTED + SUCCESSFULLY_LOADED and no download, and not at all in the play state. A verification plugin that
// checks the download sees nothing, so installResourcePack() takes its two listeners away and answers itself:
//   ACCEPTED (3), then the real HTTP(S) download, then DOWNLOADED (4) and SUCCESSFULLY_LOADED (0);
//   download / HTTP / size / hash problem: FAILED_DOWNLOAD (2); a URL that is not http(s): INVALID_URL (5), alone
//   (vanilla parses the URL before it accepts anything).
// The pack is streamed through SHA-1 and discarded: never kept, never parsed.
//
// Vanilla download headers (DownloadedPackSource, from memory of the client code; the client jar is not in the repo,
// so only the pack format is checked: the server jar's version.json says resource_major 97 for 26.3):
// User-Agent "Minecraft Java/<version>", X-Minecraft-Username, X-Minecraft-UUID (undashed), X-Minecraft-Version,
// X-Minecraft-Version-ID, X-Minecraft-Pack-Format. Size cap 250 MiB (vanilla MAX_PACK_SIZE).
//
// Privacy: a pack URL may carry a token in its query string; logs show the host and the status only.
// Safety: a server must not be able to point the bot at the user's own machine or LAN, so a pack URL whose host is a
// loopback / private literal (or localhost) is refused with FAILED_DOWNLOAD, unless the game server itself is on
// such an address (`allowPrivateHosts`). A public name that resolves to a private address is not caught.

import { createHash } from 'node:crypto'

export const RESOURCE_PACK_STATUS = {
  SUCCESSFULLY_LOADED: 0,
  DECLINED: 1,
  FAILED_DOWNLOAD: 2,
  ACCEPTED: 3,
  DOWNLOADED: 4,
  INVALID_URL: 5,
  FAILED_RELOAD: 6,
  DISCARDED: 7
} as const

/** Vanilla MAX_PACK_SIZE_BYTES. */
export const MAX_PACK_BYTES = 262_144_000
/** version.json of the 26.3 server jar: pack_version.resource_major. */
export const DEFAULT_PACK_FORMAT = 97
export const PACK_IDLE_TIMEOUT_MS = 30_000
export const PACK_TOTAL_TIMEOUT_MS = 5 * 60_000

export interface PackResponseLike {
  status: number
  headers: { get(name: string): string | null }
  body: unknown
}
export type PackFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: 'follow' }) => Promise<PackResponseLike>

export interface PackClient {
  state?: string
  username?: string
  uuid?: string
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
  listeners?(event: string): Array<(...args: any[]) => void>
  write(name: string, params: Record<string, unknown>): unknown
}

export interface ResourcePackOptions {
  /** Minecraft version name, e.g. "26.3" (User-Agent, X-Minecraft-Version, X-Minecraft-Version-ID). */
  version: string
  packFormat?: number
  /** Read when a download starts (the profile is known only after login). */
  identity?: () => { username?: string; uuid?: string }
  fetch?: PackFetch
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
  /** Host and status only, never the URL. */
  log?: (line: string) => void
  maxBytes?: number
  idleTimeoutMs?: number
  totalTimeoutMs?: number
  /** Pack URLs on loopback / private hosts are allowed (the game server is on one itself). */
  allowPrivateHosts?: boolean
}

export interface ResourcePackHandle {
  (): void
  /** Resolves when every download that is running now has been answered. */
  idle(): Promise<void>
}

type FailReason = 'http' | 'size' | 'hash' | 'timeout' | 'network' | 'private' | 'cancelled'
class PackError extends Error {
  constructor (readonly reason: FailReason, detail = '') { super(detail ? `${reason}: ${detail}` : reason) }
}

export function isPrivateHost(host: string | undefined): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h)) return true
    const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(h)
    if (mapped?.[1]) return isPrivateHost(mapped[1])
    if (mapped?.[2] && mapped[3]) {
      const hi = parseInt(mapped[2], 16)
      const lo = parseInt(mapped[3], 16)
      return isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
    }
  }
  return false
}

/** Vanilla accepts only http and https. */
export function parsePackUrl(raw: unknown): URL | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch { return undefined }
}

/** 40 hex characters = a SHA-1 to verify; empty (or anything else) = nothing to verify. */
export function parsePackHash(raw: unknown): string | undefined {
  const hash = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return /^[0-9a-f]{40}$/.test(hash) ? hash : undefined
}

function errorCode(error: unknown): string {
  const e = error as { cause?: { code?: unknown }; code?: unknown; name?: unknown } | undefined
  return String(e?.cause?.code ?? e?.code ?? e?.name ?? 'error').replace(/[^\w.-]/g, '').slice(0, 40) || 'error'
}

async function* chunksOf(body: unknown): AsyncGenerator<Uint8Array> {
  if (body == null) return
  const asyncIterable = body as { [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array> }
  if (typeof asyncIterable[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body as AsyncIterable<Uint8Array>) yield chunk
    return
  }
  const reader = (body as { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<void> } }).getReader?.()
  if (!reader) throw new PackError('network', 'unreadable body')
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (value) yield value
    }
  } finally { try { await reader.cancel?.() } catch { /* already closed */ } }
}

/**
 * The core: answers the pack packets of one connection. Returns an uninstall function (aborts running downloads and
 * removes the listeners) with `idle()`.
 */
export function installResourcePackHandler(client: PackClient, opts: ResourcePackOptions): ResourcePackHandle {
  const timers = opts.timers ?? { set: (fn, ms) => { const t: any = setTimeout(fn, ms); t.unref?.(); return t }, clear: (h) => clearTimeout(h as any) }
  const doFetch: PackFetch = opts.fetch ?? ((url, init) => (globalThis as any).fetch(url, init))
  const maxBytes = opts.maxBytes ?? MAX_PACK_BYTES
  const idleMs = opts.idleTimeoutMs ?? PACK_IDLE_TIMEOUT_MS
  const totalMs = opts.totalTimeoutMs ?? PACK_TOTAL_TIMEOUT_MS
  const running = new Map<string, { controller: AbortController; cancelled: boolean; done: Promise<void> }>()
  const log = (line: string): void => { try { opts.log?.(line) } catch { /* logging never breaks the login */ } }

  const send = (id: { uuid?: unknown; hash?: string }, result: number): void => {
    const params: Record<string, unknown> = id.uuid !== undefined ? { uuid: id.uuid, result } : { result, ...(id.hash !== undefined ? { hash: id.hash } : {}) }
    try { client.write('resource_pack_receive', params) } catch { /* connection gone: nothing to answer */ }
  }

  const headers = (): Record<string, string> => {
    const who = opts.identity?.() ?? {}
    const username = who.username ?? client.username
    const uuid = (who.uuid ?? client.uuid)
    const out: Record<string, string> = { 'User-Agent': `Minecraft Java/${opts.version}` }
    if (username) out['X-Minecraft-Username'] = String(username)
    if (uuid) out['X-Minecraft-UUID'] = String(uuid).replace(/-/g, '')
    out['X-Minecraft-Version'] = opts.version
    out['X-Minecraft-Version-ID'] = opts.version
    out['X-Minecraft-Pack-Format'] = String(opts.packFormat ?? DEFAULT_PACK_FORMAT)
    return out
  }

  const download = async (url: URL, hash: string | undefined, job: { controller: AbortController; cancelled: boolean }): Promise<{ bytes: number; status: number }> => {
    if (!opts.allowPrivateHosts && isPrivateHost(url.hostname)) throw new PackError('private')
    const controller = job.controller
    let why: FailReason = 'network'
    const fire = (reason: FailReason): void => { why = reason; controller.abort() }
    let idle: unknown
    const arm = (): void => { if (idle !== undefined) timers.clear(idle); idle = timers.set(() => fire('timeout'), idleMs) }
    const total = timers.set(() => fire('timeout'), totalMs)
    arm()
    try {
      const response = await doFetch(url.toString(), { headers: headers(), signal: controller.signal, redirect: 'follow' })
      if (response.status < 200 || response.status > 299) throw new PackError('http', String(response.status))
      const declared = Number(response.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > maxBytes) throw new PackError('size')
      const digest = hash ? createHash('sha1') : undefined
      let bytes = 0
      for await (const chunk of chunksOf(response.body)) {
        if (job.cancelled) throw new PackError('cancelled')
        if (controller.signal.aborted) throw new PackError(why)
        bytes += chunk.byteLength
        if (bytes > maxBytes) throw new PackError('size')
        digest?.update(chunk)
        arm()
      }
      if (job.cancelled) throw new PackError('cancelled')
      if (controller.signal.aborted) throw new PackError(why)
      if (digest && digest.digest('hex') !== hash) throw new PackError('hash')
      return { bytes, status: response.status }
    } catch (error) {
      if (error instanceof PackError) throw error
      throw new PackError(controller.signal.aborted ? why : 'network', errorCode(error))
    } finally {
      if (idle !== undefined) timers.clear(idle)
      timers.clear(total)
    }
  }

  const onAdd = (packet: any): void => {
    if (!packet) return
    const id = { uuid: packet.uuid as unknown, hash: typeof packet.hash === 'string' ? packet.hash : undefined }
    const key = String(id.uuid ?? id.hash ?? packet.url)
    const url = parsePackUrl(packet.url)
    const short = id.uuid !== undefined ? String(id.uuid).slice(0, 8) : 'legacy'
    const answerTo = id.uuid !== undefined ? { uuid: id.uuid } : { hash: id.hash }
    if (!url) {
      log(`resource pack ${short}: invalid URL, answered INVALID_URL`)
      send(answerTo, RESOURCE_PACK_STATUS.INVALID_URL)
      return
    }
    const prev = running.get(key)
    if (prev) { prev.cancelled = true; prev.controller.abort() } // the same pack pushed again replaces the running one
    const job = { controller: new AbortController(), cancelled: false, done: Promise.resolve() }
    running.set(key, job)
    send(answerTo, RESOURCE_PACK_STATUS.ACCEPTED)
    log(`resource pack ${short}: accepted, downloading from ${url.host}`)
    job.done = download(url, parsePackHash(packet.hash), job).then(
      ({ bytes, status }) => {
        if (job.cancelled) return
        log(`resource pack ${short}: downloaded ${bytes} bytes from ${url.host} (HTTP ${status})`)
        send(answerTo, RESOURCE_PACK_STATUS.DOWNLOADED)
        send(answerTo, RESOURCE_PACK_STATUS.SUCCESSFULLY_LOADED)
      },
      (error: unknown) => {
        if (job.cancelled || (error instanceof PackError && error.reason === 'cancelled')) return
        log(`resource pack ${short}: download from ${url.host} failed (${error instanceof PackError ? error.message : errorCode(error)})`)
        send(answerTo, RESOURCE_PACK_STATUS.FAILED_DOWNLOAD)
      }
    ).finally(() => { if (running.get(key) === job) running.delete(key) })
  }

  const onRemove = (packet: any): void => {
    const uuid = packet?.uuid
    for (const [key, job] of [...running]) {
      if (uuid === undefined || uuid === null || key === String(uuid)) { job.cancelled = true; job.controller.abort(); running.delete(key) }
    }
  }

  client.on('add_resource_pack', onAdd)
  client.on('resource_pack_send', onAdd)
  client.on('remove_resource_pack', onRemove)
  const uninstall = (): void => {
    for (const job of running.values()) { job.cancelled = true; job.controller.abort() }
    running.clear()
    client.removeListener('add_resource_pack', onAdd)
    client.removeListener('resource_pack_send', onAdd)
    client.removeListener('remove_resource_pack', onRemove)
  }
  return Object.assign(uninstall, {
    idle: async (): Promise<void> => { for (;;) { const jobs = [...running.values()]; if (!jobs.length) return; await Promise.all(jobs.map((j) => j.done)) } }
  })
}

export interface PackBot {
  once?: (event: string, listener: () => void) => unknown
  acceptResourcePack?: unknown
  _client?: unknown
}

/**
 * Installs the handler on the bot's raw client and removes mineflayer's own pack listeners (its configuration-state
 * auto-answer would send ACCEPTED + SUCCESSFULLY_LOADED without a download, in front of or beside ours). mineflayer
 * loads its plugins on the tick after createBot (`inject_allowed`), so they are taken away then; a pack can only
 * arrive later than that (the socket is not even connected yet), and until then only our listener exists. Our own
 * listeners are the ones registered here; anything else on those two events is mineflayer's and is removed.
 */
export function installResourcePack(bot: PackBot, client: PackClient, opts: ResourcePackOptions): ResourcePackHandle {
  const before = new Set<unknown>()
  for (const ev of ['add_resource_pack', 'resource_pack_send']) for (const l of client.listeners?.(ev) ?? []) before.add(l)
  const handle = installResourcePackHandler(client, opts)
  const ours = new Set<unknown>()
  for (const ev of ['add_resource_pack', 'resource_pack_send']) for (const l of client.listeners?.(ev) ?? []) if (!before.has(l)) ours.add(l)
  const takeOverFromMineflayer = (): void => {
    for (const ev of ['add_resource_pack', 'resource_pack_send']) {
      for (const l of client.listeners?.(ev) ?? []) if (!ours.has(l)) client.removeListener(ev, l)
    }
  }
  if (typeof bot.acceptResourcePack === 'function') takeOverFromMineflayer()
  else bot.once?.('inject_allowed', takeOverFromMineflayer)
  return handle
}
