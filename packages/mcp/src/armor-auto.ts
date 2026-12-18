// Automatic armor (A9): pick the best carried piece per slot and wear it one
// at a time, only out of combat and with pauses between pieces (no burst of
// inventory clicks). Pure planning here; the MCP housekeeping loop runs it.
// No external package: mineflayer-armor-manager is unmaintained for 26.x.

export type ArmorSlot = 'head' | 'torso' | 'legs' | 'feet'

export interface ArmorPiece {
  name: string
  enchants?: string[]
}

const SLOT_SUFFIX: Record<ArmorSlot, string> = { head: '_helmet', torso: '_chestplate', legs: '_leggings', feet: '_boots' }
const MATERIAL_TIER: Record<string, number> = { leather: 1, golden: 2, chainmail: 3, copper: 3, iron: 4, turtle: 4, diamond: 5, netherite: 6 }

export function armorSlotOf(name: string): ArmorSlot | undefined {
  for (const [slot, suffix] of Object.entries(SLOT_SUFFIX) as Array<[ArmorSlot, string]>) if (name.endsWith(suffix)) return slot
  return undefined
}

const enchantName = (raw: string): string => raw.replace(/^minecraft:/, '').toLowerCase()

/** Higher is better; undefined = never wear automatically (curse of binding, not armor). */
export function armorScore(piece: ArmorPiece): number | undefined {
  const slot = armorSlotOf(piece.name)
  if (!slot) return undefined
  const enchants = (piece.enchants ?? []).map(enchantName)
  if (enchants.includes('binding_curse')) return undefined
  const material = piece.name.slice(0, piece.name.length - SLOT_SUFFIX[slot].length)
  const tier = MATERIAL_TIER[material] ?? 0
  const protection = enchants.filter((name) => /protection$/.test(name)).length
  return tier * 10 + Math.min(protection, 4)
}

/** One equip step per slot where a carried piece beats the worn one. Order: chest, legs, head, feet. */
export function planArmorUpgrades(carried: ArmorPiece[], worn: Partial<Record<ArmorSlot, ArmorPiece | null>>): Array<{ item: string; destination: ArmorSlot; score: number }> {
  const order: ArmorSlot[] = ['torso', 'legs', 'head', 'feet']
  const plan: Array<{ item: string; destination: ArmorSlot; score: number }> = []
  for (const slot of order) {
    const current = worn[slot]
    // A cursed worn piece cannot come off; do not try to swap it.
    if (current && (current.enchants ?? []).map(enchantName).includes('binding_curse')) continue
    const currentScore = current ? (armorScore(current) ?? 0) : -1
    let best: { item: string; score: number } | undefined
    for (const piece of carried) {
      if (armorSlotOf(piece.name) !== slot) continue
      const score = armorScore(piece)
      if (score === undefined || score <= currentScore) continue
      if (!best || score > best.score) best = { item: piece.name, score }
    }
    if (best) plan.push({ item: best.item, destination: slot, score: best.score })
  }
  return plan
}

export interface ArmorSafetyInput {
  lifeState: string
  activeAction: unknown
  inWater: boolean
  inLava: boolean
  hostilesWithin: (radius: number) => number
  msSinceDamage: number
  playerThreat: boolean
  loginQuiet: boolean
}

/** Out of combat: no hostile within 12, no damage for 3 s, no player threat, idle, on land. */
export function armorSafeNow(input: ArmorSafetyInput): boolean {
  return input.lifeState === 'alive' && !input.activeAction && !input.inWater && !input.inLava && !input.playerThreat && !input.loginQuiet &&
    input.msSinceDamage >= 3_000 && input.hostilesWithin(12) === 0
}
