import test from 'node:test'
import assert from 'node:assert/strict'
import { chooseFood, eatDecision, foodModeOf, legacyChoice, simulateHunger } from './food-policy.js'
import { evaluateQuickReflex, type QuickReflexState } from './reflexes.js'

const inv = (...names: Array<string | [string, number]>) => names.map((n) => Array.isArray(n) ? { name: n[0], count: n[1] } : { name: n, count: 4 })

test('food choice table: best fit for the gap, no precious, no harmful, cooked before raw', () => {
  // gap 7 (food 13): cooked beef 8 wastes 1 (tolerated) -> the most filling
  assert.equal(chooseFood(inv('cooked_beef', 'bread', 'carrot'), { food: 13, health: 20 }, 'normal')?.item, 'cooked_beef')
  // gap 6 (food 14): beef would waste 2 -> bread 5 (or cooked mutton 6) fits
  assert.equal(chooseFood(inv('cooked_beef', 'bread'), { food: 14, health: 20 }, 'normal')?.item, 'bread')
  assert.equal(chooseFood(inv('cooked_beef', 'bread', 'cooked_mutton'), { food: 14, health: 20 }, 'normal')?.item, 'cooked_mutton')
  // precious never in normal mode
  assert.equal(chooseFood(inv('golden_apple', 'golden_carrot', 'enchanted_golden_apple'), { food: 10, health: 20 }, 'normal'), undefined)
  assert.equal(chooseFood(inv('golden_apple', 'apple'), { food: 10, health: 20 }, 'normal')?.item, 'apple')
  // harmful only when starving; raw chicken never as plain raw food
  assert.equal(chooseFood(inv('rotten_flesh', 'spider_eye', 'chicken'), { food: 10, health: 20 }, 'normal'), undefined)
  assert.equal(chooseFood(inv('rotten_flesh', 'spider_eye', 'chicken'), { food: 2, health: 20 }, 'starving')?.item, 'chicken')
  assert.equal(chooseFood(inv('rotten_flesh', 'spider_eye'), { food: 2, health: 20 }, 'starving')?.item, 'rotten_flesh')
  assert.equal(chooseFood(inv('spider_eye', 'poisonous_potato'), { food: 2, health: 20, poisoned: true }, 'starving'), undefined, 'no poison food while poisoned')
  // never automatic: chorus fruit (teleport), suspicious stew
  assert.equal(chooseFood(inv('chorus_fruit', 'suspicious_stew'), { food: 2, health: 20 }, 'starving'), undefined)
  // ready food beats raw; raw only when nothing ready
  assert.equal(chooseFood(inv('beef', 'bread'), { food: 12, health: 20 }, 'normal', { canCook: true })?.item, 'bread')
  assert.equal(chooseFood(inv('beef'), { food: 12, health: 20 }, 'normal')?.item, 'beef')
})

test('cook decision: raw meat with furnace+fuel cooks first unless urgent; raw chicken is cooked, never eaten raw', () => {
  const c = chooseFood(inv('beef', 'mutton'), { food: 12, health: 20 }, 'normal', { canCook: true })
  assert.equal(c?.action, 'cook')
  assert.equal(c?.item, 'beef', 'cooked beef 8 fits the gap of 8')
  assert.equal(chooseFood(inv('chicken'), { food: 12, health: 20 }, 'normal', { canCook: true })?.action, 'cook')
  assert.equal(chooseFood(inv('chicken'), { food: 12, health: 20 }, 'normal', { canCook: false }), undefined)
  // urgent modes never wait for a furnace
  assert.equal(chooseFood(inv('beef'), { food: 4, health: 20 }, 'critical', { canCook: true })?.action, 'eat')
  assert.equal(chooseFood(inv('beef'), { food: 12, health: 5 }, 'emergency', { canCook: true })?.action, 'eat')
  assert.equal(chooseFood(inv('beef'), { food: 12, health: 15 }, 'heal', { canCook: true })?.action, 'cook')
})

test('emergency choice: milk when poisoned, golden apple, then the most healing food', () => {
  assert.equal(chooseFood(inv('milk_bucket', 'golden_apple', 'bread'), { food: 12, health: 5, poisoned: true }, 'emergency')?.item, 'milk_bucket')
  assert.equal(chooseFood(inv('golden_apple', 'cooked_beef'), { food: 12, health: 5 }, 'emergency')?.item, 'golden_apple')
  assert.equal(chooseFood(inv('cooked_beef', 'bread', 'carrot'), { food: 12, health: 5 }, 'emergency')?.item, 'cooked_beef')
  assert.equal(chooseFood(inv('enchanted_golden_apple', 'bread'), { food: 12, health: 6 }, 'emergency')?.item, 'bread', 'enchanted apple only at <= 4')
  assert.equal(chooseFood(inv('enchanted_golden_apple', 'bread'), { food: 12, health: 3 }, 'emergency')?.item, 'enchanted_golden_apple')
  assert.equal(foodModeOf({ food: 15, health: 6 }), 'emergency')
  assert.equal(foodModeOf({ food: 15, health: 9, poisoned: true }), 'emergency')
  assert.equal(foodModeOf({ food: 15, health: 12, poisoned: true }), 'heal')
  assert.equal(foodModeOf({ food: 3, health: 20 }), 'starving')
})

test('eat thresholds: <= 14 when the food fits, heal at health < 16 and food < 18, 30 s interval', () => {
  const bag = inv('cooked_beef', 'bread')
  assert.equal(eatDecision({ food: 15, health: 20, inventory: bag }).eat, false)
  assert.equal(eatDecision({ food: 14, health: 20, inventory: bag }).eat, false, 'bread fits, but waiting one point lets the beef fit (fewer meals)')
  assert.equal(eatDecision({ food: 14, health: 20, inventory: inv('bread') }).eat, true, 'bread fits a gap of 6')
  assert.equal(eatDecision({ food: 14, health: 20, inventory: inv('cooked_beef') }).eat, false, 'beef would waste 2 at food 14: wait')
  assert.equal(eatDecision({ food: 13, health: 20, inventory: inv('cooked_beef') }).eat, true)
  assert.equal(eatDecision({ food: 17, health: 19, inventory: bag }).eat, false, 'old rule ate here (health < 20)')
  assert.equal(eatDecision({ food: 17, health: 15, inventory: bag }).eat, true, 'regeneration needs food >= 18')
  assert.equal(eatDecision({ food: 12, health: 20, inventory: bag, msSinceLastEat: 10_000 }).eat, false)
  assert.equal(eatDecision({ food: 12, health: 20, inventory: bag, msSinceLastEat: 31_000 }).eat, true)
  assert.equal(eatDecision({ food: 3, health: 20, inventory: bag, msSinceLastEat: 1_000 }).eat, true, 'critical food ignores the interval')
  assert.equal(eatDecision({ food: 12, health: 5, inventory: bag, msSinceLastEat: 4_000 }).mode, 'emergency')
  assert.equal(eatDecision({ food: 12, health: 5, inventory: bag, msSinceLastEat: 1_000 }).eat, false, 'emergency waits for the last eat to land')
  assert.equal(eatDecision({ food: 20, health: 5, inventory: inv('bread') }).eat, false, 'full: normal food cannot be eaten')
  assert.equal(eatDecision({ food: 20, health: 5, inventory: inv('golden_apple') }).eat, true, 'golden apple works at full food')
  // inventory unknown: only safeFoodCount, conservative <= 13
  assert.equal(eatDecision({ food: 14, health: 20, safeFoodCount: 3 }).eat, false)
  assert.equal(eatDecision({ food: 13, health: 20, safeFoodCount: 3 }).eat, true)
})

const calm: QuickReflexState = { health: 20, food: 13, inWater: false, inLava: false, onFire: false, lifeState: 'alive', safeFoodCount: 4, nearby: { visibleHostiles: [], trackedHostiles: [] } }

test('reflex: emergency eat (90) after retreat/defend, never while a low-health retreat applies; interval honoured', () => {
  const e = evaluateQuickReflex({ ...calm, health: 5, food: 15, inventory: inv('bread', 'golden_apple') })
  assert.equal(e.type, 'eat')
  assert.equal(e.priority, 90)
  const poisoned = evaluateQuickReflex({ ...calm, health: 9, food: 18, poisoned: true, inventory: inv('bread') })
  assert.equal(poisoned.type === 'eat' && poisoned.priority, 90)
  // zombie on top at low health: retreat wins
  const r = evaluateQuickReflex({ ...calm, health: 5, food: 15, inventory: inv('bread'), nearby: { visibleHostiles: [{ id: 3, name: 'zombie', distance: 2 }] } })
  assert.equal(r.type, 'retreat')
  // a safe-moment eat 10 s after the last one is skipped
  assert.equal(evaluateQuickReflex({ ...calm, food: 12, inventory: inv('bread'), msSinceLastEat: 10_000 }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...calm, food: 12, inventory: inv('bread'), msSinceLastEat: 40_000 }).type, 'eat')
  // old rule ate at health 19 / food 17; new does not
  assert.equal(evaluateQuickReflex({ ...calm, health: 19, food: 17, inventory: inv('cooked_beef') }).type, 'none')
  // only harmful food and not starving: no eat reflex
  assert.equal(evaluateQuickReflex({ ...calm, food: 10, safeFoodCount: 0, inventory: inv('rotten_flesh') }).type, 'none')
})

test('reflex: MCMATE_FOOD_LEGACY=1 restores the old safe-moment rule', () => {
  process.env.MCMATE_FOOD_LEGACY = '1'
  try {
    assert.equal(evaluateQuickReflex({ ...calm, health: 19, food: 17, inventory: inv('cooked_beef') }).type, 'eat')
    const old = evaluateQuickReflex({ ...calm, health: 5, food: 15, inventory: inv('bread') })
    assert.equal(old.type === 'eat' && old.priority, 30, 'no emergency (preempting) eat in the old rule')
    assert.equal(legacyChoice(inv('cooked_beef', 'bread')), 'cooked_beef')
  } finally { delete process.env.MCMATE_FOOD_LEGACY }
})

test('simulation old vs new: fewer eats, less waste, no raw meat eaten when cooking is possible', () => {
  // Mixed bag (cooked beef, bread, raw beef, carrots, 2 golden apples), damage 3 every 5 min.
  const mixed = { seconds: 3600, damageEverySec: 300, damage: 3 }
  const oldMixed = simulateHunger('old', mixed)
  const newMixed = simulateHunger('new', { ...mixed, canCook: true })
  assert.ok(newMixed.eats <= oldMixed.eats, `eats old ${oldMixed.eats} new ${newMixed.eats}`)
  assert.ok(newMixed.wastedPoints < oldMixed.wastedPoints / 2, `waste old ${oldMixed.wastedPoints} new ${newMixed.wastedPoints}`)
  assert.equal(newMixed.preciousEaten, 0)
  // Only raw meat (+ carrots, rotten flesh, raw chicken): the old reflex ate raw beef 20 times an hour.
  const raw = { ...mixed, inventory: [{ name: 'beef', count: 20 }, { name: 'chicken', count: 10 }, { name: 'carrot', count: 10 }, { name: 'golden_apple', count: 2 }, { name: 'rotten_flesh', count: 10 }] }
  const oldRaw = simulateHunger('old', raw)
  const newRaw = simulateHunger('new', { ...raw, canCook: true })
  assert.ok(newRaw.eats < oldRaw.eats, `eats old ${oldRaw.eats} new ${newRaw.eats}`)
  assert.equal(newRaw.rawEaten, 0)
  assert.ok(newRaw.cooked > 0)
  assert.equal(newRaw.harmfulEaten, 0)
  assert.ok(newRaw.minFood >= 10, `min food ${newRaw.minFood}`)
})
