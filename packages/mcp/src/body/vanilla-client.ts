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

/**
 * B. Returns an uninstall function. `closeDelayMs`: the next client tick after the sign block is gone (vanilla closes
 * the screen in SignEditScreen.tick); `idleCloseMs`: a sign that stays is closed unchanged, like pressing Done.
 */
export function installVanillaSignEditor(client: SignClient, opts: {
  translate?: (key: string) => string | undefined
  onSent?: (update: SignUpdate, why: 'replaced' | 'removed' | 'idle') => void
  closeDelayMs?: number
  idleCloseMs?: number
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
} = {}): () => void {
  const timers = opts.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as any) }
  const closeDelayMs = opts.closeDelayMs ?? 50
  const idleCloseMs = opts.idleCloseMs ?? 1500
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
  client.on('tile_entity_data', onTile)
  client.on('open_sign_entity', onOpen)
  client.on('block_change', onBlock)
  return () => {
    if (open?.timer !== undefined) timers.clear(open.timer)
    open = null
    client.removeListener('tile_entity_data', onTile)
    client.removeListener('open_sign_entity', onOpen)
    client.removeListener('block_change', onBlock)
  }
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

const QUEUE_PATTERNS: readonly RegExp[] = [
  /s[ıi]ran\s*:?\s*(\d+)(?:\s*\/\s*(\d+))?/i,
  /s[ıi]rada(?:ki)?\s+(?:yerin|konumun)?\s*:?\s*(\d+)(?:\s*\/\s*(\d+))?/i,
  /position\s+in\s+(?:the\s+)?queue\s*(?:is)?\s*:?\s*#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?/i,
  /queue\s+position\s*:?\s*#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?/i,
  /you\s+are\s+(?:now\s+)?#?(\d+)(?:\s*(?:\/|of)\s*(\d+))?\s+in\s+(?:the\s+)?queue/i
]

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

/** A queue line from the server (system chat / action bar), or undefined. */
export function parseQueueMessage(text: string, now = Date.now()): QueueInfo | undefined {
  const t = String(text ?? '').replace(/§./g, '').trim()
  if (!t || t.length > 300) return undefined
  if (!/s[ıi]ra|queue/i.test(t)) return undefined
  for (const re of QUEUE_PATTERNS) {
    const m = re.exec(t)
    if (!m) continue
    const position = Number(m[1])
    if (!Number.isFinite(position) || position < 0) continue
    const total = m[2] !== undefined ? Number(m[2]) : undefined
    const etaPart = /(?:tahmini\s+s[üu]re|eta|estimated(?:\s+time)?|kalan\s+s[üu]re)\s*:?\s*(.+)$/i.exec(t)
    const etaSec = etaPart ? parseDuration(etaPart[1] ?? "") : undefined
    return { position, ...(total !== undefined ? { total } : {}), ...(etaSec !== undefined ? { etaSec } : {}), at: now, text: t }
  }
  return undefined
}

/**
 * C. Tracks the queue on one connection. Queued while queue lines keep coming; over when the proxy moves the player
 * on (a respawn after the last queue line) or when no line came for `staleMs`.
 */
export class QueueTracker {
  private info: QueueInfo | undefined
  constructor(private readonly staleMs = 90_000, private readonly now: () => number = Date.now) {}
  onText(text: string): QueueInfo | undefined {
    const q = parseQueueMessage(text, this.now())
    if (q) this.info = q
    return q
  }
  onRespawn(): boolean {
    if (!this.info) return false
    // A respawn within a moment of a queue line is the queue world itself; later it is the move to the server.
    if (this.now() - this.info.at < 2_000) return false
    this.info = undefined
    return true
  }
  current(): QueueInfo | undefined {
    if (this.info && this.now() - this.info.at > this.staleMs) this.info = undefined
    return this.info
  }
  clear(): void { this.info = undefined }
}

/** "Sunucu sırası: 647/711, ~11 dk" style summary for status lines. */
export function queueSummary(q: Pick<QueueInfo, 'position' | 'total' | 'etaSec'>): string {
  const pos = q.total !== undefined ? `${q.position}/${q.total}` : String(q.position)
  return q.etaSec !== undefined ? `${pos}, ~${Math.max(1, Math.round(q.etaSec / 60))} dk` : pos
}
