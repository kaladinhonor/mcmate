// Görev 33 (D01): the one rule that opens a grant_permission request, in code, not left to the model. Only a sentence
// whose intent is explicit permission opens it ("sandığı kullanabilirsin", "eve girebilirsin", "izin veriyorum",
// "al kullan", "you can use the chest", "go ahead and take it"). This is positive recognition (an allow list): small
// talk, a question, a greeting, a command, "stop" or "leave the game" open nothing, and a sentence with a negation
// ("sandığı kullanma", "izin vermiyorum", "don't take it") opens nothing either. The bot never asks back for a
// confirmation. A sentence that names a place from memory (mark_location: "evin sandığı") binds the request to it.
// Twin files with the same text: supervisor/src/grant-intent.ts and minecraft-agent-mcp/src/grant-intent.ts (the
// packages do not import each other). tools/test/g33-grant-intent.test.mjs holds both to the shared sentence set
// tools/test/fixtures/grant-corpus.json and checks that the two files are the same.

/** Lower case, Turkish letters folded to ASCII, apostrophes joined ("don't" → "dont", "Botley'e" → "botleye"). */
function grantFold (text: string): string {
  return String(text ?? '')
    .toLocaleLowerCase('tr-TR')
    .replace(/[ıİ]/g, 'i').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/['’`´]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const IZIN_FIIL = '(?:kullan|gir|al|ac|kir|kaz|boz|yik|topla|tasi|koy|yerlestir|degistir|dokun|elle|kes|insa ed)'
/** Turkish and English sentences of explicit permission (on folded text). */
const IZIN_KALIP: readonly RegExp[] = [
  new RegExp(`\\b${IZIN_FIIL}(?:a|e|ya|ye)bilir(?:sin|siniz)\\b`),
  /\bizin (?:veriyorum|verdim|veriyoruz|verdik|veririm)\b/,
  /\b(?:iznin|izniniz) (?:var|tamam)\b/,
  /\b(?:izinlisin|izinlisiniz|serbestsin|serbestsiniz)\b/,
  /\b(?:al|alip) kullan\b/,
  /\b(?:kullansana|alsana)\b/,
  /\bsenin olsun\b/,
  /\byou (?:can|may|could) (?:now )?(?:go ahead and )?(?:use|take|have|open|enter|break|mine|dig|build|borrow|grab|access|touch|move|keep|get|loot|chop|cut|place|put|come in|go in|go inside|come inside)\b/,
  /\byou(?:re| are) (?:now )?(?:allowed|free|welcome) to\b/,
  /\b(?:feel free|go ahead|help yourself|permission granted)\b/,
  /\b(?:its|it is|thats|that is|theyre|they are) (?:all )?yours\b/,
  /\bi (?:give|grant) you (?:my )?(?:permission|access)\b/,
  /\byou (?:have|got) (?:my )?permission\b/,
  /\bi (?:allow|permit) (?:you|it|that)\b/
]
/** A negation anywhere in the message closes it (a wrong "no" only means asking again; a wrong "yes" is a grant). */
const IZIN_OLUMSUZ: readonly RegExp[] = [
  /\b(?:degil|yok|sakin|asla|hayir|yasak|olmaz|istemiyorum|vermiyorum|vermem|veremem|verme)\b/,
  new RegExp(`\\b${IZIN_FIIL}(?:ma|me)(?:yin|yiniz|yasin|yesin)?\\b`),
  /\b[a-z]+(?:amaz|emez)(?:sin|siniz|lar|ler)?\b/,
  /\b(?:not|never|no|nope|dont|cant|cannot|wont|mustnt|shouldnt|isnt|arent|nobody|nothing)\b/
]
/** A question asks; it does not permit ("kullanabilir misin", "can you use the chest?"). */
const IZIN_SORU = /\b(?:mi|mu|misin|musun|miyim|muyum|misiniz|musunuz|miyiz|muyuz)\b/
const IZIN_SORU_EN = /^(?:can|could|may|will|would|should|do|does|did|are|is|shall) (?:i|you|we)\b/

/** Does this message carry explicit permission (Görev 33 D01)? No model, no confirmation question. */
export function isGrantSentence (message: string): boolean {
  const clauses = String(message ?? '').split(/(?<=[.!?;\n])/)
  const folded = clauses.map((c) => ({ text: grantFold(c), question: /\?\s*$/.test(c) }))
  if (folded.some((c) => IZIN_OLUMSUZ.some((re) => re.test(c.text)))) return false
  return folded.some((c) => c.text !== '' && !c.question && !IZIN_SORU.test(c.text) && !IZIN_SORU_EN.test(c.text) && IZIN_KALIP.some((re) => re.test(c.text)))
}

/** A named place from memory (mark_location / the locations table). */
export interface GrantPlace { name: string, x: number, y: number, z: number, dimension?: string }

/** Turkish case and possessive endings after a place name ("evin", "eve", "evdeki", "sandığı"), English "s". */
const YER_EKI = /^(?:|i|u|a|e|in|un|im|um|de|da|te|ta|den|dan|ten|tan|ye|ya|yi|yu|nin|nun|deki|daki|teki|taki|imiz|umuz|iniz|unuz|ler|lar|leri|lari|lerin|larin|si|su|sin|sun|nde|nda|ne|na|ni|nu|ndan|nden|ndeki|ndaki|ini|unu|ina|une|ine|una|inda|inde|indaki|indeki|s)$/
const YUMUSAMA: Readonly<Record<string, string>> = { k: '[kg]', p: '[pb]', t: '[td]', c: '[c]' }

/** Does message word `m` stand for place-name word `t` (with an ending, and k→ğ, p→b, t→d softening)? */
function placeWord (m: string, t: string): boolean {
  if (m === t) return true
  if (t.length < 2) return false
  const last = t.slice(-1)
  const base = YUMUSAMA[last] ? t.slice(0, -1) : t
  if (!m.startsWith(base)) return false
  let rest = m.slice(base.length)
  if (YUMUSAMA[last]) {
    if (!new RegExp(`^${YUMUSAMA[last]}`).test(rest)) return false
    rest = rest.slice(1)
  }
  return YER_EKI.test(rest)
}

/**
 * The place a grant sentence names, or undefined (none, or two different places tie). The longest name wins
 * ("ana sandık" before "ev"); every word of the name must stand in the message in a row.
 */
export function grantPlaceIn (message: string, places: readonly GrantPlace[]): GrantPlace | undefined {
  const tok = grantFold(message).split(' ').filter(Boolean)
  let best: GrantPlace | undefined
  let bestLen = 0
  let tie = false
  for (const p of places ?? []) {
    const name = grantFold(p?.name ?? '').split(' ').filter(Boolean)
    const len = name.join(' ').length
    if (!name.length || len < 2) continue
    let found = false
    for (let i = 0; i + name.length <= tok.length && !found; i++) found = name.every((w, j) => placeWord(tok[i + j]!, w))
    if (!found) continue
    if (len > bestLen) { best = p; bestLen = len; tie = false } else if (len === bestLen && best && (best.x !== p.x || best.y !== p.y || best.z !== p.z)) tie = true
  }
  return tie ? undefined : best
}

/** How far (blocks) from the named place's center a grant bound to it may be: the largest area radius. */
export const GRANT_PLACE_RADIUS = 16

/** The dimension part of a place or grant ('' = not given); same folding as the spot key. */
function placeDimension (dimension: unknown): string {
  return String(dimension ?? '').trim().toLowerCase().replace(/^minecraft:/, '')
}

/**
 * A grant for a request that named a place must be at that place: within GRANT_PLACE_RADIUS blocks of its center and,
 * when both are given, in its dimension. Returns the refusal, or undefined. No coordinates in the message.
 */
export function grantPlaceDenial (place: GrantPlace | undefined, input: { x: unknown, y: unknown, z: unknown, dimension?: unknown }): string | undefined {
  if (!place) return undefined
  const xyz = [input.x, input.y, input.z]
  if (!xyz.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'x, y and z must be numbers.'
  const [x, y, z] = xyz as number[]
  const away = Math.hypot(x! - place.x, y! - place.y, z! - place.z)
  const dim = placeDimension(input.dimension)
  const placeDim = placeDimension(place.dimension)
  if (away <= GRANT_PLACE_RADIUS && (!dim || !placeDim || dim === placeDim)) return undefined
  return `This request named the place "${place.name}": the permission must be at that place (within ${GRANT_PLACE_RADIUS} blocks of it, same dimension). Look it up with find_location, or ask them again for another place.`
}
