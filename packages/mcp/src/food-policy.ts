// Gorev 7 md. 3: yemek politikasi (saf, test edilebilir).
// Olcum (loglar/mcp/mcp-2026-12-15.jsonl + bot/veri/agent-gorev4.sqlite): 17 "Safe moment" yemenin 15'i
// test sureclerinde (live-grim-melee aclik efekti, girisin ~30 sn sonrasi, aclik 12-13 can 20) yarisan
// refleksti; gercek oyunda (D1) 2 yeme: modelin pisirmek icin avladigi cig beef'i yedi (smelt
// INSUFFICIENT_INPUT) ve 20 sn sonra cooked_beef'i aclik 14'te yedi (2 puan tasma). Eski kural:
// aclik < 14 ya da (can < 20 ve aclik < 18) -> can 19'da bile 8'lik et; secim: en yuksek puan.
// Yeni kural:
// - normal: aclik <= 14 ve secilen yiyecek tasmiyor (<= 1 puan) ya da aclik <= 10; envanter bilinmiyorsa <= 13;
// - iyilesme: can < 16 ve aclik < 18 (dogal yenilenme aclik >= 18 ister);
// - iki yeme arasi en az 30 sn (acil haric);
// - acil: can <= 6 ya da (zehirli ve can <= 10): en cok iyilestiren (zehirde sut, gerekirse altin elma);
// - aclik <= 3: zararli yiyecekler de (once cig tavuk, sonra curuk et ...);
// - cig et: pisirilebiliyorsa (firin + yakit) ve acil degilse once pisir; degilse hazir yiyecek yoksa cig ye
//   (cig tavuk haric); degerliler (altin elma/havuc) normalde yenmez.
// Eski davranis: MCMATE_FOOD_LEGACY=1 (eski adi MCAI_YEMEK_ESKI).

export interface FoodInfo { points: number; saturation: number }

/** Vanilla 1.21+/26.x food values (points, saturation). */
export const FOODS: Readonly<Record<string, FoodInfo>> = {
  apple: { points: 4, saturation: 2.4 }, baked_potato: { points: 5, saturation: 6 }, beef: { points: 3, saturation: 1.8 },
  beetroot: { points: 1, saturation: 1.2 }, beetroot_soup: { points: 6, saturation: 7.2 }, bread: { points: 5, saturation: 6 },
  carrot: { points: 3, saturation: 3.6 }, chicken: { points: 2, saturation: 1.2 }, chorus_fruit: { points: 4, saturation: 2.4 },
  cod: { points: 2, saturation: 0.4 }, cooked_beef: { points: 8, saturation: 12.8 }, cooked_chicken: { points: 6, saturation: 7.2 },
  cooked_cod: { points: 5, saturation: 6 }, cooked_mutton: { points: 6, saturation: 9.6 }, cooked_porkchop: { points: 8, saturation: 12.8 },
  cooked_rabbit: { points: 5, saturation: 6 }, cooked_salmon: { points: 6, saturation: 9.6 }, cookie: { points: 2, saturation: 0.4 },
  dried_kelp: { points: 1, saturation: 0.6 }, enchanted_golden_apple: { points: 4, saturation: 9.6 }, glow_berries: { points: 2, saturation: 0.4 },
  golden_apple: { points: 4, saturation: 9.6 }, golden_carrot: { points: 6, saturation: 14.4 }, honey_bottle: { points: 6, saturation: 1.2 },
  melon_slice: { points: 2, saturation: 1.2 }, mushroom_stew: { points: 6, saturation: 7.2 }, mutton: { points: 2, saturation: 1.2 },
  poisonous_potato: { points: 2, saturation: 1.2 }, porkchop: { points: 3, saturation: 1.8 }, potato: { points: 1, saturation: 0.6 },
  pufferfish: { points: 1, saturation: 0.2 }, pumpkin_pie: { points: 8, saturation: 4.8 }, rabbit: { points: 3, saturation: 1.8 },
  rabbit_stew: { points: 10, saturation: 12 }, rotten_flesh: { points: 4, saturation: 0.8 }, salmon: { points: 2, saturation: 0.4 },
  spider_eye: { points: 2, saturation: 3.2 }, suspicious_stew: { points: 6, saturation: 7.2 }, sweet_berries: { points: 2, saturation: 0.4 },
  tropical_fish: { points: 1, saturation: 0.2 }
}

/** Raw food -> what a furnace/smoker makes of it. */
export const COOKS: Readonly<Record<string, string>> = {
  beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken',
  rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon', potato: 'baked_potato'
}
/** Precious: kept for emergencies (and the golden carrot for later). */
export const PRECIOUS = new Set(['golden_apple', 'enchanted_golden_apple', 'golden_carrot'])
/** Harmful, in the order a starving player would rather eat them (raw chicken: 30% hunger only). */
export const HARMFUL_ORDER = ['chicken', 'rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish']
const HARMFUL = new Set(HARMFUL_ORDER)
/** Never chosen automatically (chorus teleports the player: a movement anomaly; stew effect is random). */
const NEVER_AUTO = new Set(['chorus_fruit', 'suspicious_stew'])

export const foodPolicyDefaults = {
  normalMax: 14,
  normalUnknownInventoryMax: 13,
  forceBelow: 10,
  wasteTolerance: 1,
  healHealth: 16,
  healFoodBelow: 18,
  minIntervalMs: 30_000,
  emergencyIntervalMs: 3_000,
  emergencyHealth: 6,
  poisonedHealth: 10,
  criticalFood: 4,
  starvingFood: 3
}
export type FoodPolicyOptions = typeof foodPolicyDefaults

export const foodLegacy = (): boolean => (process.env.MCMATE_FOOD_LEGACY ?? process.env.MCAI_YEMEK_ESKI) === '1'

export type FoodMode = 'emergency' | 'starving' | 'critical' | 'heal' | 'normal'
export interface FoodContext {
  food: number
  health: number
  poisoned?: boolean
  /** Undefined = unknown (no eat recorded this session). */
  msSinceLastEat?: number
}
export interface InventoryEntry { name: string; count: number }
export interface FoodChoice {
  action: 'eat' | 'cook'
  /** Item eaten (eat) or raw item to cook first (cook). */
  item: string
  /** Food points the eaten item gives (cooked result for cook). */
  points: number
  /** Points lost above 20. */
  waste: number
  reason: string
}

const infoOf = (name: string, lookup?: (name: string) => FoodInfo | undefined): FoodInfo | undefined => lookup?.(name) ?? FOODS[name]

/**
 * Pick what to eat. `canCook` = a furnace (nearby or carried and placeable) and fuel are available;
 * only used outside emergencies. Returns undefined when nothing suitable is carried.
 */
export function chooseFood(inventory: InventoryEntry[], ctx: FoodContext, mode: FoodMode, options: { canCook?: boolean; lookup?: (name: string) => FoodInfo | undefined } = {}): FoodChoice | undefined {
  const have = new Map<string, number>()
  for (const entry of inventory) if (entry.count > 0) have.set(entry.name, (have.get(entry.name) ?? 0) + entry.count)
  const deficit = Math.max(0, 20 - ctx.food)
  const waste = (points: number): number => Math.max(0, points - deficit)
  const make = (action: 'eat' | 'cook', item: string, points: number, reason: string): FoodChoice => ({ action, item, points, waste: waste(points), reason })
  const edible = [...have.keys()].filter((name) => (infoOf(name, options.lookup)?.points ?? 0) > 0)

  if (mode === 'emergency') {
    if (ctx.poisoned && have.has('milk_bucket')) return make('eat', 'milk_bucket', 0, 'poisoned: milk clears the poison')
    if (ctx.health <= 4 && have.has('enchanted_golden_apple') && !have.has('golden_apple')) return make('eat', 'enchanted_golden_apple', 4, 'critical health: enchanted golden apple')
    if (have.has('golden_apple')) return make('eat', 'golden_apple', 4, 'emergency: golden apple (regeneration + absorption)')
    // Fastest healing without a golden apple: most points + saturation (regeneration needs food >= 18).
    const ready = edible.filter((name) => !PRECIOUS.has(name) && !HARMFUL.has(name) && !NEVER_AUTO.has(name))
    const best = ready.sort((a, b) => {
      const ia = infoOf(a, options.lookup)!, ib = infoOf(b, options.lookup)!
      return (ib.points + ib.saturation) - (ia.points + ia.saturation)
    })[0]
    if (best) return make('eat', best, infoOf(best, options.lookup)!.points, 'emergency: most healing food carried')
    if (have.has('golden_carrot')) return make('eat', 'golden_carrot', 6, 'emergency: golden carrot')
    if (ctx.health <= 4 && have.has('enchanted_golden_apple')) return make('eat', 'enchanted_golden_apple', 4, 'critical health: enchanted golden apple')
    if (ctx.food <= foodPolicyDefaults.starvingFood) return starvingChoice(have, ctx.poisoned, make)
    return undefined
  }

  const ready = edible.filter((name) => !PRECIOUS.has(name) && !HARMFUL.has(name) && !NEVER_AUTO.has(name) && !COOKS[name])
  const byFit = (names: string[], pointsOf: (name: string) => number): string | undefined => names.sort((a, b) => {
    const wa = Math.max(0, waste(pointsOf(a)) - foodPolicyDefaults.wasteTolerance)
    const wb = Math.max(0, waste(pointsOf(b)) - foodPolicyDefaults.wasteTolerance)
    if (wa !== wb) return wa - wb
    const pa = pointsOf(a), pb = pointsOf(b)
    if (pa !== pb) return pb - pa
    return (infoOf(b, options.lookup)?.saturation ?? 0) - (infoOf(a, options.lookup)?.saturation ?? 0)
  })[0]
  const readyPick = byFit(ready, (name) => infoOf(name, options.lookup)!.points)
  if (readyPick) return make('eat', readyPick, infoOf(readyPick, options.lookup)!.points, 'best fitting ready food')

  // Only raw food left: cook it first when a furnace and fuel are at hand and there is time.
  const raw = edible.filter((name) => COOKS[name] && infoOf(COOKS[name]!, options.lookup))
  if (raw.length && options.canCook && (mode === 'normal' || mode === 'heal')) {
    const pick = byFit([...raw], (name) => infoOf(COOKS[name]!, options.lookup)!.points)!
    return make('cook', pick, infoOf(COOKS[pick]!, options.lookup)!.points, `cook ${pick} first (furnace and fuel at hand)`)
  }
  const rawSafe = raw.filter((name) => name !== 'chicken')
  const rawPick = byFit(rawSafe, (name) => infoOf(name, options.lookup)!.points)
  if (rawPick) return make('eat', rawPick, infoOf(rawPick, options.lookup)!.points, 'no ready food and no furnace/fuel: raw')
  if (ctx.food <= foodPolicyDefaults.starvingFood) return starvingChoice(have, ctx.poisoned, make)
  return undefined
}

function starvingChoice(have: Map<string, number>, poisoned: boolean | undefined, make: (action: 'eat', item: string, points: number, reason: string) => FoodChoice): FoodChoice | undefined {
  for (const name of HARMFUL_ORDER) {
    if (!have.has(name)) continue
    if (poisoned && /spider_eye|poisonous_potato|pufferfish/.test(name)) continue
    return make('eat', name, FOODS[name]?.points ?? 1, 'starving: harmful food is the only option')
  }
  for (const name of ['golden_carrot', 'golden_apple', 'enchanted_golden_apple']) if (have.has(name)) return make('eat', name, FOODS[name]?.points ?? 4, 'starving: precious food')
  return undefined
}

/** Mode the automatic eat uses for the current state (same thresholds as eatDecision). */
export function foodModeOf(ctx: FoodContext, o: FoodPolicyOptions = foodPolicyDefaults): FoodMode {
  if (ctx.health <= o.emergencyHealth || (ctx.poisoned === true && ctx.health <= o.poisonedHealth)) return 'emergency'
  if (ctx.food <= o.starvingFood) return 'starving'
  if (ctx.food <= o.criticalFood) return 'critical'
  if (ctx.health < o.healHealth && ctx.food < o.healFoodBelow) return 'heal'
  return 'normal'
}

export interface EatDecision { eat: boolean; mode?: FoodMode; reason: string; choice?: FoodChoice }

/**
 * Should the player eat now? `inventory` undefined = unknown (falls back to `safeFoodCount`).
 * Does not look at threats: the reflex decides whether the moment is calm.
 */
export function eatDecision(state: FoodContext & { inventory?: InventoryEntry[]; safeFoodCount?: number }, options: Partial<FoodPolicyOptions> & { canCook?: boolean } = {}): EatDecision {
  const o = { ...foodPolicyDefaults, ...options }
  const since = state.msSinceLastEat ?? Number.POSITIVE_INFINITY
  const known = Array.isArray(state.inventory)
  const choose = (mode: FoodMode): FoodChoice | undefined => known ? chooseFood(state.inventory!, state, mode, { canCook: options.canCook }) : undefined
  const unknownHasFood = !known && state.safeFoodCount !== 0
  const emergency = state.health <= o.emergencyHealth || (state.poisoned === true && state.health <= o.poisonedHealth)
  if (emergency && since >= o.emergencyIntervalMs) {
    const choice = choose('emergency')
    const canEat = (choice && (state.food < 20 || /golden_apple|milk_bucket/.test(choice.item))) || (!known && unknownHasFood && state.food < 20)
    if (canEat) return { eat: true, mode: 'emergency', reason: `Emergency: health ${state.health}${state.poisoned ? ' (poisoned)' : ''}, food ${state.food}${choice ? `: ${choice.item}` : ''}`, choice }
  }
  if (state.food <= o.criticalFood) {
    const mode: FoodMode = state.food <= o.starvingFood ? 'starving' : 'critical'
    const choice = choose(mode)
    if (choice || unknownHasFood) return { eat: true, mode, reason: `Food critically low (${state.food})`, choice }
    return { eat: false, reason: `Food critically low (${state.food}) but nothing edible carried` }
  }
  if (since < o.minIntervalMs) return { eat: false, reason: `Ate ${Math.round(since / 1000)}s ago (min ${o.minIntervalMs / 1000}s)` }
  if (state.health < o.healHealth && state.food < o.healFoodBelow) {
    const choice = choose('heal')
    if (choice || unknownHasFood) return { eat: true, mode: 'heal', reason: `Heal: health ${state.health} needs food >= 18 (food ${state.food})`, choice }
  }
  if (!known) {
    if (unknownHasFood && state.food <= o.normalUnknownInventoryMax) return { eat: true, mode: 'normal', reason: `Hungry: food ${state.food}` }
    return { eat: false, reason: 'Not hungry enough' }
  }
  if (state.food > o.normalMax) return { eat: false, reason: `Food ${state.food} > ${o.normalMax}` }
  const choice = choose('normal')
  if (!choice) return { eat: false, reason: 'Nothing suitable to eat' }
  // Fewer, bigger meals: while a bigger carried food would still overflow, wait for it to fit
  // (one cooked beef at 13 instead of bread at 14 and again 5 points later).
  const bigger = biggestOption(state.inventory!, choice)
  if (bigger > choice.points && state.food > o.forceBelow && state.food + bigger - 20 > o.wasteTolerance) {
    return { eat: false, reason: `Food ${state.food}: waiting until a ${bigger}-point meal fits` }
  }
  if (choice.waste <= o.wasteTolerance || state.food <= o.forceBelow) return { eat: true, mode: 'normal', reason: `Hungry: food ${state.food}, ${choice.action} ${choice.item} (waste ${choice.waste})`, choice }
  return { eat: false, reason: `Food ${state.food}: ${choice.item} would waste ${choice.waste}; wait` }
}

/** Points of the biggest meal of the same kind (ready food, or the cooked form when cooking) carried. */
function biggestOption(inventory: InventoryEntry[], choice: FoodChoice): number {
  let best = 0
  for (const entry of inventory) {
    if (entry.count <= 0 || PRECIOUS.has(entry.name) || HARMFUL.has(entry.name) || NEVER_AUTO.has(entry.name)) continue
    const cooked = COOKS[entry.name]
    if (choice.action === 'cook') { if (cooked) best = Math.max(best, FOODS[cooked]?.points ?? 0); continue }
    if (cooked && COOKS[choice.item] === undefined) continue
    best = Math.max(best, FOODS[entry.name]?.points ?? 0)
  }
  return best
}

/** Old (pre-Gorev-7) safe-moment rule, kept for MCMATE_FOOD_LEGACY=1 and the simulation comparison. */
export function legacyHungry(food: number, health: number): boolean {
  return food < 14 || (health < 20 && food < 18)
}

/** Old automatic choice: highest food points among non-avoided items, else the non-harmful ones. */
export function legacyChoice(inventory: InventoryEntry[]): string | undefined {
  const avoided = /^(?:rotten_flesh|spider_eye|poisonous_potato|pufferfish|chorus_fruit|suspicious_stew|golden_apple|enchanted_golden_apple|golden_carrot)$/
  const foods = inventory.filter((x) => x.count > 0 && (FOODS[x.name]?.points ?? 0) > 0)
  const byValue = (a: InventoryEntry, b: InventoryEntry): number => (FOODS[b.name]?.points ?? 0) - (FOODS[a.name]?.points ?? 0)
  return (foods.filter((x) => !avoided.test(x.name)).sort(byValue)[0] ?? foods.filter((x) => !/^(?:rotten_flesh|spider_eye|poisonous_potato|pufferfish)$/.test(x.name)).sort(byValue)[0])?.name
}

export interface SimResult { eats: number; wastedPoints: number; rawEaten: number; cooked: number; preciousEaten: number; harmfulEaten: number; minFood: number; hoursSimulated: number; perHour: number; healthLowTicks: number }

/**
 * Deterministic hunger simulation (old vs new rule). Exhaustion per second follows a mixed
 * activity profile (walking/mining/sprint bursts ~ 0.065/s = one food point per ~60 s once
 * saturation is gone); damage events every `damageEverySec` take `damage` hp. Regeneration:
 * food >= 18 heals 1 hp per 4 s at 6 exhaustion; saturation is spent before food.
 */
export function simulateHunger(policy: 'old' | 'new', options: { seconds?: number; inventory?: InventoryEntry[]; canCook?: boolean; exhaustionPerSec?: number; damageEverySec?: number; damage?: number } = {}): SimResult {
  const seconds = options.seconds ?? 3600
  const inv = new Map<string, number>()
  for (const e of options.inventory ?? [{ name: 'cooked_beef', count: 16 }, { name: 'bread', count: 16 }, { name: 'beef', count: 16 }, { name: 'carrot', count: 16 }, { name: 'golden_apple', count: 2 }]) inv.set(e.name, e.count)
  let food = 20, saturation = 5, exhaustion = 0, health = 20
  let lastEat = -1e9
  const r: SimResult = { eats: 0, wastedPoints: 0, rawEaten: 0, cooked: 0, preciousEaten: 0, harmfulEaten: 0, minFood: 20, hoursSimulated: seconds / 3600, perHour: 0, healthLowTicks: 0 }
  const exhaustionPerSec = options.exhaustionPerSec ?? 0.065
  const eat = (name: string, t: number): void => {
    const info = FOODS[name]
    if (!info) return
    inv.set(name, (inv.get(name) ?? 0) - 1)
    r.wastedPoints += Math.max(0, food + info.points - 20)
    food = Math.min(20, food + info.points)
    saturation = Math.min(food, saturation + info.saturation)
    r.eats++
    if (COOKS[name]) r.rawEaten++
    if (PRECIOUS.has(name)) r.preciousEaten++
    if (HARMFUL.has(name)) r.harmfulEaten++
    lastEat = t
  }
  for (let t = 0; t < seconds; t++) {
    exhaustion += exhaustionPerSec
    if (options.damageEverySec && t > 0 && t % options.damageEverySec === 0) health = Math.max(1, health - (options.damage ?? 4))
    if (food >= 18 && health < 20 && t % 4 === 0) { health = Math.min(20, health + 1); exhaustion += 6 }
    while (exhaustion >= 4) { exhaustion -= 4; if (saturation > 0) saturation = Math.max(0, saturation - 1); else food = Math.max(0, food - 1) }
    r.minFood = Math.min(r.minFood, food)
    if (health <= 6) r.healthLowTicks++
    const inventory = [...inv.entries()].map(([name, count]) => ({ name, count })).filter((e) => e.count > 0)
    if (policy === 'old') {
      // Old reflex: no interval of its own (supervisor cooldown 10 s), every eat is one item.
      if ((legacyHungry(food, health) || food <= 4) && t - lastEat >= 10) {
        const pick = legacyChoice(inventory)
        if (pick && food < 20) eat(pick, t)
      }
      continue
    }
    const decision = eatDecision({ food, health, msSinceLastEat: (t - lastEat) * 1000, inventory }, { canCook: options.canCook })
    if (!decision.eat || !decision.choice || food >= 20 && !/golden_apple/.test(decision.choice.item)) continue
    if (decision.choice.action === 'cook') {
      const cooked = COOKS[decision.choice.item]!
      inv.set(decision.choice.item, (inv.get(decision.choice.item) ?? 0) - 1)
      inv.set(cooked, (inv.get(cooked) ?? 0) + 1)
      r.cooked++
      eat(cooked, t)
    } else eat(decision.choice.item, t)
  }
  r.perHour = Math.round((r.eats / r.hoursSimulated) * 10) / 10
  return r
}
