// Gorev 11: recipe-book crafting in the player's 2x2 inventory grid (and in a crafting table window).
//
// Root cause of RECIPE_BOOK_CRAFT_NOT_CONFIRMED (demo 2026-12-16 04:52-04:56Z):
//  - A shift-click on the result slot that cannot fit (full inventory) leaves the ingredients in the 2x2 grid
//    and the result in slot 0 on the server. Vanilla returns grid items only when the inventory screen closes
//    (InventoryMenu.removed -> clearContainer, sent by the client as container_close(0)). Mineflayer never closes
//    its own inventory; the Grim patch in vendor/yamalar/mineflayer-inventory.js sends close_window(0) only when
//    slots 0-4 are empty locally, and after a result shift-click the grid is still full locally (prismarine-windows
//    shiftClick moves only the result), so the grid stayed filled indefinitely.
//  - The old loop skipped the craft_recipe_request whenever slot 0 held *anything* and shift-clicked it: a later
//    craft of another item (oak_planks) took the stale crafting_table result, consumed the stale planks and
//    reported "did not add expected oak_planks" (gained 0).
// New flow: close a stale grid first (items return to the inventory), request unless slot 0 already holds this
// recipe's output, check that the output fits before the shift-click (INVENTORY_FULL), and always close the
// inventory grid at the end. Old behaviour: MCAI_CRAFT_GRID_LEGACY=1.

export const craftGridLegacy = (): boolean => process.env.MCAI_CRAFT_GRID_LEGACY === '1'

export interface GridRecipe {
  displayId: number
  outputItem: string
  outputCount: number
  width?: number
  height?: number
}

export type GridSlot = { name: string; count: number; stackSize?: number } | null | undefined

export type CraftGridResult =
  | { ok: true; evidence?: Record<string, unknown> }
  | { ok: false; code: string; message: string; evidence?: Record<string, unknown> }

/** Player inventory window: 0 = result, 1-4 = the 2x2 grid. */
export const INVENTORY_GRID_SLOTS = [0, 1, 2, 3, 4] as const

export function inventoryGridOccupied(slots: readonly GridSlot[] | undefined): boolean {
  return INVENTORY_GRID_SLOTS.some((i) => Boolean(slots?.[i]))
}

/**
 * What to do with the inventory grid before the first request:
 * - reuse: slot 0 already shows this recipe's output over a filled grid (an earlier craft that could not be taken)
 * - clear: anything else is in slots 0-4 (stale result of another recipe, leftover ingredients) -> close_window(0)
 * - request: the grid is empty
 */
export function inventoryGridStartPlan(slots: readonly GridSlot[] | undefined, outputItem: string): 'reuse' | 'clear' | 'request' {
  const result = slots?.[0]
  const gridFilled = [1, 2, 3, 4].some((i) => Boolean(slots?.[i]))
  if (result?.name === outputItem && gridFilled) return 'reuse'
  if (result || gridFilled) return 'clear'
  return 'request'
}

/** True when a shift-click can move the whole output stack into slots [start, end): empty slots or same-item stacks with room. */
export function outputFits(
  slots: readonly GridSlot[] | undefined,
  start: number,
  end: number,
  output: { name: string; count: number; stackSize?: number }
): boolean {
  const stackSize = Math.max(1, Number(output.stackSize ?? 64))
  let room = 0
  for (let i = start; i < end; i++) {
    const slot = slots?.[i]
    if (!slot) room += stackSize
    else if (slot.name === output.name) room += Math.max(0, Number(slot.stackSize ?? stackSize) - Number(slot.count ?? 0))
    if (room >= output.count) return true
  }
  return room >= output.count
}

export interface GridWindow {
  id?: number
  type?: unknown
  slots: GridSlot[]
  inventoryStart: number
  inventoryEnd: number
}

export interface GridBot {
  inventory: GridWindow
  _client: { write(name: string, data: unknown): void }
  openBlock(block: unknown): Promise<any>
  closeWindow(window: any): unknown
  clickWindow(slot: number, mouseButton: number, mode: number): Promise<unknown>
  waitForTicks(ticks: number): Promise<unknown>
}

/** Waits one tick at a time until `done()` or `maxTicks` / `maxMs` (whichever first). */
async function waitUntil(bot: GridBot, done: () => boolean, maxTicks: number, maxMs: number): Promise<boolean> {
  const deadline = Date.now() + maxMs
  for (let tick = 0; tick < maxTicks && Date.now() < deadline; tick++) {
    if (done()) return true
    await bot.waitForTicks(1)
  }
  return done()
}

/** container_close(0): the server returns the 2x2 grid to the inventory (vanilla InventoryMenu.removed). */
export function closeInventoryScreen(bot: GridBot): void {
  const b = bot as any
  // container_close closes whatever menu the server has open; never close a chest/table the caller still uses.
  if (b.currentWindow) return
  bot._client.write('close_window', { windowId: 0 })
  b.__mcaiInvOpen = false
  if (b.__mcaiInvOpenTimer) clearTimeout(b.__mcaiInvOpenTimer)
}

const countIn = (window: GridWindow, name: string): number =>
  (window.slots ?? [])
    .slice(window.inventoryStart, window.inventoryEnd)
    .filter((entry) => entry?.name === name)
    .reduce((sum, entry) => sum + Number(entry?.count ?? 0), 0)

export async function craftWithRecipeBookGrid(
  bot: GridBot,
  recipe: GridRecipe,
  requestedOutput: number,
  craftingTable: unknown
): Promise<CraftGridResult> {
  const requiresTable = (recipe.width ?? 0) > 2 || (recipe.height ?? 0) > 2
  if (requiresTable && !craftingTable) return { ok: false, code: 'NO_CRAFTING_TABLE', message: `Recipe ${recipe.displayId} requires a crafting table within 6 blocks` }
  const iterations = Math.max(1, Math.ceil(requestedOutput / Math.max(1, recipe.outputCount)))
  let window: GridWindow = bot.inventory
  let opened = false
  let usedInventoryGrid = false
  const evidence: Record<string, unknown> = {}
  try {
    if (requiresTable) {
      window = await bot.openBlock(craftingTable)
      opened = true
      if (!String(window.type).includes('crafting')) return { ok: false, code: 'WRONG_WINDOW', message: `Recipe-book fallback opened ${window.type}, expected crafting window` }
    } else {
      usedInventoryGrid = true
      const plan = inventoryGridStartPlan(window.slots, recipe.outputItem)
      evidence.gridStart = plan
      if (plan === 'clear') {
        evidence.staleResult = window.slots[0]?.name ?? null
        closeInventoryScreen(bot)
        // Bounded: the server's set_slot updates arrive within a tick or two.
        evidence.gridCleared = await waitUntil(bot, () => !inventoryGridOccupied(window.slots), 20, 1_500)
      }
    }
    for (let i = 0; i < iterations; i++) {
      const beforeCount = countIn(window, recipe.outputItem)
      // Request unless slot 0 already holds this recipe's output. A result of another recipe is never taken:
      // the server's placement returns the old grid to the inventory first (ServerPlaceRecipe clearGrid).
      for (let attempt = 0; attempt < 2 && window.slots[0]?.name !== recipe.outputItem; attempt++) {
        bot._client.write('craft_recipe_request', { windowId: Number(window.id ?? 0), recipeId: recipe.displayId, makeAll: false })
        await waitUntil(bot, () => window.slots[0]?.name === recipe.outputItem, attempt === 0 ? 30 : 40, attempt === 0 ? 1_500 : 2_000)
      }
      const output = window.slots[0]
      if (output?.name !== recipe.outputItem) {
        return { ok: false, code: 'RECIPE_BOOK_FILL_FAILED', message: `Server did not fill recipe ${recipe.displayId} (${recipe.outputItem}): almost always a missing ingredient; check the full recipe with knowledge_obtain and craft the parts first (e.g. sticks from planks)`, evidence: { ...evidence, resultSlot: output?.name ?? null } }
      }
      if (!outputFits(window.slots, window.inventoryStart, window.inventoryEnd, output)) {
        return {
          ok: false,
          code: 'INVENTORY_FULL',
          message: `No inventory room for ${output.count} ${recipe.outputItem}: free a slot first (storage.discard_junk or deposit into a chest), then craft again`,
          evidence: { ...evidence, iteration: i }
        }
      }
      // Shift-click the authoritative server result. Mineflayer's putAway(0) invokes local recipe bookkeeping,
      // which does not understand mixed tag ingredients and can undo the server-populated recipe state.
      await bot.clickWindow(0, 0, 1)
      const confirmed = await waitUntil(bot, () => countIn(window, recipe.outputItem) >= beforeCount + recipe.outputCount, 60, 3_000)
      if (!confirmed) {
        return { ok: false, code: 'RECIPE_BOOK_CRAFT_NOT_CONFIRMED', message: `Recipe ${recipe.displayId} did not add expected ${recipe.outputItem}`, evidence: { ...evidence, iteration: i } }
      }
    }
    return { ok: true, evidence }
  } finally {
    if (opened) {
      try { await bot.closeWindow(window) } catch { /* already closed */ }
    } else if (usedInventoryGrid) {
      // Like a player leaving the inventory screen: whatever is still in the grid goes back to the inventory,
      // and the server (Grim) no longer sees the inventory as open.
      const leftover = inventoryGridOccupied(window.slots)
      closeInventoryScreen(bot)
      if (leftover) await waitUntil(bot, () => !inventoryGridOccupied(window.slots), 20, 1_500)
    }
  }
}
