// Görev 29 Z06: what minecraft_library_add may write into the knowledge library. Notes are shared game knowledge, so a
// title/summary naming a known player (owner, friends, the bot, players on the server) or holding a position
// (coordinates, a /tp target) is refused before anything is written, and the stored source URL loses its ?query,
// #fragment and user:pass@ part. Pure functions: the MCP tool and KnowledgeLibrary.addNote can both call them.

export type NoteProblemKind = 'player_name' | 'coordinates'
export type NoteField = 'title' | 'summary' | 'license' | 'url'

export interface NoteCheckProblem {
  code: 'LIBRARY_PERSONAL_DATA'
  found: NoteProblemKind
  field: NoteField
  /** What was found and what to do; never repeats the name or the numbers. */
  message: string
}

export interface NoteCheckInput {
  title: string
  /** The summary (the text that is stored). */
  text: string
  /** Free-text license the caller gave (stored in the front matter). */
  license?: string
  /** Source URL: its host name and path are checked, for player names. */
  url?: string
  /** Known player names (owner, friends, the bot, players online); names shorter than 3 characters are ignored. */
  names?: Iterable<string | undefined | null>
}

const NUM = '-?\\d{1,7}'
const DEC = '-?\\d{1,7}(?:[.,]\\d+)?'
const SEP = '(?:\\s*[,;/]\\s*|\\s+)'
/** A run of bare integers ("55 66 77", "55, 66, 77", "100/64/-200"); not part of a longer number, a version or a percentage. */
const NUM_RUN = new RegExp(`(?<![\\w.,/-])${NUM}(?:${SEP}${NUM})*(?![\\w%/]|[.,]\\d)`, 'g')
/**
 * What right before a triple makes it a position: a position word ("at 1 2 3", "coords 1, 2, 3"), a bracket
 * ("(1, 2, 3)") or a player-name-shaped word ("TestUser 1 2 3", "Steve_99: 1 2 3": inner capital, digit or underscore).
 */
const POS_CONTEXT = /(?:\b(?:at|to|near|coords?|coordinates?|koordinat\w*|konum\w*|pos|position|location)|[@([])\s*$/i
const NAME_CONTEXT = /\b\w*(?:[a-z][A-Z]|[A-Za-z]\d|[A-Za-z0-9]_[A-Za-z0-9])\w*\s*:?\s*$/
/** "29,999,984" is one number (thousands separators), not three. */
const THOUSANDS = /(?<![\d.,])\d{1,3}(?:,\d{3})+(?![\d,]|\.\d)/g
/** F3 screen: "XYZ: 55.500 / 66.00000 / 77.500". */
const F3_XYZ = new RegExp(`\\bxyz\\s*:?\\s*${DEC}\\s*[/,\\s]\\s*${DEC}\\s*[/,\\s]\\s*${DEC}`, 'i')
/** One labelled axis: "x=55", "X: 55", "z -340" (a lone "3 x 3" never has both x and z). */
const AXIS = new RegExp(`(?<![\\w.])([xz])\\s*[:=]?\\s*(${DEC})(?![\\w])`, 'gi')
/** A teleport/spawn command with an absolute target: "/tp @s 1 2 3", "/teleport Name 10 20 30". */
const TP = new RegExp(`/(?:tp|teleport|tppos|spawnpoint|setworldspawn)\\b[^\\n]*?(?<![~^\\d.-])${NUM}\\s+${NUM}\\s+${NUM}(?![\\w.])`, 'i')

/** Text as it is read: NFKC (full-width digits/letters), no zero-width or soft-hyphen characters, U+2212 as "-". */
export function normalizeNoteText (text: string): string {
  return String(text ?? '').normalize('NFKC').replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '').replace(/\u2212/g, '-')
}

/**
 * True if the text holds an obvious position. Game facts with numbers ("Y=-64 ... 320", "1.21.4", "3x3", "29,999,984",
 * "1, 16, 64", "9 25 49 81") pass. Three bare numbers are a position after a position word, a name-shaped word or in
 * brackets; without
 * one, a space or "/" triple is a position unless it counts up from 0 ("16 32 64"), a comma list only when it holds a
 * negative number and does not count up. Four or more numbers are a list.
 */
export function hasCoordinates (text: string): boolean {
  const raw = normalizeNoteText(text)
  // V4: "at 120,100,340" / "(250,100,300)" are positions written without spaces, not one number: three groups whose
  // middle one is a plausible height (100-320) stay three numbers when a position word, a bracket or a name precedes.
  const s = raw.replace(THOUSANDS, (m: string, off: number) => {
    const g = m.split(',')
    const before = raw.slice(0, off).replace(/-$/, '')
    if (g.length === 3 && /^[1-3]\d\d$/.test(g[1]!) && Number(g[1]) <= 320 && (POS_CONTEXT.test(before) || NAME_CONTEXT.test(before))) return m
    return m.replace(/,/g, '')
  })
  if (TP.test(s) || F3_XYZ.test(s)) return true
  const axes = new Set<string>()
  for (const m of s.matchAll(AXIS)) axes.add(m[1]!.toLowerCase())
  if (axes.has('x') && axes.has('z')) return true
  for (const m of s.matchAll(NUM_RUN)) {
    const nums = m[0].match(/-?\d+/g)!
    if (nums.length !== 3) continue
    // Small lists ("2 3 4") are counts; a position has at least two numbers with 2+ digits or a minus sign.
    if (nums.filter((n) => n.startsWith('-') || n.length >= 2).length < 2) continue
    const before = s.slice(0, m.index)
    if (POS_CONTEXT.test(before) || NAME_CONTEXT.test(before)) return true
    const v = nums.map(Number)
    const ascending = v[0]! < v[1]! && v[1]! < v[2]!
    const negative = v.some((n) => n < 0)
    if (/[,;]/.test(m[0]) ? negative && !ascending : negative || !ascending) return true
  }
  return false
}

function escapeRegExp (s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Distinct usable names (trimmed, 3+ characters), longest first. */
export function usableNames (names: Iterable<string | undefined | null> = []): string[] {
  const out = new Map<string, string>()
  for (const raw of names) {
    const n = String(raw ?? '').trim()
    if (n.length >= 3 && !out.has(n.toLowerCase())) out.set(n.toLowerCase(), n)
  }
  return [...out.values()].sort((a, b) => b.length - a.length)
}

/** True if text names one of the players as a whole word (letter case ignored; "TestUsers" is not "TestUser"). */
export function mentionsName (text: string, names: readonly string[]): boolean {
  const s = normalizeNoteText(text)
  // Markdown emphasis "_Name_" / "__Name__": the outer underscores are no part of a name ("Name_2" stays one word).
  const plain = s.replace(/(?<![A-Za-z0-9_])_+(?=[A-Za-z0-9])|(?<=[A-Za-z0-9])_+(?![A-Za-z0-9_])/g, ' ')
  return names.some((n) => {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(normalizeNoteText(n))}(?![A-Za-z0-9_])`, 'i')
    return re.test(s) || re.test(plain)
  })
}

/** The host name and the decoded path of a URL (both are checked for player names). */
function urlPath (url: string | undefined): string {
  if (!url) return ''
  try {
    const u = new URL(url)
    let p = u.pathname
    try { p = decodeURIComponent(p) } catch { /* keep it encoded */ }
    return `${u.hostname} ${p}`
  } catch { return '' }
}

const FIELD_WORD: Record<NoteField, string> = { title: 'title', summary: 'summary', license: 'license', url: 'source URL' }

function problem (found: NoteProblemKind, field: NoteField): NoteCheckProblem {
  const what = found === 'player_name' ? 'a player name (a known player: owner, friend, this bot or someone on the server)' : 'coordinates (a position in a world)'
  const fix = field === 'url'
    ? 'Use the URL of a general page about the topic, not a page about a player.'
    : 'Remove player names and coordinates and rewrite it as general game knowledge (for example "piglins barter for gold ingots", not who did it or where).'
  return {
    code: 'LIBRARY_PERSONAL_DATA',
    found,
    field,
    message: `LIBRARY_PERSONAL_DATA: the ${FIELD_WORD[field]} contains ${what}; nothing was stored. The library keeps only general Minecraft knowledge. ${fix} Then call minecraft_library_add again. Keep personal or server-specific details in memory instead.`
  }
}

/** null when the note may be stored; otherwise what was found (without echoing it) and what to do. */
export function checkNoteText (input: NoteCheckInput): NoteCheckProblem | null {
  const names = usableNames(input.names ?? [])
  const fields: Array<[NoteField, string]> = [['title', input.title], ['summary', input.text], ['license', input.license ?? '']]
  for (const [field, text] of fields) if (names.length && mentionsName(text, names)) return problem('player_name', field)
  const path = urlPath(input.url)
  if (names.length && path && mentionsName(path, names)) return problem('player_name', 'url')
  for (const [field, text] of fields) if (hasCoordinates(text)) return problem('coordinates', field)
  return null
}

/** The source URL as stored: no ?query, no #fragment, no user:pass@. A string that is no URL comes back unchanged. */
export function cleanSourceUrl (url: string): string {
  let u: URL
  try { u = new URL(String(url ?? '').trim()) } catch { return url }
  u.search = ''
  u.hash = ''
  u.username = ''
  u.password = ''
  return u.toString()
}
