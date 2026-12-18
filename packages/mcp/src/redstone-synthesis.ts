import { z } from 'zod'
import type { SkillDefinition } from './skills.js'
import type { BlockObservation, SkillResult, Vec3 } from './contracts.js'
import { compilePhysicalRedstoneLayout, type PhysicalRedstonePlacement } from './redstone-layout.js'

type Expr =
  | { kind: 'var'; name: string }
  | { kind: 'not'; value: Expr }
  | { kind: 'and' | 'or' | 'xor'; left: Expr; right: Expr }

export interface LogicNode {
  id: string
  type: 'input' | 'nand'
  name?: string
  inputs?: [string, string]
}

export interface LogicSynthesis {
  expression: string
  variables: string[]
  nodes: LogicNode[]
  output: string
  truthTable: Array<{ inputs: Record<string, boolean>; output: boolean }>
}

const samePosition = (a: Vec3, b: Vec3): boolean => a.x === b.x && a.y === b.y && a.z === b.z
const positionKey = (p: Vec3): string => `${p.x},${p.y},${p.z}`
const layoutItemForBlock = (block: PhysicalRedstonePlacement['block']): string => block === 'redstone_wire' ? 'redstone' : block

function poweredState(block: BlockObservation | undefined): boolean | undefined {
  if (!block) return undefined
  const properties = block.properties
  const powered = properties.powered
  if (typeof powered === 'boolean') return powered
  if (typeof powered === 'string' && /^(true|false)$/.test(powered)) return powered === 'true'
  const lit = properties.lit
  if (typeof lit === 'boolean') return lit
  if (typeof lit === 'string' && /^(true|false)$/.test(lit)) return lit === 'true'
  const power = properties.power
  if (typeof power === 'number') return power > 0
  if (typeof power === 'string' && /^\d+$/.test(power)) return Number(power) > 0
  return undefined
}

class Parser {
  private index = 0
  constructor(private readonly tokens: string[]) {}
  parse(): Expr {
    const result = this.parseOr()
    if (this.index !== this.tokens.length) throw new Error(`Unexpected token ${this.tokens[this.index]}`)
    return result
  }
  private peek(value?: string): boolean { return value ? this.tokens[this.index] === value : this.index < this.tokens.length }
  private take(value?: string): string {
    const token = this.tokens[this.index]
    if (!token || value && token !== value) throw new Error(value ? `Expected ${value}` : 'Unexpected end of expression')
    this.index++
    return token
  }
  private parseOr(): Expr {
    let left = this.parseXor()
    while (this.peek('|')) { this.take('|'); left = { kind: 'or', left, right: this.parseXor() } }
    return left
  }
  private parseXor(): Expr {
    let left = this.parseAnd()
    while (this.peek('^')) { this.take('^'); left = { kind: 'xor', left, right: this.parseAnd() } }
    return left
  }
  private parseAnd(): Expr {
    let left = this.parseUnary()
    while (this.peek('&')) { this.take('&'); left = { kind: 'and', left, right: this.parseUnary() } }
    return left
  }
  private parseUnary(): Expr {
    if (this.peek('!')) { this.take('!'); return { kind: 'not', value: this.parseUnary() } }
    if (this.peek('(')) { this.take('('); const expr = this.parseOr(); this.take(')'); return expr }
    const name = this.take()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid variable ${name}`)
    return { kind: 'var', name }
  }
}

const tokenize = (expression: string): string[] => {
  const tokens = expression.match(/[A-Za-z_][A-Za-z0-9_]*|[!&|^()]/g) ?? []
  if (tokens.join('') !== expression.replace(/\s+/g, '')) throw new Error('Expression contains unsupported characters')
  if (tokens.length === 0) throw new Error('Expression is empty')
  return tokens
}

function evaluate(expr: Expr, inputs: Record<string, boolean>): boolean {
  if (expr.kind === 'var') return Boolean(inputs[expr.name])
  if (expr.kind === 'not') return !evaluate(expr.value, inputs)
  const a = evaluate(expr.left, inputs)
  const b = evaluate(expr.right, inputs)
  return expr.kind === 'and' ? a && b : expr.kind === 'or' ? a || b : a !== b
}

export function compileBooleanExpression(expression: string): LogicSynthesis {
  const tokens = tokenize(expression)
  const ast = new Parser(tokens).parse()
  const variables = [...new Set(tokens.filter((token) => /^[A-Za-z_]/.test(token)))].sort()
  if (variables.length > 8) throw new Error('At most 8 input variables are supported for exhaustive verification')
  const nodes: LogicNode[] = variables.map((name) => ({ id: `in:${name}`, type: 'input', name }))
  let gateCounter = 0
  const nand = (a: string, b: string): string => {
    const id = `g${++gateCounter}`
    nodes.push({ id, type: 'nand', inputs: [a, b] })
    return id
  }
  const build = (expr: Expr): string => {
    if (expr.kind === 'var') return `in:${expr.name}`
    if (expr.kind === 'not') { const a = build(expr.value); return nand(a, a) }
    const a = build(expr.left)
    const b = build(expr.right)
    if (expr.kind === 'and') { const t = nand(a, b); return nand(t, t) }
    if (expr.kind === 'or') return nand(nand(a, a), nand(b, b))
    const t = nand(a, b)
    return nand(nand(a, t), nand(b, t))
  }
  const output = build(ast)
  const simulate = (inputs: Record<string, boolean>): boolean => {
    const values = new Map<string, boolean>()
    for (const node of nodes) {
      if (node.type === 'input') values.set(node.id, Boolean(inputs[node.name!]))
      else values.set(node.id, !(values.get(node.inputs![0])! && values.get(node.inputs![1])!))
    }
    return Boolean(values.get(output))
  }
  const truthTable: LogicSynthesis['truthTable'] = []
  for (let mask = 0; mask < (1 << variables.length); mask++) {
    const inputs: Record<string, boolean> = {}
    variables.forEach((name, index) => { inputs[name] = Boolean(mask & (1 << index)) })
    const expected = evaluate(ast, inputs)
    const actual = simulate(inputs)
    if (expected !== actual) throw new Error(`Internal NAND synthesis verification failed for ${JSON.stringify(inputs)}`)
    truthTable.push({ inputs, output: actual })
  }
  return { expression, variables, nodes, output, truthTable }
}

export function createRedstoneSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'redstone.synthesize_logic', version: 1, category: 'redstone',
      description: 'Compile !, &, | and ^ Boolean expressions to NAND-only netlists and exhaustively verify every input combination.',
      params: z.object({ expression: z.string().min(1).max(256), projectId: z.string().optional(), title: z.string().optional() }),
      execute: async ({ memory }, p) => {
        const startedAt = Date.now()
        const synthesis = compileBooleanExpression(p.expression)
        if (memory && p.projectId) {
          const now = Date.now()
          memory.upsertProject({ id: p.projectId, kind: 'redstone', title: p.title ?? p.expression, status: 'active', objective: `Build redstone logic: ${p.expression}`, state: { synthesis, physicalLayoutValidated: false }, createdAt: now, updatedAt: now })
        }
        const evidence = synthesis as unknown as Record<string, unknown>
        return { ok: true, code: 'OK', message: `Synthesized ${synthesis.nodes.filter((node) => node.type === 'nand').length} NAND gates and verified ${synthesis.truthTable.length} truth-table rows`, startedAt, endedAt: Date.now(), evidence, retryable: false } satisfies SkillResult
      }
    },
    {
      id: 'redstone.plan_physical_layout', version: 1, category: 'redstone',
      description: 'Lay out a NAND synthesis as electrically isolated physical stone/dust/torch/lever modules with 3D staircase routing and passive-signal-distance validation.',
      params: z.object({
        expression: z.string().min(1).max(256),
        origin: z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
        maxPassiveWireDistance: z.number().int().min(1).max(14).default(14),
        projectId: z.string().optional()
      }),
      execute: async ({ memory }, p) => {
        const startedAt = Date.now()
        try {
          const synthesis = compileBooleanExpression(p.expression)
          const layout = compilePhysicalRedstoneLayout(synthesis, p.origin, { maxPassiveWireDistance: p.maxPassiveWireDistance })
          if (memory && p.projectId) {
            const now = Date.now()
            memory.upsertProject({
              id: p.projectId,
              kind: 'redstone',
              title: p.expression,
              status: 'active',
              objective: `Build routed redstone logic: ${p.expression}`,
              origin: p.origin,
              state: { synthesis, physicalLayout: layout, physicalLayoutValidated: false },
              createdAt: now,
              updatedAt: now
            })
          }
          return {
            ok: true,
            code: 'OK',
            message: `Planned ${layout.placements.length} physical blocks across ${layout.routes.length} routed redstone nets`,
            startedAt,
            endedAt: Date.now(),
            evidence: layout as unknown as Record<string, unknown>,
            retryable: false
          }
        } catch (error) {
          return {
            ok: false,
            code: 'REDSTONE_LAYOUT_FAILED',
            message: error instanceof Error ? error.message : String(error),
            startedAt,
            endedAt: Date.now(),
            evidence: {},
            retryable: false
          }
        }
      }
    },
    {
      id: 'redstone.build_physical_layout', version: 1, category: 'redstone',
      description: 'Build a routed physical NAND circuit with ordinary placement primitives, using short temporary full-block work towers only when a layout support has no placeable neighbor, then clean every temporary block.',
      params: z.object({
        expression: z.string().min(1).max(256),
        origin: z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
        maxPassiveWireDistance: z.number().int().min(1).max(14).default(14),
        scaffoldItem: z.enum(['dirt', 'cobblestone', 'netherrack']).default('dirt'),
        projectId: z.string().optional()
      }),
      execute: async ({ body, memory }, p) => {
        const startedAt = Date.now()
        let synthesis: LogicSynthesis
        let layout: ReturnType<typeof compilePhysicalRedstoneLayout>
        try {
          synthesis = compileBooleanExpression(p.expression)
          layout = compilePhysicalRedstoneLayout(synthesis, p.origin, { maxPassiveWireDistance: p.maxPassiveWireDistance })
        } catch (error) {
          return { ok: false, code: 'REDSTONE_LAYOUT_FAILED', message: error instanceof Error ? error.message : String(error), startedAt, endedAt: Date.now(), evidence: {}, retryable: false }
        }

        const initial = await body.observe()
        const inventoryCounts = new Map<string, number>()
        for (const item of initial.inventory) inventoryCounts.set(item.name, (inventoryCounts.get(item.name) ?? 0) + item.count)
        const required = new Map<string, number>()
        for (const placement of layout.placements) {
          const item = layoutItemForBlock(placement.block)
          required.set(item, (required.get(item) ?? 0) + 1)
        }
        const scaffoldReserve = Math.max(2, layout.bounds.max.y - (p.origin.y - 2) + 1)
        required.set(p.scaffoldItem, (required.get(p.scaffoldItem) ?? 0) + scaffoldReserve)
        const missing = [...required.entries()]
          .map(([item, count]) => ({ item, required: count, available: inventoryCounts.get(item) ?? 0 }))
          .filter((entry) => entry.available < entry.required)
        if (missing.length) {
          return { ok: false, code: 'MISSING_REDSTONE_MATERIALS', message: `Missing physical redstone materials: ${missing.map((x) => `${x.item} ${x.available}/${x.required}`).join(', ')}`, startedAt, endedAt: Date.now(), evidence: { missing, required: Object.fromEntries(required) }, retryable: true }
        }

        const intended = new Set(layout.placements.map((placement) => positionKey(placement.position)))
        const foundationY = p.origin.y - 2
        let currentPosition = initial.position
        let movementCount = 0
        let temporaryTowerCount = 0
        let placedCount = 0
        let resumedCount = 0

        const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
        const ensureNear = async (target: Vec3): Promise<SkillResult | undefined> => {
          if (distance(currentPosition, target) <= 4.2) return undefined
          const move = await body.executePrimitive({
            type: 'goto',
            position: { x: target.x, y: p.origin.y - 1, z: target.z },
            tolerance: 2.5
          })
          if (!move.ok) return move
          movementCount++
          currentPosition = (await body.observe()).position
          return undefined
        }
        const readExact = async (position: Vec3): Promise<BlockObservation | undefined> => {
          const blocks = await body.queryBlocks({ center: position, radius: 2, visibleOnly: true, limit: 64 })
          return blocks.find((block) => samePosition(block.position, position))
        }
        const cleanupTower = async (blocks: Vec3[]): Promise<SkillResult | undefined> => {
          for (const position of [...blocks].reverse()) {
            let mined = await body.executePrimitive({ type: 'mine', position })
            if (!mined.ok && (mined.code === 'TARGET_NOT_VISIBLE' || mined.code === 'MINE_TARGET_OUT_OF_REACH')) {
              // Human-equivalent cleanup must not mine a remembered temporary
              // scaffold through an occluding circuit block. Reposition to a
              // nearby cardinal angle and retry the exact known scaffold, just
              // like a player walking around a finished build to tear down a
              // work tower. Do not loosen the body visibility/reach guard.
              const state = await body.observe()
              const walkY = Math.floor(state.position.y)
              const approach: Vec3[] = [
                { x: position.x - 2, y: walkY, z: position.z },
                { x: position.x + 2, y: walkY, z: position.z },
                { x: position.x, y: walkY, z: position.z - 2 },
                { x: position.x, y: walkY, z: position.z + 2 }
              ].sort((a, b) => distance(currentPosition, a) - distance(currentPosition, b))
              for (const candidate of approach) {
                const moved = await body.executePrimitive({ type: 'goto', position: candidate, tolerance: 1.35, timeoutMs: 3_500 })
                if (!moved.ok) continue
                movementCount++
                currentPosition = (await body.observe()).position
                mined = await body.executePrimitive({ type: 'mine', position })
                if (mined.ok || mined.code === 'NO_BLOCK') break
                if (mined.code !== 'TARGET_NOT_VISIBLE' && mined.code !== 'MINE_TARGET_OUT_OF_REACH') break
              }
            }
            if (!mined.ok && mined.code !== 'NO_BLOCK') return mined
          }
          currentPosition = (await body.observe()).position
          return undefined
        }
        const placeTarget = async (placement: PhysicalRedstonePlacement): Promise<SkillResult> => {
          const movementFailure = await ensureNear(placement.position)
          if (movementFailure) return movementFailure
          const item = layoutItemForBlock(placement.block)
          let result = await body.executePrimitive({ type: 'place', item, position: placement.position, face: 'up' })
          if (result.ok) return result
          // Being within raw interaction distance is not enough once the
          // circuit grows around us: the usable support face can be occluded.
          // Reposition around the target just like a player would, preserving
          // the body-level human-equivalent face/raycast guard.
          if (result.code === 'TARGET_NOT_VISIBLE' || result.code === 'NO_VALID_PLACEMENT_FACE' || result.code === 'TARGET_OCCUPIED_BY_SELF') {
            const state = await body.observe()
            const walkY = Math.floor(state.position.y)
            const approach: Vec3[] = [
              { x: placement.position.x - 2, y: walkY, z: placement.position.z },
              { x: placement.position.x + 2, y: walkY, z: placement.position.z },
              { x: placement.position.x, y: walkY, z: placement.position.z - 2 },
              { x: placement.position.x, y: walkY, z: placement.position.z + 2 }
            ].sort((a, b) => distance(currentPosition, a) - distance(currentPosition, b))
            for (const candidate of approach) {
              const moved = await body.executePrimitive({ type: 'goto', position: candidate, tolerance: 1.5, timeoutMs: 4_500 })
              if (!moved.ok) continue
              movementCount++
              currentPosition = (await body.observe()).position
              result = await body.executePrimitive({ type: 'place', item, position: placement.position, face: 'up' })
              if (result.ok) return result
              if (result.code !== 'TARGET_NOT_VISIBLE' && result.code !== 'NO_VALID_PLACEMENT_FACE' && result.code !== 'TARGET_OCCUPIED_BY_SELF') break
            }
          }
          if (result.code === 'TARGET_OCCUPIED') {
            const existing = await readExact(placement.position)
            if (existing?.name === placement.block) {
              resumedCount++
              return { ok: true, code: 'OK', message: `Existing ${placement.block} reused`, startedAt: result.startedAt, endedAt: Date.now(), evidence: { resumed: true }, retryable: false }
            }
          }
          return result
        }
        const placeWithWorkTower = async (placement: PhysicalRedstonePlacement): Promise<SkillResult> => {
          const target = placement.position
          const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const
          const attempts: Array<{ column: { x: number; z: number }; stage: string; position?: Vec3; code?: string; message?: string }> = []
          for (const [dx, dz] of offsets) {
            const column = { x: target.x + dx, z: target.z + dz }
            let conflicts = false
            for (let y = foundationY + 1; y <= target.y; y++) {
              if (intended.has(`${column.x},${y},${column.z}`)) { conflicts = true; break }
            }
            if (conflicts) {
              attempts.push({ column, stage: 'conflict' })
              continue
            }

            const tower: Vec3[] = []
            let towerFailure: SkillResult | undefined
            for (let y = foundationY + 1; y <= target.y; y++) {
              const position = { x: column.x, y, z: column.z }
              const movementFailure = await ensureNear(position)
              if (movementFailure) {
                attempts.push({ column, stage: 'approach', position, code: movementFailure.code, message: movementFailure.message })
                towerFailure = movementFailure
                break
              }
              let placed = await body.executePrimitive({ type: 'place', item: p.scaffoldItem, position, face: 'up' })
              if (!placed.ok && placed.code === 'TARGET_OCCUPIED_BY_SELF') {
                const state = await body.observe()
                const standY = Math.floor(state.position.y)
                const sideSteps: Vec3[] = [
                  { x: position.x - 2, y: standY, z: position.z },
                  { x: position.x + 2, y: standY, z: position.z },
                  { x: position.x, y: standY, z: position.z - 2 },
                  { x: position.x, y: standY, z: position.z + 2 }
                ].sort((a, b) => distance(currentPosition, a) - distance(currentPosition, b))
                for (const side of sideSteps) {
                  const moved = await body.executePrimitive({ type: 'goto', position: side, tolerance: 1.25, timeoutMs: 3_500 })
                  if (!moved.ok) continue
                  movementCount++
                  currentPosition = (await body.observe()).position
                  placed = await body.executePrimitive({ type: 'place', item: p.scaffoldItem, position, face: 'up' })
                  if (placed.ok || placed.code !== 'TARGET_OCCUPIED_BY_SELF') break
                }
              }
              if (!placed.ok) {
                // Placement packets can race local block-state propagation after
                // a move/previous placement. Re-read once, then make one bounded
                // retry from a freshly observed position instead of abandoning
                // an otherwise valid work-tower column.
                await body.executePrimitive({ type: 'wait', ms: 100 })
                const existing = await readExact(position)
                if (existing?.name === p.scaffoldItem) {
                  placed = { ok: true, code: 'OK', message: `Existing ${p.scaffoldItem} scaffold reused`, startedAt: placed.startedAt, endedAt: Date.now(), evidence: { resumed: true }, retryable: false }
                } else {
                  currentPosition = (await body.observe()).position
                  const retryMovementFailure = await ensureNear(position)
                  if (retryMovementFailure) {
                    attempts.push({ column, stage: 'retry-approach', position, code: retryMovementFailure.code, message: retryMovementFailure.message })
                    towerFailure = retryMovementFailure
                    break
                  }
                  placed = await body.executePrimitive({ type: 'place', item: p.scaffoldItem, position, face: 'up' })
                }
              }
              if (!placed.ok) {
                attempts.push({ column, stage: 'tower-place', position, code: placed.code, message: placed.message })
                towerFailure = placed
                break
              }
              tower.push(position)
            }
            if (towerFailure) {
              const cleanupFailure = await cleanupTower(tower)
              if (cleanupFailure) return cleanupFailure
              continue
            }

            temporaryTowerCount++
            const targetResult = await placeTarget(placement)
            if (!targetResult.ok) attempts.push({ column, stage: 'target-place', position: target, code: targetResult.code, message: targetResult.message })
            const cleanupFailure = await cleanupTower(tower)
            if (cleanupFailure) {
              return { ...cleanupFailure, code: 'REDSTONE_TEMP_CLEANUP_FAILED', message: `Temporary work tower cleanup failed: ${cleanupFailure.message}` }
            }
            if (targetResult.ok) return targetResult
          }
          return { ok: false, code: 'REDSTONE_SUPPORT_UNPLACEABLE', message: `Could not create a temporary placement support for ${placement.block} at ${positionKey(placement.position)}`, startedAt, endedAt: Date.now(), evidence: { placement, attempts }, retryable: true }
        }

        // Build from low to high while keeping nearby coordinates together.
        // This makes ordinary supports available early and keeps travel bounded.
        const placements = [...layout.placements].sort((a, b) =>
          a.position.y - b.position.y || a.position.x - b.position.x || a.position.z - b.position.z
        )
        for (const placement of placements) {
          let result = await placeTarget(placement)
          if (!result.ok && (result.code === 'NO_VALID_PLACEMENT_FACE' || result.code === 'TARGET_NOT_VISIBLE' || result.code === 'TARGET_OCCUPIED_BY_SELF')) result = await placeWithWorkTower(placement)
          if (!result.ok) {
            return {
              ...result,
              code: result.code.startsWith('REDSTONE_') ? result.code : 'REDSTONE_BUILD_FAILED',
              message: `Physical redstone build stopped at ${positionKey(placement.position)}: ${result.message}`,
              evidence: { ...result.evidence, placement, placedCount, total: placements.length, movementCount, temporaryTowerCount, resumedCount }
            }
          }
          placedCount++
        }

        if (memory && p.projectId) {
          const now = Date.now()
          memory.upsertProject({
            id: p.projectId,
            kind: 'redstone',
            title: p.expression,
            status: 'active',
            objective: `Verify routed redstone logic: ${p.expression}`,
            origin: p.origin,
            state: { synthesis, physicalLayout: layout, physicalLayoutBuilt: true, physicalLayoutValidated: false },
            createdAt: now,
            updatedAt: now
          })
        }
        return {
          ok: true,
          code: 'OK',
          message: `Built ${placedCount} physical redstone blocks with ${temporaryTowerCount} temporary work tower(s)`,
          startedAt,
          endedAt: Date.now(),
          evidence: { layout, required: Object.fromEntries(required), placedCount, movementCount, temporaryTowerCount, resumedCount },
          retryable: false
        }
      }
    },
    {
      id: 'redstone.verify_truth_table', version: 1, category: 'redstone',
      description: 'Physically verify an already-built redstone circuit by setting lever inputs, waiting for game ticks, reading structured powered/lit/power block state, and checking every supplied truth-table row.',
      params: z.object({
        inputs: z.array(z.object({ name: z.string().min(1), x: z.number(), y: z.number(), z: z.number() })).min(1).max(8),
        output: z.object({ x: z.number(), y: z.number(), z: z.number() }),
        rows: z.array(z.object({ inputs: z.record(z.string(), z.boolean()), output: z.boolean() })).min(1).max(256),
        settleMs: z.number().int().min(50).max(5_000).default(250)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const inputNames = new Set(p.inputs.map((input: { name: string }) => input.name))
        if (inputNames.size !== p.inputs.length) {
          return { ok: false, code: 'DUPLICATE_REDSTONE_INPUT', message: 'Redstone input names must be unique', startedAt, endedAt: Date.now(), evidence: {}, retryable: false }
        }
        for (const row of p.rows) {
          const names = Object.keys(row.inputs)
          if (names.length !== p.inputs.length || names.some((name) => !inputNames.has(name))) {
            return { ok: false, code: 'INVALID_TRUTH_ROW', message: `Truth-table row must define exactly: ${[...inputNames].join(', ')}`, startedAt, endedAt: Date.now(), evidence: { row }, retryable: false }
          }
        }

        const distanceTo = (statePosition: Vec3, position: Vec3): number => Math.hypot(
          statePosition.x - position.x,
          statePosition.y - position.y,
          statePosition.z - position.z
        )
        const approachCandidates = (position: Vec3, currentY: number): Vec3[] => {
          const walkY = Math.floor(currentY)
          const candidates: Vec3[] = [
            { x: position.x, y: walkY, z: position.z },
            { x: position.x - 2, y: walkY, z: position.z },
            { x: position.x + 2, y: walkY, z: position.z },
            { x: position.x, y: walkY, z: position.z - 2 },
            { x: position.x, y: walkY, z: position.z + 2 },
            position
          ]
          for (const drop of [2, 3, 4, 5]) {
            for (const [dx, dz] of [[0, 0], [-2, 0], [2, 0], [0, -2], [0, 2]] as const) {
              candidates.push({ x: position.x + dx, y: position.y - drop, z: position.z + dz })
            }
          }
          return candidates
        }
        const ensureReach = async (position: Vec3): Promise<SkillResult | undefined> => {
          let state = await body.observe()
          if (distanceTo(state.position, position) <= 4.5) return undefined
          let lastFailure: SkillResult | undefined
          for (const candidate of approachCandidates(position, state.position.y)) {
            const moved = await body.executePrimitive({ type: 'goto', position: candidate, tolerance: 2.25 })
            if (!moved.ok) {
              lastFailure = moved
              continue
            }
            state = await body.observe()
            if (distanceTo(state.position, position) <= 4.5) return undefined
          }
          return lastFailure ?? {
            ok: false,
            code: 'REDSTONE_TARGET_OUT_OF_REACH',
            message: `Could not approach redstone target at ${position.x},${position.y},${position.z}`,
            startedAt,
            endedAt: Date.now(),
            evidence: { position },
            retryable: true
          }
        }
        const readExact = async (position: Vec3): Promise<BlockObservation | undefined> => {
          let blocks = await body.queryBlocks({ center: position, radius: 2, visibleOnly: true, limit: 64 })
          let exact = blocks.find((block) => samePosition(block.position, position))
          if (exact) return exact
          const state = await body.observe()
          for (const candidate of approachCandidates(position, state.position.y)) {
            const moved = await body.executePrimitive({ type: 'goto', position: candidate, tolerance: 2.25 })
            if (!moved.ok) continue
            blocks = await body.queryBlocks({ center: position, radius: 2, visibleOnly: true, limit: 64 })
            exact = blocks.find((block) => samePosition(block.position, position))
            if (exact) return exact
          }
          return undefined
        }
        const samples: Array<{ inputs: Record<string, boolean>; expected: boolean; actual: boolean }> = []

        for (const row of p.rows) {
          for (const input of p.inputs) {
            const position = { x: input.x, y: input.y, z: input.z }
            const block = await readExact(position)
            const current = poweredState(block)
            if (current == null) {
              return { ok: false, code: 'UNREADABLE_REDSTONE_INPUT', message: `Cannot read powered state at ${input.name}`, startedAt, endedAt: Date.now(), evidence: { input, block }, retryable: true }
            }
            const desired = Boolean(row.inputs[input.name])
            if (current !== desired) {
              const movementFailure = await ensureReach(position)
              if (movementFailure) return movementFailure
              const toggled = await body.executePrimitive({ type: 'interact_block', position })
              if (!toggled.ok) return toggled
            }
          }
          await body.executePrimitive({ type: 'wait', ms: p.settleMs })

          // Re-read every input after settling so a failed/toggled-neighbor state cannot
          // accidentally make an output sample look valid.
          for (const input of p.inputs) {
            const position = { x: input.x, y: input.y, z: input.z }
            const actualInput = poweredState(await readExact(position))
            if (actualInput !== Boolean(row.inputs[input.name])) {
              return { ok: false, code: 'REDSTONE_INPUT_NOT_SET', message: `Input ${input.name} did not reach requested state`, startedAt, endedAt: Date.now(), evidence: { expected: row.inputs[input.name], actual: actualInput, position }, retryable: true }
            }
          }

          const outputBlock = await readExact(p.output)
          const actual = poweredState(outputBlock)
          if (actual == null) {
            return { ok: false, code: 'UNREADABLE_REDSTONE_OUTPUT', message: 'Output block has no readable power/powered/lit state', startedAt, endedAt: Date.now(), evidence: { output: p.output, block: outputBlock }, retryable: true }
          }
          samples.push({ inputs: row.inputs, expected: row.output, actual })
          if (actual !== row.output) {
            return { ok: false, code: 'REDSTONE_TRUTH_TABLE_MISMATCH', message: `Physical redstone output mismatch for ${JSON.stringify(row.inputs)}`, startedAt, endedAt: Date.now(), evidence: { samples, output: p.output }, retryable: true }
          }
        }

        return { ok: true, code: 'OK', message: `Verified ${samples.length} physical redstone truth-table row(s)`, startedAt, endedAt: Date.now(), evidence: { samples, output: p.output }, retryable: false }
      }
    }
  ]
}

