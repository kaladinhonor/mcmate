// A03-9: places a player would remember are written to the MCP location memory
// (mark_location / find_location / export_locations_markdown) automatically after
// the skill that made them succeeds: the house (base "üs"), the bed ("yatak"), the
// last emergency shelter ("sığınak"), a crafting table / furnace that stays placed
// ("masa" / "fırın") and an own chest used for storage ("sandık x,y,z").
// Pure: the MCP server applies the result with memory.markLocation.
import type { SkillResult, Vec3 } from './contracts.js'
import type { LocationKind } from './memory.js'

export interface AutoLocation { name: string; kind: LocationKind; x: number; y: number; z: number; note: string }

/** Kind/name pairs written automatically (the report and the yerler.md export rely on these names). */
export const autoLocationNames = {
  house: { name: 'üs', kind: 'base' },
  bed: { name: 'yatak', kind: 'base' },
  shelter: { name: 'sığınak', kind: 'poi' },
  table: { name: 'masa', kind: 'poi' },
  furnace: { name: 'fırın', kind: 'poi' },
  chest: { name: 'sandık', kind: 'chest' }
} as const satisfies Record<string, { name: string; kind: LocationKind }>

const asVec = (value: unknown): Vec3 | undefined => {
  const v = value as Partial<Vec3> | undefined
  return v && [v.x, v.y, v.z].every((n) => typeof n === 'number' && Number.isFinite(n)) ? { x: v.x!, y: v.y!, z: v.z! } : undefined
}
const cell = (v: Vec3): Vec3 => ({ x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) })

/**
 * @param here player position after the skill (fallback for shelters)
 * @param owned whether the block at a cell was placed by the agent (furnaces/chests of others are not recorded)
 */
export function autoLocationsFor(skillId: string, params: Record<string, unknown>, result: SkillResult, here: Vec3 | undefined, owned: (name: string, at: Vec3) => boolean): AutoLocation[] {
  if (!result.ok) return []
  const ev = (result.evidence ?? {}) as Record<string, unknown>
  const at = (spec: { name: string; kind: LocationKind }, pos: Vec3 | undefined, note: string, name: string = spec.name): AutoLocation[] =>
    pos ? [{ name, kind: spec.kind, ...cell(pos), note: `oto: ${note}` }] : []
  switch (skillId) {
    case 'building.build_house':
      return result.code === 'OK' ? at(autoLocationNames.house, asVec(ev.origin), `building.build_house ${String(ev.size ?? '?')}x${String(ev.size ?? '?')}`) : []
    case 'survival.place_bed':
      return at(autoLocationNames.bed, asVec(ev.foot), 'survival.place_bed (yatağın ayak ucu)')
    case 'survival.build_emergency_shelter':
      return at(autoLocationNames.shelter, asVec(ev.center) ?? asVec(ev.position) ?? here, `survival.build_emergency_shelter ${String(ev.entranceMode ?? '')}`.trim())
    case 'crafting.craft': {
      const table = asVec(ev.placedCraftingTable)
      return table && ev.tableReclaimed !== true ? at(autoLocationNames.table, table, 'crafting.craft (yerinde kalan masa)') : []
    }
    case 'processing.smelt':
    case 'processing.collect_smelted': {
      const furnace = asVec(ev.furnace)
      if (!furnace || ev.furnaceReclaimed === true || (ev.furnaceType && ev.furnaceType !== 'furnace')) return []
      return owned('furnace', furnace) ? at(autoLocationNames.furnace, furnace, `${skillId} (kendi fırını)`) : []
    }
    case 'storage.deposit': {
      const chest = asVec(params)
      if (!chest) return []
      const c = cell(chest)
      return owned('chest', c) || owned('barrel', c) ? at(autoLocationNames.chest, c, 'storage.deposit (kendi sandığı)', `sandık ${c.x},${c.y},${c.z}`) : []
    }
    default:
      return []
  }
}
