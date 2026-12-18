// Gorev 20 A29(2a): one dimension-name normaliser. Mineflayer strips the `minecraft:` prefix, saved
// records and model input may keep it; compare by class, never by raw string.
export type DimensionClass = 'overworld' | 'nether' | 'end' | 'unknown'

export function dimensionClass(value: string | undefined | null): DimensionClass {
  const lower = String(value ?? '').toLowerCase()
  if (lower.includes('nether')) return 'nether'
  if (lower.includes('end')) return 'end'
  if (lower.includes('overworld')) return 'overworld'
  return 'unknown'
}

/** Same dimension: identical strings, or the same known class ("overworld" vs "minecraft:overworld"). */
export function sameDimension(a: string | undefined | null, b: string | undefined | null): boolean {
  if (String(a ?? '') === String(b ?? '')) return true
  const ca = dimensionClass(a)
  return ca !== 'unknown' && ca === dimensionClass(b)
}
