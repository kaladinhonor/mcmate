import fs from 'node:fs'
import path from 'node:path'
import type { Vec3 } from './contracts.js'

// Staircases dug by navigation.descend_stairs. A player keeps using the mine
// they already dug instead of starting a fresh hole next to the house every
// trip, and walks back up those stairs instead of tunnelling out. Stored next
// to the agent database so a service restart keeps them.
export interface MineShaft { cells: Vec3[]; dir?: string; updatedAt: number }

const maxShafts = 8
const maxCells = 400
let cache: MineShaft[] | undefined

function storeFile(): string | undefined {
  const db = process.env.AGENT_DB
  return db ? path.join(path.dirname(db), 'mine-shafts.json') : undefined
}

export function loadShafts(): MineShaft[] {
  if (cache) return cache
  cache = []
  try {
    const file = storeFile()
    if (file && fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Array.isArray(raw)) cache = raw.filter((s) => Array.isArray(s?.cells) && s.cells.length > 0)
    }
  } catch { /* unreadable store: start empty */ }
  return cache
}

function save(): void {
  try { const file = storeFile(); if (file) fs.writeFileSync(file, JSON.stringify(cache ?? [])) } catch { /* memory only */ }
}

const horizontal = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.z - b.z)
const cellOf = (p: Vec3): Vec3 => ({ x: Math.floor(p.x), y: Math.floor(p.y + 0.05), z: Math.floor(p.z) })

/** The shaft whose entrance is closest (horizontally) within radius. */
export function nearestShaft(pos: Vec3, radius = 48): MineShaft | undefined {
  let best: MineShaft | undefined
  let bestDist = radius
  for (const shaft of loadShafts()) {
    const d = horizontal(shaft.cells[0]!, pos)
    if (d <= bestDist) { best = shaft; bestDist = d }
  }
  return best
}

/** A shaft passing near pos: a stair cell within `reach` blocks at about the same height. */
export function shaftAt(pos: Vec3, reach = 40): { shaft: MineShaft; index: number; distance: number } | undefined {
  const here = cellOf(pos)
  let hit: { shaft: MineShaft; index: number; distance: number } | undefined
  for (const shaft of loadShafts()) {
    shaft.cells.forEach((c, index) => {
      if (Math.abs(c.y - here.y) > 2) return
      const distance = horizontal(c, here)
      if (distance <= reach && (!hit || distance < hit.distance)) hit = { shaft, index, distance }
    })
  }
  return hit
}

export function startShaft(start: Vec3, dir?: string): MineShaft {
  const shafts = loadShafts()
  const shaft: MineShaft = { cells: [cellOf(start)], dir, updatedAt: Date.now() }
  shafts.push(shaft)
  shafts.sort((a, b) => b.updatedAt - a.updatedAt)
  shafts.splice(maxShafts)
  save()
  return shaft
}

export function extendShaft(shaft: MineShaft, at: Vec3, dir?: string): void {
  const c = cellOf(at)
  const last = shaft.cells[shaft.cells.length - 1]
  if (!last || last.x !== c.x || last.y !== c.y || last.z !== c.z) shaft.cells.push(c)
  if (shaft.cells.length > maxCells) shaft.cells.splice(1, shaft.cells.length - maxCells)
  shaft.dir = dir ?? shaft.dir
  shaft.updatedAt = Date.now()
  save()
}

export function forgetShafts(): void { cache = []; save() }
