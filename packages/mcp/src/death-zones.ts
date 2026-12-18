// Adapted from mindcraft (MIT, (c) 2024 Kolby Nottingham): rememberDeaths/nearRecentDeath (idea only, no code copied).
//
// Gorev 18 A.3-2: olum yeri hafizasi. Bot bir yerde oldugunde, dogup ayni kaynak icin hemen ayni yere geri
// donmesin: olum noktasi (ve olurken yoneldigi hedef) bir sure kaynak toplama hedef seciminde atlanir.
//   - ilk olum: 2 dk
//   - etkin bir bolgenin 10 blok icinde tekrar olum: sure x2 (en cok 16 dk), olum sayaci artar
//   - en cok 16 kayit (en eski atilir)
// Olum esyalarini geri alma becerileri bu filtreyi KULLANMAZ; yalniz `deathRecoveryAdvice` ile uyarilir
// (5 dk despawn, ayni bolgede tekrar olum dongusu).
// Kapatma: MCAI_DEATH_ZONES=0 (kayit surer, filtre ve tavsiye devre disi).

import type { Vec3 } from './contracts.js'

export const DEATH_ZONE_BASE_MS = 2 * 60_000
export const DEATH_ZONE_MAX_MS = 16 * 60_000
export const DEATH_ZONE_RADIUS = 10
export const DEATH_ZONE_MAX_ENTRIES = 16
/** Hedefe yonelme kaydi, olumden en cok bu kadar once alinmissa olum bolgesine eklenir. */
export const DEATH_TARGET_MAX_AGE_MS = 60_000
/** Vanilya: yere dusen esya 6000 tik (5 dk) sonra kaybolur (yalniz yuklu chunk'ta sayar). */
export const DEATH_DROP_DESPAWN_MS = 5 * 60_000
/** Ayni bolgede bu kadar (ve ustu) etkin olumde geri alma, acik onay olmadan vazgecer. */
export const DEATH_LOOP_ABANDON_DEATHS = 3

export interface DeathZone {
  position: Vec3
  dimension?: string
  /** Bolge kaynagi: olum noktasi ya da olurken yonelinen hedef. */
  kind: 'death' | 'target'
  firstAt: number
  lastDeathAt: number
  ttlMs: number
  until: number
  deaths: number
}

export function deathZonesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCAI_DEATH_ZONES !== '0'
}

const dist = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const sameDimension = (a?: string, b?: string): boolean => !a || !b || a === b

export function activeDeathZones(zones: readonly DeathZone[], now: number): DeathZone[] {
  return zones.filter((zone) => now < zone.until)
}

/**
 * Bir olumu kaydeder; yeni dizi dondurur (girdi degismez). `target`: olurken yonelinen kaynak hedefi
 * (olum noktasindan uzaksa ayri bolge olur).
 */
export function recordDeath(
  zones: readonly DeathZone[],
  position: Vec3,
  now: number,
  options: { dimension?: string; target?: Vec3 } = {}
): DeathZone[] {
  let next = activeDeathZones(zones, now).map((zone) => ({ ...zone, position: { ...zone.position } }))
  const places: Array<{ position: Vec3; kind: DeathZone['kind'] }> = [{ position: { ...position }, kind: 'death' }]
  if (options.target && dist(options.target, position) > DEATH_ZONE_RADIUS) places.push({ position: { ...options.target }, kind: 'target' })
  for (const place of places) {
    const known = next
      .filter((zone) => sameDimension(zone.dimension, options.dimension) && dist(zone.position, place.position) <= DEATH_ZONE_RADIUS)
      .sort((a, b) => dist(a.position, place.position) - dist(b.position, place.position))[0]
    if (known) {
      next = next.filter((zone) => zone !== known)
      const ttlMs = Math.min(known.ttlMs * 2, DEATH_ZONE_MAX_MS)
      next.push({
        position: place.position,
        dimension: options.dimension ?? known.dimension,
        kind: place.kind,
        firstAt: known.firstAt,
        lastDeathAt: now,
        ttlMs,
        until: now + ttlMs,
        deaths: known.deaths + 1
      })
    } else {
      next.push({
        position: place.position,
        dimension: options.dimension,
        kind: place.kind,
        firstAt: now,
        lastDeathAt: now,
        ttlMs: DEATH_ZONE_BASE_MS,
        until: now + DEATH_ZONE_BASE_MS,
        deaths: 1
      })
    }
  }
  if (next.length > DEATH_ZONE_MAX_ENTRIES) {
    next = next.sort((a, b) => a.lastDeathAt - b.lastDeathAt).slice(next.length - DEATH_ZONE_MAX_ENTRIES)
  }
  return next
}

/** Konum etkin bir olum bolgesinin icindeyse o bolge (en yakin), degilse undefined. */
export function nearRecentDeath(
  zones: readonly DeathZone[],
  position: Vec3,
  now: number,
  dimension?: string
): DeathZone | undefined {
  return activeDeathZones(zones, now)
    .filter((zone) => sameDimension(zone.dimension, dimension) && dist(zone.position, position) <= DEATH_ZONE_RADIUS)
    .sort((a, b) => dist(a.position, position) - dist(b.position, position))[0]
}

/** Kaynak adaylarini olum bolgesi disi (kept) ve ici (skipped) olarak ayirir; sira korunur. */
export function partitionNearDeath<T extends { position: Vec3 }>(
  candidates: readonly T[],
  zones: readonly DeathZone[],
  now: number,
  dimension?: string,
  env: NodeJS.ProcessEnv = process.env
): { kept: T[]; skipped: T[] } {
  if (!deathZonesEnabled(env) || zones.length === 0) return { kept: [...candidates], skipped: [] }
  const active = activeDeathZones(zones, now)
  if (active.length === 0) return { kept: [...candidates], skipped: [] }
  const kept: T[] = []
  const skipped: T[] = []
  for (const candidate of candidates) {
    if (nearRecentDeath(active, candidate.position, now, dimension)) skipped.push(candidate)
    else kept.push(candidate)
  }
  return { kept, skipped }
}

export interface DeathRecoveryAdvice {
  /** Olumden bu yana gecen sure (bilinmiyorsa undefined). */
  deathAgeMs?: number
  /** 5 dk gecti: esyalar buyuk olasilikla kayboldu (chunk yuklu kalmissa). */
  despawnLikely: boolean
  /** Ayni bolgede etkin olum sayisi (bolge yoksa 0). */
  deathsHere: number
  /** Ayni yerde tekrar tekrar olunuyor: acik onay olmadan geri donme. */
  abandon: boolean
  warnings: string[]
}

/**
 * Geri alma becerileri icin tavsiye. Filtre degildir: olum noktasini engellemez, yalniz uyarir;
 * `abandon` ayni bolgede DEATH_LOOP_ABANDON_DEATHS kez olundugunu soyler.
 */
export function deathRecoveryAdvice(
  zones: readonly DeathZone[],
  deathPosition: Vec3,
  now: number,
  options: { deathAt?: number; dimension?: string; env?: NodeJS.ProcessEnv } = {}
): DeathRecoveryAdvice {
  const enabled = deathZonesEnabled(options.env ?? process.env)
  const zone = enabled ? nearRecentDeath(zones, deathPosition, now, options.dimension) : undefined
  // Olum zamani verilmediyse (koordinatla cagrilan geri alma) bolgenin son olum zamani kullanilir.
  const deathAt = options.deathAt != null && Number.isFinite(options.deathAt) ? options.deathAt : zone?.lastDeathAt
  const deathAgeMs = deathAt != null ? Math.max(0, now - deathAt) : undefined
  const despawnLikely = deathAgeMs != null && deathAgeMs >= DEATH_DROP_DESPAWN_MS
  const warnings: string[] = []
  if (despawnLikely) {
    warnings.push(`Death was ${Math.round(deathAgeMs! / 1000)}s ago; drops despawn after 5 minutes in loaded chunks, so they are probably gone`)
  }
  if (!enabled) return { deathAgeMs, despawnLikely, deathsHere: 0, abandon: false, warnings }
  const deathsHere = zone?.deaths ?? 0
  const abandon = deathsHere >= DEATH_LOOP_ABANDON_DEATHS
  if (deathsHere >= 2) {
    warnings.push(`Died ${deathsHere} times near this point in the last ${Math.round((now - zone!.firstAt) / 60_000)} min; whatever killed the bot is probably still there`)
  }
  return { deathAgeMs, despawnLikely, deathsHere, abandon, warnings }
}

/** Govdeye bagli kucuk durum: kayitlar + olurken yonelinen son hedef. */
export class DeathZoneStore {
  zones: DeathZone[] = []
  private lastTarget?: { position: Vec3; at: number }

  constructor(private readonly clock: () => number = Date.now) {}

  /** Kaynak becerisi bir hedefe yonelirken cagirir (olum aninda hedef bolgesi icin). */
  noteTarget(position: Vec3): void {
    this.lastTarget = { position: { x: position.x, y: position.y, z: position.z }, at: this.clock() }
  }

  recordDeath(position: Vec3, dimension?: string): void {
    const now = this.clock()
    const target = this.lastTarget && now - this.lastTarget.at <= DEATH_TARGET_MAX_AGE_MS ? this.lastTarget.position : undefined
    this.zones = recordDeath(this.zones, position, now, { dimension, target })
    this.lastTarget = undefined
  }

  near(position: Vec3, dimension?: string): DeathZone | undefined {
    if (!deathZonesEnabled()) return undefined
    return nearRecentDeath(this.zones, position, this.clock(), dimension)
  }

  partition<T extends { position: Vec3 }>(candidates: readonly T[], dimension?: string): { kept: T[]; skipped: T[] } {
    return partitionNearDeath(candidates, this.zones, this.clock(), dimension)
  }

  advice(deathPosition: Vec3, options: { deathAt?: number; dimension?: string } = {}): DeathRecoveryAdvice {
    return deathRecoveryAdvice(this.zones, deathPosition, this.clock(), options)
  }

  active(): DeathZone[] {
    return activeDeathZones(this.zones, this.clock())
  }
}
