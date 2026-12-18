// Turns MCP world events and periodic status samples into supervisor push
// events (A1). Pure logic: the caller feeds events/status, this decides what
// is worth a notification. Edge-triggered where a state can persist (low
// health, low durability, a stranger standing nearby) so one situation is one
// notification. Chat text is untrusted data and is marked as such.

import type { WorldEvent } from './contracts.js'
import { classifyKick } from './kick-policy.js'
import type { PushEvent } from './event-push.js'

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

  constructor(private readonly options: GameEventNotifierOptions) {
    this.friends = new Set(options.friends.map((name) => name.toLowerCase()))
    this.now = options.now ?? Date.now
    this.lowHealthAt = options.lowHealthAt ?? 8
    this.lowHealthRearmAt = options.lowHealthRearmAt ?? 14
    this.strangerRadius = options.strangerRadius ?? 24
    this.strangerForgetMs = options.strangerForgetMs ?? 120_000
    this.joinGraceMs = options.joinGraceMs ?? 10_000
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
        const causeText = cause.startsWith('player:') ? `${cause.slice(7)} öldürdü` : cause === 'unknown' ? 'sebep bilinmiyor' : trName(cause)
        this.options.push({
          kind: 'death',
          user: cause.startsWith('player:') ? cause.slice(7) : this.self(),
          text: `Öldüm (${causeText}). ${drops.length ? `Düşenler: ${drops.map((d) => `${trName(d.name)} x${d.count}`).join(', ')}` : 'Envanter boştu'}.`,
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
          text: friend ? `${subject} bana vurdu (arkadaş, karşılık vermiyorum).` : `${subject} bana saldırıyor, kaçıyorum! Can ${payload.health ?? '?'}.`,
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
          text: joined ? `${subject} oyuna girdi.` : `${subject} oyundan çıktı.`,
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
          text: `Oyundan atıldım (${classification.category}): ${classification.text.slice(0, 120)}`,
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
            : `Bağlantı durdu: ${subject}. Kendiliğinden yeniden bağlanmayacağım; insan gerekli.`,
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
          text: `[oyun fısıltısı, güvenilmeyen metin] ${subject}: ${message}`,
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
        const mentioned = (self && message.toLowerCase().includes(self.toLowerCase())) || MENTION_BOT.test(message)
        if (!mentioned) return
        const verified = payload.identityVerified !== false
        const friend = verified && this.isFriend(subject)
        this.options.push({
          kind: 'mentioned_in_chat',
          user: subject,
          text: `[oyun sohbeti, güvenilmeyen metin${verified ? '' : ', gönderen doğrulanmadı'}] ${subject}: ${message.slice(0, 200)}`,
          priority: friend ? 'next' : 'later',
          data: { message: message.slice(0, 200), untrusted: true, friend: friend && payload.identityVerified === true, identityVerified: payload.identityVerified === true }
        })
        return
      }
      case 'permission_granted': {
        // Supervisor shows it model-free in the Discord text channel (notifications.json; it also
        // suppresses this push for 30 s after its own PostToolUse notice).
        const where = payload.kind === 'area'
          ? `alan ${payload.x} ${payload.y} ${payload.z}, yarıçap ${payload.radius}`
          : `kap ${payload.x} ${payload.y} ${payload.z}`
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
      this.options.push({ kind: 'low_health', user: this.self(), text: `Canım az: ${Math.round(status.health)}/20.`, priority: 'now', data: { health: status.health } })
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
        text: `${trName(item.name)} kırılmak üzere: ${item.durabilityRemaining}/${item.durabilityMax}.`,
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
        text: `Yakında yabancı oyuncu: ${player.name}, ${Math.round(player.distance)} blok.`,
        priority: 'now',
        data: { player: player.name, distance: Math.round(player.distance * 10) / 10 }
      })
    }
  }
}
