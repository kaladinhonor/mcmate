// Memory record types and foldSearchText. Moved from memory.ts (Gorev 16); memory.ts re-exports them.
import type { SkillResult, Vec3 } from '../contracts.js'

export type LocationKind = 'base' | 'chest' | 'farm' | 'portal' | 'poi'

export interface MarkedLocation {
  id: string
  name: string
  kind: LocationKind
  dimension: string
  x: number
  y: number
  z: number
  owner?: string
  note?: string
  createdAt: number
  updatedAt: number
  score?: number
}

/**
 * Fold text for Turkish-aware search: dotless/dotted i, s/g/c/o/u with marks
 * all reduce to plain ASCII letters ("sandık" == "sandik" == "SANDIK").
 */
export function foldSearchText(value: string): string {
  return String(value ?? '')
    .replace(/[ıIİ]/g, 'i')
    .toLowerCase()
    .replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
}

export interface SkillRunRecord {
  id: string
  skillId: string
  skillVersion?: number
  params: unknown
  result: SkillResult
  at: number
}

export interface ProjectCheckpoint {
  id: string
  kind: string
  title: string
  status: 'active' | 'paused' | 'completed' | 'failed'
  dimension?: string
  origin?: Vec3
  objective: string
  state: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface SemanticDocument {
  id: string
  title: string
  content: string
  source?: string
  score?: number
}

export interface CoordinationTask {
  id: string
  objective: string
  status: 'pending' | 'leased' | 'completed' | 'failed'
  assignedTo?: string
  leaseUntil?: number
  payload: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface LearnedSkillRecord {
  id: string
  kind: 'composite' | 'generated'
  version: number
  description: string
  definition: Record<string, unknown>
  createdAt: number
  updatedAt: number
}
