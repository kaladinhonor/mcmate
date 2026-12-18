// navigation.pillar_up. Moved from navigation-skills.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3, SkillResult } from '../contracts.js'
import { failed, blockInCell, ok } from '../skill-result.js'
import { disposableScaffoldNames, overheadNeverDig, verifySettledElevation } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createPillarUpSkills(): SkillDefinition[] {
  return [
    {
      id: 'navigation.pillar_up',
      version: 4,
      category: 'navigation',
      description: 'Not available on strict servers (public_strict forbids 1x1 towers): there use navigation.escape_to_surface or, without a pickaxe, navigation.hand_stair_up. In a mine dug with navigation.descend_stairs prefer navigation.escape_to_surface: it walks back through the tunnels and up the known staircase instead of digging a new hole. Climb/jump/tower straight upward when stuck in an open vertical shaft or pit by placing carried dirt/cobblestone/scaffolding underneath the player. Intended for rescue from 1-block vertical steps and short shafts. With digThrough (default) a solid block overhead is mined with a carried tool as the climb reaches it; soft stone (stone, andesite, cobblestone...) is dug by hand when no pickaxe is left (~8s per block, returns PILLAR_PROGRESS: call again); liquid breaking in from above is plugged and reported as HAZARD_OVERHEAD.',
      params: z.object({
        rise: z.number().min(1).max(12).default(4),
        digThrough: z.boolean().default(true),
        timeoutMs: z.number().int().min(1500).max(15000).default(12000)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const initial = await body.observe()
        const scaffoldItems = disposableScaffoldNames.filter((name) => initial.inventory.some((item) => item.name === name && item.count > 0))
        if (scaffoldItems.length === 0) {
          return failed(startedAt, 'NO_SCAFFOLD_ITEM', 'Pillar climb needs carried dirt, cobblestone, netherrack or scaffolding', true, { position: initial.position })
        }
        const requestedSteps = Math.ceil(p.rise)
        const totalScaffolds = initial.inventory
          .filter((item) => disposableScaffoldNames.includes(item.name))
          .reduce((sum, item) => sum + item.count, 0)
        if (totalScaffolds < requestedSteps) {
          return failed(startedAt, 'INSUFFICIENT_SCAFFOLD', `Pillar climb needs ${requestedSteps} scaffold blocks but only ${totalScaffolds} are carried`, true, {
            requestedRise: p.rise,
            requiredBlocks: requestedSteps,
            availableBlocks: totalScaffolds,
            scaffoldItems
          })
        }

        const columnX = Math.floor(initial.position.x)
        const columnZ = Math.floor(initial.position.z)
        const centered = await body.executePrimitive({
          type: 'goto',
          position: { x: columnX + 0.5, y: initial.position.y, z: columnZ + 0.5 },
          tolerance: 0.22,
          timeoutMs: Math.min(1800, p.timeoutMs)
        })
        if (!centered.ok) {
          return failed(startedAt, 'PILLAR_CENTERING_FAILED', `Could not center before pillar climb: ${centered.message}`, true, {
            start: initial.position,
            column: { x: columnX, z: columnZ },
            failure: centered.code
          })
        }

        const centeredState = await body.observe()
        const baseFeetY = Math.floor(centeredState.position.y + 0.05)
        const overhead = (await body.queryBlocks({ radius: Math.max(4, requestedSteps + 3), visibleOnly: true, limit: 768 }))
          .filter((block) => Math.floor(block.position.x) === columnX && Math.floor(block.position.z) === columnZ)
          .filter((block) => block.position.y >= baseFeetY + 2 && block.position.y <= baseFeetY + requestedSteps + 1)
          .sort((a, b) => a.position.y - b.position.y)[0]
        const maxSafePillarRise = overhead ? Math.max(0, overhead.position.y - baseFeetY - 2) : requestedSteps
        const carriedTools = new Set(initial.inventory.map((item) => item.name))
        const hasHarvestTool = (block: { harvestTools?: string[] }): boolean => !block.harvestTools?.length || block.harvestTools.some((tool) => carriedTools.has(tool))
        // Soft stone still breaks by hand (hardness x5 s, no drop): slow, but the
        // only way out of a mine after the last pickaxe broke.
        const handDiggable = (block: { hardness?: number | null }): boolean => block.hardness != null && block.hardness >= 0 && block.hardness <= 2
        const canDig = (block: { name: string; harvestTools?: string[]; hardness?: number | null }): boolean =>
          !overheadNeverDig.test(block.name) && (hasHarvestTool(block) || handDiggable(block))
        if (maxSafePillarRise < requestedSteps && !(p.digThrough && overhead && canDig(overhead))) {
          return failed(startedAt, 'BLOCKED_OVERHEAD', `Pillar climb is blocked after ${maxSafePillarRise} safe block(s)`, true, {
            start: centeredState.position,
            requestedRise: p.rise,
            maxSafePillarRise,
            firstObstruction: overhead ? { name: overhead.name, position: overhead.position } : undefined
          })
        }

        const deadline = startedAt + p.timeoutMs
        const placed: Array<{ name: string; position: Vec3 }> = []
        const dugOverhead: Array<{ name: string; position: Vec3 }> = []
        let current = centeredState
        try {
          for (let step = 0; step < requestedSteps; step++) {
            if (signal?.aborted) {
              return failed(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Pillar climb cancelled'), false, {
                start: centeredState.position,
                final: current.position,
                placed,
                completedSteps: placed.length,
                requestedSteps
              })
            }
            if (Date.now() >= deadline) {
              return failed(startedAt, placed.length > 0 ? 'PILLAR_PROGRESS' : 'PILLAR_TIMEOUT', 'Pillar time budget expired', true, {
                start: centeredState.position,
                final: current.position,
                placed,
                completedSteps: placed.length,
                requestedSteps
              })
            }

            const stepStart = await body.observe()
            const targetBlock = { x: columnX, y: Math.floor(stepStart.position.y + 0.05), z: columnZ }
            const horizontalOffset = Math.hypot(stepStart.position.x - (columnX + 0.5), stepStart.position.z - (columnZ + 0.5))
            if (horizontalOffset > 0.32) {
              const recentered = await body.executePrimitive({
                type: 'goto',
                position: { x: columnX + 0.5, y: stepStart.position.y, z: columnZ + 0.5 },
                tolerance: 0.2,
                timeoutMs: Math.min(1200, Math.max(750, deadline - Date.now()))
              })
              if (!recentered.ok) {
                return failed(startedAt, 'PILLAR_DRIFT', `Player drifted off the pillar column and could not recenter: ${recentered.message}`, true, {
                  start: centeredState.position,
                  final: stepStart.position,
                  horizontalOffset,
                  placed,
                  completedSteps: placed.length
                })
              }
            }

            if (p.digThrough) {
              // Clear the cell the head enters on this jump.
              const cell = { x: columnX, y: targetBlock.y + 2, z: columnZ }
              for (let attempt = 0; attempt < 4; attempt++) {
                const blocker = await blockInCell(body, cell)
                if (!blocker || blocker.collision === false) break
                if (!canDig(blocker)) {
                  return failed(startedAt, 'BLOCKED_OVERHEAD', `Pillar climb is blocked by ${blocker.name} that cannot be dug with carried tools`, true, {
                    start: centeredState.position, final: stepStart.position, placed, completedSteps: placed.length, firstObstruction: { name: blocker.name, position: blocker.position }
                  })
                }
                const handMs = hasHarvestTool(blocker) ? 0 : (blocker.hardness ?? 2) * 5000 + 1500
                // The first step always digs (timeoutMs <= 15s fits one hand dig),
                // later ones only when the rest of the budget still fits.
                if (handMs > 0 && placed.length > 0 && deadline - Date.now() < handMs) {
                  const evidence = { start: centeredState.position, final: stepStart.position, placed, dugOverhead, completedSteps: placed.length, requestedSteps, handDig: blocker.name }
                  const message = `Rose ${placed.length} block(s); digging ${blocker.name} by hand (no pickaxe) needs ~${Math.round(handMs / 1000)}s, call pillar_up again (or run it with background:true)`
                  // ok so background jobs keep repeating the leg.
                  return { ...ok(startedAt, message, evidence), code: 'PILLAR_PROGRESS', retryable: true }
                }
                const dug = await body.executePrimitive({ type: 'mine', position: cell, collectDrops: false })
                if (!dug.ok) {
                  return failed(startedAt, 'OVERHEAD_DIG_FAILED', `Could not dig ${blocker.name} overhead: ${dug.message}`, true, {
                    start: centeredState.position, final: stepStart.position, placed, completedSteps: placed.length, digCode: dug.code
                  })
                }
                dugOverhead.push({ name: blocker.name, position: cell })
                await body.executePrimitive({ type: 'wait', ms: 150 })
                const above = [await blockInCell(body, cell), await blockInCell(body, { ...cell, y: cell.y + 1 })]
                if (above.some((block) => block && /water|lava/.test(block.name))) {
                  const plug = disposableScaffoldNames.find((name) => stepStart.inventory.some((item) => item.name === name && item.count > 0))
                  if (plug) await body.executePrimitive({ type: 'place', item: plug, position: cell, face: 'down' })
                  return failed(startedAt, 'HAZARD_OVERHEAD', 'Liquid broke in from above while digging up; the hole was plugged', true, {
                    start: centeredState.position, final: stepStart.position, placed, dugOverhead, plugged: Boolean(plug)
                  })
                }
              }
            }

            // The server sometimes refuses the placement at the jump apex
            // (position not yet synced); land and jump again before giving up.
            const beforeJump = await body.observe()
            let airborne = beforeJump
            let placement: SkillResult | undefined
            let scaffold: string | undefined
            for (let jumpTry = 0; jumpTry < 3; jumpTry++) {
              await body.executePrimitive({ type: 'set_control', control: 'jump', state: true })
              let highEnough = false
              const jumpDeadline = Math.min(deadline, Date.now() + 700)
              while (Date.now() < jumpDeadline) {
                await body.executePrimitive({ type: 'wait', ms: 45 })
                airborne = await body.observe()
                if (airborne.position.y >= targetBlock.y + 1.02) {
                  highEnough = true
                  break
                }
              }
              if (!highEnough && jumpTry < 2 && Date.now() < deadline - 1_200) {
                await body.executePrimitive({ type: 'set_control', control: 'jump', state: false })
                await body.executePrimitive({ type: 'wait', ms: 400 })
                continue
              }
              if (!highEnough) {
                const outOfTime = Date.now() >= deadline - 1_200
                return failed(startedAt, outOfTime && placed.length > 0 ? 'PILLAR_PROGRESS' : 'BLOCKED_OVERHEAD', outOfTime ? 'Pillar time budget ran out mid-step; call again to continue' : 'Could not rise high enough to place a pillar block underneath', true, {
                  start: centeredState.position,
                  final: airborne.position,
                  maxSafePillarRise: placed.length,
                  placed,
                  dugOverhead,
                  jumpTry,
                  targetBlock
                })
              }

              const liveInventory = airborne.inventory
              scaffold = disposableScaffoldNames.find((name) => liveInventory.some((item) => item.name === name && item.count > 0))
              if (!scaffold) {
                return failed(startedAt, 'NO_SCAFFOLD_ITEM', 'Ran out of scaffold blocks during pillar climb', true, {
                  start: centeredState.position,
                  final: airborne.position,
                  placed,
                  completedSteps: placed.length
                })
              }

              placement = await body.executePrimitive({ type: 'place', item: scaffold, position: targetBlock, face: 'up' })
              if (!placement.ok && (await blockInCell(body, targetBlock))?.name === scaffold) {
                // A late server confirmation of an earlier attempt already filled the cell.
                placement = { ...placement, ok: true, code: 'OK' }
              }
              if (placement.ok || jumpTry === 2 || Date.now() >= deadline - 900) break
              await body.executePrimitive({ type: 'set_control', control: 'jump', state: false })
              await body.executePrimitive({ type: 'wait', ms: 550 })
            }
            if (!placement?.ok || !scaffold) {
              return failed(startedAt, 'PILLAR_PLACE_FAILED', `Could not place ${scaffold} underneath the jump: ${placement?.message}`, true, {
                start: centeredState.position,
                final: airborne.position,
                placed,
                targetBlock,
                placementCode: placement?.code
              })
            }
            placed.push({ name: scaffold, position: targetBlock })
            await body.executePrimitive({ type: 'set_control', control: 'jump', state: false })

            // Verify against the physical top face of the block we just placed,
            // not against a transient pre-jump Y sample. The latter can be
            // ~0.2-0.3 blocks above the settled floor on the next physics frame
            // and caused false PILLAR_STEP_UNSTABLE failures despite landing on
            // the correct block.
            const settled = await verifySettledElevation(body, targetBlock.y + 0.85, Math.min(900, Math.max(300, deadline - Date.now())))
            current = settled.state
            const stepGain = current.position.y - beforeJump.position.y
            const landedOnPlacedBlock = current.position.y >= targetBlock.y + 0.85
            if (!settled.ok || !landedOnPlacedBlock) {
              return failed(startedAt, 'PILLAR_STEP_UNSTABLE', `Placed a pillar block but gained only ${stepGain.toFixed(2)} vertical blocks after settling`, true, {
                start: centeredState.position,
                final: current.position,
                placed,
                completedSteps: placed.length,
                stepGain,
                targetBlock
              })
            }

            const confirmed = (await body.queryBlocks({ names: [scaffold], radius: 3, visibleOnly: false, limit: 64 }))
              .some((block) => block.position.x === targetBlock.x && block.position.y === targetBlock.y && block.position.z === targetBlock.z)
            if (!confirmed) {
              return failed(startedAt, 'PILLAR_BLOCK_NOT_CONFIRMED', 'Player rose but the expected scaffold block was not confirmed in the pillar column', true, {
                start: centeredState.position,
                final: current.position,
                placed,
                completedSteps: placed.length,
                targetBlock
              })
            }
          }
        } finally {
          await body.executePrimitive({ type: 'set_control', control: 'jump', state: false })
        }

        const after = await body.observe()
        const verticalGain = after.position.y - centeredState.position.y
        if (verticalGain < p.rise - 0.6 || placed.length < requestedSteps) {
          return failed(startedAt, verticalGain >= 0.8 ? 'PILLAR_PROGRESS' : 'PILLAR_FAILED', `Pillar finished with only ${verticalGain.toFixed(2)} vertical gain`, true, {
            strategy: 'pillar_up',
            start: centeredState.position,
            final: after.position,
            requestedRise: p.rise,
            verticalGain,
            placed,
            completedSteps: placed.length,
            requestedSteps,
            maxSafePillarRise
          })
        }
        return ok(startedAt, `Pillar climbed ${verticalGain.toFixed(1)} blocks using ${placed.length} verified scaffold placement(s)`, {
          strategy: 'pillar_up',
          start: centeredState.position,
          final: after.position,
          requestedRise: p.rise,
          verticalGain,
          placed,
          completedSteps: placed.length,
          requestedSteps,
          maxSafePillarRise
        })
      }
    }
  ]
}
