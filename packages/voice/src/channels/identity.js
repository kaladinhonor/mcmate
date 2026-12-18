// Chat channel identity on the bridge side (same rule as supervisor event-queue.ts chatPersonFor; the supervisor
// checks again and does not trust the bridge). Exact `people[].identities.<channel>` match on the id part of the
// userRef; display names are never used.
// Görev 20 C12 + W12 contract: `web:panel` is the person with `identities.web: "panel"`; when nobody claims a web identity
// it is the owner (the panel is guarded by the local key), the same rule as the supervisor (event-queue.ts) and the hub.
// Strict mode (panel is a guest without an explicit mapping): MCMATE_WEB_PANEL_OWNER_FALLBACK=0.
// Görev 20 A36(3): only the roles owner / trusted / friend (or no role = friend) are people; "Guest", typos or unknown
// roles are guests (the supervisor validates the schema, the bridge reads the raw file).
import { gorunenAdTemizle, MISAFIR } from '../discord-identity.js';

const people = (s) => (Array.isArray(s?.people) ? s.people.filter((p) => p && typeof p.minecraftName === 'string' && p.minecraftName) : []);
const MEMBER_ROLES = new Set(['owner', 'trusted', 'friend']);
/** A36(3): is this settings person a member (not a guest)? Missing role = friend. */
export const isMember = (p) => !!p && (p.role === undefined || p.role === null || MEMBER_ROLES.has(p.role));

/** @returns {object|undefined} the settings person, or undefined (unknown or guest). */
export function personByUserRef(settings, userRef) {
  if (typeof userRef !== 'string') return undefined;
  const i = userRef.indexOf(':');
  if (i <= 0) return undefined;
  const channel = userRef.slice(0, i);
  const id = userRef.slice(i + 1);
  if (!id) return undefined;
  const list = people(settings);
  let p = list.find((x) => {
    const ids = x.identities && typeof x.identities === 'object' ? x.identities : null;
    return !!ids && Object.prototype.hasOwnProperty.call(ids, channel) && typeof ids[channel] === 'string' && ids[channel] === id;
  });
  if (!p && channel === 'discord') p = list.find((x) => x.discordId && String(x.discordId) === id);
  if (!p && userRef === 'web:panel' && process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK !== '0' && !list.some((x) => x.identities?.web)) p = list.find((x) => x.role === 'owner');
  return isMember(p) ? p : undefined;
}

/** {arkadas, user, displayName?} in the same shape as discord-identity.js kimlikBul (istekIsle input). */
export function chatIdentity(settings, userRef, displayName) {
  const p = personByUserRef(settings, userRef);
  if (p) return { arkadas: true, user: p.minecraftName };
  const g = { arkadas: false, user: MISAFIR };
  const ad = gorunenAdTemizle(displayName);
  if (ad) g.displayName = ad;
  return g;
}

/** Telegram ids allowed to DM the bot: channels.telegram.allowedUsers + people[].identities.telegram (non-guests). */
export function telegramAllowedUsers(settings, extra = []) {
  const out = new Set();
  for (const v of [...(settings?.channels?.telegram?.allowedUsers ?? []), ...extra]) if (/^\d{1,20}$/.test(String(v))) out.add(String(v));
  for (const p of people(settings)) {
    const v = p.identities?.telegram;
    if (isMember(p) && typeof v === 'string' && /^\d{1,20}$/.test(v)) out.add(v);
  }
  return out;
}
