// A06-4 / A03-11: actions that hand items away (give, forced discard) or attach the bot to
// a player (follow) need a friend, and the item actions a request the bot actually heard:
// a chat/whisper from that friend inside a short window whose sender identity was verified
// from the signed player_chat UUID (A06-7). The model-supplied `requestedBy` alone is not
// trusted. Permissions only tighten: a missing event means "no".
import type { Body } from './contracts.js'
import { parseFriendList } from './server-profile.js'

export const FRIEND_REQUEST_WINDOW_MS = 5 * 60_000
/** Valuable items: the recipient themself must have asked very recently. */
export const VALUABLE_REQUEST_WINDOW_MS = 2 * 60_000

/** Items a player does not hand out casually (giving them needs the recipient's own, recent request). */
export const valuableItem = /diamond|netherite|emerald|_ingot$|^raw_(?:iron|gold|copper)|^(?:iron|gold|copper|lapis|redstone)_block$|totem|elytra|shulker|enchanted|_(?:pickaxe|sword|axe|shovel|hoe)$|_(?:helmet|chestplate|leggings|boots)$|^bow$|crossbow|trident|shield|mace|ender_pearl|ender_eye|blaze_rod|golden_apple|golden_carrot|nether_star|beacon|_horse_armor$|saddle|name_tag|experience_bottle|music_disc/

export const friendNames = (): string[] => parseFriendList(process.env.FRIENDS)
export const isFriend = (name: string | undefined): boolean => !!name && friendNames().includes(name.trim().toLowerCase())

export type RequestCheck = { ok: true; at: number; message: string } | { ok: false; code: 'NOT_A_FRIEND' | 'REQUEST_REQUIRED' | 'REQUEST_NOT_HEARD'; reason: string }

/** Did `requestedBy` (a friend) say something to the bot in the last `windowMs`, with a verified identity? */
export async function verifiedFriendRequest(body: Body, requestedBy: string | undefined, windowMs = FRIEND_REQUEST_WINDOW_MS, now = Date.now()): Promise<RequestCheck> {
  if (!requestedBy?.trim()) return { ok: false, code: 'REQUEST_REQUIRED', reason: 'This needs requestedBy: the friend who asked for it in chat' }
  if (!isFriend(requestedBy)) return { ok: false, code: 'NOT_A_FRIEND', reason: `${requestedBy} is not on the friend list` }
  const who = requestedBy.trim().toLowerCase()
  const events = await body.getEvents(now - windowMs)
  const heard = events.filter((event) => (event.type === 'chat' || event.type === 'whisper') && event.payload.identityVerified === true && event.subject?.toLowerCase() === who && event.at >= now - windowMs)
  const last = heard[heard.length - 1]
  if (!last) return { ok: false, code: 'REQUEST_NOT_HEARD', reason: `No verified chat from ${requestedBy} in the last ${Math.round(windowMs / 60_000)} min; ask them to say it in game first` }
  return { ok: true, at: last.at, message: String(last.payload.message ?? '') }
}
