// What a survival player throws away when the inventory fills up. Only
// low-value natural blocks are ever dropped automatically; building stock is
// trimmed to a keep quota instead of discarded.

/** Dropped entirely. */
const alwaysJunk = /^(?:leaf_litter|wildflowers|pink_petals|short_grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|short_dry_grass|tall_dry_grass|dandelion|poppy|blue_orchid|allium|azure_bluet|(?:red|orange|white|pink)_tulip|oxeye_daisy|cornflower|lily_of_the_valley|cactus_flower|seagrass|granite|diorite|andesite|tuff|calcite|dripstone_block|pointed_dripstone|poisonous_potato|spider_eye|[a-z_]+_leaves)$/

/** Kept up to the quota, the rest dropped. */
const keepQuota: Array<[RegExp, number]> = [
  [/^cobblestone$/, 64],
  [/^cobbled_deepslate$/, 32],
  [/^dirt$/, 32],
  [/^gravel$/, 8],
  [/^sand$/, 16],
  [/^netherrack$/, 32],
  [/^wheat_seeds$/, 16],
  [/^(?:beetroot|melon|pumpkin|torchflower|pitcher)_seeds$|^pitcher_pod$/, 8],
  [/^rotten_flesh$/, 4],
  [/^bone$/, 16],
  [/^[a-z_]+_sapling$/, 4],
  [/^stick$/, 32]
]

/** Never dropped, even when asked by name, unless forced. */
export const protectedItem = /diamond|netherite|emerald|_ingot$|^raw_(?:iron|gold|copper)$|totem|elytra|_bed$|shulker|enchanted|_(?:pickaxe|sword|axe|shovel|hoe)$|_(?:helmet|chestplate|leggings|boots)$|^bow$|crossbow|trident|shield|^(?:cooked_|golden_)|^(?:bread|baked_potato|carrot|apple)$|ender_pearl|blaze_rod|book|map$|compass|clock|bucket$|flint_and_steel|shears|fishing_rod|torch$|crafting_table|furnace|chest$/

export function junkPlan(inventory: ReadonlyArray<{ name: string; count: number }>): Array<{ item: string; count: number }> {
  const totals = new Map<string, number>()
  for (const entry of inventory) totals.set(entry.name, (totals.get(entry.name) ?? 0) + entry.count)
  const plan: Array<{ item: string; count: number }> = []
  for (const [item, count] of totals) {
    if (protectedItem.test(item)) continue
    if (alwaysJunk.test(item)) { plan.push({ item, count }); continue }
    const quota = keepQuota.find(([pattern]) => pattern.test(item))?.[1]
    if (quota !== undefined && count > quota) plan.push({ item, count: count - quota })
  }
  return plan.sort((a, b) => b.count - a.count)
}
