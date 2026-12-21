// Turns MCP world events and periodic status samples into supervisor push
// events (A1). Pure logic: the caller feeds events/status, this decides what
// is worth a notification. Edge-triggered where a state can persist (low
// health, low durability, a stranger standing nearby) so one situation is one
// notification. Chat text is untrusted data and is marked as such.

import type { WorldEvent } from './contracts.js'
import { classifyKick } from './kick-policy.js'
import type { PushEvent } from './event-push.js'
import { isStopRequest } from './plugin-mode-events.js'

export interface NotifierStatus {
  health: number
  lifeState?: string
  dimension?: string
  position?: { x: number; y: number; z: number }
  heldItem?: string | null
  inventory: Array<{ name: string; count: number; slot: number; durabilityMax?: number; durabilityRemaining?: number }>
  equipment?: Record<string, { name: string; slot: number; durabilityMax?: number; durabilityRemaining?: number } | null>
  /** Players in line of sight only (human-equivalent perception). */
  visiblePlayers: Array<{ name: string; distance: number }>
}

export interface GameEventNotifierOptions {
  friends: string[]
  botName: () => string | undefined
  push: (event: Omit<PushEvent, 'source'>) => void
  now?: () => number
  lowHealthAt?: number
  lowHealthRearmAt?: number
  strangerRadius?: number
  /** A stranger must be out of sight this long before a new notification. */
  strangerForgetMs?: number
  /** Tab-list fill right after (re)connecting is not "joined". */
  joinGraceMs?: number
  /**
   * Text language (the install `language` setting): 'tr*' = Turkish, anything else = English. Default: the
   * MCMATE_LANGUAGE variable. Both launchers write it from the settings (supervisor/src/settings/runtime.ts
   * settingsMcpEnv; schema default `en` when `language` is not set): the supervisor always (standalone mode), the
   * plugin launcher (tools/mcmate/mcp-launch.mjs) whenever it reads a settings file and the supervisor is built. When
   * the variable is absent altogether (the MCP started by hand, by an older launcher, or plugin mode without settings
   * or build) the text is English (Görev 38 EK: Turkish only when chosen; it used to stay Turkish). An empty value
   * counts as absent.
   */
  language?: string
  /**
   * Görev 36: the names the bot answers to besides its account name (settings `botName` and voice wake words). They
   * count as a mention in game chat, as whole words only. Default: the MCMATE_BOT_NAMES variable (comma list) that
   * both launchers write from the settings (supervisor/src/settings/runtime.ts settingsMcpEnv).
   */
  callNames?: () => string[]
}

/** Görev 36: MCMATE_BOT_NAMES ("Mate, Arkadaş") as a name list; empty or unset = none. */
export function botNamesFromEnv(raw = process.env.MCMATE_BOT_NAMES): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

/** Görev 36: `name` occurs in `message` as a whole word (Unicode letters/digits around it end the match). */
function namedIn(message: string, name: string): boolean {
  const esc = name.toLocaleLowerCase('tr').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, 'u').test(message.toLocaleLowerCase('tr'))
}

/** Event/status text per language. Same placeholders and wording as before for 'tr'. */
interface GameText {
  deathBy: (killer: string) => string
  deathUnknown: string
  died: (cause: string, drops: string[]) => string
  hitFriend: (who: string) => string
  attacking: (who: string, health: unknown) => string
  joined: (who: string) => string
  left: (who: string) => string
  kicked: (category: string, reason: string) => string
  stopped: (state: string) => string
  whisper: (who: string, message: string) => string
  chat: (who: string, message: string, verified: boolean) => string
  area: (x: unknown, y: unknown, z: unknown, radius: unknown) => string
  container: (x: unknown, y: unknown, z: unknown) => string
  lowHealth: (health: number) => string
  breaking: (item: string, left: unknown, max: unknown) => string
  stranger: (who: string, distance: number) => string
}

const TEXT_TR: GameText = {
  deathBy: (killer) => `${killer} öldürdü`,
  deathUnknown: 'sebep bilinmiyor',
  died: (cause, drops) => `Öldüm (${cause}). ${drops.length ? `Düşenler: ${drops.join(', ')}` : 'Envanter boştu'}.`,
  hitFriend: (who) => `${who} bana vurdu (arkadaş, karşılık vermiyorum).`,
  attacking: (who, health) => `${who} bana saldırıyor, kaçıyorum! Can ${health ?? '?'}.`,
  joined: (who) => `${who} oyuna girdi.`,
  left: (who) => `${who} oyundan çıktı.`,
  kicked: (category, reason) => `Oyundan atıldım (${category}): ${reason}`,
  stopped: (state) => state === 'stopped_queue_timeout'
    ? 'Sunucunun giriş sırası bekleme sınırını aştı, sıradan çıktım (stopped_queue_timeout). Yeniden sıraya girmek için mcmate\'i yeniden başlat; süreyi MCMATE_QUEUE_WAIT_MIN (dakika) ayarlar.'
    : `Bağlantı durdu: ${state}. Kendiliğinden yeniden bağlanmayacağım; insan gerekli.`,
  whisper: (who, message) => `[oyun fısıltısı, güvenilmeyen metin] ${who}: ${message}`,
  chat: (who, message, verified) => `[oyun sohbeti, güvenilmeyen metin${verified ? '' : ', gönderen doğrulanmadı'}] ${who}: ${message}`,
  area: (x, y, z, radius) => `alan ${x} ${y} ${z}, yarıçap ${radius}`,
  container: (x, y, z) => `kap ${x} ${y} ${z}`,
  lowHealth: (health) => `Canım az: ${health}/20.`,
  breaking: (item, left, max) => `${item} kırılmak üzere: ${left}/${max}.`,
  stranger: (who, distance) => `Yakında yabancı oyuncu: ${who}, ${distance} blok.`
}

const TEXT_EN: GameText = {
  deathBy: (killer) => `killed by ${killer}`,
  deathUnknown: 'cause unknown',
  died: (cause, drops) => `I died (${cause}). ${drops.length ? `Dropped: ${drops.join(', ')}` : 'Inventory was empty'}.`,
  hitFriend: (who) => `${who} hit me (friend, not hitting back).`,
  attacking: (who, health) => `${who} is attacking me, fleeing! Health ${health ?? '?'}.`,
  joined: (who) => `${who} joined the game.`,
  left: (who) => `${who} left the game.`,
  kicked: (category, reason) => `I was kicked (${category}): ${reason}`,
  stopped: (state) => state === 'stopped_queue_timeout'
    ? 'The server join queue took longer than the wait limit, I left the queue (stopped_queue_timeout). Restart mcmate to queue again; MCMATE_QUEUE_WAIT_MIN (minutes) sets the limit.'
    : `Connection stopped: ${state}. I will not reconnect on my own; a human is needed.`,
  whisper: (who, message) => `[game whisper, untrusted text] ${who}: ${message}`,
  chat: (who, message, verified) => `[game chat, untrusted text${verified ? '' : ', sender not verified'}] ${who}: ${message}`,
  area: (x, y, z, radius) => `area ${x} ${y} ${z}, radius ${radius}`,
  container: (x, y, z) => `container ${x} ${y} ${z}`,
  lowHealth: (health) => `Low health: ${health}/20.`,
  breaking: (item, left, max) => `${item} about to break: ${left}/${max}.`,
  stranger: (who, distance) => `Stranger nearby: ${who}, ${distance} blocks.`
}

function gameText(language: string | undefined): GameText {
  // Unset or empty MCMATE_LANGUAGE = English (see GameEventNotifierOptions.language); the launchers set it from the settings.
  const lang = (language ?? process.env.MCMATE_LANGUAGE ?? '').trim()
  return /^tr\b/i.test(lang) ? TEXT_TR : TEXT_EN
}

const MENTION_BOT = /(?:^|[^a-zçğıöşü0-9_])bot(?:a|u|un|tan|ta|la|lar|cuk|cum|um)?(?![a-zçğıöşü0-9_])/i

export function lowDurability(item: { durabilityMax?: number; durabilityRemaining?: number }): boolean {
  const max = Number(item.durabilityMax ?? 0)
  const left = Number(item.durabilityRemaining)
  if (!(max > 0) || !Number.isFinite(left)) return false
  return left <= Math.max(3, Math.floor(max * 0.1))
}

const trName = (name: string): string => name.replace(/_/g, ' ')

export class GameEventNotifier {
  private readonly friends: Set<string>
  private readonly now: () => number
  private readonly lowHealthAt: number
  private readonly lowHealthRearmAt: number
  private readonly strangerRadius: number
  private readonly strangerForgetMs: number
  private readonly joinGraceMs: number
  private lowHealthArmed = true
  private readonly lowItems = new Set<string>()
  private readonly strangersSeen = new Map<string, number>()
  private connectedAt = 0
  private readonly text: GameText

  constructor(private readonly options: GameEventNotifierOptions) {
    this.friends = new Set(options.friends.map((name) => name.toLowerCase()))
    this.now = options.now ?? Date.now
    this.lowHealthAt = options.lowHealthAt ?? 8
    this.lowHealthRearmAt = options.lowHealthRearmAt ?? 14
    this.strangerRadius = options.strangerRadius ?? 24
    this.strangerForgetMs = options.strangerForgetMs ?? 120_000
    this.joinGraceMs = options.joinGraceMs ?? 10_000
    this.text = gameText(options.language)
  }

  isFriend(name: string | undefined): boolean {
    return !!name && this.friends.has(name.toLowerCase())
  }

  private self(): string {
    return this.options.botName() ?? 'bot'
  }

  private isSelf(name: string | undefined): boolean {
    const self = this.options.botName()
    return !!name && !!self && name.toLowerCase() === self.toLowerCase()
  }

  /** Call when a (re)connection completed. */
  markConnected(at = this.now()): void {
    this.connectedAt = at
    this.strangersSeen.clear()
  }

  handleEvent(event: WorldEvent): void {
    const payload = (event.payload ?? {}) as Record<string, any>
    const subject = event.subject ?? ''
    switch (event.type) {
      case 'death': {
        const cause = String(payload.cause ?? 'unknown')
        const counts = new Map<string, number>()
        const carried = [...((payload.inventory ?? []) as Array<{ name: string; count: number }>), ...((payload.equipment?.worn ?? []) as Array<{ name: string; count: number }>)]
        for (const item of carried) counts.set(item.name, (counts.get(item.name) ?? 0) + Number(item.count ?? 0))
        const drops = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => ({ name, count }))
        const causeText = cause.startsWith('player:') ? this.text.deathBy(cause.slice(7)) : cause === 'unknown' ? this.text.deathUnknown : trName(cause)
        this.options.push({
          kind: 'death',
          user: cause.startsWith('player:') ? cause.slice(7) : this.self(),
          text: this.text.died(causeText, drops.map((d) => `${trName(d.name)} x${d.count}`)),
          priority: 'now',
          data: { cause, position: event.position, dimension: payload.dimension ?? event.dimension, drops, itemKinds: counts.size }
        })
        this.lowHealthArmed = true
        return
      }
      case 'attacked_by_player': {
        if (this.isSelf(subject)) return
        const friend = this.isFriend(subject)
        this.options.push({
          kind: 'attacked_by_player',
          user: subject,
          text: friend ? this.text.hitFriend(subject) : this.text.attacking(subject, payload.health),
          priority: 'now',
          data: { attacker: subject, friend, health: payload.health, distance: payload.distance }
        })
        return
      }
      case 'player_joined':
      case 'player_left': {
        if (!this.isFriend(subject) || this.isSelf(subject)) return
        // Tab-list fill arrives while connecting (before markConnected): connectedAt 0 = not connected yet.
        if (event.type === 'player_joined' && (this.connectedAt === 0 || this.now() - this.connectedAt < this.joinGraceMs)) return
        const joined = event.type === 'player_joined'
        this.options.push({
          kind: joined ? 'friend_joined' : 'friend_left',
          user: subject,
          text: joined ? this.text.joined(subject) : this.text.left(subject),
          priority: 'later',
          data: { player: subject }
        })
        return
      }
      case 'kicked': {
        const classification = classifyKick(subject)
        this.options.push({
          kind: 'kick',
          user: this.self(),
          text: this.text.kicked(classification.category, classification.text.slice(0, 120)),
          priority: 'now',
          data: { category: classification.category, reason: classification.text.slice(0, 300), reconnect: classification.reconnect }
        })
        return
      }
      case 'connection_stopped': {
        this.options.push({
          kind: 'connection_stopped',
          user: this.self(),
          // Gorev 10: the self-quit carries its own short friend text (self-quit.ts selfQuitFriendText) before the detail.
          text: subject === 'stopped_selfquit' && payload.reason
            ? String(payload.reason).replace(/\s*\(.*$/, '').slice(0, 200)
            : this.text.stopped(subject),
          priority: 'now',
          data: { state: subject, category: payload.category, reason: payload.reason }
        })
        return
      }
      case 'connection_end':
      case 'connection_lost': {
        // A reconnect refills the tab list before markConnected(); treat it as connecting again.
        this.connectedAt = 0
        return
      }
      case 'whisper': {
        // A06-7: a sender name parsed from plugin-formatted text (no player_chat
        // UUID) is not a verified friend.
        if (!this.isFriend(subject) || this.isSelf(subject) || payload.identityVerified === false) return
        const message = String(payload.message ?? '').slice(0, 200)
        this.options.push({
          kind: 'whisper',
          user: subject,
          text: this.text.whisper(subject, message),
          priority: 'next',
          // Only an explicit true opens anything downstream (supervisor permission window, Gorev 5 P7).
          data: { message, untrusted: true, friend: true, identityVerified: payload.identityVerified === true }
        })
        return
      }
      case 'chat': {
        if (!subject || this.isSelf(subject)) return
        const message = String(payload.message ?? '')
        const self = this.options.botName()
        const callNames = this.options.callNames?.() ?? botNamesFromEnv()
        const mentioned = (self && namedIn(message, self)) || MENTION_BOT.test(message) || callNames.some((n) => namedIn(message, n)) // Codex 8: account name as a whole word too
        // Görev 36 (live smoke test): a verified friend's in-game "stop" counts without the bot's name (KARARLAR: a
        // verified friend's in-game "dur" is model-free). Before, an unnamed "dur" never left the MCP. The supervisor
        // still decides (identity, role, its own stop recogniser); a line that is not a stop stays out as before.
        const stop = !mentioned && payload.identityVerified === true && this.isFriend(subject) && isStopRequest(message, [self ?? '', ...callNames])
        if (!mentioned && !stop) return
        const verified = payload.identityVerified !== false
        const friend = verified && this.isFriend(subject)
        this.options.push({
          kind: 'mentioned_in_chat',
          user: subject,
          text: this.text.chat(subject, message.slice(0, 200), verified),
          priority: friend ? 'next' : 'later',
          data: { message: message.slice(0, 200), untrusted: true, friend: friend && payload.identityVerified === true, identityVerified: payload.identityVerified === true }
        })
        return
      }
      case 'permission_granted': {
        // Supervisor shows it model-free in the Discord text channel (notifications.json; it also
        // suppresses this push for 30 s after its own PostToolUse notice).
        const where = payload.kind === 'area'
          ? this.text.area(payload.x, payload.y, payload.z, payload.radius)
          : this.text.container(payload.x, payload.y, payload.z)
        this.options.push({
          kind: 'permission_granted',
          user: subject || '?',
          text: `${where}${payload.dimension ? ` (${String(payload.dimension).replace(/^minecraft:/, '')})` : ''}`,
          priority: 'later',
          data: { id: payload.id, kind: payload.kind, x: payload.x, y: payload.y, z: payload.z, radius: payload.radius, dimension: payload.dimension }
        })
        return
      }
      default:
    }
  }

  handleStatus(status: NotifierStatus): void {
    if (status.lifeState && status.lifeState !== 'alive') return
    // Low health: once per dip below the threshold.
    if (status.health > 0 && status.health <= this.lowHealthAt && this.lowHealthArmed) {
      this.lowHealthArmed = false
      this.options.push({ kind: 'low_health', user: this.self(), text: this.text.lowHealth(Math.round(status.health)), priority: 'now', data: { health: status.health } })
    } else if (status.health >= this.lowHealthRearmAt) {
      this.lowHealthArmed = true
    }
    // Tools/armor about to break: once per item until it is replaced or repaired.
    const items = [...status.inventory, ...Object.values(status.equipment ?? {}).filter((item): item is NonNullable<typeof item> => item != null)]
    const lowNow = new Set<string>()
    for (const item of items) {
      if (!lowDurability(item)) continue
      const key = `${item.name}@${item.slot}`
      lowNow.add(key)
      if (this.lowItems.has(key)) continue
      this.lowItems.add(key)
      this.options.push({
        kind: 'tool_low_durability',
        user: this.self(),
        text: this.text.breaking(trName(item.name), item.durabilityRemaining, item.durabilityMax),
        priority: 'later',
        data: { item: item.name, slot: item.slot, remaining: item.durabilityRemaining, max: item.durabilityMax }
      })
    }
    for (const key of [...this.lowItems]) if (!lowNow.has(key)) this.lowItems.delete(key)
    // Strangers in sight within 24 blocks; one notification per appearance.
    const at = this.now()
    for (const player of status.visiblePlayers) {
      if (this.isFriend(player.name) || this.isSelf(player.name) || player.distance > this.strangerRadius) continue
      const key = player.name.toLowerCase()
      const lastSeen = this.strangersSeen.get(key)
      this.strangersSeen.set(key, at)
      if (lastSeen !== undefined && at - lastSeen < this.strangerForgetMs) continue
      this.options.push({
        kind: 'stranger_nearby',
        user: player.name,
        text: this.text.stranger(player.name, Math.round(player.distance)),
        priority: 'now',
        data: { player: player.name, distance: Math.round(player.distance * 10) / 10 }
      })
    }
  }
}
