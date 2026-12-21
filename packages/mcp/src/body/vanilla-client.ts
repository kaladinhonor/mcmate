// Görev 43: a vanilla 26.3 client's behaviour where the PrismarineJS stack differs from it.
//
// A. Protocol data. The 26.3 SpawnInfo (login + respawn) of the vendored minecraft-data reads `gamemode` as i8 and
//    `previousGamemode` as u8. Vanilla 26.3 writes both as varint: a server that sends previousGamemode -1
//    (`ff ff ff ff 0f`, e.g. a proxy's waiting world) shifted every later field, the login packet was dropped
//    (PartialReadError in `death`), and mineflayer crashed on the next `position` ("setting 'height'").
//    0..3 encode to the same single byte in both forms, so the change is invisible on servers that worked before.
// B. Sign editor. On `open_sign_entity` the vanilla client opens SignEditScreen with the sign's four lines as
//    Component.getString(); when the screen closes (another screen replaces it, or the sign block is gone on the next
//    tick) it sends `update_sign` with those lines unchanged. mineflayer sends nothing, so a server waiting for the
//    answer times the player out. The bot never edits the text: it answers exactly like a player who closes the editor.
// C. Proxy join queue. "Sıraya alındın. Sıran: 733" / "Sıran: 647/711 - Tahmini süre: 10 dk 47 sn" in a waiting
//    world: the bot is connected but not in the game yet. Tracked so status reports `queued` instead of in-game.
//    Görev 44: a queue line is accepted only as a WHOLE system line (never "<Ali> Sıran: 12") and only before the first
//    real `spawn`; the queue ends on exactly two events: the real `spawn` and the end of the connection (end / kick).
//    Silence and a `respawn` are no proof of being in the game.

/** Idempotent: changes only the two SpawnInfo fields of a 26.x protocol object. Returns the number of fields changed. */
export function fixSpawnInfoProtocol(protocol: any): number {
  const spawnInfo = protocol?.play?.toClient?.types?.SpawnInfo ?? protocol?.types?.SpawnInfo
  const fields = Array.isArray(spawnInfo) && spawnInfo[0] === 'container' && Array.isArray(spawnInfo[1]) ? spawnInfo[1] : null
  if (!fields) return 0
  let changed = 0
  for (const field of fields) {
    if (field?.name === 'previousGamemode' && field.type === 'u8') { field.type = 'varint'; changed++ }
    if (field?.name === 'gamemode' && Array.isArray(field.type) && field.type[0] === 'mapper' && field.type[1]?.type === 'i8') { field.type[1].type = 'varint'; changed++ }
  }
  return changed
}

/** Versions whose data carries the i8/u8 SpawnInfo while the server writes varint. */
export const SPAWN_INFO_VARINT_VERSIONS: readonly string[] = Object.freeze(['26.3'])

/**
 * Applies A to the minecraft-data copy that minecraft-protocol compiles (resolved from minecraft-protocol itself, so a
 * second minecraft-data copy elsewhere cannot hide the fix). Must run before the first createClient of that version.
 */
export function applyVanillaProtocolFixes(version: string | undefined, loadProtocol: (version: string) => any): number {
  const v = version ?? '26.3'
  if (!SPAWN_INFO_VARINT_VERSIONS.includes(v)) return 0
  return fixSpawnInfoProtocol(loadProtocol(v))
}

// ------------------------------------------------------------------ B. sign editor

type Component = unknown

/** Default key names of vanilla key mappings (en_us, default bindings); other keybind ids resolve to the id itself. */
export const VANILLA_KEY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'key.forward': 'W', 'key.left': 'A', 'key.back': 'S', 'key.right': 'D', 'key.jump': 'Space', 'key.sneak': 'Left Shift',
  'key.sprint': 'Left Control', 'key.inventory': 'E', 'key.swapOffhand': 'F', 'key.drop': 'Q', 'key.use': 'Right Button',
  'key.attack': 'Left Button', 'key.pickItem': 'Middle Button', 'key.chat': 'T', 'key.playerlist': 'Tab', 'key.command': '/',
  'key.socialInteractions': 'P', 'key.screenshot': 'F2', 'key.togglePerspective': 'F5', 'key.smoothCamera': 'Not Bound',
  'key.fullscreen': 'F11', 'key.spectatorOutlines': 'Not Bound', 'key.advancements': 'L', 'key.saveToolbarActivator': 'C',
  'key.loadToolbarActivator': 'X', 'key.hotbar.1': '1', 'key.hotbar.2': '2', 'key.hotbar.3': '3', 'key.hotbar.4': '4',
  'key.hotbar.5': '5', 'key.hotbar.6': '6', 'key.hotbar.7': '7', 'key.hotbar.8': '8', 'key.hotbar.9': '9'
})

/**
 * Component.getString() of a vanilla client without mods: text as is; keybind -> vanilla key name, unknown id -> the id;
 * translatable -> the translation if `translate(key)` knows it, else `fallback`, else the key; then `extra` in order.
 */
export function componentString(c: Component, translate: (key: string) => string | undefined = () => undefined): string {
  if (c === null || c === undefined) return ''
  if (typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean') return String(c)
  if (Array.isArray(c)) return c.map((x) => componentString(x, translate)).join('')
  if (typeof c !== 'object') return ''
  const o = c as Record<string, any>
  let s = ''
  if (o.text !== undefined) s += String(o.text)
  else if (o.keybind !== undefined) s += VANILLA_KEY_NAMES[String(o.keybind)] ?? String(o.keybind)
  else if (o.translate !== undefined) {
    const key = String(o.translate)
    const known = translate(key)
    if (known !== undefined) {
      const args = Array.isArray(o.with) ? o.with.map((x: Component) => componentString(x, translate)) : []
      let i = 0
      s += known.replace(/%(?:(\d+)\$)?s/g, (_m, n) => (n ? args[Number(n) - 1] : args[i++]) ?? '')
    } else s += o.fallback !== undefined ? String(o.fallback) : key
  }
  if (Array.isArray(o.extra)) s += o.extra.map((x: Component) => componentString(x, translate)).join('')
  return s
}

/** prismarine-nbt simplify (kept local so the module has no runtime dependency). */
export function simplifyNbt(data: any): any {
  if (data === null || typeof data !== 'object') return data
  if (typeof data.type === 'string' && 'value' in data) {
    const { type, value } = data
    if (type === 'compound') return Object.fromEntries(Object.entries(value ?? {}).map(([k, v]) => [k, simplifyNbt(v)]))
    if (type === 'list') return Array.isArray(value?.value) ? value.value.map((v: any) => simplifyNbt({ type: value.type, value: v })) : []
    return value
  }
  return data
}

export interface SignUpdate { location: { x: number; y: number; z: number }; isFrontText: boolean; text1: string; text2: string; text3: string; text4: string }

export interface SignClient {
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
  write(name: string, params: any): void
}

const posKey = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`

/** Görev 44 B2: a human needs time to type; only a sign nobody edits is closed unchanged after this long. */
export const SIGN_IDLE_CLOSE_MS = 10_000

/** Uninstall function of the sign editor; `claim` is called when the bot writes that sign itself. */
export type SignEditorHandle = (() => void) & {
  /** The bot answers this sign itself (bot.updateSign): drops the pending automatic close. True if one was pending. */
  claim(location: { x: number; y: number; z: number }): boolean
}

/**
 * Görev 44 B2: wraps `bot.updateSign` so that a sign the bot writes itself is not answered a second time (with the old
 * text) by the automatic close. The claim happens after the call went out; a call that throws claims nothing.
 */
export function claimOnUpdateSign(bot: { updateSign?: (...args: any[]) => any }, editor: Pick<SignEditorHandle, 'claim'>): boolean {
  const original = bot.updateSign
  if (typeof original !== 'function') return false
  if ((original as any).__mcaiSignClaim) return true // already wrapped: never claim twice
  const wrapped = function (this: unknown, block: any, ...rest: any[]) {
    const result = original.call(bot, block, ...rest)
    try { if (block?.position) editor.claim(block.position) } catch { /* best effort */ }
    return result
  }
  ;(wrapped as any).__mcaiSignClaim = true
  bot.updateSign = wrapped
  return true
}

/**
 * G�rev 45 item 5: mineflayer loads its plugins on the tick after createBot (`inject_allowed`, lib/loader.js), and
 * blocks.js only then defines `bot.updateSign`; wrapping at createBot time found nothing (claim count stayed 0). So:
 * wrap at once if `updateSign` is already there, otherwise when the plugins are ready (`inject_allowed`, listened to
 * after mineflayer's own plugin loader, so its plugins are injected by then). If it is still missing, retry a few times
 * (`opts.maxRetries`, default 5, `opts.retryMs` apart, default 0 = next timer tick) and then leave the bot alone.
 * Installed at most once per bot.
 */
export function installSignClaimWhenReady(
  bot: { updateSign?: (...args: any[]) => any; once?: (event: string, listener: () => void) => unknown },
  editor: Pick<SignEditorHandle, 'claim'>,
  opts: { retryMs?: number; maxRetries?: number } = {}
): void {
  const retryMs = opts.retryMs ?? 0
  const maxRetries = opts.maxRetries ?? 5
  const attempt = (retriesLeft: number): void => {
    if (claimOnUpdateSign(bot, editor)) return
    if (retriesLeft <= 0) return
    const timer: any = setTimeout(() => attempt(retriesLeft - 1), retryMs)
    timer.unref?.()
  }
  if (typeof bot.updateSign === 'function') { attempt(0); return }
  bot.once?.('inject_allowed', () => attempt(maxRetries))
}

/**
 * B. Returns an uninstall function (with `claim`, see SignEditorHandle). `closeDelayMs`: the next client tick after the
 * sign block is gone (vanilla closes the screen in SignEditScreen.tick); `idleCloseMs` (default 10 s): a sign that
 * stays is closed unchanged, like pressing Done. Görev 44: the bot's own bot.updateSign cancels that pending close.
 */
export function installVanillaSignEditor(client: SignClient, opts: {
  translate?: (key: string) => string | undefined
  onSent?: (update: SignUpdate, why: 'replaced' | 'removed' | 'idle') => void
  closeDelayMs?: number
  idleCloseMs?: number
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
} = {}): SignEditorHandle {
  const timers = opts.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as any) }
  const closeDelayMs = opts.closeDelayMs ?? 50
  const idleCloseMs = opts.idleCloseMs ?? SIGN_IDLE_CLOSE_MS
  const texts = new Map<string, any>()
  let open: { location: { x: number; y: number; z: number }; key: string; front: boolean; timer?: unknown } | null = null

  const close = (why: 'replaced' | 'removed' | 'idle'): void => {
    if (!open) return
    const current = open
    open = null
    if (current.timer !== undefined) timers.clear(current.timer)
    const nbt = texts.get(current.key)
    const side = current.front ? nbt?.front_text : nbt?.back_text
    const messages: unknown[] = Array.isArray(side?.messages) ? side.messages : []
    const line = (i: number): string => componentString(parseLine(messages[i]), opts.translate)
    const update: SignUpdate = { location: current.location, isFrontText: current.front, text1: line(0), text2: line(1), text3: line(2), text4: line(3) }
    try { client.write('update_sign', update) } catch { /* connection gone: nothing to answer */ }
    opts.onSent?.(update, why)
  }
  const onTile = (packet: any): void => {
    if (!packet?.location) return
    const value = simplifyNbt(packet.nbtData)
    if (value && (value.front_text || value.back_text)) texts.set(posKey(packet.location), value)
  }
  const onOpen = (packet: any): void => {
    if (!packet?.location) return
    close('replaced')
    const key = posKey(packet.location)
    const front = packet.isFrontText !== false
    open = { location: { x: packet.location.x, y: packet.location.y, z: packet.location.z }, key, front }
    open.timer = timers.set(() => { if (open?.key === key) close('idle') }, idleCloseMs)
  }
  const onBlock = (packet: any): void => {
    if (!open || !packet?.location || posKey(packet.location) !== open.key) return
    if (packet.type !== 0) return
    const key = open.key
    if (open.timer !== undefined) timers.clear(open.timer)
    open.timer = timers.set(() => { if (open?.key === key) close('removed') }, closeDelayMs)
  }
  const claim = (location: { x: number; y: number; z: number }): boolean => {
    if (!open || posKey(location) !== open.key) return false
    if (open.timer !== undefined) timers.clear(open.timer)
    open = null
    return true
  }
  client.on('tile_entity_data', onTile)
  client.on('open_sign_entity', onOpen)
  client.on('block_change', onBlock)
  const uninstall = (): void => {
    if (open?.timer !== undefined) timers.clear(open.timer)
    open = null
    client.removeListener('tile_entity_data', onTile)
    client.removeListener('open_sign_entity', onOpen)
    client.removeListener('block_change', onBlock)
  }
  return Object.assign(uninstall, { claim })
}

/** A sign line may be an NBT component (simplified object), a JSON string or plain text. */
function parseLine(line: unknown): Component {
  if (typeof line !== 'string') return line
  const t = line.trim()
  if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
    try { return JSON.parse(t) } catch { return line }
  }
  return line
}

// ------------------------------------------------------------------ C. join queue

export interface QueueInfo { position: number; total?: number; etaSec?: number; at: number; text: string }

/**
 * Görev 44 D3: the known queue formats, each matched against the WHOLE line (`^...$`). A player's chat line that merely
 * contains such a phrase ("<Ali> Sıran: 12", "[Discord] Ali: Sıran: 5/9", "Ali » sıran: 3") is not a queue line.
 * Group 1 = position, 2 = total, 3 = what follows the position (checked below: only the server's own time estimate).
 */
const QUEUE_TAIL = String.raw`(?:\s*[-–—|,;(]\s*(.+?)\)?)?`
const QUEUE_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`^(?:s[ıi]raya\s+al[ıi]nd[ıi]n[.!]?\s+)?s[ıi]ran\s*:?\s*(\d+)(?:\s*\/\s*(\d+))?${QUEUE_TAIL}$`, 'i'),
  new RegExp(String.raw`^s[ıi]rada(?:ki)?\s+(?:yerin|konumun)\s*:?\s*(\d+)(?:\s*\/\s*(\d+))?${QUEUE_TAIL}$`, 'i'),
  new RegExp(String.raw`^position\s+in\s+(?:the\s+)?queue\s*(?:is)?\s*:?\s*#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?${QUEUE_TAIL}$`, 'i'),
  new RegExp(String.raw`^queue\s+position\s*:?\s*#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?${QUEUE_TAIL}$`, 'i'),
  new RegExp(String.raw`^you\s+are\s+(?:now\s+)?#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?\s+in\s+(?:the\s+)?queue[.!]?${QUEUE_TAIL}$`, 'i')
]
const QUEUE_ETA = /^(?:tahmini\s+s[üu]re|eta|estimated(?:\s+time)?|kalan\s+s[üu]re)\s*:?\s*(.+)$/i

/** Seconds from "12 dk 2 sn", "1 sa 3 dk", "10m 47s", "5 min", "2 hours". */
export function parseDuration(text: string): number | undefined {
  const re = /(\d+)\s*(saat|sa|hours?|hrs?|h|dakika|dk|minutes?|mins?|m|saniye|sn|seconds?|secs?|s)\b/gi
  let total = 0
  let found = false
  for (const m of text.matchAll(re)) {
    const n = Number(m[1])
    const unit = (m[2] ?? "").toLowerCase()
    found = true
    if (/^(saat|sa|h)/.test(unit)) total += n * 3600
    else if (/^(dakika|dk|min|m)/.test(unit)) total += n * 60
    else total += n
  }
  return found ? total : undefined
}

/** A queue line from the server (system chat / action bar), or undefined. The whole line must be a known queue format. */
export function parseQueueMessage(text: string, now = Date.now()): QueueInfo | undefined {
  const t = String(text ?? '').replace(/§./g, '').replace(/\s+/g, ' ').trim()
  if (!t || t.length > 300) return undefined
  if (!/s[ıi]ra|queue/i.test(t)) return undefined
  for (const re of QUEUE_PATTERNS) {
    const m = re.exec(t)
    if (!m) continue
    const position = Number(m[1])
    if (!Number.isFinite(position) || position < 0) continue
    let etaSec: number | undefined
    if (m[3] !== undefined) {
      const eta = QUEUE_ETA.exec(m[3].trim())
      if (!eta) continue // something else after the number: not the server's queue line
      etaSec = parseDuration(eta[1] ?? '')
    }
    const total = m[2] !== undefined ? Number(m[2]) : undefined
    return { position, ...(total !== undefined ? { total } : {}), ...(etaSec !== undefined ? { etaSec } : {}), at: now, text: t }
  }
  return undefined
}

/**
 * C. Tracks the queue on one connection. Görev 44 D3/D4: queue lines count only before the first real `spawn`; the queue
 * ends on exactly two events, `onSpawn()` (mineflayer's `spawn`) and `onEnd()` (end / kick). A respawn, and silence of any
 * length, do not end it: the last queue line stays, with its age (`ageSec`), until one of the two events.
 */
export class QueueTracker {
  private info: QueueInfo | undefined
  private entered = false
  constructor(private readonly now: () => number = Date.now) {}
  onText(text: string): QueueInfo | undefined {
    if (this.entered) return undefined
    const q = parseQueueMessage(text, this.now())
    if (q) this.info = q
    return q
  }
  /** The real spawn: the player is in the game. True if a queue was shown until now. */
  onSpawn(): boolean {
    const was = this.info !== undefined
    this.entered = true
    this.info = undefined
    return was
  }
  /** The connection ended (end / kick): nothing of this queue is valid any more. */
  onEnd(): void {
    this.entered = true
    this.info = undefined
  }
  current(): (QueueInfo & { ageSec: number }) | undefined {
    if (!this.info) return undefined
    return { ...this.info, ageSec: Math.max(0, Math.round((this.now() - this.info.at) / 1000)) }
  }
  clear(): void { this.onEnd() }
}

export interface QueueBot {
  on(event: string, listener: (...args: any[]) => void): unknown
  once(event: string, listener: (...args: any[]) => void): unknown
}

/**
 * Görev 44 D4: wires a QueueTracker to one bot. System / action-bar text (never player chat) feeds it; the real `spawn`
 * and the end of the connection (`end`, `kicked`) end it. `onEnd` lets the owner drop its reference (body.serverQueue).
 */
export function trackServerQueue(bot: QueueBot, queue: QueueTracker, hooks: { log?: (line: string) => void; onEnd?: () => void } = {}): void {
  bot.on('messagestr', (message: string, position?: string) => {
    if (position === 'chat') return
    const q = queue.onText(message)
    if (q) hooks.log?.(`server queue ${queueSummary(q)}`)
  })
  bot.once('spawn', () => { if (queue.onSpawn()) hooks.log?.('server queue over: spawned in the game') })
  let ended = false
  const end = (): void => {
    if (ended) return
    ended = true
    queue.onEnd()
    hooks.onEnd?.()
  }
  bot.once('end', end)
  bot.once('kicked', end)
}

/** "Sunucu sırası: 647/711, ~11 dk" style summary for status lines. */
export function queueSummary(q: Pick<QueueInfo, 'position' | 'total' | 'etaSec'>): string {
  const pos = q.total !== undefined ? `${q.position}/${q.total}` : String(q.position)
  return q.etaSec !== undefined ? `${pos}, ~${Math.max(1, Math.round(q.etaSec / 60))} dk` : pos
}
