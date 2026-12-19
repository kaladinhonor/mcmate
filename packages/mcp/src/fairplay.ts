// Gorev 18 A.3-4: "fair play" bosluklari (mindcraft-ce src/agent/fairplay ile karsilastirma: notlar/upstream/FAIRPLAY.md).
// Bizde gorunurluk zaten strict (human_equivalent: query_blocks/query_entities yalniz isinla gorulen). Kalan iki sizinti:
//  1) quick_status trackedHostiles: duvar arkasindaki dusmanlar 32 bloga kadar TAM KONUM (verbose) ve tam mesafeyle
//     modele gidiyordu. Oyuncu yalniz duyar (~16 blok), yon + kaba mesafe bilir. Model gorunumunde: gorunmeyen
//     dusman 16 blok icindeyse { heard: '<yon>', distance: tamsayi } (konum yok), disindaysa yok. Ic refleksler ham
//     durumu kullanmaya devam eder (guvenlik degismez).
//  2) craft: 32 blok icindeki tezgah duvar arkasindan bulunup ona yuruluyordu (mindcraft-ce stations_through_walls=false).
//     Artik yalniz gorulen ya da daha once gorulmus (seenBlocks) tezgaha yaklasilir.
// Kapatma: MCAI_FAIRPLAY=0 (ikisi de eski davranis).
// Gorev 20: A27(1) olay akisi (quick_status olaylari, recent_events) gorunmeyen varlik/blok olayinda konum vermez
// (yakinsa yon, uzaksa olay yok); A27(4) refleks metni gizli tehdidin ondalik mesafesini/id'sini vermez; C33 duvar
// arkasi dusman yalniz son 10 sn icinde yakininda ses duyulduysa "heard" olur ve kalici id gitmez
// (eski yakinlik kurali: MCAI_FAIRPLAY_HEAR=proximity).

import type { QuickStatus, QuickStatusEntity } from './body/types.js'
import type { Vec3 } from './contracts.js'

export const FAIRPLAY_HEARING_RADIUS = 16

export function fairplayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCAI_FAIRPLAY !== '0'
}

const DIRECTIONS = ['south', 'south-west', 'west', 'north-west', 'north', 'north-east', 'east', 'south-east'] as const

/** 8 yonlu pusula (Minecraft: +z guney, +x dogu), "kulakla" duyulan yon. Ayni hucrede 'here'. */
export function compassDirection(from: Vec3, to: Vec3): string {
  const dx = to.x - from.x
  const dz = to.z - from.z
  if (Math.hypot(dx, dz) < 0.5) return Math.abs(to.y - from.y) < 0.5 ? 'here' : to.y > from.y ? 'above' : 'below'
  // atan2(-dx, dz): 0 = guney (+z), 90 = bati (-x), 180 = kuzey, 270 = dogu
  const deg = ((Math.atan2(-dx, dz) * 180) / Math.PI + 360) % 360
  return DIRECTIONS[Math.round(deg / 45) % 8]!
}

export type HeardHostile = Omit<QuickStatusEntity, 'position' | 'id'> & { id?: number; heard: string }

/** C33: eski yakinlik kurali (ses gerekmez, id korunur). */
export function hearByProximity(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCAI_FAIRPLAY_HEAR === 'proximity'
}

/** A27(1): compactRecentEvents'in gorunmeyen olaya ekledigi ic isaret (refleksler ham konumu okur, model gormez). */
export const UNSEEN_EVENT_MARK = '#unseen'

/** A27(1): quick_status olay dizgileri: isaretli (gorunmeyen) olay duyma menzilindeyse yon, degilse atilir. */
export function fairEventStrings(events: readonly string[], position: Vec3, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = []
  for (const entry of events) {
    const at = entry.indexOf(UNSEEN_EVENT_MARK)
    if (at < 0) { out.push(entry); continue }
    const plain = entry.slice(0, at)
    if (!fairplayEnabled(env)) { out.push(plain); continue }
    const match = /^([^@]*)@(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)$/.exec(plain)
    if (!match) continue
    const where = { x: Number(match[2]), y: Number(match[3]), z: Number(match[4]) }
    if (Math.hypot(where.x - position.x, where.y - position.y, where.z - position.z) > FAIRPLAY_HEARING_RADIUS) continue
    out.push(`${match[1]} heard:${compassDirection(position, where)}`)
  }
  return out
}

/** A27(1): kalici olay (recent_events): gorunmeyen olayda konum yok (payload.heard yon tasir), duyulmayan olay atilir. */
export function fairEventView<T extends { position?: Vec3; payload?: Record<string, unknown> }>(event: T, env: NodeJS.ProcessEnv = process.env): T | undefined {
  if (!fairplayEnabled(env) || event.payload?.visible !== false) return event
  if (typeof event.payload.heard !== 'string') return undefined
  const { position: _position, ...rest } = event
  return rest as T
}

/**
 * A27(4): model yuzlu refleks karari. Karar ham durumla verilir (guvenlik); gizli (gorulmeyen) tehdit icin metindeki
 * ondalik mesafe tamsayiya iner ve threatId atilir. Girdi degismez.
 */
export function fairReflexView<T extends { reason?: string; threatId?: number }>(decision: T, status: Pick<QuickStatus, 'nearby'>, env: NodeJS.ProcessEnv = process.env): T {
  if (!fairplayEnabled(env) || !decision) return decision
  const visible = status.nearby?.visibleHostiles ?? []
  if (decision.threatId == null) return fairReasonByName(decision, visible)
  if (visible.some((entity) => entity.id === decision.threatId)) return decision
  const { threatId: _threatId, ...rest } = decision
  return { ...rest, ...(typeof decision.reason === 'string' ? { reason: decision.reason.replace(/(\d+)\.\d+m\b/g, (_m, whole) => `~${whole}m`) } : {}) } as T
}

/**
 * Görev 31 (7d): decisions that name a threat without an id ("Low health (6) with creeper at 3.4m", "Drowned at 2.1m
 * while in water") come from visible AND tracked (hidden) hostiles. Each "<mob> at <d.d>m" whose mob is not visible
 * at that distance is rounded the same way; a visible one stays exact.
 */
function fairReasonByName<T extends { reason?: string }>(decision: T, visible: ReadonlyArray<{ name: string; distance: number }>): T {
  if (typeof decision.reason !== 'string') return decision
  const reason = decision.reason.replace(/\b([A-Za-z_]+) at (\d+)\.(\d+)m\b/g, (all, name: string, whole: string, frac: string) => {
    const at = Number(`${whole}.${frac}`)
    return visible.some((entity) => entity.name === name.toLowerCase() && Math.abs(entity.distance - at) <= 0.051) ? all : `${name} at ~${whole}m`
  })
  return reason === decision.reason ? decision : { ...decision, reason }
}

/**
 * Modele giden durum: gorunmeyen izlenen dusmanlar duyma menziline indirilir, konumlari yon olur.
 * Girdi degismez; bayrak kapaliysa ayni nesne doner.
 */
export function fairStatusView(status: QuickStatus, env: NodeJS.ProcessEnv = process.env): QuickStatus {
  const nearbyRaw = status.nearby as (QuickStatus['nearby'] & { heardEntityIds?: number[] }) | undefined
  const hasInternal = Boolean(nearbyRaw && 'heardEntityIds' in nearbyRaw)
  const hasUnseen = status.recentEvents?.some((entry) => entry.includes(UNSEEN_EVENT_MARK)) ?? false
  if (!fairplayEnabled(env)) {
    if (!hasInternal && !hasUnseen) return status
    const { heardEntityIds: _ids, ...nearby } = nearbyRaw ?? ({} as any)
    return { ...status, nearby: nearby as QuickStatus['nearby'], recentEvents: hasUnseen ? fairEventStrings(status.recentEvents, status.position, env) : status.recentEvents }
  }
  const tracked = status.nearby?.trackedHostiles
  if (!tracked?.length && !hasInternal && !hasUnseen) return status
  const { heardEntityIds, ...nearby } = nearbyRaw ?? ({} as any)
  const heardIds = new Set<number>(heardEntityIds ?? [])
  const proximity = hearByProximity(env)
  const seen = new Set(status.nearby.visibleHostiles.map((entity) => entity.id))
  const out: Array<QuickStatusEntity | HeardHostile> = []
  for (const entity of tracked ?? []) {
    if (seen.has(entity.id)) { out.push(entity); continue }
    if (entity.distance > FAIRPLAY_HEARING_RADIUS) continue
    // C33: a player hears a hidden mob only when it makes a sound (steps, groans), not by proximity alone.
    if (!proximity && !heardIds.has(entity.id)) continue
    const { position, id, ...rest } = entity
    out.push({ ...rest, ...(proximity ? { id } : {}), distance: Math.max(1, Math.round(entity.distance)), heard: compassDirection(status.position, position) })
  }
  return {
    ...status,
    nearby: { ...nearby, trackedHostiles: out as QuickStatusEntity[] } as QuickStatus['nearby'],
    recentEvents: hasUnseen ? fairEventStrings(status.recentEvents, status.position, env) : status.recentEvents
  }
}

/**
 * Yaklasilacak istasyon (tezgah vb.) secimi: adaylar mesafe sirasinda; yalniz bilinen (gorulen ya da daha once
 * gorulmus) olan secilir. Bayrak kapaliysa ilk aday (eski davranis: ham findBlock).
 */
export function pickKnownStation<T>(candidates: readonly T[], known: (candidate: T) => boolean, env: NodeJS.ProcessEnv = process.env): T | undefined {
  if (!fairplayEnabled(env)) return candidates[0]
  return candidates.find(known)
}
