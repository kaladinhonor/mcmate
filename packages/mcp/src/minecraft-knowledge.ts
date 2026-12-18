import minecraftData from 'minecraft-data'

export interface IngredientRequirement {
  item: string
  count: number
}

export interface NormalizedRecipe {
  output: string
  outputCount: number
  ingredients: IngredientRequirement[]
  requiresTable: boolean
}

export interface ObtainPlanNode {
  item: string
  count: number
  method: 'already_have' | 'craft' | 'gather' | 'process_unknown'
  recipe?: NormalizedRecipe
  children: ObtainPlanNode[]
}

type RawRecipe = {
  inShape?: Array<Array<number | { id?: number } | null>>
  ingredients?: Array<number | { id?: number } | null>
  result: { id: number; count?: number }
}

export class MinecraftKnowledge {
  private readonly data: any

  constructor(version = '1.21.11') {
    this.data = minecraftData(version)
    if (!this.data) throw new Error(`Unsupported minecraft-data version: ${version}`)
  }

  itemExists(name: string): boolean {
    return Boolean(this.data.itemsByName?.[name])
  }

  recipesFor(itemName: string): NormalizedRecipe[] {
    const item = this.data.itemsByName?.[itemName]
    if (!item) return []
    const raw = (this.data.recipes?.[item.id] ?? []) as RawRecipe[]
    return raw.map((recipe) => this.normalizeRecipe(itemName, recipe)).filter((x): x is NormalizedRecipe => Boolean(x))
  }

  blocksDropping(itemName: string): string[] {
    const item = this.data.itemsByName?.[itemName]
    if (!item) return []
    const blocks = Array.isArray(this.data.blocks) ? this.data.blocks : Object.values(this.data.blocks ?? {})
    return blocks
      .filter((block: any) => Array.isArray(block.drops) && block.drops.includes(item.id))
      .map((block: any) => String(block.name))
  }

  /** Items minecraft-data lists as required to get drops from a block (empty/undefined = any tool or hand). */
  harvestTools(blockName: string): string[] | undefined {
    const block = this.data.blocksByName?.[blockName]
    const tools = block?.harvestTools
    if (!tools || typeof tools !== 'object') return undefined
    return Object.keys(tools).map((id) => this.data.items?.[Number(id)]?.name).filter((n): n is string => typeof n === 'string')
  }

  planObtain(itemName: string, count: number, inventory: Record<string, number>, maxDepth = 12): ObtainPlanNode {
    const available = inventory[itemName] ?? 0
    if (available >= count) return { item: itemName, count, method: 'already_have', children: [] }
    return this.planMissing(itemName, count - available, inventory, new Set(), 0, maxDepth)
  }

  private planMissing(
    itemName: string,
    count: number,
    inventory: Record<string, number>,
    visiting: Set<string>,
    depth: number,
    maxDepth: number
  ): ObtainPlanNode {
    if (depth >= maxDepth || visiting.has(itemName)) {
      return { item: itemName, count, method: 'process_unknown', children: [] }
    }

    const recipes = this.recipesFor(itemName)
    if (recipes.length === 0) {
      const gatherable = this.blocksDropping(itemName).length > 0
      return { item: itemName, count, method: gatherable ? 'gather' : 'process_unknown', children: [] }
    }

    // Prefer the recipe variant that consumes the least currently-missing material. This matters
    // for interchangeable wood/stone/etc. recipe variants and avoids planning to gather a new
    // material when an equivalent one is already in inventory.
    const missingCost = (recipe: NormalizedRecipe): number => {
      const crafts = Math.ceil(count / recipe.outputCount)
      return recipe.ingredients.reduce((sum, ingredient) => {
        const required = ingredient.count * crafts
        return sum + Math.max(0, required - (inventory[ingredient.item] ?? 0))
      }, 0)
    }
    const recipe = [...recipes].sort((a, b) => {
      const byMissing = missingCost(a) - missingCost(b)
      return byMissing !== 0 ? byMissing : a.ingredients.length - b.ingredients.length
    })[0]!
    const crafts = Math.ceil(count / recipe.outputCount)
    const nextVisiting = new Set(visiting)
    nextVisiting.add(itemName)
    const children = recipe.ingredients.map((ingredient) => {
      const required = ingredient.count * crafts
      const have = inventory[ingredient.item] ?? 0
      if (have >= required) return { item: ingredient.item, count: required, method: 'already_have' as const, children: [] }
      return this.planMissing(ingredient.item, required - have, inventory, nextVisiting, depth + 1, maxDepth)
    })

    return { item: itemName, count, method: 'craft', recipe, children }
  }

  private normalizeRecipe(outputName: string, recipe: RawRecipe): NormalizedRecipe | null {
    const ids: number[] = []
    let requiresTable = false
    if (recipe.inShape) {
      requiresTable = recipe.inShape.length > 2 || recipe.inShape.some((row) => row.length > 2)
      for (const row of recipe.inShape) {
        for (const entry of row) {
          const id = typeof entry === 'number' ? entry : entry?.id
          if (typeof id === 'number' && id >= 0) ids.push(id)
        }
      }
    } else if (recipe.ingredients) {
      requiresTable = recipe.ingredients.length > 4
      for (const entry of recipe.ingredients) {
        const id = typeof entry === 'number' ? entry : entry?.id
        if (typeof id === 'number' && id >= 0) ids.push(id)
      }
    }
    if (ids.length === 0) return null
    const counts = new Map<string, number>()
    for (const id of ids) {
      const name = this.data.items?.[id]?.name
      if (!name) return null
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return {
      output: outputName,
      outputCount: recipe.result.count ?? 1,
      ingredients: [...counts].map(([item, count]) => ({ item, count })),
      requiresTable
    }
  }
}

