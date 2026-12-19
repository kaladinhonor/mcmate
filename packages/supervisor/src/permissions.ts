// İzin kilitleri. Katmanlar:
//  1) tools: yerleşik araç YOK (Görev 7 B': insaatci/Agent kaldırıldı; MCMATE_BUILDER=1 eski: yalnız 'Agent')
//  2) disallowedTools: yerleşik dosya/kabuk/web araçları (ve Agent/Task) açıkça yasak
//  3) allowedTools: yalnız izin listesi otomatik onaylı; permissionMode 'default'
//     (minecraft araçları joker değil, açık liste: A06-5; grant_permission otomatik onaylı DEĞİL,
//     canUseTool'dan geçer ki süre/yarıçap sınırı ve varsayılan süre uygulanabilsin: A06-3)
//  4) canUseTool: listede olmayan her şeye 'deny' (ikinci kilit)
//  5) PreToolUse hook: izin listesi + girdide gizli klasör yolu taraması (allowedTools'u da kapsar)
import type { CanUseTool, HookCallback, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { DISCORD_TOOL_NAMES, decideDiscord, discordAllowedTools, isDiscordTool } from './discord-mcp.js'
import type { Permission } from './settings/schema.js'
import { EMAIL_PATTERN as EMAIL } from './secret-patterns.js'
import { callsForLocks, flattenRunSkillCalls, type FlatRunSkill } from './run-skill-calls.js'
import { grantPlaceDenial, type GrantPlace } from './grant-intent.js'

export const MINECRAFT_SERVER = 'minecraft'
export const BOT_SERVER = 'bot'

/**
 * ask_advisor (Görev 7 B'): Haiku'nun Sonnet danışmandan plan istemesi (advisor.ts). Oyunda etkisi yok,
 * yalnız saatlik bütçeden geçen bir danışma başlatır; araç bot sunucusunda yoksa izin listesindeki ad etkisizdir.
 * schematic_info / schematic_build (Görev 8, schematic-build.ts): indirilenler/ altındaki yapı planını okur, inşa parçası verir;
 * yerleşimler run_skill çağrısında PreToolUse kancasıyla (supervisor.ts semaGenislet) eklenir.
 * schematic_cancel (Görev 11): süren plan inşasını bırakır (alan sınırı kalkar); oyunda etkisi yok.
 */
export const BOT_TOOL_NAMES = ['say', 'notes_context', 'notes_read', 'notes_edit', 'notes_create', 'ask_advisor', 'schematic_info', 'schematic_build', 'schematic_cancel'] as const

/**
 * minecraft MCP'nin --fast modundaki araçları (Görev 4 init logu, 22 araç). Joker yerine açık liste (A06-5):
 * profilde --fast düşerse send_custom_payload, semantic_upsert, coordination_*, learning_* gibi tam mod
 * araçları otomatik onaylanmaz. Yeni araç gelirse init'te `arac_listesi_uyari` loglanır (sessiz ret değil).
 */
export const MINECRAFT_TOOL_NAMES = [
  'cancel_action',
  'catalog_search',
  'connection_status',
  'export_locations_markdown',
  'find_location',
  'grant_permission',
  'inspect_container',
  'inspect_villager',
  'knowledge_obtain',
  'list_permissions',
  'mark_location',
  'minecraft_library_add',
  'minecraft_lookup',
  'observe_summary',
  'query_blocks',
  'query_containers',
  'query_entities',
  'query_inventory',
  'query_locations',
  'quick_status',
  'recent_events',
  'revoke_permission',
  'run_skill',
  'semantic_search',
] as const

/** Otomatik onaylanmayan (canUseTool'dan geçen) minecraft araçları. */
export const CANUSETOOL_ONLY = new Set<string>(['grant_permission'])

/** init araç listesini izin listesiyle karşılaştırır (A06-5): yeni = listede yok (reddedilir), eksik = MCP vermiyor. */
export function minecraftAracFarki(initTools: readonly string[]): { yeni: string[]; eksik: string[] } {
  const p = `mcp__${MINECRAFT_SERVER}__`
  const gelen = initTools.filter((t) => t.startsWith(p)).map((t) => t.slice(p.length))
  const liste = new Set<string>(MINECRAFT_TOOL_NAMES)
  return {
    yeni: gelen.filter((t) => !liste.has(t)).sort(),
    eksik: MINECRAFT_TOOL_NAMES.filter((t) => !gelen.includes(t)),
  }
}

/**
 * insaatci alt ajanı (Sonnet, Agent aracı) Görev 7'de kaldırıldı: 0/1.519 kullanım, her istekte ~3,3K token;
 * planlamayı advisor.ts (süpervizör tetikli Sonnet) yapar. MCMATE_BUILDER=1 eski davranışa döner.
 */
export function insaatciAcik(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCMATE_BUILDER === '1'
}

export function builtinTools(env: NodeJS.ProcessEnv = process.env): string[] {
  return insaatciAcik(env) ? ['Agent'] : []
}
export const BUILTIN_TOOLS = builtinTools()

const DISALLOWED_TEMEL = [
  'Bash',
  'BashOutput',
  'KillShell',
  'PowerShell',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'WebSearch',
  'Monitor',
  'Workflow',
  'Skill',
  'TodoWrite',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
  'ReadMcpResourceDirTool',
  'CronCreate',
  'CronDelete',
  'RemoteTrigger',
  'ScheduleWakeup',
  'EnterWorktree',
  'ExitWorktree',
  'Artifact',
]

export function disallowedTools(env: NodeJS.ProcessEnv = process.env): string[] {
  return insaatciAcik(env) ? [...DISALLOWED_TEMEL] : [...DISALLOWED_TEMEL, 'Agent', 'Task']
}
export const DISALLOWED_TOOLS = disallowedTools()

export function allowedToolList(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...MINECRAFT_TOOL_NAMES.filter((t) => !CANUSETOOL_ONLY.has(t)).map((t) => `mcp__${MINECRAFT_SERVER}__${t}`),
    ...BOT_TOOL_NAMES.map((t) => `mcp__${BOT_SERVER}__${t}`),
    ...discordAllowedTools(),
    ...(insaatciAcik(env) ? ['Agent'] : []),
  ]
}

// "gizli" Türkçede sıradan bir kelime ("gizli geçit"); yalnız yol biçimi yakalanır.
const SECRET_PATTERNS = [
  /gizli\s*[\\/]/i,
  /[\\/]\s*gizli\b/i,
  /\.env\b/i,
  /ms-profil/i,
  /oyun-adi\.txt/i,
  /\.credentials/i,
  /\.claude[\\/]/i,
]

const isAgent = (n: string) => n === 'Agent' || n === 'Task' // init listesinde eski adı 'Task'

export function isToolAllowed(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isAgent(name)) return insaatciAcik(env)
  if (isDiscordTool(name)) return (DISCORD_TOOL_NAMES as readonly string[]).some((t) => name === `mcp__discord__${t}`)
  if (name.startsWith(`mcp__${MINECRAFT_SERVER}__`))
    return (MINECRAFT_TOOL_NAMES as readonly string[]).includes(name.slice(`mcp__${MINECRAFT_SERVER}__`.length))
  return (BOT_TOOL_NAMES as readonly string[]).some((t) => name === `mcp__${BOT_SERVER}__${t}`)
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    return '\u0000'
  }
}

/** Girdi içinde gizli klasöre/dosyaya işaret eden metin var mı. */
export function mentionsSecret(input: unknown): boolean {
  const s = safeJson(input)
  return s === '\u0000' || SECRET_PATTERNS.some((re) => re.test(s))
}

/** Yalnız MCMATE_BUILDER=1 iken ve yalnız bu alt ajan çağrılabilir (yerleşik general-purpose/Explore/Plan vb. kapalı). */
export const ALLOWED_SUBAGENTS = ['insaatci']

// grant_permission kilidi: izin yalnız son IZIN_PENCERE_MS içinde bizzat istekte bulunan
// kişinin adıyla verilebilir (model başka bir arkadaşın adına izin uyduramaz).
// Pencereyi YALNIZ kimliği doğrulanmış istek açar (A06-1/A06-3/A03-10): Discord ses/yazı (discordId →
// kisiler.json) ya da sohbet kanalı (people[].identities). Politika (Görev 20 C22c, bot/CLAUDE.md ile aynı):
// oyun içi fısıltı/anma, UUID doğrulanmış olsa bile izin/eşya penceresi AÇMAZ (çevrimdışı sunucuda ad taklidi,
// A2(4)). Görev 31: eski davranış bayrağı MCMATE_GAME_GRANT_WINDOW kaldırıldı (tanımlı olsa da açmaz).
//
// Görev 20 A2(3)/C22a: pencere artık küresel "ad + zaman" değil. Süpervizör her model turunda modele verilen
// olayların doğrulanmış göndericilerini kaydeder (turnBegin / turnAddEvent); grantedBy / requestedBy yalnız AKTİF
// turdaki pencere açabilen göndericiyle eşleşirse kabul edilir. Sıradan selam ve "dur"/"oyundan çık" pencere
// açmaz (C22b). Görev 31: eski 5 dk küresel pencere bayrağı (MCMATE_PERMISSION_WINDOW_LEGACY) kaldırıldı.
// Görev 31 (C2): grant_permission o kişinin turdaki EN YENİ pencere açan talebine bağlanır (windowOlayId/windowAt):
// sonraki selam ya da "dur" talebi yenilemez; talep en çok 5 dk; bir talep tek merkez (x,y,z ve boyut; aynı merkez yinelenebilir,
// kanca ve canUseTool aynı çağrıyı iki kez sorar; farklı merkez yeni talep ister).
export const IZIN_PENCERE_MS = 5 * 60 * 1000
/** expiresInMinutes verilmezse uygulanan süre (dk). */
export const IZIN_VARSAYILAN_DK = 120
/** En uzun izin süresi (dk). MCP üst sınırıyla aynı; ayar yalnız daraltabilir. */
export const IZIN_EN_COK_DK = 24 * 60
/** kind:"area" için en büyük yarıçap. MCP üst sınırıyla aynı; ayar yalnız daraltabilir. */
export const IZIN_EN_COK_YARICAP = 16

interface PencereKaydi {
  at: number
  olayId?: string
  source?: string
  /** Görev 33 (D01): an explicit permission sentence (opens the grant request, not only the item window). */
  grant?: boolean
  place?: GrantPlace
  /** The newest explicit permission sentence of this person (a later request without one keeps it). */
  grantAt?: number
  grantOlayId?: string
  grantSource?: string
  grantPlace?: GrantPlace
}
const sonIstekler = new Map<string, PencereKaydi>()
export function noteHumanRequest(user: string | undefined, now = Date.now(), meta: { olayId?: string; source?: string; grant?: boolean; place?: GrantPlace } = {}): void {
  if (!user) return
  const k = user.trim().toLowerCase()
  const onceki = sonIstekler.get(k)
  // Görev 33 (D02): the same event again, or an older one, never replaces the kept request.
  if (onceki && ((meta.olayId !== undefined && onceki.olayId === meta.olayId) || now < onceki.at)) return
  const talep = meta.grant
    ? { grantAt: now, grantOlayId: meta.olayId, grantSource: meta.source, grantPlace: meta.place }
    : onceki?.grantAt !== undefined ? { grantAt: onceki.grantAt, grantOlayId: onceki.grantOlayId, grantSource: onceki.grantSource, grantPlace: onceki.grantPlace } : {}
  sonIstekler.set(k, { at: now, ...meta, ...talep })
}

/** Aktif turdaki doğrulanmış gönderici. */
export interface TurnPrincipal {
  user: string
  perms: ReadonlySet<Permission>
  olayId: string
  source: string
  /** Bu olay izin/eşya penceresi açabilir mi (Discord/sohbet kanalı, selam/dur değil). */
  window: boolean
  at: number
  /**
   * Görev 31 / Görev 33 (D01): bu kişinin turdaki en yeni AÇIK İZİN CÜMLESİ (olay kimliği, zaman, kanal, andığı yer);
   * izin cümlesi olmayan istek, selam ya da "dur" değiştirmez.
   */
  windowOlayId?: string
  windowAt?: number
  windowSource?: string
  windowPlace?: GrantPlace
}
export type GuestPolicy = 'ignore' | 'chat' | 'basic'
/** permissions.grant ayarı (settings) → sınırlar; ayar yalnız daraltır (MCP sabitleri tavan). */
export interface GrantLimits {
  defaultMinutes: number
  maxMinutes: number
  /** Sahibin (owner) verdiği izinde en uzun süre. */
  maxLongMinutes: number
  maxRadius: number
}
export const GRANT_LIMITS_DEFAULT: Readonly<GrantLimits> = Object.freeze({
  defaultMinutes: IZIN_VARSAYILAN_DK,
  maxMinutes: IZIN_EN_COK_DK,
  maxLongMinutes: IZIN_EN_COK_DK,
  maxRadius: IZIN_EN_COK_YARICAP,
})

interface TurDurumu {
  principals: Map<string, TurnPrincipal>
  /** Turda doğrulanmamış insan (misafir) olayı var mı. */
  misafir: boolean
}
/** null: tur bağlama kapalı (süpervizör yok: doğrudan decide çağıran eski testler/araçlar). */
let tur: TurDurumu | null = null
let misafirPolitikasi: () => GuestPolicy = () => 'chat'
let grantSinirlari: () => Partial<GrantLimits> = () => ({})
let sahipMi: (user: string) => boolean = () => false

/** Süpervizör kurucusu: tur bağlamayı açar ve ayar okuyucularını verir. */
export function setTurnBinding(o: { guestPolicy?: () => GuestPolicy; grantLimits?: () => Partial<GrantLimits>; isOwner?: (user: string) => boolean } | null): void {
  if (!o) {
    tur = null
    return
  }
  tur = { principals: new Map(), misafir: false }
  if (o.guestPolicy) misafirPolitikasi = o.guestPolicy
  if (o.grantLimits) grantSinirlari = o.grantLimits
  if (o.isOwner) sahipMi = o.isOwner
}
/** Yeni model turu (boştan meşgule): önceki turun göndericileri unutulur. */
export function turnBegin(): void {
  if (tur) tur = { principals: new Map(), misafir: false }
}
/** Modele verilen olay: doğrulanmış gönderici turun yetkilisi olur; doğrulanmamış insan olayı turu misafir yapar. */
export function turnAddEvent(ev: { olayId: string; source: string; user?: string; verified: boolean; human: boolean; perms?: ReadonlySet<Permission>; window?: boolean; grant?: boolean; place?: GrantPlace; at?: number }): void {
  if (!tur || !ev.human) return
  if (!ev.verified || !ev.user) {
    tur.misafir = true
    return
  }
  const k = ev.user.trim().toLowerCase()
  const onceki = tur.principals.get(k)
  const window = ev.window === true || onceki?.window === true
  const at = ev.at ?? Date.now()
  // Görev 33 (D01): only an explicit permission sentence sets the grant request; any other message of the same person
  // keeps the old one. D02: the same event again, or an older one, never replaces it (its spot binding stays).
  const eski = onceki?.windowOlayId !== undefined ? { windowOlayId: onceki.windowOlayId, windowAt: onceki.windowAt, windowSource: onceki.windowSource, windowPlace: onceki.windowPlace } : {}
  const yeni = ev.grant === true && !(onceki?.windowOlayId !== undefined && (onceki.windowOlayId === ev.olayId || at < (onceki.windowAt ?? 0)))
  const talep = yeni ? { windowOlayId: ev.olayId, windowAt: at, windowSource: ev.source, ...(ev.place ? { windowPlace: ev.place } : {}) } : eski
  tur.principals.set(k, { user: ev.user, perms: ev.perms ?? new Set(), olayId: ev.olayId, source: ev.source, window, at, ...talep })
}
/** Test/günlük için turun özeti. */
export function turnSnapshot(): { binding: boolean; misafir: boolean; principals: TurnPrincipal[] } {
  return { binding: !!tur, misafir: tur?.misafir ?? false, principals: tur ? [...tur.principals.values()] : [] }
}
/** Test sıfırlaması: pencere ve tur bağlama (süpervizör yeniden kurulunca tekrar açılır). */
export function clearHumanRequests(): void {
  sonIstekler.clear()
  talepMerkezleri.clear()
  tur = null
  misafirPolitikasi = () => 'chat'
  grantSinirlari = () => ({})
  sahipMi = () => false
}

/**
 * `by` adına pencere açık mı (eşya kilidi). Tur bağlama açıkken: aktif turda pencere açabilen gönderici ve 5 dk
 * içinde. Kapalıyken (süpervizörsüz testler): son 5 dakikadaki doğrulanmış istek.
 */
function pencereAcik(by: unknown, now: number): boolean {
  if (typeof by !== 'string' || !by.trim()) return false
  const k = by.trim().toLowerCase()
  if (tur) {
    const p = tur.principals.get(k)
    return !!p && p.window && now - p.at <= IZIN_PENCERE_MS
  }
  const t = sonIstekler.get(k)
  return t !== undefined && now - t.at <= IZIN_PENCERE_MS
}

/**
 * Görev 31 (C2): the request `by`'s grant is bound to: its key, or undefined when there is none within 5 minutes.
 * Turn binding on: the person's newest window event in the active turn (a greeting/"stop" after it does not renew
 * it). Off (no supervisor: tests, tools): the last noted request; key = event id, else name@time.
 */
function grantTalebi(by: unknown, now: number): { key: string; source?: string; place?: GrantPlace } | undefined {
  if (typeof by !== 'string' || !by.trim()) return undefined
  const k = by.trim().toLowerCase()
  if (tur) {
    const p = tur.principals.get(k)
    if (!p || p.windowOlayId === undefined || p.windowAt === undefined || now - p.windowAt > IZIN_PENCERE_MS) return undefined
    return { key: p.windowOlayId, source: p.windowSource, place: p.windowPlace }
  }
  const t = sonIstekler.get(k)
  if (!t || t.grantAt === undefined || now - t.grantAt > IZIN_PENCERE_MS) return undefined
  return { key: t.grantOlayId ?? `${k}@${t.grantAt}`, source: t.grantSource, place: t.grantPlace }
}

/**
 * Görev 31 (C2): request key → the spot its first allowed grant used. At most 200 kept.
 * V-FIX-YETKI: the spot is the floored x,y,z AND the dimension, so the same numbers in the nether are another spot.
 * The dimension is read as written (lower case, "minecraft:" dropped); a missing one (the MCP uses the bot's dimension
 * then) is its own key: the supervisor cannot know which dimension the bot will be in when the call runs, so "current"
 * is never taken for a written dimension. Same rule as the MCP's PluginGuard.grantDenial (tools/test g31-yetki contract).
 */
const talepMerkezleri = new Map<string, string>()

/** V-FIX-YETKI: grant_permission's dimension as part of the spot key ('' = not given: the bot's current dimension). */
export function merkezBoyutu(dimension: unknown): string {
  return String(dimension ?? '').trim().toLowerCase().replace(/^minecraft:/, '')
}

function merkezKilidi(talep: string, g: Record<string, unknown>): PermissionResult | null {
  const xyz = [g.x, g.y, g.z]
  if (!xyz.every((v) => typeof v === 'number' && Number.isFinite(v))) return { behavior: 'deny', message: 'x, y and z must be numbers.' }
  const merkez = `${(xyz as number[]).map((v) => Math.floor(v)).join(',')}@${merkezBoyutu(g.dimension)}`
  const kayitli = talepMerkezleri.get(talep)
  if (kayitli === undefined) {
    talepMerkezleri.set(talep, merkez)
    if (talepMerkezleri.size > 200) talepMerkezleri.delete(talepMerkezleri.keys().next().value!)
    return null
  }
  if (kayitli === merkez) return null
  return { behavior: 'deny', message: 'This request already gave a permission at another spot (x,y,z and dimension). One request covers one spot: use one kind=area grant around it, or ask them again.' }
}

/** Görev 15 EK 2: role check for the grant/give locks (access.ts `can`); null = no role table (tests, legacy). */
let roleCheck: ((user: string, perm: 'grantAccess' | 'give') => boolean) | null = null
export function setRoleCheck(fn: typeof roleCheck): void { roleCheck = fn }
/** null: grant_permission değil. deny ya da (allow için) sınırlanmış girdi döner. */
function grantKontrol(name: string, input: unknown, now = Date.now()): PermissionResult | null {
  if (name !== `mcp__${MINECRAFT_SERVER}__grant_permission`) return null
  const g = (input ?? {}) as Record<string, unknown>
  const by = g.grantedBy
  const talep = grantTalebi(by, now)
  if (talep === undefined)
    return {
      behavior: 'deny',
      message:
        'İzin yalnız son 5 dakikada Discord\'da (ses/yazı) ya da sohbet kanalında kimliği doğrulanmış kişinin kendi AÇIK İZİN CÜMLESİYLE kaydedilir ("sandığı kullanabilirsin", "eve girebilirsin", "izin veriyorum", "you can use the chest"); grantedBy = o kişi. Soru, sohbet, selam, "dur" ve oyun içi fısıltı/sohbet izin açmaz. Onay sorma: o söylemedikçe dokunma.',
    }
  if (roleCheck && !roleCheck(String(by), 'grantAccess'))
    return { behavior: 'deny', message: `Only the owner, or a person the owner gave grantAccess, may grant; ${String(by)} may not.` }
  const l = sinirlar(String(by))
  if (g.kind === 'area') {
    const r = g.radius
    if (r !== undefined && (typeof r !== 'number' || !(r > 0) || r > l.maxRadius))
      return { behavior: 'deny', message: `Alan izni yarıçapı en çok ${l.maxRadius} blok; yarıçapı ${l.maxRadius} ya da daha küçük ver. Bir talep tek merkez kapsar: başka bir merkez için kişiden yeni bir istek gerekir.` }
  }
  const e = g.expiresInMinutes
  if (e !== undefined && (typeof e !== 'number' || !(e > 0) || e > l.enCokDk))
    return { behavior: 'deny', message: `expiresInMinutes 1-${l.enCokDk} olmalı (süresiz izin yok).` }
  // Görev 33 (D01): a sentence that named a place from memory binds the grant to that place.
  const yer = grantPlaceDenial(talep.place, { x: g.x, y: g.y, z: g.z, dimension: g.dimension })
  if (yer) return { behavior: 'deny', message: yer }
  const merkez = merkezKilidi(talep.key, g)
  if (merkez) return merkez
  // Görev 33 (D01): the permission records which message gave it (event id, channel, place) in its note.
  const kaynak = `request ${talep.key}${talep.source ? ` via ${talep.source}` : ''}${talep.place ? ` at ${talep.place.name}` : ''}`
  const note = [typeof g.note === 'string' ? g.note : '', kaynak].filter(Boolean).join(' · ').slice(0, 200)
  // Süre verilmediyse varsayılan (canUseTool updatedInput ile uygular; aracı otomatik onaylı değil).
  return { behavior: 'allow', updatedInput: { ...g, note, ...(e === undefined ? { expiresInMinutes: l.defaultMinutes } : {}) } }
}

/** Ayar sınırları (yalnız daraltır), sahip için uzun süre. */
function sinirlar(by: string): { maxRadius: number; enCokDk: number; defaultMinutes: number } {
  const a = grantSinirlari()
  const kirp = (v: unknown, tavan: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? Math.min(v, tavan) : tavan)
  const maxRadius = kirp(a.maxRadius, IZIN_EN_COK_YARICAP)
  const maxDk = kirp(a.maxMinutes, IZIN_EN_COK_DK)
  const uzun = Math.max(maxDk, a.maxLongMinutes === undefined ? maxDk : kirp(a.maxLongMinutes, IZIN_EN_COK_DK))
  const enCokDk = sahipMi(by) ? uzun : maxDk
  const defaultMinutes = Math.min(kirp(a.defaultMinutes, IZIN_VARSAYILAN_DK), enCokDk)
  return { maxRadius, enCokDk, defaultMinutes }
}

/**
 * Task 26 B5: every lock that inspects a run_skill input reads it through the shared flattener
 * (run-skill-calls.ts, byte-identical twin of the MCP server's own unwrapping), so a lock can never check one
 * shape while the server runs another (nested params wrappers, batch wrapper ids, aliases, bare ids, nested
 * coordinates). Görev 31: the old per-lock scans and their switch (MCMATE_LOCKS_LEGACY_SHAPES) are removed; a set
 * value is ignored.
 */

/**
 * `{ skillId: X, params: { steps: [X, ...] } }` with at most 4 steps runs as the batch on every server profile; the
 * outer X is not a call of its own (same id as the first step, no params besides the step list), so the locks do
 * not inspect it. Inspecting it refused a correct `social.give_item` batch written in that shape, because the outer
 * node carries no requestedBy. With 5-8 steps the outer node is still inspected: the fast server profile does not
 * unwrap such a batch and runs the outer skill itself. MCMATE_LOCKS_OUTER_ID_STRICT=1 inspects it always (as before).
 */
export const lockOuterIdStrict = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCMATE_LOCKS_OUTER_ID_STRICT === '1'

/** One skill call as a lock sees it: canonical id, lower-cased final segment, params as the skill will get them. */
export interface LockCall {
  skillId: string
  tail: string
  params: Record<string, unknown>
  /** Where the call sits in the input (`$`, `$.params.steps[1]`, ...). */
  path?: string
}

export interface RunSkillLockView {
  /** The flattener's result; undefined only when flattening itself failed (then `shapeDenied` is set). */
  flat: FlatRunSkill | undefined
  /** Every call a lock must inspect: what the server runs plus call-like structures it ignores (fail closed). */
  calls: LockCall[]
  /** The members of `calls` the server does not run (the flattener's shadow); a refusal names them as such. */
  ignored: ReadonlySet<LockCall>
  /** Set when the input must be refused whatever it names: the server would refuse it, or it cannot be checked. */
  shapeDenied?: string
}

const RUN_SKILL_SHAPE_HINT = 'Call run_skill as { skillId, params } or { steps: [{ skillId, params }] }.'

/** The single entry point the supervisor locks use to read a run_skill input. Never throws. */
export function runSkillLockView(input: unknown, env: NodeJS.ProcessEnv = process.env): RunSkillLockView {
  let flat: FlatRunSkill
  try {
    flat = flattenRunSkillCalls(input, lockOuterIdStrict(env) ? { shadowMatchedOuter: true } : {})
  } catch {
    // The flattener is written not to throw; if it ever does, nothing was checked, so nothing may run.
    return { flat: undefined, calls: [], ignored: new Set(), shapeDenied: `run_skill input could not be checked. ${RUN_SKILL_SHAPE_HINT}` }
  }
  const view: RunSkillLockView = { flat, calls: callsForLocks(flat), ignored: new Set<LockCall>(flat.shadow) }
  if (flat.tooDeep) view.shapeDenied = `run_skill input is nested too deeply to check. ${RUN_SKILL_SHAPE_HINT}`
  else if (flat.rejected) view.shapeDenied = `run_skill input is not a shape the game server accepts (${flat.rejected}). ${RUN_SKILL_SHAPE_HINT}`
  return view
}

const RUN_SKILL_TOOL = `mcp__${MINECRAFT_SERVER}__run_skill`

/**
 * İnsan isteği kilidi run_skill'e de (P2b devri, A06-4/A03-11): `social.give_item` ve
 * `storage.discard_junk {force:true}` yalnız son 5 dakikada kimliği doğrulanmış istekte bulunan arkadaşın
 * adı `requestedBy` olarak verilirse geçer. MCP aynı isteği kendi olay günlüğünden de doğrular; bu ikinci kattır.
 * Task 26 B5: the calls come from the shared flattener (`view`), so every shape the MCP server unwraps is checked
 * (nested params wrapper, batch wrapper ids, params.steps, aliases, bare ids).
 */
function istekKilidi(name: string, now = Date.now(), view?: RunSkillLockView): PermissionResult | null {
  if (name !== RUN_SKILL_TOOL || !view) return null
  for (const c of view.calls) {
    const kuyruk = c.tail
    const p = c.params
    // The skill takes a boolean; any other set value is treated as "forced" (the server refuses it anyway).
    const zorla = p.force !== undefined && p.force !== null && p.force !== false
    const gerekli = kuyruk === 'give_item' || (kuyruk === 'discard_junk' && zorla)
    if (!gerekli) continue
    const by = p.requestedBy
    const acik = pencereAcik(by, now)
    if (acik && roleCheck && !roleCheck(String(by), 'give'))
      return { behavior: 'deny', message: `The role of ${String(by)} may not ask for items (role table: give).` }
    // The refused entry is not one of the calls that run as written (extra nesting the server ignores, or reads
    // differently per profile): say so, instead of asking for a requestedBy the model may already have given on
    // the call that runs. An input the server refuses as a whole gets that reason.
    if (!acik && view.ignored.has(c))
      return {
        behavior: 'deny',
        message: view.shapeDenied ?? `run_skill input names ${c.skillId}${c.path ? ` at ${c.path}` : ''} in a nested form that is not run as written, and that entry has no valid requestedBy; the whole call is refused. ${RUN_SKILL_SHAPE_HINT} Put requestedBy (the verified friend who asked in this turn) in the params of each such call and drop the extra nesting.`,
      }
    if (!acik)
      return {
        behavior: 'deny',
        message: `${kuyruk === 'give_item' ? 'Eşya verme' : 'Korunan eşyayı zorla atma'} yalnız bu turda Discord'da (ses/yazı) ya da sohbet kanalında kimliği doğrulanmış olarak bizzat isteyen arkadaşın adıyla yapılabilir (requestedBy = isteyen kişi). Misafir/yabancı/oyun sohbetindeki ad sayılmaz.`,
      }
  }
  return null
}

/**
 * E3 (Görev 7): public_strict'te GUI/ekonomi kilidi. Ham GUI becerileri (ihale/kasa/mağaza GUI'si açıp tıklama,
 * eşya aktarma) yalnız son 5 dakikada en az bir kimliği doğrulanmış arkadaş isteği varken geçer (kişi fark etmez;
 * istekKilidi ile aynı pencere). `gui.close` hep serbest. Yalnız sıkılaşma; G4/G5'te gui.* 0 çağrı.
 * Profil: süpervizör MCP profil ortamını setSikiProfil ile bildirir; bildirilmediyse süreç ortamından çözülür
 * (MCP resolveServerProfile ile aynı kural: tanınmayan değer + loopback olmayan host → strict).
 * MCMATE_GUI_LOCK=0 kapatır (eski davranış), =1 her profilde zorlar.
 */
export const GUI_KILITLI_BECERILER = new Set(['click_slot', 'transfer_item', 'take_slot', 'open_block'])
let sikiProfil: boolean | undefined
export function sikiProfilMi(profilEnv: Record<string, string | undefined>): boolean {
  const raw = (profilEnv.SERVER_PROFILE ?? '').trim().toLowerCase()
  if (raw === 'public_strict' || raw === 'strict' || raw === 'public') return true
  if (raw === 'local') return false
  const host = (profilEnv.MINECRAFT_HOST ?? '127.0.0.1').trim().toLowerCase()
  return !(host === '127.0.0.1' || host === 'localhost' || host === '::1')
}
/** Süpervizör kurucusu: MCP profil ortamı (undefined: sıfırla, süreç ortamına dön). */
export function setSikiProfil(profilEnv: Record<string, string | undefined> | undefined): void {
  sikiProfil = profilEnv ? sikiProfilMi(profilEnv) : undefined
}
export function guiKilidiAktif(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MCMATE_GUI_LOCK === '0') return false
  if (env.MCMATE_GUI_LOCK === '1') return true
  return sikiProfil ?? sikiProfilMi(env)
}
function guiKilidi(name: string, env: NodeJS.ProcessEnv, now = Date.now(), view?: RunSkillLockView): PermissionResult | null {
  if (name !== RUN_SKILL_TOOL || !view || !guiKilidiAktif(env)) return null
  // Task 26 B5: calls come from the shared flattener (every shape the MCP server unwraps).
  const gui = view.calls.find((c) => GUI_KILITLI_BECERILER.has(c.tail))?.skillId
  if (!gui) return null
  if (tur) {
    // Görev 20 A2(5): bu turdaki doğrulanmış göndericilerden birinin rolünde 'gui' izni olmalı.
    for (const p of tur.principals.values()) if (p.perms.has('gui') && now - p.at <= IZIN_PENCERE_MS) return null
  } else {
    let son = -Infinity
    for (const t of sonIstekler.values()) if (t.at > son) son = t.at
    if (now - son <= IZIN_PENCERE_MS) return null
  }
  return {
    behavior: 'deny',
    message: `GUI işlemi (${gui}) bu sunucuda yalnız bu turda 'gui' izni olan, kimliği doğrulanmış bir arkadaş bizzat istediyse yapılabilir (ihale/kasa/mağaza GUI'si yasak). gui.close serbest.`,
  }
}

/**
 * Görev 20 A2(2): misafir turu (modele verilen doğrulanmamış insan olayı var, 'command' yetkili doğrulanmış
 * gönderici yok) kod düzeyinde sınırlı. permissions.guests: 'chat' (varsayılan) yalnız sohbet araçları; 'basic'
 * ek olarak salt okuma durum/bilgi araçları; 'ignore' misafir olayı zaten modele gitmez. Otonom/sistem turu
 * (insan olayı yok) kısıtlanmaz. Görev 31: eski davranış bayrağı (MCMATE_GUEST_TOOLS_LEGACY) kaldırıldı; yok sayılır.
 */
export const GUEST_CHAT_TOOLS: ReadonlySet<string> = new Set([`mcp__${BOT_SERVER}__say`, 'mcp__discord__send_message'])
export const GUEST_BASIC_TOOLS: ReadonlySet<string> = new Set([
  ...GUEST_CHAT_TOOLS,
  ...['quick_status', 'observe_summary', 'connection_status', 'catalog_search', 'knowledge_obtain', 'minecraft_lookup'].map((t) => `mcp__${MINECRAFT_SERVER}__${t}`),
])
export function misafirTuruMu(_env: NodeJS.ProcessEnv = process.env): boolean {
  if (!tur || !tur.misafir) return false
  for (const p of tur.principals.values()) if (p.perms.has('command')) return false
  return true
}
function misafirKilidi(name: string, env: NodeJS.ProcessEnv): PermissionResult | null {
  if (!misafirTuruMu(env)) return null
  const liste = misafirPolitikasi() === 'basic' ? GUEST_BASIC_TOOLS : GUEST_CHAT_TOOLS
  if (liste.has(name)) return null
  return { behavior: 'deny', message: `Bu tur misafir (doğrulanmamış kişi) isteği: yalnız sohbet edebilirsin (${name} kapalı). Eylem için arkadaşın Discord'dan istemesi gerekir.` }
}

/**
 * Görev 20 A2(1)/C20: ask_advisor yalnız turda 'advisor' izinli doğrulanmış gönderici varken ya da otonom turda;
 * `research:true` (web araştırması) yalnız turda 'research' izinli gönderici varken (yoksa research düşer, hızlı plan).
 * Görev 31: eski davranış bayrağı (MCMATE_ROLE_GATE_ADVISOR=0) kaldırıldı; yok sayılır.
 */
function danismanKilidi(name: string, input: unknown, env: NodeJS.ProcessEnv): { red?: PermissionResult; input: unknown } {
  if (name !== `mcp__${BOT_SERVER}__ask_advisor` || !tur) return { input }
  const kisiler = [...tur.principals.values()]
  if (kisiler.length && !kisiler.some((p) => p.perms.has('advisor')))
    return { red: { behavior: 'deny', message: 'Bu turdaki isteyenin rolünde danışman (advisor) izni yok; kendin karar ver.' }, input }
  const g = (input ?? {}) as Record<string, unknown>
  if (g.research !== true || turArastirmaIzni(env)) return { input }
  const { research: _a, ...kalan } = g
  return { input: kalan }
}

/**
 * Görev 20 A2(1)/C20: bu turda web araştırması (ask_advisor research:true) açılabilir mi: turda 'research' izinli
 * doğrulanmış gönderici olmalı. ask_advisor otomatik onaylı (allowedTools) olduğundan canUseTool'un updatedInput'u
 * uygulanmaz; araç işleyicisi (advisor.ts) bunu ayrıca sorar. Tur bağlama yoksa: true. Ortam argümanı Görev 31'den
 * beri kullanılmaz (MCMATE_ROLE_GATE_ADVISOR kaldırıldı).
 */
export function turArastirmaIzni(_env: NodeJS.ProcessEnv = process.env): boolean {
  if (!tur) return true
  for (const p of tur.principals.values()) if (p.perms.has('research')) return true
  return false
}

export function decide(name: string, input: unknown, env: NodeJS.ProcessEnv = process.env): PermissionResult {
  if (!isToolAllowed(name, env))
    return {
      behavior: 'deny',
      message: isAgent(name)
        ? 'Alt ajan yok: plan/inşa için ask_advisor kullan (Sonnet danışman plan gönderir).'
        : `Araç izinli değil: ${name}`,
    }
  const discordRed = decideDiscord(name, input) // discord-mcp.ts: yalnız yazı kanalı
  if (discordRed) return discordRed
  const misafir = misafirKilidi(name, env)
  if (misafir) return misafir
  const grant = grantKontrol(name, input)
  if (grant?.behavior === 'deny') return grant
  // Task 26 B5: one flattened view of a run_skill input for every lock below.
  const view = name === RUN_SKILL_TOOL ? runSkillLockView(input, env) : undefined
  const istek = istekKilidi(name, undefined, view)
  if (istek) return istek
  const danisma = danismanKilidi(name, input, env)
  if (danisma.red) return danisma.red
  input = danisma.input
  const gui = guiKilidi(name, env, undefined, view)
  if (gui) return gui
  // A shape the server refuses (or one too deep to scan) runs nothing there; refuse it here too, so a future
  // difference between the two unwrappers can only ever fail closed.
  if (view?.shapeDenied) return { behavior: 'deny', message: view.shapeDenied }
  if (grant?.behavior === 'allow') input = grant.updatedInput
  if (isAgent(name)) {
    const t = (input as { subagent_type?: unknown } | null)?.subagent_type
    if (typeof t !== 'string' || !ALLOWED_SUBAGENTS.includes(t))
      return { behavior: 'deny', message: 'Yalnız insaatci alt ajanı kullanılabilir.' }
  }
  // An input that cannot be serialised cannot be scanned for personal data or secret paths: refuse it (fail closed).
  const metin = safeJson(input)
  if (metin === '\u0000') return { behavior: 'deny', message: 'Tool input could not be inspected.' }
  // Hesap e-postası gibi kişisel bilgi hiçbir araçla dışarı çıkmasın (TTS/sohbet/not).
  if (EMAIL.test(metin)) return { behavior: 'deny', message: 'E-posta adresi içeren girdi yasak.' }
  if (!isAgent(name) && mentionsSecret(input))
    return { behavior: 'deny', message: 'Gizli dosya/klasöre erişim yasak.' }
  return { behavior: 'allow', updatedInput: input as Record<string, unknown> }
}

export const canUseTool: CanUseTool = async (toolName, input) => {
  const r = decide(toolName, input)
  if (r.behavior === 'deny') permissionLog(toolName, r.message)
  return r
}

let permissionLog: (tool: string, msg: string) => void = () => {}
export function setPermissionLogger(f: (tool: string, msg: string) => void) {
  permissionLog = f
}

export const preToolUseGuard: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PreToolUse') return {}
  const r = decide(input.tool_name, input.tool_input)
  if (r.behavior === 'deny') {
    permissionLog(input.tool_name, r.message)
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: r.message,
      },
    }
  }
  return {}
}
