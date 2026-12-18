import type { QuickStatus, QuickStatusEntity, QuickStatusItem } from './mineflayer-body.js'

// Token-lean views of live state. The agent's context window is the scarcest
// resource: a heartbeat is read dozens of times per hour, so every field here
// must earn its place. Full payloads stay available through verbose flags.

const r1 = (value: number): number => Math.round(value * 10) / 10

/** Round long floats anywhere in a JSON value (evidence positions etc.). */
export function roundDeep<T>(value: T, depth = 0): T {
  if (typeof value === 'number') return (Number.isInteger(value) ? value : Math.round(value * 100) / 100) as T
  if (!value || typeof value !== 'object' || depth > 12) return value
  if (Array.isArray(value)) return value.map((entry) => roundDeep(entry, depth + 1)) as T
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue
    out[key] = roundDeep(entry, depth + 1)
  }
  return out as T
}

const itemText = (item: QuickStatusItem): string => item.durabilityMax != null
  ? `${item.name} ${item.durabilityRemaining ?? item.durabilityMax - (item.durabilityUsed ?? 0)}/${item.durabilityMax}`
  : item.count > 1 ? `${item.name} x${item.count}` : item.name

const entityText = (entity: QuickStatusEntity, withId = false): string =>
  `${entity.name}${withId ? `#${entity.id}` : ''}@${r1(entity.distance)}${entity.primed ? '!primed' : ''}`

function dedupeEvents(events: string[], limit: number): string[] {
  const out: Array<{ text: string; count: number }> = []
  for (const event of events) {
    const last = out[out.length - 1]
    if (last?.text === event) last.count++
    else out.push({ text: event, count: 1 })
  }
  return out.slice(-limit).map(({ text, count }) => count > 1 ? `${text} x${count}` : text)
}

const pickaxeTier = (names: string[]): number => {
  const tiers = ['wooden', 'stone', 'copper', 'iron', 'golden', 'diamond', 'netherite']
  const rank: Record<string, number> = { wooden: 1, golden: 1, stone: 2, copper: 2, iron: 3, diamond: 4, netherite: 5 }
  let best = 0
  for (const name of names) {
    const match = /^([a-z]+)_pickaxe$/.exec(name)
    const tier = match?.[1]
    if (tier && tiers.includes(tier)) best = Math.max(best, rank[tier] ?? 0)
  }
  return best
}

/**
 * Short, prioritized next-step hints derived from vanilla progression rules.
 * They are suggestions, never commands: at most four lines.
 */
/** Pickaxe uses to keep for a carved way up from y: max(40, min(150, 2 * (63 - y) + 20)). */
export function undergroundPickaxeReserve(y: number): number {
  return Math.max(40, Math.min(150, 2 * (63 - Math.floor(y)) + 20))
}

/** exploration-skills undergroundKit, on counted names: 2+ pickaxes, or planks for a table + 2 sticks. */
export function undergroundKitReady(counts: Map<string, number>): boolean {
  const count = (pattern: RegExp): number => [...counts].filter(([name]) => pattern.test(name)).reduce((sum, [, n]) => sum + n, 0)
  if (count(/_pickaxe$/) >= 2) return true
  const planks = count(/_planks$/) + 4 * count(/(?:_log|_stem|_wood|_hyphae)$/)
  const need = (count(/^crafting_table$/) > 0 ? 0 : 4) + (count(/^stick$/) >= 2 ? 0 : 2)
  return planks >= need
}

export function progressionAdvice(status: QuickStatus): string[] {
  if (status.lifeState !== 'alive') return []
  const counts = new Map<string, number>()
  for (const item of [...status.inventory, ...Object.values(status.equipment).filter((item): item is QuickStatusItem => Boolean(item))]) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + item.count)
  }
  const has = (pattern: RegExp): number => [...counts].filter(([name]) => pattern.test(name)).reduce((sum, [, count]) => sum + count, 0)
  const advice: string[] = []
  const hostileClose = status.nearby.visibleHostiles.some((entity) => entity.distance <= 6)
  if (hostileClose || status.onFire || status.inLava) return []
  // Food/bed hints while swimming sent models off to search_animals at 1 hp, mid-lake.
  if (status.inWater) return ['in water: get onto dry land first (survival.escape_danger mode=surface, or navigation.travel to the nearest shore), nothing else']
  if (status.food <= 14 && status.safeFoodCount > 0) advice.push('hungry: survival.eat')
  if (status.health < 20 && status.food < 18 && status.safeFoodCount > 0 && !advice.length) advice.push('eat to keep natural regeneration (needs food >= 18)')
  const bed = has(/_bed$/)
  // Sky light 0 = under rock: night does not reach own lit tunnels.
  const underground = status.skyLight === 0
  // Without a pickaxe "keep mining" is impossible advice (Gorev 5 A03-5): say what unblocks mining first.
  const hasPickaxe = [...counts.keys()].some((name) => /_pickaxe$/.test(name))
  if (status.nightPrepRecommended && status.dimension.includes('overworld')) {
    advice.push(bed > 0
      ? 'night: survival.place_bed then survival.sleep (skips night, resets phantoms)'
      : underground && !hasPickaxe
        ? 'night underground without a pickaxe: mining is impossible; craft one first (planks+sticks -> wooden_pickaxe, then stone_pickaxe); no wood: do not just wait, head for the surface (navigation.escape_to_surface) and gather logs at dawn'
      : underground
        ? 'night underground changes nothing: keep mining (resource.branch_mine) or craft/smelt; do not sit in a shelter'
        : 'night without bed: go underground and mine, or work inside a base; emergency shelter only when caught outside near hostiles')
  } else if (!bed && has(/_wool$/) >= 3 && has(/_planks$/) >= 3) advice.push('craft a bed now (3 wool + 3 planks)')
  else if (!bed && !status.isNight && !underground) advice.push('no bed: 3 wool (resource.search_animals ["sheep"], shears) + 3 planks, then always carry it')
  if (status.safeFoodCount < 5 && !status.isNight) advice.push(`food stock ${status.safeFoodCount}: resource.search_animals/hunt_food, then processing.smelt (smoker/furnace)`)
  const pick = pickaxeTier([...counts.keys()])
  const pickUses = status.inventory.filter((item) => /_pickaxe$/.test(item.name)).reduce((sum, item) => sum + (item.durabilityRemaining ?? 131) * item.count, 0)
  if (pick === 0) advice.push(has(/_log$|_planks$/) ? 'no pickaxe: craft wooden_pickaxe, then stone_pickaxe' : 'no pickaxe: gather logs first')
  else if (pick < 3 && has(/^iron_ingot$/) >= 3) advice.push('craft iron_pickaxe (3 iron_ingot + 2 stick)')
  else if (pick < 3 && has(/^raw_iron$/) > 0) advice.push('smelt raw_iron (blast_furnace is 2x faster)')
  else if (pick === 3 && has(/^diamond$/) >= 3) advice.push('craft diamond_pickaxe (3 diamond + 2 stick)')
  // Depth reserve for the way up (same formula as exploration-skills pickaxeReserveFor, Gorev 5 A03-3d).
  const reserve = undergroundPickaxeReserve(status.position.y)
  if (pick > 0 && underground && pickUses < reserve) advice.push(`pickaxe uses ${pickUses} < reserve ${reserve} for the way up from y${Math.floor(status.position.y)}: stop mining (TOOL_RESERVE), craft a spare (3 cobblestone + 2 sticks) or go up (navigation.escape_to_surface)`)
  else if (pick > 0 && pickUses < 60 && !advice.some((line) => /^craft (?:iron|diamond)_pickaxe/.test(line))) advice.push(`pickaxes nearly worn out (${pickUses} uses): craft a spare now (3 cobblestone + 2 sticks); keep sticks/planks when going underground`)
  // Underground kit (descend_stairs refuses with KIT_MISSING): spare pickaxe, or table + 2 sticks.
  if (pick > 0 && !underground && !undergroundKitReady(counts)) advice.push('before going underground: carry a spare pickaxe or a crafting_table + 2 sticks (else KIT_MISSING)')
  const armorPieces = ['head', 'torso', 'legs', 'feet'].filter((slot) => status.equipment[slot]).length
  if (armorPieces < 4 && has(/^iron_ingot$/) >= 5 + (pick < 3 ? 3 : 0)) advice.push(`armor ${armorPieces}/4: craft iron armor (chestplate 8, legs 7, helmet 5, boots 4 ingots)`)
  if (has(/^torch$/) === 0 && has(/^(coal|charcoal)$/) > 0 && has(/^stick$|_planks$|_log$/) > 0) advice.push('no torches: craft torch (coal/charcoal + stick)')
  if (status.inventorySlotsUsed >= 32) advice.push(`inventory ${status.inventorySlotsUsed}/36: storage.deposit_excess near a chest, else storage.discard_junk`)
  return advice.slice(0, 4)
}

export interface CompactStatus extends Record<string, unknown> {}

const edible = /^(?:cooked_\w+|bread|apple|baked_potato|carrot|potato|beetroot|\w+_stew|beetroot_soup|cookie|melon_slice|pumpkin_pie|sweet_berries|glow_berries|dried_kelp|honey_bottle|golden_carrot|beef|porkchop|chicken|mutton|rabbit|cod|salmon|tropical_fish|rotten_flesh)$/

/**
 * With no food carried, point at food in a remembered container nearby: a
 * starving bot sat for hours next to a chest holding 9 rotten flesh because
 * nothing reminded it. Rotten flesh only counts as a last resort.
 */
export function storedFoodAdvice(
  status: { safeFoodCount: number; food: number; health: number; dimension: string; position: { x: number; y: number; z: number } },
  containers: Array<{ dimension: string; position: { x: number; y: number; z: number }; items: Array<{ name: string; count: number }> }>,
  radius = 64
): string | undefined {
  if (status.safeFoodCount > 0 || status.food >= 18) return undefined
  const desperate = status.health <= 8
  let best: { text: string; rank: number; distance: number } | undefined
  for (const container of containers) {
    if (!status.dimension.includes(container.dimension.replace(/^minecraft:/, ''))) continue
    const dx = container.position.x - status.position.x, dy = container.position.y - status.position.y, dz = container.position.z - status.position.z
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (distance > radius) continue
    const foods = new Map<string, number>()
    for (const item of container.items) if (edible.test(item.name) && (item.name !== 'rotten_flesh' || desperate)) foods.set(item.name, (foods.get(item.name) ?? 0) + item.count)
    if (!foods.size) continue
    const rank = [...foods.keys()].some((name) => name !== 'rotten_flesh') ? 0 : 1
    if (best && (best.rank < rank || (best.rank === rank && best.distance <= distance))) continue
    const list = [...foods].map(([name, count]) => `${name} x${count}`).join(', ')
    const { x, y, z } = container.position
    best = { rank, distance, text: `food stored ${Math.round(distance)}m away: chest ${x},${y},${z} has ${list} (storage.withdraw then survival.eat {item})${rank ? '; rotten_flesh is a last resort: 2 of them bring food to 18+ so health regenerates' : ''}` }
  }
  return best?.text
}

export function compactQuickStatus(status: QuickStatus): CompactStatus {
  const inv: Record<string, number> = {}
  const tools: string[] = []
  for (const item of status.inventory) {
    if (item.durabilityMax != null) tools.push(itemText(item))
    else inv[item.name] = (inv[item.name] ?? 0) + item.count
  }
  const equip: Record<string, string> = {}
  for (const [slot, item] of Object.entries(status.equipment)) if (item) equip[slot] = itemText(item)
  const flags = (['onFire', 'inWater', 'eyeInWater', 'inLava', 'inWeb'] as const).filter((key) => status[key])
  if (!status.onGround && !status.inWater) flags.push('airborne' as never)
  const blocks = status.localBlocks
  const nearby: Record<string, unknown> = {}
  if (status.nearby.visibleHostiles.length) nearby.hostiles = status.nearby.visibleHostiles.map((entity) => entityText(entity, true))
  const tracked = status.nearby.trackedHostiles
  // Gorev 18 A.3-4: a hostile behind a wall is only heard (fairplay.ts): direction instead of position.
  const heard = (tracked[0] as { heard?: string } | undefined)?.heard
  if (tracked[0]) nearby.tracked = `${tracked.length} (nearest ${entityText(tracked[0])}${heard ? ` heard ${heard}` : ''})`
  if (status.nearby.visiblePlayers.length) nearby.players = status.nearby.visiblePlayers.map((entity) => entityText(entity))
  if (status.nearby.visibleItems.length) nearby.items = status.nearby.visibleItems.map((entity) => entityText(entity))
  const out: CompactStatus = {
    dim: status.dimension.replace(/^minecraft:/, ''),
    pos: [r1(status.position.x), r1(status.position.y), r1(status.position.z)],
    hp: r1(status.health),
    food: status.food,
    safeFood: status.safeFoodCount,
    time: `${status.dayPhase} ${status.timeOfDay}${status.isNight ? ` dawnIn=${Math.round(status.ticksUntilDawn / 20)}s` : ` nightIn=${status.realSecondsUntilNight}s`}${status.canSleepNow ? ' canSleep' : ''}`,
    biome: status.biome,
    light: `block ${status.blockLight} sky ${status.skyLight}${status.weather === 'rain' ? ' rain' : ''}`,
    held: status.heldItem,
    slots: `${status.inventorySlotsUsed}/36`,
    inv,
    tools,
    equip,
    blocks: `below=${blocks.below} feet=${blocks.feet} head=${blocks.head} up2=${blocks.above2}`,
    up: `${status.mobility.verticalClearanceUp} clear${status.mobility.canPillarUp ? `, pillar ok (${status.mobility.scaffoldItems.join('/')})` : ''}`,
    nearby
  }
  if (flags.length) out.flags = flags
  if (status.inWater && status.air != null) out.air = status.air
  if (status.lifeState !== 'alive') out.lifeState = status.lifeState
  if (status.justRespawned) out.justRespawned = true
  if (status.deathSequence) out.deaths = status.deathSequence
  if (status.deathInventoryKept !== undefined) out.deathInventoryKept = status.deathInventoryKept
  if (status.lastDeathPosition) out.lastDeath = [Math.round(status.lastDeathPosition.x), Math.round(status.lastDeathPosition.y), Math.round(status.lastDeathPosition.z)]
  if (status.activeAction) out.activeAction = status.activeAction
  if (status.alerts.length) out.alerts = status.alerts
  const events = dedupeEvents(status.recentEvents, 5)
  if (events.length) out.events = events
  const advice = progressionAdvice(status)
  if (advice.length) out.advice = advice
  return out
}

/** Compact reflex supervisor view: only what changes decisions. */
export function compactSupervisor(view: any, nowMs = Date.now()): Record<string, unknown> {
  const out: Record<string, unknown> = { active: Boolean(view?.active) }
  if (view?.enabled === false) out.enabled = false
  const lastAt = Number(view?.lastActionAt ?? 0)
  if (lastAt && nowMs - lastAt <= 90_000 && view?.lastResult) {
    out.last = `${Math.round((nowMs - lastAt) / 1000)}s ago ${view.lastResult.code}: ${String(view.lastResult.message ?? '').slice(0, 90)}`
  }
  return out
}

export function compactReflex(reflex: any): Record<string, unknown> {
  if (!reflex || reflex.type === 'none') return { type: 'none' }
  return reflex
}
