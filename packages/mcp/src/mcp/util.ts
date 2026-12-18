// Shared helpers of the MCP server (env parsing, search text, JSON results). Moved from mcp-server.ts (Gorev 16).
export const envBool = (name: string, fallback: boolean): boolean => {
  const raw = process.env[name]
  if (raw == null) return fallback
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
}

export const envList = (name: string): string[] | undefined => {
  const raw = process.env[name]?.trim()
  if (!raw) return undefined
  const values = [...new Set(raw.split(',').map((value) => value.trim()).filter(Boolean))]
  return values.length ? values : undefined
}

export const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const value = Number(process.env[name])
  return Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback
}

export const normalizeSearchText = (value: string): string => value
  .toLowerCase()
  .replace(/[ıİ]/g, 'i')
  .replace(/[şŞ]/g, 's')
  .replace(/[ğĞ]/g, 'g')
  .replace(/[üÜ]/g, 'u')
  .replace(/[öÖ]/g, 'o')
  .replace(/[çÇ]/g, 'c')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')

export const stableJson = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize)
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, normalize(nested)]))
    }
    return input
  }
  return JSON.stringify(normalize(value))
}

export type McpTextMirrorMode = 'full' | 'summary'

export function conciseResultText(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value)
  const object = value as Record<string, unknown>
  const parts: string[] = []
  for (const [key, entry] of Object.entries(object).slice(0, 8)) {
    if (Array.isArray(entry)) parts.push(`${key}[${entry.length}]`)
    else if (entry && typeof entry === 'object') parts.push(`${key}{...}`)
    else parts.push(`${key}=${JSON.stringify(entry)}`)
  }
  return parts.length ? parts.join(' ') : 'Structured result attached.'
}

export function jsonResult(value: unknown, mirrorMode: McpTextMirrorMode = 'full') {
  return {
    content: [{ type: 'text' as const, text: mirrorMode === 'summary' ? conciseResultText(value) : JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>
  }
}
