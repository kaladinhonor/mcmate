// mcmate event hub (Gorev 15, plugin mode): the small background service a harness hook starts instead of the
// supervisor. It speaks the supervisor's event API to the voice bridge and chat channels (GET /health, POST /event
// with the `x-mcmate-event-key` key) on the same port (eventApi.port, default 47811), keeps the events in memory, and
// serves them to the MCP server in plugin mode (GET /events?after=N&waitMs=M, long poll, same key).
// Identities are verified here, against the configured people: a Discord event counts as a friend only when its
// discordId belongs to a non-guest person; a chat-channel event only when `userRef` (<channel>:<id>) matches
// people[].identities exactly. Everyone else is passed on as a guest. Loopback only; Host and Origin are checked.
// Görev 20 C15: every hub start has a random `epoch` (in /health and /events). The event counter starts at 1 again
// after a restart; a client that sees a new epoch reads from the start instead of waiting for ids past its old cursor.
// Görev 25: class 1 harness plugins (plugin/shared/waker-core.js) poll /events with an `x-mcmate-waker: <harness>`
// header; GET /wakers says whether such a waker is alive (a poll pending, or the last one ended < 40 s ago), so the
// MCP server knows events reach the model as prompts. POST /claim { ids, by: 'mcp'|'waker' } de-duplicates delivery
// between the waker (prompts) and the MCP (wait_for_events): the first claimant of an id wins.
// `peek: true` records nothing and answers `delivered` = the ids another claimant took (the MCP drops them from its
// queue, so its queuePending - which blocks the idle nudge - counts only events nobody delivered).
// Release fix 26 (Y11/Y12/B10): the guarantee is "at least once, de-duplicated per hub start (epoch)": after a lost
// receipt or a hub restart an event can reach the model twice, it is not dropped. An id means something only
// together with its epoch:
//   - GET /events?...&epoch=E: a client that names another epoch, or a cursor past this hub's last id, is answered
//     at once with { events: [], last, epoch, reset: true } instead of waiting waitMs for ids that cannot come
//     (old behaviour: MCMATE_HUB_EPOCH_RESET=0);
//   - POST /claim with `leaseMs` is a temporary claim (taken before the prompt is sent; it expires, so another
//     consumer can take the event over), without it a permanent one (= the delivery receipt), with `release: true`
//     the claimant gives its own claims back; `pending` in the answer = ids under another claimant's live lease;
//   - a claim without `epoch` (older plugin) still counts for this start; MCMATE_HUB_CLAIM_REQUIRE_EPOCH=1 makes
//     the hub record nothing for it.
// Release fix 26 (S3): idle exit. The hub is started by a harness hook and nothing stopped it when the harness closed:
// hub and channel bridge kept running. When no consumer (waker or MCP server) has polled GET /events for
// MCMATE_HUB_IDLE_EXIT_MIN minutes (default 30; 0 = never, the old behaviour) the hub shuts down like POST /shutdown.
// The bridge the service started with this hub watches the hub's pid and closes itself (plugin-service.mjs).
// The key is random per start, written to <install root>/.runtime/olay-anahtari (where the bridge reads it) and
// never logged. No model calls, no network beyond 127.0.0.1.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnv } from '../child-env.mjs'

export const KEY_HEADER = 'x-mcmate-event-key'
/** Görev 31: the key header's name before the rename. Accepted for one release (one warning per hub); clients send both. */
export const LEGACY_KEY_HEADER = 'x-mcai-olay'
/** What a client sends: both names for one release, so a hub or bridge one release older accepts the request too. */
export function keyHeaders(key) {
  return { [KEY_HEADER]: key, [LEGACY_KEY_HEADER]: key }
}
export const SERVICE_NAME = 'mcmate-event-hub'
const MAX_BODY = 16 * 1024
const MAX_WAIT_MS = 55_000
const SOURCES = Object.freeze({ discord_voice: 'voice', discord_text: 'discord', chat: 'chat', system: 'system', game: 'game' })
const PRIORITIES = new Set(['now', 'next', 'later'])
const ROLE_NAMES = new Set(['owner', 'friend', 'guest'])
export const WAKER_HEADER = 'x-mcmate-waker'
/** Görev 25: a waker counts as alive this long after its last poll ended (its next long poll starts at once). */
export const WAKER_ALIVE_MS = 40_000
const CLAIMERS = new Set(['mcp', 'waker'])
const MAX_CLAIM_IDS = 200
/** Release fix 26: bounds of a temporary claim (POST /claim { leaseMs }). */
export const MIN_LEASE_MS = 1_000
export const MAX_LEASE_MS = 600_000
/** Release fix 26 (S3): minutes without any GET /events poll after which the hub process exits (0 = never). */
export const HUB_IDLE_EXIT_DEFAULT_MIN = 30

/** Idle-exit limit in ms from MCMATE_HUB_IDLE_EXIT_MIN; 0 = off. Unset, empty or not a number >= 0 = the default. */
export function hubIdleExitMs(env = process.env) {
  const raw = String(env?.MCMATE_HUB_IDLE_EXIT_MIN ?? '').trim()
  const n = raw === '' ? NaN : Number(raw)
  return Math.round((Number.isFinite(n) && n >= 0 ? n : HUB_IDLE_EXIT_DEFAULT_MIN) * 60_000)
}

/**
 * Calls onIdle(idleMs) once when hub.idleMs() reaches limitMs (checked every `everyMs`). limitMs <= 0 = no watch.
 * Returns { check, stop }; check() runs one check now (true when the hub is idle past the limit).
 */
export function watchHubIdle({ hub, limitMs, onIdle, everyMs = 30_000, timers = { setInterval, clearInterval } }) {
  if (!(limitMs > 0)) return { check: () => false, stop: () => {} }
  let fired = false
  let timer = null
  const stop = () => { if (timer !== null) { timers.clearInterval(timer); timer = null } }
  const check = () => {
    if (fired) return true
    const idle = hub.idleMs()
    if (idle < limitMs) return false
    fired = true
    stop()
    onIdle(idle)
    return true
  }
  timer = timers.setInterval(check, Math.max(10, Math.min(everyMs, limitMs)))
  timer?.unref?.()
  return { check, stop }
}

const clean = (s, max) => String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

export function newKey() {
  return crypto.randomBytes(24).toString('base64url')
}

function keyEqual(given, key) {
  if (typeof given !== 'string' || !key) return false
  const a = Buffer.from(given), b = Buffer.from(key)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** Görev 15 EK 2: person role for events (trusted counts as friend for harness plugins). */
const ROLE_OF = (p) => (p.role === 'owner' ? 'owner' : 'friend')
const own = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k)
/**
 * Görev 31 (2c): only the roles owner / trusted / friend (or no role = friend) are people; "guest", a typo ("Guest",
 * "admin") or an unknown role is a guest. Same rule as the bridge (ses/src/channels/identity.js isMember) and the
 * supervisor (event-queue.ts chatPersonFor).
 */
const MEMBER_ROLES = new Set(['owner', 'trusted', 'friend'])
const isMember = (p) => !!p && (p.role === undefined || p.role === null || MEMBER_ROLES.has(p.role))

/**
 * Chat identity, the same rule as the supervisor's chatPersonFor (supervisor/src/event-queue.ts; a contract test keeps
 * the two equal): exact `people[].identities.<channel>` match on the id part of userRef; `discord:<id>` also matches
 * the legacy `discordId`; `web:panel` falls back to the person with role "owner" when nobody claims a web identity
 * (the panel key is held by the local user); MCMATE_WEB_PANEL_OWNER_FALLBACK=0 turns that fallback off, as in the
 * bridge (Görev 31, 7e). Guests and unknown roles are never verified. Görev 20 C12: the hub used a narrower rule,
 * so a panel "stop" counted as a guest in plugin mode and was not applied while the panel said it was.
 */
export function chatPersonFor(people, userRef) {
  if (typeof userRef !== 'string' || !userRef) return undefined
  const i = userRef.indexOf(':')
  if (i <= 0) return undefined
  const channel = userRef.slice(0, i)
  const id = userRef.slice(i + 1)
  if (!id) return undefined
  const list = (Array.isArray(people) ? people : []).filter((p) => p && typeof p.minecraftName === 'string' && p.minecraftName)
  let p = list.find((x) => { const v = own(x.identities, channel) ? x.identities[channel] : undefined; return typeof v === 'string' && v === id })
  if (!p && channel === 'discord') p = list.find((x) => !!x.discordId && x.discordId === id)
  if (!p && userRef === 'web:panel' && process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK !== '0' && !list.some((x) => x.identities?.web)) p = list.find((x) => x.role === 'owner')
  return isMember(p) ? p : undefined
}

/** Verifies the sender against the people list. Returns { user, verifiedFriend, role? }. */
export function verifySender(body, people = []) {
  const persons = people.filter((p) => p && p.minecraftName && isMember(p))
  if (body.source === 'discord_voice' || body.source === 'discord_text') {
    const id = typeof body.discordId === 'string' && /^\d{5,25}$/.test(body.discordId) ? body.discordId : null
    const p = id ? persons.find((x) => x.discordId === id) : null
    if (p) return { user: p.minecraftName, verifiedFriend: true, role: ROLE_OF(p) }
  } else if (body.source === 'chat') {
    const ref = typeof body.userRef === 'string' ? body.userRef : ''
    const m = /^([a-z][a-z0-9_-]{1,23}):(\S{1,128})$/.exec(ref)
    if (m && m[1] === body.channel) {
      const p = chatPersonFor(people, ref)
      if (p) return { user: p.minecraftName, verifiedFriend: true, role: ROLE_OF(p) }
    }
  }
  return { user: clean(body.displayName || body.user || 'unknown', 40) || 'unknown', verifiedFriend: false }
}

/**
 * Creates the hub. `listen()` resolves { url, port }. Events: { id, at, source, user, text, verifiedFriend, channel?,
 * kind?, priority?, role? } (kind/priority/role only on game/system events forwarded by the MCP server).
 */
export function createEventHub({ host = '127.0.0.1', port = 47811, key = newKey(), people = [], now = Date.now, maxEvents = 500, onShutdown, routes = null, epoch = crypto.randomBytes(8).toString('hex'), env = process.env, warn = (m) => process.stderr.write(`[event-hub] ${m}\n`) } = {}) {
  // Görev 31: the new key header first, the old name as a fallback; the first request with only the old name warns once.
  let legacyHeaderWarned = false
  const requestKey = (headers) => {
    if (headers[KEY_HEADER] !== undefined) return headers[KEY_HEADER]
    if (headers[LEGACY_KEY_HEADER] !== undefined && !legacyHeaderWarned) {
      legacyHeaderWarned = true
      warn(`WARNING: a request used the old header ${LEGACY_KEY_HEADER}; send ${KEY_HEADER} (the old name works until the next release)`)
    }
    return headers[LEGACY_KEY_HEADER]
  }
  // Release fix 26 switches (read once per hub): see the header.
  const epochReset = String(env?.MCMATE_HUB_EPOCH_RESET ?? '').trim() !== '0'
  const claimNeedsEpoch = String(env?.MCMATE_HUB_CLAIM_REQUIRE_EPOCH ?? '').trim() === '1'
  const events = []
  let nextId = 1
  const waiters = new Set()
  let server = null

  const listeners = new Set()
  const push = (e) => {
    const event = { id: nextId++, at: now(), ...e }
    events.push(event)
    while (events.length > maxEvents) events.shift()
    for (const wake of [...waiters]) wake()
    for (const fn of listeners) { try { fn(event) } catch {} }
    return event
  }

  const since = (after) => events.filter((e) => e.id > after)

  // Görev 25: live wakers (harness id -> { pending polls, last poll end }) and delivery claims (event id -> claimant).
  const wakers = new Map()
  const claims = new Map()
  // Release fix 26 (S3): consumer activity = keyed GET /events polls (waker or MCP). A pending long poll is activity.
  let pollsPending = 0
  let lastPollAt = now()
  const wakerState = () => {
    const at = now()
    const harnesses = []
    for (const [id, w] of wakers) {
      if (w.pending > 0 || at - w.lastEnd < WAKER_ALIVE_MS) harnesses.push(id)
      else wakers.delete(id)
    }
    return { active: harnesses.length > 0, harnesses: harnesses.sort() }
  }
  /** The live claim record of an id ({ owner, until }), or undefined; `until` = Infinity for a permanent claim. */
  const liveClaim = (id) => {
    const c = claims.get(id)
    if (c && c.until <= now()) { claims.delete(id); return undefined } // an expired lease: free again
    return c
  }
  /**
   * First claim wins; the same claimant may claim again (a failed prompt is retried). leaseMs > 0 = temporary claim
   * until now + leaseMs, otherwise permanent (delivered). A permanent claim is never turned back into a lease.
   * Returns { claimed: ids the caller may deliver, pending: ids under another claimant's live lease }.
   */
  const claimDetail = (ids, claimant, leaseMs = 0) => {
    const last = nextId - 1
    const until = leaseMs > 0 ? now() + leaseMs : Infinity
    const claimed = []
    const pending = []
    for (const id of ids) {
      // Ids this hub never issued are not recorded (nothing to protect), but the caller may deliver them.
      if (id > last) { claimed.push(id); continue }
      const c = liveClaim(id)
      if (!c) { claims.set(id, { owner: claimant, until }); claimed.push(id) }
      else if (c.owner === claimant) { if (c.until !== Infinity) c.until = until; claimed.push(id) }
      else if (c.until !== Infinity) pending.push(id)
    }
    // Bounded: keep the claims of about twice the retained events (oldest ids go first).
    if (claims.size > maxEvents * 2) for (const id of [...claims.keys()].sort((a, b) => a - b).slice(0, claims.size - maxEvents * 2)) claims.delete(id)
    return { claimed, pending }
  }
  const claim = (ids, claimant, leaseMs = 0) => claimDetail(ids, claimant, leaseMs).claimed
  /** Gives back the claims (lease or permanent) this claimant holds; other claimants' records are not touched. */
  const release = (ids, claimant) => {
    const out = []
    for (const id of ids) if (liveClaim(id)?.owner === claimant) { claims.delete(id); out.push(id) }
    return out
  }
  /** Read-only view for another claimant: ids delivered (permanent) and ids under a live lease. */
  const peekClaims = (ids, claimant) => {
    const delivered = []
    const pending = []
    for (const id of ids) {
      const c = liveClaim(id)
      if (!c || c.owner === claimant) continue
      ;(c.until === Infinity ? delivered : pending).push(id)
    }
    return { delivered, pending }
  }

  // Görev 18: `routes` = { 'POST /advisor': async (body) => ({ status, body }), ... } (plugin-companion.mjs), keyed.
  let routeTable = routes

  const handler = (req, res) => {
    const send = (code, body) => {
      if (res.writableEnded) return
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    /** Reads a JSON object body (≤16 KB, application/json); calls next(body) or answers the error. */
    const readJson = (next) => {
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) { req.resume(); return send(415, { ok: false, error: 'content-type must be application/json' }) }
      let size = 0
      const chunks = []
      req.on('data', (c) => {
        size += c.length
        if (size > MAX_BODY) { send(413, { ok: false, error: 'body too large' }); req.destroy(); return }
        chunks.push(c)
      })
      req.on('end', () => {
        if (res.writableEnded) return
        let body
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return send(400, { ok: false, error: 'invalid JSON' }) }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: 'body must be an object' })
        next(body)
      })
    }
    const ra = req.socket.remoteAddress ?? ''
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ra)) return send(403, { ok: false })
    const boundPort = server?.address()?.port
    const hostHeader = String(req.headers.host ?? '')
    if (!new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${boundPort}$`, 'i').test(hostHeader) || req.headers.origin) return send(403, { ok: false, error: 'local requests only' })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, service: SERVICE_NAME, pid: process.pid, events: events.length, last: nextId - 1, epoch })
    if (!keyEqual(requestKey(req.headers), key)) { req.resume(); return send(401, { ok: false, error: 'missing or wrong key' }) }
    if (req.method === 'GET' && url.pathname === '/events') {
      const after = Math.max(0, Number(url.searchParams.get('after') ?? 0) || 0)
      const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number(url.searchParams.get('waitMs') ?? 0) || 0))
      // Görev 25: a class 1 harness plugin's poll (it turns events into prompts). Pending poll = alive.
      const wakerId = String(req.headers[WAKER_HEADER] ?? '').trim().toLowerCase()
      const waker = /^[a-z0-9-]{1,30}$/.test(wakerId) ? wakers.get(wakerId) ?? wakers.set(wakerId, { pending: 0, lastEnd: now() }).get(wakerId) : null
      const answer = () => send(200, { events: since(after).slice(0, 50), last: nextId - 1, epoch })
      lastPollAt = now()
      // Release fix 26 (B10a): the cursor belongs to an earlier hub start (the client names another epoch, or asks for
      // ids past the last one issued here). Waiting would hold an event that is already here for up to waitMs, so
      // answer at once; the client reads this start from 0. An epoch-less cursor equal to `last` cannot be told apart
      // from a current one, which is why clients send their epoch.
      const known = url.searchParams.get('epoch')
      if (epochReset && ((known !== null && known !== '' && known !== epoch) || after > nextId - 1)) {
        if (waker) waker.lastEnd = now()
        return send(200, { events: [], last: nextId - 1, epoch, reset: true })
      }
      if (since(after).length || waitMs === 0) { if (waker) waker.lastEnd = now(); return answer() }
      let timer
      let ended = false
      const end = () => { if (ended) return; ended = true; clearTimeout(timer); waiters.delete(done); pollsPending = Math.max(0, pollsPending - 1); lastPollAt = now(); if (waker) { waker.pending = Math.max(0, waker.pending - 1); waker.lastEnd = now() } }
      const done = () => { end(); answer() }
      pollsPending++
      if (waker) waker.pending++
      timer = setTimeout(done, waitMs)
      waiters.add(done)
      req.on('close', end)
      return
    }
    if (req.method === 'GET' && url.pathname === '/wakers') return send(200, { ok: true, ...wakerState() })
    if (req.method === 'POST' && url.pathname === '/claim') {
      readJson((body) => {
        const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((id) => Number.isInteger(id) && id > 0))] : null
        if (!ids || ids.length > MAX_CLAIM_IDS || !CLAIMERS.has(body.by)) return send(400, { ok: false, error: `ids (≤${MAX_CLAIM_IDS} positive integers) and by (mcp|waker) required` })
        const peek = body.peek === true
        const giveBack = body.release === true
        // Ids from an earlier hub start (another epoch) are not this hub's events: deliverable, nothing recorded.
        // Release fix 26: MCMATE_HUB_CLAIM_REQUIRE_EPOCH=1 treats a claim without an epoch the same way.
        const stale = typeof body.epoch === 'string' ? body.epoch !== epoch : claimNeedsEpoch
        if (stale) return send(200, { ok: true, ...(peek ? { delivered: [], pending: [] } : giveBack ? { released: [] } : { claimed: ids }), epoch, stale: true })
        const tag = typeof body.claimant === 'string' ? body.claimant : typeof body.origin === 'string' ? body.origin : ''
        const claimant = `${body.by}:${/^[A-Za-z0-9_-]{1,40}$/.test(tag) ? tag : ''}`
        // Release fix 26 (Y12): a leased id is not delivered yet, so it is reported as `pending`, not `delivered`
        // (the MCP keeps it in its queue and can take it over when the lease ends or is released).
        if (peek) return send(200, { ok: true, ...peekClaims(ids, claimant), epoch })
        if (giveBack) return send(200, { ok: true, released: release(ids, claimant), epoch })
        const leaseMs = Number.isFinite(body.leaseMs) && body.leaseMs > 0 ? Math.max(MIN_LEASE_MS, Math.min(MAX_LEASE_MS, Math.floor(body.leaseMs))) : 0
        const r = claimDetail(ids, claimant, leaseMs)
        return send(200, { ok: true, claimed: r.claimed, ...(r.pending.length ? { pending: r.pending } : {}), epoch })
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
      send(202, { ok: true })
      setImmediate(() => { onShutdown ? onShutdown() : close() })
      return
    }
    const route = routeTable?.[`${req.method} ${url.pathname}`]
    if (route) {
      const run = (body) => {
        Promise.resolve().then(() => route(body)).then(
          (r) => send(r?.status ?? 200, r?.body ?? { ok: true }),
          () => send(500, { ok: false, error: 'internal error' }),
        )
      }
      if (req.method === 'GET') { req.resume(); run({}) } else readJson(run)
      return
    }
    if (req.method === 'POST' && url.pathname === '/event') {
      readJson((body) => {
        // Görev 20 A19: own keys only ("toString", "__proto__" are not sources).
        const source = typeof body.source === 'string' && own(SOURCES, body.source) ? SOURCES[body.source] : undefined
        if (!source) return send(400, { ok: false, error: 'source not accepted' })
        const text = clean(body.text, 600)
        if (!text) return send(400, { ok: false, error: 'text is empty' })
        // Game and system events are forwarded by the MCP server in plugin mode (keyed like every caller), so class 1
        // harness plugins (OpenCode) can wake their session on them; the MCP already verified the game sender.
        const fromMcp = source === 'game' || source === 'system'
        const who = source === 'system'
          ? { user: 'system', verifiedFriend: body.verifiedFriend === true }
          : source === 'game' ? { user: clean(body.user || 'unknown', 40) || 'unknown', verifiedFriend: body.verifiedFriend === true } : verifySender(body, people)
        const channel = source === 'chat' && typeof body.channel === 'string' && /^[a-z][a-z0-9_-]{1,23}$/.test(body.channel) ? body.channel : undefined
        const extra = fromMcp ? {
          ...(typeof body.kind === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(body.kind) ? { kind: body.kind } : {}),
          ...(PRIORITIES.has(body.priority) ? { priority: body.priority } : {}),
          ...(ROLE_NAMES.has(body.role) ? { role: body.role } : {}),
          // Görev 17: the forwarding MCP's origin tag; it skips its own events when polling (no echo loop).
          ...(typeof body.origin === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(body.origin) ? { origin: body.origin } : {}),
        } : {}
        // Görev 18: the voice bridge's request id; say_to_friends sends it back so the bridge answers in the same chat.
        const istekId = !fromMcp && typeof body.istekId === 'string' && /^[A-Za-z0-9-]{4,40}$/.test(body.istekId) ? { istekId: body.istekId } : {}
        const event = push({ source, user: who.user, text, verifiedFriend: who.verifiedFriend, ...(who.role ? { role: who.role } : {}), ...(channel ? { channel } : {}), ...extra, ...istekId })
        // Görev 20 C12: whether the sender counted as a verified friend, so a channel (web panel) can say "not verified"
        // instead of claiming a stop it did not cause.
        // Görev 25: epoch, so the MCP can claim this id later (POST /claim) only on the same hub start.
        return send(202, { ok: true, id: String(event.id), verifiedFriend: who.verifiedFriend === true, epoch })
      })
      return
    }
    send(404, { ok: false })
  }

  const close = () => new Promise((resolve) => {
    for (const wake of [...waiters]) wake()
    if (!server) return resolve()
    server.closeAllConnections?.()
    server.close(() => resolve())
  })

  return {
    key,
    epoch,
    push,
    events: () => [...events],
    wakers: wakerState,
    /** ms since the last GET /events poll ended (0 while one is pending); counted from the hub's creation at first. */
    idleMs: () => (pollsPending > 0 ? 0 : Math.max(0, now() - lastPollAt)),
    claim: (ids, claimant = 'test:', leaseMs = 0) => claim(ids, claimant, leaseMs),
    release: (ids, claimant = 'test:') => release(ids, claimant),
    peekClaims: (ids, claimant = 'test:') => peekClaims(ids, claimant),
    setRoutes: (r) => { routeTable = r },
    onPush: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    listen: () => new Promise((resolve, reject) => {
      server = http.createServer(handler)
      server.once('error', reject)
      server.listen(port, host, () => {
        const p = server.address().port
        resolve({ url: `http://127.0.0.1:${p}`, port: p })
      })
    }),
    close,
  }
}

/** Writes the key where the voice bridge and the MCP read it (owner-only file mode where supported). */
export function writeKeyFile(file, key) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${key}\n`, { encoding: 'utf8', mode: 0o600 })
}

// ---------------------------------------------------------------- process entry
// node event-hub.mjs --port N --key-file FILE [--config FILE] [--root DIR] [--env-file FILE] [--bridge-state FILE]
// Görev 18: with --root the hub also serves the plugin-mode companion (advisor, channel replies, idle nudge, session
// summary; plugin-companion.mjs). --env-file loads the advisor provider's key (values are never printed).
// Release fix 26 (Y03): only the names selectEnvFile() lets through are loaded from --env-file, not the whole file.
// Görev 20 A21: the hub listens first and loads the companion afterwards (a slow companion import made the service
// start time out); every exit path (POST /shutdown, SIGINT, SIGTERM) removes the key file.
/**
 * Release fix 26 (Y03): what the hub takes from the install's .env. The hub hosts the plugin-mode advisor, so it needs
 * the advisor provider's key name (settings: roles.advisor, else roles.player -> providers.<id>.apiKeyEnv) and the
 * plain settings in the file; every other secret (chat tokens, voice keys, unused model keys) stays out of this
 * process. Same selection as the service's spawn env (tools/child-env.mjs role "event-hub"). Names only: no value is
 * read here beyond copying.
 * `names` = { allow, secretNames } from the settings (plugin-service.mjs advisorKeyNames / configuredSecretNames).
 */
export function selectEnvFile(fileEnv, { allow = [], secretNames = [], platform } = {}) {
  const entries = Object.fromEntries(Object.entries(fileEnv ?? {}).filter(([, v]) => typeof v === 'string'))
  return childEnv('event-hub', entries, { allow, secretNames, legacy: false, ...(platform ? { platform } : {}) })
}

/** Key names the hub may load for these settings. Fails closed: when the names cannot be worked out, no secret. */
async function hubEnvNames(config, stderr) {
  try {
    const m = await import('./plugin-service.mjs')
    if (typeof m.advisorKeyNames === 'function') return { allow: m.advisorKeyNames(config), secretNames: typeof m.configuredSecretNames === 'function' ? m.configuredSecretNames(config) : [] }
  } catch { /* fall through */ }
  // Minimal rule when the service module does not export the helpers: the advisor provider's explicit key name.
  const role = config?.roles?.advisor ?? config?.roles?.player
  const name = config?.advisor?.enabled === false ? null : config?.providers?.[role?.provider]?.apiKeyEnv
  if (typeof name !== 'string' || !name) stderr('[event-hub] no advisor key name in the settings; no secret is loaded from the env file\n')
  return { allow: typeof name === 'string' && name ? [name] : [], secretNames: [] }
}

export async function runHubProcess(argv = process.argv.slice(2), { signals = process, exit = (c) => process.exit(c), stderr = (s) => process.stderr.write(s), env = process.env, now, idleCheckMs, timers } = {}) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
  const port = Number(arg('--port') ?? 47811)
  const keyFile = arg('--key-file')
  let config = null
  try {
    const cfgFile = arg('--config')
    if (cfgFile && fs.existsSync(cfgFile)) config = (await import('./config-store.mjs')).readJsonFile(cfgFile)
  } catch { stderr('[event-hub] config not readable; every sender is a guest\n') }
  const people = config?.people ?? []
  const envFile = arg('--env-file')
  if (envFile && fs.existsSync(envFile)) {
    try {
      const { readEnvFile } = await import('./config-store.mjs')
      const picked = selectEnvFile(readEnvFile(envFile), await hubEnvNames(config, stderr))
      for (const [k, v] of Object.entries(picked)) if (process.env[k] === undefined && typeof v === 'string') process.env[k] = v
    } catch { stderr('[event-hub] env file not readable\n') }
  }
  let tick = null
  let idle = null
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    if (tick) clearInterval(tick)
    idle?.stop()
    void hub.close().then(() => { try { if (keyFile) fs.rmSync(keyFile, { force: true }) } catch {} ; exit(0) })
  }
  const hub = createEventHub({ port, people, onShutdown: shutdown, env, warn: (m) => stderr(`[event-hub] ${m}\n`), ...(now ? { now } : {}) })
  try {
    const { url } = await hub.listen()
    if (keyFile) writeKeyFile(keyFile, hub.key)
    stderr(`[event-hub] listening on ${url} (pid ${process.pid})\n`)
  } catch (error) {
    stderr(`[event-hub] cannot listen on 127.0.0.1:${port}: ${error.code ?? error.message}\n`)
    exit(3)
    return hub
  }
  signals.once('SIGINT', shutdown)
  signals.once('SIGTERM', shutdown)
  // Release fix 26 (S3): no consumer for MCMATE_HUB_IDLE_EXIT_MIN minutes -> the same exit as POST /shutdown.
  const idleLimitMs = hubIdleExitMs(env)
  idle = watchHubIdle({
    hub, limitMs: idleLimitMs, ...(idleCheckMs ? { everyMs: idleCheckMs } : {}), ...(timers ? { timers } : {}),
    onIdle: (ms) => {
      stderr(`[event-hub] no harness has polled for events for ${Math.round(ms / 60_000)} min (limit ${Math.round(idleLimitMs / 60_000)} min, MCMATE_HUB_IDLE_EXIT_MIN; 0 = never): shutting down. The next harness session starts the service again.\n`)
      shutdown()
    },
  })
  const root = arg('--root')
  if (root) {
    try {
      const { companionFromConfig } = await import('./plugin-companion.mjs')
      // Release fix 26: the hub's epoch (reply_to is checked against it) and its key file (the bridge's POST /say key).
      const { companion, problems } = await companionFromConfig({ root, config, push: hub.push, events: hub.events, bridgeStateFile: arg('--bridge-state'), epoch: hub.epoch, keyFile, log: (line) => stderr(`[event-hub] companion: ${line}\n`) })
      hub.setRoutes(companion.routes)
      hub.onPush((e) => { void companion.notify(e) })
      tick = setInterval(() => { try { companion.tick() } catch {} }, 5_000)
      tick.unref()
      for (const p of problems) stderr(`[event-hub] companion: ${p}\n`)
      const st = companion.status()
      stderr(`[event-hub] companion: advisor ${st.advisor.problem ? `off (${st.advisor.problem})` : `on (${st.advisor.model}, ${st.advisor.budgetPerHour}/h)`}, idle nudge ${st.nudge.enabled ? `every ${st.nudge.idleSec}s` : 'off'}, bridge ${st.bridge.state}\n`)
    } catch (e) {
      stderr(`[event-hub] companion not started: ${e?.message ?? e}\n`)
    }
  }
  return hub
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // No top-level await here: runHubProcess() imports plugin-service.mjs lazily, and that module imports this one.
  // A module that awaits such an import at its top level never finishes loading (the two wait for each other).
  runHubProcess().catch((error) => {
    process.stderr.write(`[event-hub] failed to start: ${error?.message ?? error}\n`)
    process.exit(1)
  })
}
