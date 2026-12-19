// Görev 37 B3: the sender UUID of an incoming whisper that arrives without one.
// On an offline-mode Paper server `/msg <bot> <text>` reaches the bot as a `profileless_chat` packet (chat type
// minecraft:msg_command_incoming). minecraft-protocol turns it into `playerChat` WITHOUT a sender UUID, so the A06-7
// check (sender UUID -> tab list) could never verify a whisper and every whisper was dropped as unverified.
// The packet's `name` field is the sender's display name written by the server; the player only controls the message
// text, which is a separate field. Vanilla puts a show_entity hover on that name with the player's UUID. This reads
// that UUID; the caller still resolves it through the tab list (verifiedSenderName) and the friend list decides.

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/** prismarine-nbt typed values ({type, value}) to plain values; plain values pass through. */
function plain (v: unknown, depth = 0): unknown {
  if (depth > 8 || v === null || typeof v !== 'object') return v
  const o = v as Record<string, unknown>
  if (typeof o.type === 'string' && 'value' in o && Object.keys(o).length === 2) {
    if (o.type === 'compound') return plain(o.value, depth + 1)
    if (o.type === 'list') {
      const l = o.value as { value?: unknown } | undefined
      return Array.isArray(l?.value) ? l.value.map((x) => plain(x, depth + 1)) : []
    }
    return o.value
  }
  if (Array.isArray(v)) return v.map((x) => plain(x, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(o)) out[k] = plain(x, depth + 1)
  return out
}

function uuidFrom (v: unknown): string | undefined {
  if (typeof v === 'string') {
    if (!UUID.test(v)) return undefined
    const h = v.replace(/-/g, '').toLowerCase()
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
  }
  if (Array.isArray(v) && v.length === 4 && v.every((n) => Number.isInteger(n))) {
    const h = v.map((n: number) => (n >>> 0).toString(16).padStart(8, '0')).join('')
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
  }
  return undefined
}

const isPlayerType = (t: unknown): boolean => t === undefined || t === 'minecraft:player' || t === 'player'

/**
 * UUID of the player who whispered to the bot, from a `profileless_chat` packet; undefined when the chat type is not
 * an incoming whisper (minecraft:msg_command_incoming) or the name carries no player UUID.
 * @param registry bot.registry (chatFormattingById, the same lookup mineflayer uses to render the line)
 */
export function whisperSenderUuid (registry: unknown, packet: unknown): string | undefined {
  const p = packet as { type?: unknown, name?: unknown } | null
  if (!p || typeof p !== 'object') return undefined
  const t = p.type as { chatType?: unknown } | number | undefined
  const index = typeof t === 'object' && t !== null ? t.chatType : t
  const formats = (registry as { chatFormattingById?: Record<string, { name?: unknown }> } | null)?.chatFormattingById
  const typeName = typeof index === 'number' ? formats?.[index]?.name : undefined
  if (typeof typeName !== 'string' || !/(^|:)msg_command_incoming$/.test(typeName)) return undefined
  let name: unknown = p.name
  if (typeof name === 'string') {
    try { name = JSON.parse(name) } catch { return undefined }
  }
  const c = plain(name) as Record<string, unknown> | undefined
  if (!c || typeof c !== 'object') return undefined
  const hover = (c.hover_event ?? c.hoverEvent) as Record<string, unknown> | undefined
  if (!hover || typeof hover !== 'object' || hover.action !== 'show_entity') return undefined
  // 1.21.5+: {action, id: <entity type>, uuid, name}; 1.16-1.21.4: {action, contents: {type, id: <uuid>, name}}
  if (hover.uuid !== undefined) return isPlayerType(hover.id) ? uuidFrom(hover.uuid) : undefined
  const contents = hover.contents as Record<string, unknown> | undefined
  if (contents && typeof contents === 'object') return isPlayerType(contents.type) ? uuidFrom(contents.id) : undefined
  return undefined
}
