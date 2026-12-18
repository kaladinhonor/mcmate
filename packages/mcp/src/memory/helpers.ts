// Location kind labels and chat event marking. Moved from memory.ts (Gorev 16).
import type { WorldEvent } from '../contracts.js'
import type { LocationKind } from './types.js'

export const kindAliases: Record<LocationKind, string> = {
  base: 'us ev home base',
  chest: 'sandik depo chest storage',
  farm: 'tarla ciftlik farm',
  portal: 'portal gecit',
  poi: 'yer nokta poi'
}

export const kindTitles: Record<LocationKind, string> = {
  base: 'Üsler',
  chest: 'Sandıklar / depolar',
  farm: 'Çiftlikler',
  portal: 'Portallar',
  poi: 'Diğer yerler'
}

/** Chat/whisper events reach the model only marked and shortened (A06-6). */
export function markChatEvent(event: WorldEvent, friends: Set<string>): WorldEvent {
  if (event.type !== 'chat' && event.type !== 'whisper') return event
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const message = String(payload.message ?? '')
  const friend = !!event.subject && friends.has(event.subject.toLowerCase()) && payload.identityVerified !== false
  return {
    ...event,
    payload: { ...payload, message: message.length > 200 ? `${message.slice(0, 200)}…` : message, untrusted: true, friend }
  }
}
