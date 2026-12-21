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
//   download / HTTP / size / hash / address problem: FAILED_DOWNLOAD (2); a URL that is not http(s): INVALID_URL (5),
//   alone (vanilla parses the URL before it accepts anything).
// The pack is streamed through SHA-1 and discarded: never kept, never parsed.
//
// Vanilla download headers (DownloadedPackSource, from memory of the client code; the client jar is not in the repo,
// so only the pack format is checked: the server jar's version.json says resource_major 97 for 26.3):
// User-Agent "Minecraft Java/<version>", X-Minecraft-Username, X-Minecraft-UUID (undashed), X-Minecraft-Version,
// X-Minecraft-Version-ID, X-Minecraft-Pack-Format. Size cap 250 MiB (vanilla MAX_PACK_SIZE).
//
// Privacy: a pack URL may carry a token in its query string; logs show the host and the status only.
//
// Safety (Görev 50, Codex 17): a server must not be able to point the bot at the user's own machine or LAN (SSRF).
//   - The address is checked where the connection is made: the transport gets a `lookup` (Node's net/http `lookup`
//     option) that resolves the name itself (dns.lookup, all addresses), refuses the whole name when ANY address is
//     not allowed, and hands the socket exactly one vetted address. The socket connects to that address and nothing
//     else (no second DNS answer, no rebinding window); the URL's host name stays the TLS SNI / certificate name and
//     the Host header. An IP-literal URL (and `localhost`) is checked before the request, since net skips `lookup`
//     for literals. A refused or unresolvable address is FAILED_DOWNLOAD with no connection.
//   - Not allowed: loopback, private (RFC 1918), CGNAT, link-local, unique-local, site-local, multicast, unspecified,
//     reserved / benchmarking / IETF ranges, everything outside IPv6 global unicast, and IPv4-mapped / 6to4 forms of
//     those. The RFC 5737 / 3849 documentation ranges are not routed on the internet and count as public.
//   - Redirects are not followed automatically (`redirect: 'manual'`): each Location is parsed (http(s) only), checked
//     by the same rules on its own connection, at most PACK_MAX_REDIRECTS hops. After a hop to another origin
//     (scheme, host, port) the identity headers (X-Minecraft-Username / X-Minecraft-UUID) are no longer sent.
//   - Local servers: when the game server itself is on a private / loopback address, only that address (the remote
//     address of the Minecraft connection, `allowAddresses`) is allowed as well; any loopback address counts as the
//     same machine. Not every private address.
//   - `allowHosts` (MCMATE_RESOURCE_PACK_ALLOW_HOSTS in connection.ts, comma separated host names): an explicit user
//     allowlist; addresses of those exact host names are allowed even when private.

import { createHash } from 'node:crypto'
import { promises as dnsPromises } from 'node:dns'
import * as http from 'node:http'
import * as https from 'node:https'
import { isIP } from 'node:net'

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
/** Redirect hops followed per download (each one checked like the first URL). */
export const PACK_MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export interface PackResponseLike {
  status: number
  headers: { get(name: string): string | null }
  body: unknown
}
export interface PackAddress { address: string; family: number }
/** Node's `lookup` option of net.connect / http.request: `(hostname, options, callback)`. */
export type PackLookup = (hostname: string, options: unknown, callback: (...args: any[]) => void) => void
export interface PackRequestInit {
  headers: Record<string, string>
  signal: AbortSignal
  /** Never 'follow': every hop is checked before it connects. */
  redirect: 'manual'
  /** The vetted lookup; a transport must connect through it (the default one passes it to http/https.request). */
  lookup: PackLookup
}
/** The network layer: one request, no redirects followed. Default: Node http/https with `init.lookup`. */
export type PackFetch = (url: string, init: PackRequestInit) => Promise<PackResponseLike>
/** The DNS layer: every address of a name (default dns.lookup with all: true). */
export type PackDnsLookup = (hostname: string) => Promise<PackAddress[]>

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
  dnsLookup?: PackDnsLookup
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
  /** Host and status only, never the URL. */
  log?: (line: string) => void
  maxBytes?: number
  idleTimeoutMs?: number
  totalTimeoutMs?: number
  maxRedirects?: number
  /** Read at connect time: the game server's own address(es) (remote address of the Minecraft connection). */
  allowAddresses?: () => Iterable<string | undefined> | undefined
  /** Explicit user allowlist of host names whose addresses may be private. */
  allowHosts?: readonly string[]
}

export interface ResourcePackHandle {
  (): void
  /** Resolves when every download that is running now has been answered. */
  idle(): Promise<void>
}

type FailReason = 'http' | 'size' | 'hash' | 'timeout' | 'network' | 'private' | 'redirect' | 'cancelled'
class PackError extends Error {
  constructor (readonly reason: FailReason, detail = '') { super(detail ? `${reason}: ${detail}` : reason) }
}
const BLOCKED_CODE = 'EPACKBLOCKED'
const blockedError = (): Error => Object.assign(new Error('address not allowed'), { code: BLOCKED_CODE })

function parseV4(ip: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return undefined
  const parts = m.slice(1).map(Number)
  return parts.every((n) => n <= 255) ? parts : undefined
}

/** Eight 16-bit groups, or undefined. Accepts a dotted IPv4 tail (::ffff:a.b.c.d). */
function parseV6(ip: string): number[] | undefined {
  if (isIP(ip) !== 6) return undefined
  let s = ip
  const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s)?.[1]
  if (dotted) {
    const v4 = parseV4(dotted)
    if (!v4) return undefined
    const [a, b, c, d] = v4 as [number, number, number, number]
    s = `${s.slice(0, -dotted.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return undefined
  const groups = (x: string | undefined): number[] => (x ? x.split(':').map((g) => parseInt(g, 16)) : [])
  const head = groups(halves[0])
  if (halves.length === 1) return head.length === 8 && head.every((g) => g >= 0 && g <= 0xffff) ? head : undefined
  const tail = groups(halves[1])
  const fill = 8 - head.length - tail.length
  if (fill < 1) return undefined
  const out = [...head, ...new Array<number>(fill).fill(0), ...tail]
  return out.every((g) => g >= 0 && g <= 0xffff) ? out : undefined
}

const v4String = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`

/**
 * Canonical form for comparisons: IPv4 dotted; IPv4-mapped IPv6 as its IPv4; other IPv6 as eight lower-case groups
 * without zone. Not an IP address: undefined.
 */
export function normalizeAddress(raw: string | undefined): string | undefined {
  let s = String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  if (isIP(s) === 4) return parseV4(s)?.join('.')
  const h = parseV6(s)
  if (!h) return undefined
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return v4String(h[6] as number, h[7] as number)
  return h.map((x) => x.toString(16)).join(':')
}

function v4Blocked([a, b, c]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || (a as number) >= 224 || // this network, private, loopback, multicast / reserved / broadcast
    (a === 100 && ((b as number) & 0xc0) === 64) || // CGNAT 100.64/10
    (a === 169 && b === 254) || (a === 172 && ((b as number) & 0xf0) === 16) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments 192.0.0/24
    (a === 198 && (b === 18 || b === 19)) // benchmarking 198.18/15
}

const isLoopback = (n: string): boolean => n.startsWith('127.') || n === '0:0:0:0:0:0:0:1'

/** True for every address a pack download must not reach (anything that is not public unicast), or not an IP. */
export function isBlockedAddress(raw: string | undefined): boolean {
  const n = normalizeAddress(raw)
  if (!n) return true
  const v4 = parseV4(n)
  if (v4) return v4Blocked(v4)
  const h = parseV6(n) as number[]
  const g0 = h[0] as number
  if ((g0 & 0xe000) !== 0x2000) return true // outside global unicast 2000::/3: ::, ::1, ULA, link/site-local, multicast, NAT64...
  if (g0 === 0x2002) return v4Blocked(v4String(h[1] as number, h[2] as number).split('.').map(Number)) // 6to4
  if (g0 === 0x2001 && (h[1] as number) < 0x200) return true // 2001::/23 IETF: Teredo, benchmarking, ORCHID
  return false
}

/** IP literal (or `localhost`) host that is not public. Other names are judged by their addresses at connect time. */
export function isPrivateHost(host: string | undefined): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  return normalizeAddress(h) !== undefined && isBlockedAddress(h)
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
const isBlockedError = (error: unknown): boolean => errorCode(error) === BLOCKED_CODE

/** An early refusal must not leave the response open: cancel a web stream, destroy a Node stream. */
function releaseBody(body: unknown): void {
  const b = body as { cancel?: () => unknown; destroy?: () => unknown; return?: () => unknown } | null | undefined
  if (!b) return
  try {
    if (typeof b.cancel === 'function') Promise.resolve(b.cancel()).catch(() => { /* already closed */ })
    else if (typeof b.destroy === 'function') b.destroy()
    else if (typeof b.return === 'function') Promise.resolve(b.return()).catch(() => { /* already closed */ })
  } catch { /* already closed */ }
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

const defaultDnsLookup: PackDnsLookup = async (hostname) =>
  (await dnsPromises.lookup(hostname, { all: true })).map((a) => ({ address: a.address, family: a.family }))

/**
 * The default network layer: one GET with Node http/https, no redirect following, no shared agent (so no pooled
 * socket to another address and no environment proxy). `init.lookup` decides the address the socket connects to.
 */
export const nodePackTransport: PackFetch = (url, init) => new Promise<PackResponseLike>((resolve, reject) => {
  const target = new URL(url)
  const mod = target.protocol === 'https:' ? https : http
  try {
    const req = mod.request(target, { method: 'GET', headers: init.headers, lookup: init.lookup as any, signal: init.signal, agent: false }, (res) => {
      resolve({
        status: res.statusCode ?? 0,
        headers: { get: (name: string) => { const v = res.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v) } },
        body: res
      })
    })
    req.once('error', reject)
    req.end()
  } catch (error) { reject(error) }
})

/**
 * The core: answers the pack packets of one connection. Returns an uninstall function (aborts running downloads and
 * removes the listeners) with `idle()`.
 */
export function installResourcePackHandler(client: PackClient, opts: ResourcePackOptions): ResourcePackHandle {
  const timers = opts.timers ?? { set: (fn, ms) => { const t: any = setTimeout(fn, ms); t.unref?.(); return t }, clear: (h) => clearTimeout(h as any) }
  const doFetch: PackFetch = opts.fetch ?? nodePackTransport
  const dnsLookup: PackDnsLookup = opts.dnsLookup ?? defaultDnsLookup
  const maxBytes = opts.maxBytes ?? MAX_PACK_BYTES
  const idleMs = opts.idleTimeoutMs ?? PACK_IDLE_TIMEOUT_MS
  const totalMs = opts.totalTimeoutMs ?? PACK_TOTAL_TIMEOUT_MS
  const maxRedirects = opts.maxRedirects ?? PACK_MAX_REDIRECTS
  const hostKey = (h: string): string => String(h).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const allowHosts = new Set((opts.allowHosts ?? []).map(hostKey).filter(Boolean))
  const running = new Map<string, { controller: AbortController; cancelled: boolean; done: Promise<void> }>()
  const log = (line: string): void => { try { opts.log?.(line) } catch { /* logging never breaks the login */ } }

  /** May a connection for `hostname` go to `address`? */
  const addressAllowed = (address: string, hostname: string): boolean => {
    const n = normalizeAddress(address)
    if (!n || n === '0.0.0.0' || n === '0:0:0:0:0:0:0:0') return false
    if (!isBlockedAddress(n)) return true
    if (allowHosts.has(hostKey(hostname))) return true
    let loopback = false
    try {
      for (const raw of opts.allowAddresses?.() ?? []) {
        const a = normalizeAddress(raw)
        if (!a) continue
        if (a === n) return true
        if (isLoopback(a)) loopback = true
      }
    } catch { return false }
    return loopback && isLoopback(n)
  }

  /** Node `lookup`: resolve, refuse the name if any address is not allowed, give the socket the first vetted one. */
  const lookup: PackLookup = (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options as (...args: any[]) => void; options = {} }
    const all = !!(options && typeof options === 'object' && (options as { all?: unknown }).all)
    const host = hostKey(hostname)
    const resolve = async (): Promise<PackAddress> => {
      const literal = isIP(host)
      const found = literal ? [{ address: host, family: literal }] : await dnsLookup(host)
      if (!found.length) throw Object.assign(new Error('no address'), { code: 'ENOTFOUND' })
      for (const a of found) if (!addressAllowed(a.address, host)) throw blockedError()
      const chosen = found[0] as PackAddress
      return { address: chosen.address, family: chosen.family === 6 || isIP(chosen.address) === 6 ? 6 : 4 }
    }
    resolve().then(
      (a) => { if (all) callback(null, [a]); else callback(null, a.address, a.family) },
      (error: unknown) => callback(error)
    )
  }

  /** Literal hosts never reach `lookup` (net connects to them directly): checked before the request. */
  const literalAllowed = (url: URL): boolean => {
    const host = hostKey(url.hostname)
    if (isIP(host)) return addressAllowed(host, host)
    if (host === 'localhost' || host.endsWith('.localhost')) return addressAllowed('127.0.0.1', host)
    return true
  }

  const send = (id: { uuid?: unknown; hash?: string }, result: number): void => {
    const params: Record<string, unknown> = id.uuid !== undefined ? { uuid: id.uuid, result } : { result, ...(id.hash !== undefined ? { hash: id.hash } : {}) }
    try { client.write('resource_pack_receive', params) } catch { /* connection gone: nothing to answer */ }
  }

  const headers = (identity: boolean): Record<string, string> => {
    const out: Record<string, string> = { 'User-Agent': `Minecraft Java/${opts.version}` }
    if (identity) {
      const who = opts.identity?.() ?? {}
      const username = who.username ?? client.username
      const uuid = (who.uuid ?? client.uuid)
      if (username) out['X-Minecraft-Username'] = String(username)
      if (uuid) out['X-Minecraft-UUID'] = String(uuid).replace(/-/g, '')
    }
    out['X-Minecraft-Version'] = opts.version
    out['X-Minecraft-Version-ID'] = opts.version
    out['X-Minecraft-Pack-Format'] = String(opts.packFormat ?? DEFAULT_PACK_FORMAT)
    return out
  }

  const download = async (url: URL, hash: string | undefined, job: { controller: AbortController; cancelled: boolean }): Promise<{ bytes: number; status: number; host: string; hops: number }> => {
    const controller = job.controller
    let why: FailReason = 'network'
    const fire = (reason: FailReason): void => { why = reason; controller.abort() }
    let idle: unknown
    const arm = (): void => { if (idle !== undefined) timers.clear(idle); idle = timers.set(() => fire('timeout'), idleMs) }
    const total = timers.set(() => fire('timeout'), totalMs)
    arm()
    let open: PackResponseLike | undefined
    let current = url
    let identity = true
    let hops = 0
    try {
      for (;;) {
        if (!literalAllowed(current)) throw new PackError('private')
        const response = await doFetch(current.toString(), { headers: headers(identity), signal: controller.signal, redirect: 'manual', lookup })
        open = response
        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get('location')
          releaseBody(response.body)
          open = undefined
          if (hops >= maxRedirects) throw new PackError('redirect', 'too many')
          let next: URL | undefined
          try { next = location ? parsePackUrl(new URL(location, current).toString()) : undefined } catch { next = undefined }
          if (!next) throw new PackError('redirect', 'bad location')
          if (next.origin !== url.origin) identity = false // the identity headers stay with the server that sent the pack
          current = next
          hops++
          arm()
          continue
        }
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
        open = undefined
        if (job.cancelled) throw new PackError('cancelled')
        if (controller.signal.aborted) throw new PackError(why)
        if (digest && digest.digest('hex') !== hash) throw new PackError('hash')
        return { bytes, status: response.status, host: current.host, hops }
      }
    } catch (error) {
      if (open) releaseBody(open.body)
      const out = error instanceof PackError
        ? error
        : new PackError(controller.signal.aborted ? why : isBlockedError(error) ? 'private' : 'network', isBlockedError(error) ? '' : errorCode(error))
      if (!controller.signal.aborted) controller.abort() // nothing of a refused download stays open
      throw out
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
      ({ bytes, status, host, hops }) => {
        if (job.cancelled) return
        log(`resource pack ${short}: downloaded ${bytes} bytes from ${url.host}${hops ? ` via ${hops} redirect(s) to ${host}` : ''} (HTTP ${status})`)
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
