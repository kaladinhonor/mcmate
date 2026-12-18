// Gorev 11: recipe-book crafting in the 2x2 inventory grid against a fake server that follows vanilla rules
// (InventoryMenu: 0 result, 1-4 grid, 9-44 inventory; container_close(0) returns the grid; a recipe placement
// first returns an old grid; a result shift-click that does not fit does nothing).
import test from 'node:test'
import assert from 'node:assert/strict'
import { craftGridLegacy, craftWithRecipeBookGrid, inventoryGridStartPlan, outputFits, type GridSlot } from './craft-grid.js'

type Slot = { name: string; count: number; stackSize: number } | null
const item = (name: string, count: number): Slot => ({ name, count, stackSize: 64 })

const RECIPES: Record<number, { output: string; count: number; grid: Array<{ name: string; count: number }> }> = {
  339: { output: 'crafting_table', count: 1, grid: [{ name: 'oak_planks', count: 1 }, { name: 'oak_planks', count: 1 }, { name: 'oak_planks', count: 1 }, { name: 'oak_planks', count: 1 }] },
  1012: { output: 'oak_planks', count: 4, grid: [{ name: 'oak_log', count: 1 }] }
}

function fakeServer(initial: Array<[number, Slot]>) {
  const slots: Slot[] = Array.from({ length: 46 }, () => null)
  for (const [i, s] of initial) slots[i] = s
  const sent: Array<{ name: string; data: any }> = []
  const queue: Array<() => void> = []
  const inventory = { id: 0, type: 'minecraft:inventory', slots: slots as GridSlot[], inventoryStart: 9, inventoryEnd: 45 }
  const put = (name: string, count: number): number => {
    for (let i = 9; i < 45 && count > 0; i++) {
      const s = slots[i]
      if (s && s.name === name && s.count < s.stackSize) { const n = Math.min(count, s.stackSize - s.count); s.count += n; count -= n }
    }
    for (let i = 9; i < 45 && count > 0; i++) if (!slots[i]) { const n = Math.min(count, 64); slots[i] = item(name, n); count -= n }
    return count
  }
  const fits = (name: string, count: number): boolean => outputFits(slots, 9, 45, { name, count, stackSize: 64 })
  const take = (name: string, count: number): boolean => {
    const have = slots.slice(9, 45).reduce((n, s) => n + (s?.name === name ? s.count : 0), 0)
    if (have < count) return false
    for (let i = 9; i < 45 && count > 0; i++) {
      const s = slots[i]
      if (s?.name !== name) continue
      const n = Math.min(count, s.count); s.count -= n; count -= n
      if (s.count === 0) slots[i] = null
    }
    return true
  }
  const returnGrid = (): void => { for (const i of [1, 2, 3, 4]) { const s = slots[i]; if (s) { put(s.name, s.count); slots[i] = null } } slots[0] = null }
  const resultFor = (): Slot => {
    for (const r of Object.values(RECIPES)) {
      const grid = [1, 2, 3, 4].map((i) => slots[i]).filter(Boolean)
      if (grid.length === r.grid.length && grid.every((s, k) => s!.name === r.grid[k]!.name)) return item(r.output, r.count)
    }
    return null
  }
  const bot: any = {
    inventory,
    currentWindow: null,
    _client: {
      write(name: string, data: any) {
        sent.push({ name, data })
        // Server answers on the next tick.
        if (name === 'close_window' && data.windowId === 0) queue.push(returnGrid)
        if (name === 'craft_recipe_request') queue.push(() => {
          const r = RECIPES[data.recipeId]!
          returnGrid()
          for (const g of r.grid) if (!take(g.name, g.count)) { returnGrid(); return }
          r.grid.forEach((g, k) => { slots[1 + k] = item(g.name, g.count) })
          slots[0] = resultFor()
        })
      }
    },
    async waitForTicks(n: number) { for (let i = 0; i < n; i++) { await new Promise((r) => setImmediate(r)); queue.splice(0).forEach((f) => f()) } },
    async clickWindow(slot: number, _button: number, mode: number) {
      sent.push({ name: 'window_click', data: { slot, mode } })
      queue.push(() => {
        const out = slots[slot]
        if (slot !== 0 || mode !== 1 || !out || !fits(out.name, out.count)) return
        put(out.name, out.count)
        for (const i of [1, 2, 3, 4]) { const s = slots[i]; if (s) { s.count--; if (s.count === 0) slots[i] = null } }
        slots[0] = resultFor()
      })
    },
    async openBlock() { throw new Error('no table in this test') },
    closeWindow() {}
  }
  const count = (name: string): number => slots.slice(9, 45).reduce((n, s) => n + (s?.name === name ? s.count : 0), 0)
  const gridEmpty = (): boolean => [0, 1, 2, 3, 4].every((i) => !slots[i])
  return { bot, sent, slots, count, gridEmpty }
}

const planks = { displayId: 1012, outputItem: 'oak_planks', outputCount: 4, width: 1, height: 1, type: 'crafting_shapeless' }
const table = { displayId: 339, outputItem: 'crafting_table', outputCount: 1, width: 2, height: 2, type: 'crafting_shaped' }

test('start plan: reuse own stale result, clear a foreign one, request on an empty grid', () => {
  const grid = (result: Slot, ...rest: Slot[]): GridSlot[] => [result, ...rest]
  assert.equal(inventoryGridStartPlan(grid(null, null, null, null, null), 'oak_planks'), 'request')
  assert.equal(inventoryGridStartPlan(grid(item('crafting_table', 1), item('oak_planks', 1), item('oak_planks', 1), item('oak_planks', 1), item('oak_planks', 1)), 'oak_planks'), 'clear')
  assert.equal(inventoryGridStartPlan(grid(item('oak_planks', 4), item('oak_log', 1)), 'oak_planks'), 'reuse')
  assert.equal(inventoryGridStartPlan(grid(null, item('oak_log', 1)), 'oak_planks'), 'clear')
})

test('outputFits: empty slot or a same-item stack with room', () => {
  const full: GridSlot[] = Array.from({ length: 46 }, (_, i) => (i >= 9 && i < 45 ? item(`x${i}`, 64) : null))
  assert.equal(outputFits(full, 9, 45, { name: 'crafting_table', count: 1 }), false)
  full[20] = item('crafting_table', 63)
  assert.equal(outputFits(full, 9, 45, { name: 'crafting_table', count: 1 }), true)
  assert.equal(outputFits(full, 9, 45, { name: 'crafting_table', count: 2 }), false)
  full[30] = null
  assert.equal(outputFits(full, 9, 45, { name: 'oak_planks', count: 4 }), true)
})

test('stale crafting_table result in slot 0: grid is closed, oak_planks is requested and crafted (demo 04:56:38)', async () => {
  const s = fakeServer([
    [0, item('crafting_table', 1)], [1, item('oak_planks', 1)], [2, item('oak_planks', 1)], [3, item('oak_planks', 1)], [4, item('oak_planks', 1)],
    [9, item('oak_log', 3)], [10, item('dirt', 64)]
  ])
  const r = await craftWithRecipeBookGrid(s.bot, planks, 12, null)
  assert.equal(r.ok, true, JSON.stringify(r))
  const names = s.sent.map((p) => p.name)
  assert.equal(names[0], 'close_window', 'stale grid closed before anything else')
  assert.equal(names.filter((n) => n === 'craft_recipe_request').length, 3)
  assert.equal(names.at(-1), 'close_window', 'inventory screen closed at the end')
  assert.equal(s.count('oak_planks'), 4 + 12, 'the 4 stale planks came back and 12 were crafted')
  assert.equal(s.count('crafting_table'), 0, 'the stale result was not taken')
  assert.ok(s.gridEmpty())
})

test('full inventory: INVENTORY_FULL without a shift-click, ingredients returned by close_window(0)', async () => {
  const initial: Array<[number, Slot]> = [[9, item('oak_planks', 8)]]
  for (let i = 10; i < 45; i++) initial.push([i, item(`filler_${i}`, 64)])
  const s = fakeServer(initial)
  const r = await craftWithRecipeBookGrid(s.bot, table, 1, null)
  assert.equal(r.ok, false)
  assert.equal(!r.ok && r.code, 'INVENTORY_FULL')
  assert.match(!r.ok ? r.message : '', /discard_junk/)
  assert.equal(s.sent.filter((p) => p.name === 'window_click').length, 0, 'no futile shift-click')
  assert.equal(s.sent.at(-1)?.name, 'close_window')
  assert.ok(s.gridEmpty(), 'grid returned to the inventory')
  assert.equal(s.count('oak_planks'), 8, 'no planks lost in the grid')
})

test('own result already in slot 0 (earlier craft could not be taken): no new request, the result is taken', async () => {
  const s = fakeServer([[0, item('crafting_table', 1)], [1, item('oak_planks', 1)], [2, item('oak_planks', 1)], [3, item('oak_planks', 1)], [4, item('oak_planks', 1)]])
  const r = await craftWithRecipeBookGrid(s.bot, table, 1, null)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(s.sent.filter((p) => p.name === 'craft_recipe_request').length, 0)
  assert.equal(s.count('crafting_table'), 1)
  assert.equal(s.sent.at(-1)?.name, 'close_window')
})

test('missing ingredient: RECIPE_BOOK_FILL_FAILED and the screen is still closed', async () => {
  const s = fakeServer([[9, item('oak_planks', 2)]])
  const r = await craftWithRecipeBookGrid(s.bot, table, 1, null)
  assert.equal(!r.ok && r.code, 'RECIPE_BOOK_FILL_FAILED')
  assert.equal(s.sent.at(-1)?.name, 'close_window')
})

test('another window open: no close_window(0) (it would close that window server-side)', async () => {
  const s = fakeServer([[9, item('oak_log', 1)]])
  s.bot.currentWindow = { id: 3 }
  await craftWithRecipeBookGrid(s.bot, planks, 4, null)
  assert.equal(s.sent.filter((p) => p.name === 'close_window').length, 0)
})

test('MCAI_CRAFT_GRID_LEGACY=1 selects the old path', () => {
  const old = process.env.MCAI_CRAFT_GRID_LEGACY
  try {
    process.env.MCAI_CRAFT_GRID_LEGACY = '1'
    assert.equal(craftGridLegacy(), true)
    delete process.env.MCAI_CRAFT_GRID_LEGACY
    assert.equal(craftGridLegacy(), false)
  } finally {
    if (old === undefined) delete process.env.MCAI_CRAFT_GRID_LEGACY
    else process.env.MCAI_CRAFT_GRID_LEGACY = old
  }
})
