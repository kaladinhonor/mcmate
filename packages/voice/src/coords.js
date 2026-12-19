// Görev 31 (C5): the Discord coordinate mask (`privacy.coordinates.discord`, default true = coordinates may go to
// Discord). The bridge is the only process that writes to Discord in both modes, so the setting is applied here:
// when it is false, every text the bridge sends to Discord (text channel, private message, command answer, speech in
// the voice channel) passes maskCoordinates, and the model-free "where are you" answer declines (quick-reply.js).
//
// Twin of the MCP rule in minecraft-agent-mcp/src/chat-safety.ts (normalizeChatForSafety + containsCoordinates,
// the current reading; the MCAI_CHAT_SAFETY_LEGACY reading is not copied). Keep the patterns equal:
// tools/test/g31-coords-contract.test.mjs checks both copies on one sample set.
// The rule is pattern based: it catches the usual written forms, not a position spelt out in words.
import { voiceLanguage } from './settings.js';

/** Same cleaning as chat-safety.ts normalizeChatForSafety (format codes, control/zero-width/bidi, whitespace). */
export function normalizeForCoordinates(message) {
  return String(message ?? '')
    .replace(/§./gsu, '')
    .replace(/§/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NUMBER = String.raw`[-+]?\d{1,8}(?:[.,]\d+)?`;
const SEP = String.raw`(?:\s*[,;/|]\s*|\s+)`;
const KEYWORDS = String.raw`(?:koordinat|kordinat|coord(?:inate)?s?|konum(?:um)?|cords?|xyz)`;
const THREE_NUMBERS = String.raw`(^|[^\w.])${NUMBER}${SEP}${NUMBER}${SEP}${NUMBER}(?![\w])`;
const AXIS_PAIR = String.raw`\bx\s*[:=]?\s*${NUMBER}\b[\s\S]{0,24}?\bz\s*[:=]?\s*${NUMBER}`;
const AXIS_PAIR_ZX = String.raw`\bz\s*[:=]?\s*${NUMBER}\b[\s\S]{0,24}?\bx\s*[:=]?\s*${NUMBER}`;
const KEYWORD_NUMBERS = String.raw`(${KEYWORDS}\s*[:=]?\s*)${NUMBER}${SEP}${NUMBER}`;

const FIND = [new RegExp(THREE_NUMBERS), new RegExp(AXIS_PAIR, 'i'), new RegExp(AXIS_PAIR_ZX, 'i'), new RegExp(KEYWORD_NUMBERS, 'i')];

/** True when the text looks like it carries a position (three numbers, an x/z pair, a keyword and two numbers). */
export function containsCoordinates(text) {
  const value = normalizeForCoordinates(text);
  return FIND.some((re) => re.test(value));
}

/** One replacement round: the matched numbers become `mask`; the text around them is kept. */
function maskRound(s, mask) {
  return s
    .replace(new RegExp(THREE_NUMBERS, 'g'), (_m, before) => `${before}${mask}`)
    .replace(new RegExp(AXIS_PAIR, 'gi'), mask)
    .replace(new RegExp(AXIS_PAIR_ZX, 'gi'), mask)
    .replace(new RegExp(KEYWORD_NUMBERS, 'gi'), (_m, keyword) => `${keyword}${mask}`);
}

function maskAll(s, mask) {
  for (let i = 0; i < 4; i++) {
    const next = maskRound(s, mask);
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * The text with every coordinate replaced by `mask`. Text without coordinates comes back unchanged. When the numbers
 * are split by format codes or invisible characters, the cleaned text is masked instead; if even that still reads as
 * coordinates, only the mask is returned (closed side).
 */
export function maskCoordinates(text, mask = COORDINATE_MASKS.en) {
  const raw = String(text ?? '');
  if (!containsCoordinates(raw)) return raw;
  const kept = maskAll(raw, mask);
  if (!containsCoordinates(kept)) return kept;
  const cleaned = maskAll(normalizeForCoordinates(raw), mask);
  return containsCoordinates(cleaned) ? mask : cleaned;
}

/** What stands in for a removed position, by language (same fallback as feedback-text.js: unknown → English). */
export const COORDINATE_MASKS = Object.freeze({ tr: '[konum gizli]', en: '[position hidden]' });
export const coordinateMask = (lang) => COORDINATE_MASKS[String(lang ?? '').trim().toLowerCase().split(/[-_]/)[0]] ?? COORDINATE_MASKS.en;

/** privacy.coordinates.discord: only the boolean false (the schema type) keeps coordinates out of Discord. */
export const discordCoordinatesAllowed = (settings) => settings?.privacy?.coordinates?.discord !== false;

/**
 * The function every Discord output of the bridge passes its text through: identity when coordinates are allowed
 * (the default), otherwise maskCoordinates with the mask in the configured language (voice.language > language).
 */
export function discordTextFilter(settings) {
  if (discordCoordinatesAllowed(settings)) return (text) => text;
  const mask = coordinateMask(voiceLanguage(settings));
  return (text) => maskCoordinates(text, mask);
}
