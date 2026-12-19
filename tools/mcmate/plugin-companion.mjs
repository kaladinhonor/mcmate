// Görev 18: the standalone-mode features of plugin mode, served by the event hub (event-hub.mjs) on keyed endpoints:
//   POST /advisor      ask_advisor: the configured advisor role/provider (supervisor/dist/plugin-companion.js), budgeted
//   POST /say          say_to_friends: a reply to voice/Discord/Telegram/web through the voice bridge's POST /say
//   POST /state        the MCP's state every few seconds -> idle nudge (system idle_nudge event) with the supervisor's rules
//   POST /session-end  short session summary (notes folder + system session_summary event), tools/session-summary.cjs helpers
//   GET  /status       advisor budget use, bridge, nudge, last summary
// The MCP server reaches these through its HubClient.request(); the harness plugin (OpenCode) only sees the events.
// No provider secret is read or logged here: provider adapters read their key from the env var named in `providers`.
// Release fix 26 (A14a): the reply to the bridge carries the bridge's POST /say key header. The key is the event key
// the bridge itself checks against (the newest key file of the install, else MCMATE_EVENT_KEY); it is read for
// each reply, sent only to the loopback bridge and never logged.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { codeRootFor, readJsonFile } from './config-store.mjs'

const require = createRequire(import.meta.url)
const clean = (s, max) => String(s ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

/** supervisor/dist/plugin-companion.js of this install (private layout, then the open-source layout). */
export function companionModulePath(root, exists = fs.existsSync) {
  for (const p of [...new Set([root, codeRootFor(root)])].flatMap((r) => [path.join(r, 'supervisor', 'dist', 'plugin-companion.js'), path.join(r, 'packages', 'supervisor', 'dist', 'plugin-companion.js')])) if (exists(p)) return p
  return null
}

export async function loadCompanionModule(root) {
  const file = companionModulePath(root)
  if (!file) return null
  return import(pathToFileURL(file).href)
}

let summaryHelpers
/** tools/session-summary.cjs helpers (coordinate scrub, MCP log digest); null when not available (open-source layout). */
function summaryLib() {
  if (summaryHelpers !== undefined) return summaryHelpers
  try { summaryHelpers = require('../session-summary.cjs') } catch { summaryHelpers = null }
  return summaryHelpers
}
const KOORD = /-?\d{2,6}(?:\.\d+)?\s*[, ]\s*-?\d{1,3}(?:\.\d+)?\s*[, ]\s*-?\d{2,6}/g
const scrub = (s, n = 160) => (summaryLib()?.temiz ? summaryLib().temiz(s, n) : String(s ?? '').replace(KOORD, '<coords>').slice(0, n))

/** Same folder the MCP uses in plugin mode (mcp-launch.mjs): memory.localNotesDir, memory.notesDir, <root>/data/notes. */
export function notesDirFor(root, config) {
  const mem = config?.memory ?? {}
  const raw = mem.localNotesDir || mem.notesDir
  return raw ? path.resolve(root, raw) : path.join(root, 'data', 'notes')
}

/** Bridge state file written by `mcmate plugin service start` (started / skipped + reason). */
export const BRIDGE_STATE_FILE = path.join('.runtime', 'plugin-bridge.json')

export function readBridgeState(file) {
  try { return readJsonFile(file) } catch { return null }
}

/** Header of the bridge's POST /say key (voice bridge http-api.js SAY_KEY_HEADER; the event key header). */
export const SAY_KEY_HEADER = 'x-mcmate-event-key'
/** Görev 31: the header's name before the rename. Sent too for one release, so a bridge one release older accepts /say. */
export const LEGACY_SAY_KEY_HEADER = 'x-mcai-olay'
const SAY_KEY_SHAPE = /^[A-Za-z0-9_-]{24,128}$/

/**
 * The key the bridge checks POST /say against, by the bridge's own rule (voice bridge event.js olayAnahtari): the
 * newest valid key file among <root>/.runtime/olay-anahtari and the older open-source place
 * <root>/packages/.runtime/olay-anahtari, else MCMATE_EVENT_KEY (older name MCAI_OLAY_ANAHTARI). `keyFile` (the hub's --key-file) is one more
 * candidate. Returns null when no key can be read (the reply then goes without the header). Never logged.
 */
export function bridgeSayKey({ root, keyFile, env = process.env } = {}) {
  const files = [...new Set([keyFile, root ? path.join(root, '.runtime', 'olay-anahtari') : null, root ? path.join(root, 'packages', '.runtime', 'olay-anahtari') : null].filter(Boolean).map((p) => path.resolve(p)))]
  let best = null
  for (const file of files) {
    try {
      const key = fs.readFileSync(file, 'utf8').trim()
      if (!SAY_KEY_SHAPE.test(key)) continue
      const at = fs.statSync(file).mtimeMs
      if (!best || at > best.at) best = { key, at }
    } catch { /* no such file */ }
  }
  if (best) return best.key
  const fromEnv = (env?.MCMATE_EVENT_KEY ?? env?.MCAI_OLAY_ANAHTARI)?.trim()
  return fromEnv && SAY_KEY_SHAPE.test(fromEnv) ? fromEnv : null
}

/**
 * Default bridge sender: POST {bridgeUrl}/say?bekle=1 (the bridge routes a chat request id back to its channel; voice and
 * Discord text go to the Discord queue). Resolves { ok, status, durum?, error? }.
 * Release fix 26 (A14a): `key` () -> string|null is read per request and sent as SAY_KEY_HEADER (the bridge requires
 * it by default). Without a readable key the request goes without the header; a 401 answer is reported as
 * error 'key' (and `keySent`), which the companion turns into a clear message and a log line.
 */
export function bridgeSender({ url, fetchImpl = fetch, timeoutMs = 4000, key = () => null }) {
  return async (body) => {
    let k = null
    try { k = key() } catch { k = null }
    try {
      const r = await fetchImpl(`${url.replace(/\/$/, '')}/say?bekle=1&ms=1500`, { method: 'POST', headers: { 'content-type': 'application/json', ...(k ? { [SAY_KEY_HEADER]: k, [LEGACY_SAY_KEY_HEADER]: k } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
      let j = null
      try { j = await r.json() } catch {}
      if (r.status === 401) return { ok: false, status: 401, error: 'key', keySent: Boolean(k) }
      return { ok: r.ok && j?.ok !== false, status: r.status, ...(j?.durum ? { durum: j.durum } : {}) }
    } catch (e) {
      return { ok: false, status: 0, error: e?.name === 'TimeoutError' ? 'timeout' : 'unreachable' }
    }
  }
}

const fmtMin = (ms) => Math.round(ms / 6000) / 10

/** Event kinds announced on the channels without a model (channels as in the supervisor's default table). */
export const NOTIFY_KINDS = Object.freeze({
  death: { channel: 'text', prefix: 'I died: ' },
  attacked_by_player: { channel: 'both', prefix: 'Careful: ' },
  low_health: { channel: 'both', prefix: 'Low health: ' },
  kick: { channel: 'both', prefix: 'Kicked from the game: ' },
  connection_stopped: { channel: 'both', prefix: 'Game connection lost: ' },
})

/** Short Markdown summary of a plugin-mode session (English; no coordinates). */
export function summaryMarkdown({ reason, stats = {}, advisor, nudge, bridge, startedAt, endedAt, mcpDigest }) {
  const s = stats
  const lines = [`# Session summary (plugin mode) ${new Date(startedAt).toISOString()} -> ${new Date(endedAt).toISOString()} (${fmtMin(endedAt - startedAt)} min)`, '']
  lines.push(`- End: ${clean(reason, 80) || 'unknown'}`)
  lines.push(`- Tool calls: ${s.toolCalls ?? 0}, actions: ${s.actions ?? 0}, refused: ${s.refused ?? 0}`)
  const adv = s.advisor ?? {}
  lines.push(`- Advisor: ${adv.calls ?? 0} calls, $${Number(adv.usd ?? 0).toFixed(4)}${adv.costUnknown ? ` (+${adv.costUnknown} without a known cost)` : ''}${advisor ? `; hub total ${advisor.total.calls} calls, ${advisor.total.plans} plans, ${advisor.total.refused} refused` : ''}`)
  lines.push(`- Deaths: ${s.deaths ?? 0}, reflexes: ${s.reflexes ?? 0}, idle nudges: ${s.nudges ?? nudge?.sent ?? 0}, channel replies: ${s.channelReplies ?? 0}`)
  if (bridge) lines.push(`- Bridge: ${bridge.state ?? 'unknown'}${bridge.reason ? ` (${clean(bridge.reason, 160)})` : ''}`)
  if (mcpDigest) {
    const m = mcpDigest
    const extra = []
    if (m.baglantiKaybi?.length) extra.push(`${m.baglantiKaybi.length} connection loss(es)`)
    if (m.kaliciDurdurma?.length) extra.push(`${m.kaliciDurdurma.length} permanent stop(s)`)
    if (m.geriCekmeFirtinasi) extra.push(`${m.geriCekmeFirtinasi} setback storm(s)`)
    if (extra.length) lines.push(`- MCP log: ${extra.join(', ')}`)
  }
  const imp = Array.isArray(s.important) ? s.important.slice(-10) : []
  if (imp.length) {
    lines.push('', '## Important events')
    for (const e of imp) lines.push(`- ${String(e.at ?? '').slice(11, 19)} ${clean(e.kind, 40)}: ${scrub(e.text, 160)}`)
  }
  return lines.join('\n') + '\n'
}

/**
 * The hub's companion. deps: { advisor (PluginAdvisor|null), advisorProblem, nudger (IdleNudger|null), say (bridge
 * sender|null), bridgeState () -> {state, reason}, notesDir, push (hub event), events () -> hub events, now,
 * sayPerHour, writeFile, mkdir, mcpDigest (bas, bit) -> digest|null, epoch (the hub start's id, string or () ->
 * string), log (line) -> void }.
 * What happens when a delivery to the bridge fails: say() makes one attempt and answers the model with
 * BRIDGE_FAILED (the model may try again); notify() makes one attempt and drops the notice. Both leave an entry in
 * the status log; a refused key (HTTP 401) is also written to the hub's log, at most once a minute.
 */
export function createCompanion(deps) {
  const now = deps.now ?? Date.now
  const hubEpoch = () => (typeof deps.epoch === 'function' ? deps.epoch() : deps.epoch)
  let keyLogAt = -Infinity
  /** The bridge refused the /say key: say so in the hub log (never the key itself), at most once a minute. */
  const keyRefused = (r) => {
    if (r?.status !== 401 || now() - keyLogAt < 60_000) return
    keyLogAt = now()
    deps.log?.(`the bridge refused a reply: POST /say key ${r.keySent ? 'not accepted' : 'could not be read, sent without it'} (HTTP 401). Restart the service (mcmate plugin service stop, then start) so the hub and the bridge use the same key.`)
  }
  const failText = (r) => (r?.status === 401 ? 'the bridge refused the reply key (HTTP 401); the service must be restarted' : r.error ?? `HTTP ${r.status}`)
  const log = []
  const note = (entry) => { log.push({ at: now(), ...entry }); while (log.length > 50) log.shift() }
  let state = null
  let stateAt = 0
  const says = []
  const summaries = new Map()
  let lastSummary = null
  const writeFile = deps.writeFile ?? ((f, t) => fs.writeFileSync(f, t, 'utf8'))
  const mkdir = deps.mkdir ?? ((d) => fs.mkdirSync(d, { recursive: true }))

  const checkNudge = () => {
    if (!deps.nudger) return null
    const d = deps.nudger.check(state, stateAt)
    if (!d) return null
    const e = deps.push({ source: 'system', user: 'system', text: d.text, verifiedFriend: false, kind: 'idle_nudge', priority: 'next' })
    note({ kind: 'idle_nudge', n: d.n, series: d.series, id: e?.id })
    return d
  }

  async function advisor(body) {
    if (!deps.advisor) return { status: 503, body: { ok: false, code: 'ADVISOR_NO_PROVIDER', message: `The advisor is not available: ${deps.advisorProblem ?? 'supervisor/dist not built'}. Plan it yourself.` } }
    const question = clean(body.question, 400)
    if (!question) return { status: 400, body: { ok: false, code: 'ADVISOR_FAILED', message: 'question is empty' } }
    const events = Array.isArray(body.events) ? body.events.filter((x) => typeof x === 'string').slice(-8).map((x) => clean(x, 200)) : []
    const st = body.state && typeof body.state === 'object' ? body.state : state
    const r = await deps.advisor.ask({ question, ...(typeof body.from === 'string' ? { from: clean(body.from, 40) } : {}), state: st ?? null, events })
    note({ kind: 'advisor', ok: r.ok, ...(r.ok ? { steps: r.plan.adimlar.length, usd: r.usd, model: r.model } : { code: r.code }) })
    if (!r.ok) return { status: 200, body: r }
    return { status: 200, body: { ok: true, plan: r.plan, text: r.text, model: r.model, usd: r.usd, dropped: r.dropped, usage: deps.advisor.usage() } }
  }

  async function say(body) {
    const text = clean(body.text, 1500)
    if (!text) return { status: 400, body: { ok: false, code: 'SAY_EMPTY', message: 'text is empty' } }
    const bridge = deps.bridgeState?.() ?? null
    if (!deps.say || bridge?.state !== 'started') return { status: 200, body: { ok: false, code: 'BRIDGE_OFF', message: `No channel bridge is running${bridge?.reason ? `: ${bridge.reason}` : ''}. Use social_chat for players in the game.` } }
    // The event being answered: its bridge request id routes the reply back to the same chat (Telegram/web) or voice.
    const ref = Number(body.replyTo)
    // Release fix 26 (class 8c): a hub event id means something only with the hub start it came from. After a hub
    // restart the same number is another person's message; the reply must not go to that chat.
    const epoch = hubEpoch()
    if (body.replyTo !== undefined && typeof body.replyEpoch === 'string' && body.replyEpoch && typeof epoch === 'string' && body.replyEpoch !== epoch) {
      note({ kind: 'say', ok: false, code: 'SAY_STALE_EVENT' })
      return { status: 200, body: { ok: false, code: 'SAY_STALE_EVENT', message: `event ${clean(body.replyTo, 20)} is from before the event hub restarted; answer without reply_to.` } }
    }
    const ev = Number.isInteger(ref) && ref > 0 ? deps.events().find((e) => e.id === ref) : undefined
    if (body.replyTo !== undefined && !ev) return { status: 200, body: { ok: false, code: 'SAY_UNKNOWN_EVENT', message: `event ${clean(body.replyTo, 20)} is not in the hub (too old?); answer without reply_to.` } }
    const at = now()
    while (says.length && at - says[0] >= 3_600_000) says.shift()
    const limit = deps.sayPerHour ?? 120
    if (says.length >= limit) return { status: 200, body: { ok: false, code: 'SAY_BUDGET', message: `Hourly channel reply budget (${limit}) used up.` } }
    const channel = ['voice', 'text', 'both'].includes(body.channel) ? body.channel : ev?.source === 'voice' ? 'voice' : 'text'
    const out = { text, channel, ...(ev?.istekId ? { istekId: ev.istekId } : {}) }
    says.push(at)
    const r = await deps.say(out)
    note({ kind: 'say', ok: r.ok, channel, ...(ev ? { replyTo: ev.id, via: ev.source } : {}), chars: text.length, ...(r.ok ? {} : { status: r.status, error: r.error }) })
    if (!r.ok) keyRefused(r)
    return { status: 200, body: r.ok ? { ok: true, channel, ...(ev ? { replyTo: ev.id, ...(typeof epoch === 'string' ? { replyEpoch: epoch } : {}) } : {}), ...(r.durum ? { durum: r.durum } : {}) } : { ok: false, code: 'BRIDGE_FAILED', message: `The bridge did not take the reply (${failText(r)}).` } }
  }

  function setState(body) {
    if (!body.state || typeof body.state !== 'object') return { status: 400, body: { ok: false, error: 'state missing' } }
    state = body.state
    stateAt = now()
    const d = checkNudge()
    return { status: 200, body: { ok: true, ...(d ? { nudged: d.n } : {}) } }
  }

  function sessionEnd(body) {
    const stats = body.stats && typeof body.stats === 'object' ? body.stats : {}
    const startedAt = Date.parse(stats.startedAt) || now() - 60_000
    const key = `${clean(body.origin, 40)}:${startedAt}`
    if (summaries.has(key)) return { status: 200, body: { ok: true, duplicate: true, file: summaries.get(key) } }
    const endedAt = now()
    let mcpDigest = null
    try { mcpDigest = deps.mcpDigest?.(startedAt, endedAt) ?? null } catch {}
    const md = summaryMarkdown({ reason: body.reason, stats, advisor: deps.advisor?.usage(), nudge: deps.nudger?.view(), bridge: deps.bridgeState?.() ?? null, startedAt, endedAt, mcpDigest })
    let file = null
    if (deps.notesDir) {
      try {
        const dir = path.join(deps.notesDir, 'sessions')
        mkdir(dir)
        file = path.join(dir, `${new Date(startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-')}-plugin.md`)
        writeFile(file, md)
      } catch { file = null }
    }
    summaries.set(key, file)
    const adv = stats.advisor ?? {}
    const text = `Session ended (${clean(body.reason, 60) || 'unknown'}): ${fmtMin(endedAt - startedAt)} min, ${stats.toolCalls ?? 0} tool calls, ${stats.actions ?? 0} actions, advisor ${adv.calls ?? 0} calls ($${Number(adv.usd ?? 0).toFixed(4)}), ${stats.deaths ?? 0} deaths.${file ? ' Summary saved in the notes (sessions/).' : ''}`
    const e = deps.push({ source: 'system', user: 'system', text, verifiedFriend: false, kind: 'session_summary', priority: 'later' })
    lastSummary = { at: endedAt, reason: clean(body.reason, 60), file: file ? path.basename(file) : null, event: e?.id ?? null }
    note({ kind: 'session_summary', file: lastSummary.file, event: lastSummary.event })
    return { status: 200, body: { ok: true, file: file ? path.relative(deps.notesDir, file).replace(/\\/g, '/') : null, text, markdown: md } }
  }

  // Standalone mode's model-free notifications (supervisor notifications.ts VARSAYILAN_TABLO: death, player attack, low
  // health, kick, lost connection) go to the friends' channels without a model turn; same kind at most every 30 s.
  const notified = new Map()
  async function notify(event) {
    // Görev 20 A19: own keys only ("constructor" is not a notification kind).
    const kinds = deps.notifyKinds ?? NOTIFY_KINDS
    const rule = (event?.source === 'game' || event?.source === 'system') && typeof event.kind === 'string' && Object.prototype.hasOwnProperty.call(kinds, event.kind) ? kinds[event.kind] : undefined
    if (!rule || !deps.say || deps.bridgeState?.()?.state !== 'started') return false
    if (event.kind === 'attacked_by_player' && event.verifiedFriend) return false
    const at = now()
    if (at - (notified.get(event.kind) ?? 0) < 30_000) return false
    notified.set(event.kind, at)
    const r = await deps.say({ text: `${rule.prefix}${scrub(event.text, 300)}`, channel: rule.channel })
    note({ kind: 'notify', event: event.kind, ok: r.ok, ...(r.ok ? {} : { status: r.status, error: r.error }) })
    if (!r.ok) keyRefused(r)
    return r.ok
  }

  function status() {
    return {
      ok: true,
      advisor: deps.advisor ? deps.advisor.usage() : { enabled: false, problem: deps.advisorProblem ?? 'not available' },
      bridge: deps.bridgeState?.() ?? { state: 'unknown' },
      says: { thisHour: says.filter((t) => now() - t < 3_600_000).length, perHour: deps.sayPerHour ?? 120 },
      nudge: deps.nudger ? deps.nudger.view() : { enabled: false },
      state: state ? { at: new Date(stateAt).toISOString(), connected: state.connected === true, activity: state.activity ?? null, queuePending: state.queuePending ?? 0, stopped: state.stopped ?? null, actionBlock: state.actionBlock ?? null } : null,
      lastSummary,
      log: log.slice(-20),
    }
  }

  return {
    routes: {
      'POST /advisor': advisor,
      'POST /say': say,
      'POST /state': setState,
      'POST /session-end': sessionEnd,
      'GET /status': async () => ({ status: 200, body: status() }),
    },
    tick: checkNudge,
    notify,
    status,
    log: () => [...log],
  }
}

/**
 * Builds the companion for a hub process from the install root and config (advisor + nudge from supervisor/dist).
 * Returns { companion, problems[] }.
 */
export async function companionFromConfig({ root, config, push, events, env = process.env, bridgeStateFile, bridgeUrl, now = Date.now, fetchImpl = fetch, epoch, keyFile, log = () => {} }) {
  const problems = []
  let mod = null
  try { mod = await loadCompanionModule(root) } catch (e) { problems.push(`supervisor/dist/plugin-companion.js not loadable: ${e?.message ?? e}`) }
  if (!mod && !problems.length) problems.push('supervisor/dist/plugin-companion.js missing (build the supervisor)')
  const settings = config ?? {}
  const advisor = mod ? mod.createPluginAdvisor(settings, { env, now }) : null
  const nudger = mod ? new mod.IdleNudger(mod.nudgeSettings(settings, env), now) : null
  const url = bridgeUrl ?? settings?.voice?.bridge?.url ?? 'http://127.0.0.1:47812'
  const lib = summaryLib()
  const companion = createCompanion({
    advisor,
    advisorProblem: advisor?.usage().problem ?? problems[0],
    nudger,
    say: bridgeSender({ url, fetchImpl, key: () => bridgeSayKey({ root, keyFile, env }) }),
    epoch,
    log,
    bridgeState: () => (bridgeStateFile ? readBridgeState(bridgeStateFile) : null) ?? { state: 'off', reason: 'the plugin service did not start a bridge' },
    notesDir: notesDirFor(root, settings),
    push,
    events,
    now,
    mcpDigest: lib?.mcpOzet && lib?.mcpSatirlari ? (bas, bit) => lib.mcpOzet(lib.mcpSatirlari(bas, bit)) : undefined,
  })
  return { companion, problems }
}
