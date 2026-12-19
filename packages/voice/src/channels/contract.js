// @ts-check
// Channel contract helpers shared by the gateway, the adapters and the contract test.
export const CHANNEL_ID = /^[a-z][a-z0-9_-]{1,23}$/;
export const CAPABILITY_KEYS = Object.freeze(['text', 'voiceNotes', 'liveVoice', 'dm', 'groups']);
export const MAX_REPLY_TO = 256;
/** Max chat text forwarded to the supervisor (event-queue.ts MAX_TEXT). */
export const MAX_TEXT = 600;

/**
 * Checks a ChannelEvent emitted by an adapter. Returns an error string or null.
 * Rules: channel matches the adapter, userRef = "<channel>:<id>", replyTo is a string ≤256 bytes whose prefix is the
 * channel, text or audio present, isDirect/mentioned booleans. displayName is informational only.
 */
export function channelEventError(e, channelId) {
  if (!e || typeof e !== 'object') return 'event must be an object';
  if (e.channel !== channelId) return 'channel mismatch';
  if (typeof e.userRef !== 'string' || !e.userRef.startsWith(channelId + ':') || !/^[a-z][a-z0-9_-]{1,23}:\S{1,128}$/.test(e.userRef)) return 'userRef invalid';
  if (typeof e.replyTo !== 'string' || !e.replyTo.startsWith(channelId + ':') || Buffer.byteLength(e.replyTo, 'utf8') > MAX_REPLY_TO || /[\u0000-\u001f\u007f]/.test(e.replyTo)) return 'replyTo invalid';
  const hasText = typeof e.text === 'string' && e.text.trim().length > 0;
  const hasAudio = !!e.audio && typeof e.audio === 'object';
  if (!hasText && !hasAudio) return 'text or audio required';
  if (typeof e.isDirect !== 'boolean') return 'isDirect must be boolean';
  if (e.mentioned !== undefined && typeof e.mentioned !== 'boolean') return 'mentioned must be boolean';
  if (e.displayName !== undefined && typeof e.displayName !== 'string') return 'displayName must be a string';
  return null;
}

/** "telegram:12345" → { channel: 'telegram', chatId: '12345' }; invalid → null. */
export function parseReplyTo(replyTo) {
  if (typeof replyTo !== 'string' || Buffer.byteLength(replyTo, 'utf8') > MAX_REPLY_TO) return null;
  const i = replyTo.indexOf(':');
  if (i <= 0) return null;
  const channel = replyTo.slice(0, i);
  const chatId = replyTo.slice(i + 1);
  if (!CHANNEL_ID.test(channel) || !chatId || /[\s\u0000-\u001f]/.test(chatId)) return null;
  return { channel, chatId };
}

/**
 * Replaces every secret value (and Telegram-style `bot<id>:<token>` URL parts) with ***.
 * Used for every log line and error message an adapter produces.
 */
export function maskSecrets(text, secrets = []) {
  let s = String(text ?? '');
  for (const v of secrets) if (typeof v === 'string' && v.length >= 4) s = s.split(v).join('***');
  return s.replace(/bot\d{3,}:[A-Za-z0-9_-]{10,}/g, 'bot***');
}

/** Shortens chat text for the supervisor (MAX_TEXT) and strips control characters. */
export function cleanText(text, max = MAX_TEXT) {
  // Görev 20 A16(3): satır sonları boşluğa çevrilir (dış sohbette "\n[discord] Sahip (...): ..." sahte satırı taklidi);
  // eski davranış (satır sonu korunur): MCMATE_KEEP_NEWLINES=1.
  const t = String(text ?? '');
  const duz = process.env.MCMATE_KEEP_NEWLINES === '1' ? t : t.replace(/[\r\n\t\u0085\u2028\u2029]/g, ' ');
  return duz.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
}
