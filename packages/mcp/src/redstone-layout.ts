import type { Vec3 } from './contracts.js'
import type { LogicSynthesis } from './redstone-synthesis.js'

export type PhysicalRedstoneBlock = 'stone' | 'redstone_wire' | 'redstone_torch' | 'lever'

export interface PhysicalRedstonePlacement {
  block: PhysicalRedstoneBlock
  position: Vec3
  role: 'support' | 'input' | 'gate-input' | 'gate-output' | 'output' | 'wire'
  net?: string
  properties?: Record<string, string | number | boolean>
}

export interface PhysicalRedstoneRoute {
  net: string
  source: Vec3
  targets: Vec3[]
  wire: Vec3[]
  maxDistance: number
}

export interface PhysicalRedstoneLayout {
  origin: Vec3
  inputs: Array<{ name: string; x: number; y: number; z: number }>
  output: Vec3
  placements: PhysicalRedstonePlacement[]
  routes: PhysicalRedstoneRoute[]
  bounds: { min: Vec3; max: Vec3 }
  maxPassiveWireDistance: number
}

interface NodeLayout {
  id: string
  depth: number
  x: number
  z: number
  outputLevel: number
  outputCells: Vec3[]
  inputPorts: Vec3[]
}

const key = (p: Vec3): string => `${p.x},${p.y},${p.z}`
const clone = (p: Vec3): Vec3 => ({ x: p.x, y: p.y, z: p.z })
const add = (p: Vec3, dx: number, dy: number, dz: number): Vec3 => ({ x: p.x + dx, y: p.y + dy, z: p.z + dz })
const same = (a: Vec3, b: Vec3): boolean => a.x === b.x && a.y === b.y && a.z === b.z

function cardinalNeighbors(p: Vec3): Vec3[] {
  const out: Vec3[] = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    out.push(add(p, dx, 0, dz), add(p, dx, 1, dz), add(p, dx, -1, dz))
  }
  return out
}

function routeNeighbors(p: Vec3): Vec3[] {
  const out: Vec3[] = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    out.push(add(p, dx, 0, dz), add(p, dx, 1, dz), add(p, dx, -1, dz))
  }
  return out
}

function manhattan(a: Vec3, b: Vec3): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z)
}

function chooseZ(preferred: number, occupied: number[], spacing = 6): number {
  const center = Math.round(preferred)
  for (let ring = 0; ring < 64; ring++) {
    const candidates = ring === 0 ? [center] : [center + ring * spacing, center - ring * spacing]
    for (const candidate of candidates) {
      if (occupied.every((value) => Math.abs(value - candidate) >= spacing)) return candidate
    }
  }
  throw new Error('Unable to allocate redstone gate lane')
}

export function compilePhysicalRedstoneLayout(
  synthesis: LogicSynthesis,
  origin: Vec3,
  options: { maxPassiveWireDistance?: number } = {}
): PhysicalRedstoneLayout {
  const maxPassiveWireDistance = options.maxPassiveWireDistance ?? 14
  if (!Number.isInteger(origin.x) || !Number.isInteger(origin.y) || !Number.isInteger(origin.z)) {
    throw new Error('Physical redstone origin must use integer block coordinates')
  }
  if (maxPassiveWireDistance < 1 || maxPassiveWireDistance > 14) {
    throw new Error('Passive redstone wire distance must be 1..14 before repeaters are introduced')
  }

  const nodes = new Map(synthesis.nodes.map((node) => [node.id, node]))
  const depths = new Map<string, number>()
  const depthOf = (id: string): number => {
    const cached = depths.get(id)
    if (cached != null) return cached
    const node = nodes.get(id)
    if (!node) throw new Error(`Unknown logic node ${id}`)
    const depth = node.type === 'input' ? 0 : 1 + Math.max(depthOf(node.inputs![0]), depthOf(node.inputs![1]))
    depths.set(id, depth)
    return depth
  }
  for (const node of synthesis.nodes) depthOf(node.id)

  const placements = new Map<string, PhysicalRedstonePlacement>()
  const sensitiveSupportOwner = new Map<string, string>()
  const put = (placement: PhysicalRedstonePlacement): void => {
    const k = key(placement.position)
    const existing = placements.get(k)
    if (existing) {
      if (existing.block !== placement.block) {
        throw new Error(`Physical layout collision at ${k}: ${existing.block} vs ${placement.block}`)
      }
      return
    }
    placements.set(k, placement)
  }
  const stone = (position: Vec3, role: PhysicalRedstonePlacement['role'] = 'support'): void => put({ block: 'stone', position, role })
  const wire = (position: Vec3, net: string, role: PhysicalRedstonePlacement['role'] = 'wire'): void => put({ block: 'redstone_wire', position, role, net })

  const layoutByNode = new Map<string, NodeLayout>()
  const inputs: PhysicalRedstoneLayout['inputs'] = []
  const inputNodes = synthesis.nodes.filter((node) => node.type === 'input')
  inputNodes.forEach((node, index) => {
    const z = origin.z + index * 6
    const level = origin.y
    const lever = { x: origin.x, y: level, z }
    const output = { x: origin.x + 1, y: level, z }
    stone(add(lever, 0, -1, 0))
    put({ block: 'lever', position: lever, role: 'input', net: node.id, properties: { face: 'floor', facing: 'north', powered: false } })
    stone(add(output, 0, -1, 0))
    wire(output, node.id, 'gate-output')
    layoutByNode.set(node.id, { id: node.id, depth: 0, x: origin.x, z, outputLevel: level, outputCells: [output], inputPorts: [] })
    inputs.push({ name: node.name!, x: lever.x, y: lever.y, z: lever.z })
  })

  const nandNodes = synthesis.nodes.filter((node) => node.type === 'nand')
  const maxDepth = Math.max(0, ...nandNodes.map((node) => depthOf(node.id)))
  for (let depth = 1; depth <= maxDepth; depth++) {
    const layer = nandNodes.filter((node) => depthOf(node.id) === depth)
    const usedZ: number[] = []
    for (const node of layer) {
      const sourceA = layoutByNode.get(node.inputs![0])
      const sourceB = layoutByNode.get(node.inputs![1])
      if (!sourceA || !sourceB) throw new Error(`Inputs for ${node.id} were not laid out before gate placement`)
      const preferredZ = (sourceA.z + sourceB.z) / 2
      const z = chooseZ(preferredZ, usedZ)
      usedZ.push(z)
      const x = origin.x + depth * 5
      const baseY = origin.y + depth - 1
      const inputA = { x: x - 1, y: baseY, z: z - 1 }
      const inputB = { x: x - 1, y: baseY, z: z + 1 }
      const supportA = { x, y: baseY, z: z - 1 }
      const supportB = { x, y: baseY, z: z + 1 }
      const centerSupport = { x, y: baseY, z }
      const centerOutput = { x, y: baseY + 1, z }
      const output = { x: x + 1, y: baseY + 1, z }

      stone(add(inputA, 0, -1, 0))
      stone(add(inputB, 0, -1, 0))
      wire(inputA, node.inputs![0], 'gate-input')
      wire(inputB, node.inputs![1], 'gate-input')
      stone(supportA)
      stone(supportB)
      sensitiveSupportOwner.set(key(supportA), node.inputs![0])
      sensitiveSupportOwner.set(key(supportB), node.inputs![1])
      stone(centerSupport)
      stone(add(output, 0, -1, 0))
      put({ block: 'redstone_torch', position: add(supportA, 0, 1, 0), role: 'gate-output', net: node.id })
      put({ block: 'redstone_torch', position: add(supportB, 0, 1, 0), role: 'gate-output', net: node.id })
      wire(centerOutput, node.id, 'gate-output')
      wire(output, node.id, 'gate-output')
      layoutByNode.set(node.id, {
        id: node.id,
        depth,
        x,
        z,
        outputLevel: baseY + 1,
        outputCells: [centerOutput, output],
        inputPorts: [inputA, inputB]
      })
    }
  }

  const outputLayout = layoutByNode.get(synthesis.output)
  if (!outputLayout) throw new Error(`Missing physical output node ${synthesis.output}`)
  // Expose the circuit output at the same walkable signal level as the input
  // controls. The final net descends through an ordinary redstone staircase;
  // this makes verification and downstream wiring possible without requiring
  // the agent to climb onto the highest NAND layer.
  const readout = {
    x: outputLayout.outputCells.at(-1)!.x + Math.max(3, maxDepth + 2),
    y: origin.y,
    z: outputLayout.z
  }
  stone(add(readout, 0, -1, 0))
  wire(readout, synthesis.output, 'output')

  const wireOwner = new Map<string, string>()
  const componentOwner = new Map<string, string>()
  const supportOwner = new Map<string, string>()
  const targetPortsByNet = new Map<string, Vec3[]>()
  const targetEntryByPort = new Map<string, Vec3>()
  const inputPortKeepout = new Set<string>()
  for (const placement of placements.values()) {
    if (placement.net && (placement.block === 'redstone_wire' || placement.block === 'redstone_torch' || placement.block === 'lever')) {
      componentOwner.set(key(placement.position), placement.net)
    }
    if (placement.block === 'redstone_wire' && placement.net) {
      wireOwner.set(key(placement.position), placement.net)
      const belowKey = key(add(placement.position, 0, -1, 0))
      if (placements.get(belowKey)?.block === 'stone') supportOwner.set(belowKey, placement.net)
    }
    if (placement.role === 'gate-input' && placement.net) {
      const list = targetPortsByNet.get(placement.net) ?? []
      list.push(placement.position)
      targetPortsByNet.set(placement.net, list)
      // Every NAND input support is one block east of its wire port. Force the
      // final wire segment to approach from the west so the target dust is
      // shaped into the support block instead of becoming a north/south line.
      targetEntryByPort.set(key(placement.position), add(placement.position, -1, 0, 0))
      inputPortKeepout.add(key(add(placement.position, 0, 0, -1)))
      inputPortKeepout.add(key(add(placement.position, 0, 0, 1)))
    }
  }
  const outputTargets = targetPortsByNet.get(synthesis.output) ?? []
  outputTargets.push(readout)
  targetPortsByNet.set(synthesis.output, outputTargets)

  const reserved = new Map<string, PhysicalRedstonePlacement>()
  for (const placement of placements.values()) {
    if (placement.block !== 'redstone_wire') reserved.set(key(placement.position), placement)
  }

  const allZ = [...layoutByNode.values()].map((entry) => entry.z)
  const bounds = {
    min: { x: origin.x - 5, y: origin.y, z: Math.min(origin.z - 12, ...allZ.map((z) => z - 12)) },
    max: { x: origin.x + (maxDepth + 1) * 5 + 5, y: origin.y + maxDepth + 3, z: Math.max(origin.z + 12, ...allZ.map((z) => z + 12)) }
  }

  const electricallyClear = (position: Vec3, net: string, target: Vec3): boolean => {
    const k = key(position)
    if (inputPortKeepout.has(k)) return false
    const owner = wireOwner.get(k)
    if (owner && owner !== net) return false
    if (reserved.has(k)) return false
    if (reserved.has(key(add(position, 0, 1, 0)))) return false
    const below = reserved.get(key(add(position, 0, -1, 0)))
    if (below && below.block !== 'stone') return false
    const belowOwner = supportOwner.get(key(add(position, 0, -1, 0)))
    if (belowOwner && belowOwner !== net) return false

    // A dust line can be powered without touching another dust line: a
    // neighboring redstone torch/lever can feed it directly, and a dust line
    // can strongly power a neighboring solid block which then feeds dust on
    // top. Track both active components and wire-support ownership so routed
    // nets remain electrically isolated, not merely geometrically disjoint.
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const sameLevel = add(position, dx, 0, dz)
      const foreignComponent = componentOwner.get(key(sameLevel))
      if (foreignComponent && foreignComponent !== net && !same(sameLevel, target)) return false

      const foreignSensitiveSupport = sensitiveSupportOwner.get(key(sameLevel))
      if (foreignSensitiveSupport && foreignSensitiveSupport !== net) return false

      const supportNeighbor = add(position, dx, -1, dz)
      const foreignWireBesideSupport = wireOwner.get(key(supportNeighbor))
      if (foreignWireBesideSupport && foreignWireBesideSupport !== net) return false
      const foreignComponentBesideSupport = componentOwner.get(key(supportNeighbor))
      if (foreignComponentBesideSupport && foreignComponentBesideSupport !== net) return false
    }
    for (const neighbor of cardinalNeighbors(position)) {
      const foreign = wireOwner.get(key(neighbor))
      if (foreign && foreign !== net && !same(neighbor, target)) return false
    }
    for (const dy of [-2, -1, 1, 2]) {
      const foreign = wireOwner.get(key(add(position, 0, dy, 0)))
      if (foreign && foreign !== net) return false
    }
    return true
  }

  const findPath = (starts: Set<string>, target: Vec3, net: string): Vec3[] => {
    const targetKey = key(target)
    if (starts.has(targetKey)) return [target]
    const positions = new Map<string, Vec3>()
    const g = new Map<string, number>()
    const parent = new Map<string, string>()
    const open: Array<{ key: string; score: number }> = []
    for (const startKey of starts) {
      const [x, y, z] = startKey.split(',').map(Number)
      const p = { x: x!, y: y!, z: z! }
      positions.set(startKey, p)
      g.set(startKey, 0)
      open.push({ key: startKey, score: manhattan(p, target) })
    }
    const closed = new Set<string>()
    let expansions = 0
    while (open.length) {
      open.sort((a, b) => a.score - b.score)
      const currentEntry = open.shift()!
      if (closed.has(currentEntry.key)) continue
      const current = positions.get(currentEntry.key)!
      if (currentEntry.key === targetKey) {
        const path: Vec3[] = [clone(current)]
        let cursor = currentEntry.key
        while (parent.has(cursor)) {
          cursor = parent.get(cursor)!
          path.push(clone(positions.get(cursor)!))
        }
        return path.reverse()
      }
      closed.add(currentEntry.key)
      if (++expansions > 50_000) break
      for (const next of routeNeighbors(current)) {
        if (next.x < bounds.min.x || next.x > bounds.max.x || next.y < bounds.min.y || next.y > bounds.max.y || next.z < bounds.min.z || next.z > bounds.max.z) continue
        const nextKey = key(next)
        if (closed.has(nextKey)) continue
        if (!electricallyClear(next, net, target)) continue
        const targetOwner = nextKey === targetKey ? wireOwner.get(nextKey) : undefined
        if (targetOwner && targetOwner !== net) continue
        const verticalPenalty = next.y === current.y ? 1 : 1.6
        const tentative = (g.get(currentEntry.key) ?? Infinity) + verticalPenalty
        if (tentative >= (g.get(nextKey) ?? Infinity)) continue
        positions.set(nextKey, next)
        parent.set(nextKey, currentEntry.key)
        g.set(nextKey, tentative)
        open.push({ key: nextKey, score: tentative + manhattan(next, target) })
      }
    }
    throw new Error(`Unable to route redstone net ${net} to ${targetKey} without electrical collision`)
  }

  const routes: PhysicalRedstoneRoute[] = []
  for (const node of synthesis.nodes) {
    const sourceLayout = layoutByNode.get(node.id)
    if (!sourceLayout) continue
    const targets = targetPortsByNet.get(node.id) ?? []
    if (targets.length === 0) continue
    const connected = new Set(sourceLayout.outputCells.map(key))
    const source = sourceLayout.outputCells[0]!
    const allWire = new Map<string, Vec3>(sourceLayout.outputCells.map((p) => [key(p), clone(p)]))
    for (const target of [...targets].sort((a, b) => manhattan(source, a) - manhattan(source, b))) {
      const entry = targetEntryByPort.get(key(target))
      const path = entry ? findPath(connected, entry, node.id) : findPath(connected, target, node.id)
      if (entry) {
        if (!same(path.at(-1)!, entry)) throw new Error(`Redstone route ${node.id} did not reach required approach cell ${key(entry)}`)
        path.push(target)
      }
      for (const point of path) {
        connected.add(key(point))
        allWire.set(key(point), clone(point))
        wireOwner.set(key(point), node.id)
        componentOwner.set(key(point), node.id)
        if (!placements.has(key(point))) wire(point, node.id)
        const support = add(point, 0, -1, 0)
        if (!placements.has(key(support))) stone(support)
        supportOwner.set(key(support), node.id)
      }
    }

    const graph = [...allWire.values()]
    const graphSet = new Set(graph.map(key))
    const distances = new Map<string, number>()
    const queue: Vec3[] = []
    for (const sourceCell of sourceLayout.outputCells) {
      distances.set(key(sourceCell), 0)
      queue.push(sourceCell)
    }
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!
      const currentDistance = distances.get(key(current))!
      for (const next of routeNeighbors(current)) {
        const nextKey = key(next)
        if (!graphSet.has(nextKey) || distances.has(nextKey)) continue
        distances.set(nextKey, currentDistance + 1)
        queue.push(next)
      }
    }
    let maxDistance = 0
    for (const target of targets) {
      const d = distances.get(key(target))
      if (d == null) throw new Error(`Routed net ${node.id} does not electrically reach ${key(target)}`)
      maxDistance = Math.max(maxDistance, d)
      if (d > maxPassiveWireDistance) {
        throw new Error(`Passive redstone net ${node.id} requires ${d} wire steps; max without a repeater is ${maxPassiveWireDistance}`)
      }
    }
    routes.push({ net: node.id, source: clone(source), targets: targets.map(clone), wire: graph, maxDistance })
  }

  const output = clone(readout)
  const finalPlacements = [...placements.values()]
  const positions = finalPlacements.map((placement) => placement.position)
  const finalBounds = {
    min: {
      x: Math.min(...positions.map((p) => p.x)),
      y: Math.min(...positions.map((p) => p.y)),
      z: Math.min(...positions.map((p) => p.z))
    },
    max: {
      x: Math.max(...positions.map((p) => p.x)),
      y: Math.max(...positions.map((p) => p.y)),
      z: Math.max(...positions.map((p) => p.z))
    }
  }
  return { origin: clone(origin), inputs, output, placements: finalPlacements, routes, bounds: finalBounds, maxPassiveWireDistance }
}
