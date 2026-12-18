// SPDX-License-Identifier: MIT
// Modified copy of mineflayer 4.39.0 `lib/plugins/digging.js` (Copyright (c) 2015 Andrew Kelley, MIT License; full text in THIRD_PARTY_NOTICES.md).
// Changes for vanilla movement parity are marked with `mcai` comments and documented in vendor/yamalar/BENIOKU.md.
const { performance } = require('perf_hooks')
const { createDoneTask, createTask } = require('../promise_utils')
const BlockFaces = require('prismarine-world').iterators.BlockFace
const { Vec3 } = require('vec3')
const { getPlayerActionIds } = require('../playerActionIds')

module.exports = inject

function inject (bot) {
  const digStatus = getPlayerActionIds(bot)
  let swingInterval = null
  let lastDigFinishAt = 0
  let stopForNewDig = false // mcai P11: set while dig() aborts the previous block for a new one
  const DESTROY_DELAY_MS = Number(process.env.MCAI_DESTROY_DELAY_MS || 320)
  let waitTimeout = null

  let diggingTask = createDoneTask()

  bot.targetDigBlock = null
  bot.targetDigFace = null
  bot.lastDigTime = null

  // mcai (Gorev 10, 60 dk tur 2, 01:17:33Z: AirLiquidBreak block=air during escape_to_surface in a riverbed): the
  // block a caller handed in can be gone by the time a dig packet is written (falling sand/gravel, water flowing in,
  // a Block read before awaits; lookAt and the 320 ms destroy delay sit in between). Vanilla only ever starts on what
  // the crosshair hits (never air or fluid) and continueDestroyBlock stops silently once the block is air. So the
  // live world is read again right before START and FINISH, and a block that turned into fluid ends the dig like air
  // does. Grim AirLiquidBreak: START/FINISHED on air, water, lava, bubble column. Old: MCAI_DIG_STALE_LEGACY=1.
  const NO_HITBOX = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column'])
  const staleLegacy = () => process.env.MCAI_DIG_STALE_LEGACY === '1'
  const noHitbox = (b) => !!b && (b.type === 0 || NO_HITBOX.has(b.name))
  const goneNow = (pos) => !staleLegacy() && noHitbox(bot.blockAt(pos))
  // Same family (tur 2, 01:49:22.594Z PositionBreakA START/NORTH 0.5 s after an RCON tp during branch_mine): dig() was
  // already waiting (lookAt / destroy delay) when the teleport landed, so the forcedMove abort below found no
  // targetDigBlock yet, and START then went out for a block 200+ blocks away. Vanilla cannot target past reach.
  const DIG_REACH = 5.1
  const outOfReach = (pos) => {
    if (staleLegacy() || !bot.entity?.position) return false
    return pos.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0)) > DIG_REACH
  }

  async function dig (block, forceLook, digFace) {
    if (block === null || block === undefined) {
      throw new Error('dig was called with an undefined or null block')
    }

    if (!digFace || typeof digFace === 'function') {
      digFace = 'auto'
    }

    let waitTime = bot.digTime(block)
    if (waitTime === Infinity) {
      throw new Error(`dig time for ${block?.name ?? block} is Infinity`)
    }

    bot.targetDigFace = 1 // Default (top)

    if (forceLook !== 'ignore') {
      if (digFace?.x || digFace?.y || digFace?.z) {
        // Determine the block face the bot should mine
        if (digFace.x) {
          bot.targetDigFace = digFace.x > 0 ? BlockFaces.EAST : BlockFaces.WEST
        } else if (digFace.y) {
          bot.targetDigFace = digFace.y > 0 ? BlockFaces.TOP : BlockFaces.BOTTOM
        } else if (digFace.z) {
          bot.targetDigFace = digFace.z > 0 ? BlockFaces.SOUTH : BlockFaces.NORTH
        }
        await bot.lookAt(
          block.position.offset(0.5, 0.5, 0.5).offset(digFace.x * 0.5, digFace.y * 0.5, digFace.z * 0.5),
          forceLook
        )
      } else if (digFace === 'raycast') {
        // Check faces that could be seen from the current position. If the delta is smaller then 0.5 that means the
        // bot can most likely not see the face as the block is 1 block thick
        // this could be false for blocks that have a smaller bounding box than 1x1x1
        const dx = bot.entity.position.x - (block.position.x + 0.5)
        const dy = bot.entity.position.y + bot.entity.eyeHeight - (block.position.y + 0.5)
        const dz = bot.entity.position.z - (block.position.z + 0.5)
        // Check y first then x and z
        const visibleFaces = {
          y: Math.sign(Math.abs(dy) > 0.5 ? dy : 0),
          x: Math.sign(Math.abs(dx) > 0.5 ? dx : 0),
          z: Math.sign(Math.abs(dz) > 0.5 ? dz : 0)
        }
        const validFaces = []
        const closerBlocks = []
        for (const i in visibleFaces) {
          if (!visibleFaces[i]) continue // skip as this face is not visible
          // target position on the target block face. -> 0.5 + (current face) * 0.5
          const targetPos = block.position.offset(
            0.5 + (i === 'x' ? visibleFaces[i] * 0.5 : 0),
            0.5 + (i === 'y' ? visibleFaces[i] * 0.5 : 0),
            0.5 + (i === 'z' ? visibleFaces[i] * 0.5 : 0)
          )
          const startPos = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
          const rayBlock = bot.world.raycast(startPos, targetPos.clone().subtract(startPos).normalize(), 5)
          if (rayBlock) {
            if (startPos.distanceTo(rayBlock.intersect) < startPos.distanceTo(targetPos)) {
              // Block is closer then the raycasted block
              closerBlocks.push(rayBlock)
              // continue since if distance is ever less, then we did not intersect the block we wanted,
              // meaning that the position of the intersected block is not what we want.
              continue
            }
            const rayPos = rayBlock.position
            if (
              rayPos.x === block.position.x &&
              rayPos.y === block.position.y &&
              rayPos.z === block.position.z
            ) {
              validFaces.push({
                face: rayBlock.face,
                targetPos: rayBlock.intersect
              })
            }
          }
        }

        if (validFaces.length > 0) {
          // Chose closest valid face
          let closest
          let distSqrt = 999
          for (const i in validFaces) {
            const tPos = validFaces[i].targetPos
            const cDist = new Vec3(tPos.x, tPos.y, tPos.z).distanceSquared(
              bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
            )
            if (distSqrt > cDist) {
              closest = validFaces[i]
              distSqrt = cDist
            }
          }
          await bot.lookAt(closest.targetPos, forceLook)
          bot.targetDigFace = closest.face
        } else if (closerBlocks.length === 0 && block.shapes.length === 0) {
          // no other blocks were detected and the block has no shapes.
          // The block in question is replaceable (like tall grass) so we can just dig it
          // TODO: do AABB + ray intercept check to this position for digFace.
          await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), forceLook)
        } else {
          // Block is obstructed return error?
          throw new Error('Block not in view')
        }
      } else {
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), forceLook)
        // mcai: report the face the crosshair actually hits (Grim PositionBreakA flags an impossible
        // face, e.g. TOP for a log above the eyes); fall back to the face pointing at the eye.
        try {
          const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
          const center = block.position.offset(0.5, 0.5, 0.5)
          const hit = bot.world.raycast(eye, center.minus(eye).normalize(), 6)
          if (hit && hit.position.equals(block.position) && hit.face !== undefined) bot.targetDigFace = hit.face
          else {
            const d = eye.minus(center)
            const ax = Math.abs(d.x); const ay = Math.abs(d.y); const az = Math.abs(d.z)
            if (ay >= ax && ay >= az) bot.targetDigFace = d.y > 0 ? BlockFaces.TOP : BlockFaces.BOTTOM
            else if (ax >= az) bot.targetDigFace = d.x > 0 ? BlockFaces.EAST : BlockFaces.WEST
            else bot.targetDigFace = d.z > 0 ? BlockFaces.SOUTH : BlockFaces.NORTH
          }
        } catch (_) { /* keep default */ }
      }
    }

    // mcai (Grim FastBreak "delay"): after a block breaks, the vanilla client waits destroyDelay = 5 ticks
    // (250 ms) before it starts on the next one. Starting 50-60 ms later made Grim cancel the break
    // (the block came back) and flag FastBreak. 320 ms leaves room for the tick-aligned packet queue.
    const sinceLastBreak = Date.now() - lastDigFinishAt
    if (sinceLastBreak < DESTROY_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, DESTROY_DELAY_MS - sinceLastBreak))
    // mcai (Grim FastBreak "diff=6850ms"): the break time is computed again at the moment digging starts. The
    // value from the start of dig() predates the look and the destroy delay: a tool that broke on the previous
    // block (its slot update arrives meanwhile) still counted, so stone "by hand" finished in 0.6 s.
    const waitTimeNow = bot.digTime(block)
    if (waitTimeNow === Infinity) throw new Error(`dig time for ${block?.name ?? block} is Infinity`)
    waitTime = waitTimeNow
    // mcai (Gorev 5 P8, Grim AirLiquidBreak): a block that breaks within its first tick (hardness 0: grass, flowers;
    // creative) is broken by the server on START_DESTROY_BLOCK, and the vanilla client sends nothing else
    // (MultiPlayerGameMode.startDestroyBlock instabreak). The extra FINISHED 50 ms later named a block that is
    // already air on the server. Old: MCAI_DIG_INSTANT_FINISH=1.
    const instantBreak = waitTime === 0 && process.env.MCAI_DIG_INSTANT_FINISH !== '1'

    if (outOfReach(block.position)) {
      throw new Error(`dig target ${block.position} is out of reach now (moved or teleported before digging started)`)
    }
    if (goneNow(block.position)) {
      // nothing left to dig (see NO_HITBOX above): no START, the goal (block gone) is already met
      bot.lastDigTime = performance.now()
      bot.emit('diggingCompleted', bot.blockAt(block.position))
      return
    }

    // In vanilla the client will cancel digging the current block once the other block is at the crosshair.
    // Todo: don't wait until lookAt is at middle of the block, but at the edge of it.
    if (bot.targetDigBlock) {
      stopForNewDig = true
      try { bot.stopDigging() } finally { stopForNewDig = false }
    }

    diggingTask = createTask()
    bot._client.write('block_dig', {
      status: digStatus.start,
      location: block.position,
      face: bot.targetDigFace, // default face is 1 (top)
      sequence: bot._nextSequence()
    })
    // mcai: + one tick, the vanilla client sends the finish on the tick after progress reaches 1
    waitTimeout = setTimeout(finishDigging, waitTime + Number(process.env.MCAI_DIG_MARGIN_MS || 50))
    bot.targetDigBlock = block
    bot.swingArm()

    swingInterval = setInterval(() => {
      bot.swingArm()
    }, 350)

    function finishDigging () {
      clearInterval(swingInterval)
      clearTimeout(waitTimeout)
      swingInterval = null
      waitTimeout = null
      // mcai (Gorev 20 A28(4)): the bot drifted beyond dig reach during the dig without a teleport (water current,
      // knockback): vanilla continueAttack loses the block from the crosshair and sends ABORT (face DOWN), never
      // FINISHED for a block out of reach (Grim PositionBreakA / Reach). Old: MCAI_DIG_FINISH_REACH_LEGACY=1.
      if (bot.targetDigBlock && !instantBreak && process.env.MCAI_DIG_FINISH_REACH_LEGACY !== '1' && outOfReach(bot.targetDigBlock.position)) {
        bot.stopDigging()
        return
      }
      if (bot.targetDigBlock) {
        lastDigFinishAt = Date.now()
        if (!instantBreak && !goneNow(bot.targetDigBlock.position)) bot._client.write('block_dig', {
          status: digStatus.finish,
          location: bot.targetDigBlock.position,
          face: bot.targetDigFace, // always the same as the start face
          sequence: bot._nextSequence()
        })
      }
      bot.targetDigBlock = null
      bot.targetDigFace = null
      bot.lastDigTime = performance.now()
      bot._updateBlockState(block.position, 0)
    }

    const eventName = `blockUpdate:${block.position}`
    bot.on(eventName, onBlockUpdate)

    const currentBlock = block
    bot.stopDigging = () => {
      if (!bot.targetDigBlock) return

      // Replicate the odd vanilla cancellation face value.
      // When the cancellation is because of a new dig request on another block it's the same as the new dig start face. In all other cases it's 0.
      // mcai (Gorev 5 P11, Grim PositionBreakB "Cancelled block breaking with an invalid block face"): upstream sent the
      // dig face on every stop (the new-dig test below compares the block with itself, so it is always false). Vanilla
      // MultiPlayerGameMode: a new target aborts with the NEW start face (already in targetDigFace here), a plain stop
      // (stopDestroyBlock: cancel, timeout) with Direction.DOWN = 0. Grim flags every dig packet after a non-0 abort
      // until a START with that same face. Old: MCAI_DIG_ABORT_FACE_LEGACY=1.
      const stoppedBecauseOfNewDigRequest = !currentBlock.position.equals(bot.targetDigBlock.position)
      const cancellationDiggingFace = process.env.MCAI_DIG_ABORT_FACE_LEGACY === '1'
        ? (!stoppedBecauseOfNewDigRequest ? bot.targetDigFace : 0)
        : (stopForNewDig ? bot.targetDigFace : 0)

      bot.removeListener(eventName, onBlockUpdate)
      clearInterval(swingInterval)
      clearTimeout(waitTimeout)
      swingInterval = null
      waitTimeout = null
      bot._client.write('block_dig', {
        status: digStatus.abort,
        location: bot.targetDigBlock.position,
        face: cancellationDiggingFace,
        sequence: 0
      })
      const block = bot.targetDigBlock
      bot.targetDigBlock = null
      bot.targetDigFace = null
      bot.lastDigTime = performance.now()
      bot.emit('diggingAborted', block)
      bot.stopDigging = noop
      diggingTask.cancel(new Error('Digging aborted'))
    }

    function onBlockUpdate (oldBlock, newBlock) {
      // vanilla server never actually interrupt digging, but some server send block update when you start digging
      // so ignore block update if not air
      // All block update listeners receive (null, null) when the world is unloaded. So newBlock can be null.
      if (newBlock?.type !== 0 && (staleLegacy() || !noHitbox(newBlock))) return
      bot.removeListener(eventName, onBlockUpdate)
      clearInterval(swingInterval)
      clearTimeout(waitTimeout)
      swingInterval = null
      waitTimeout = null
      bot.targetDigBlock = null
      bot.targetDigFace = null
      bot.lastDigTime = performance.now()
      bot.emit('diggingCompleted', newBlock)
      diggingTask.finish()
    }

    await diggingTask.promise
  }

  // mcai (Gorev 10, 60 dk tur: RCON tp during branch_mine -> AirLiquidBreak + PositionBreakA in the same ms):
  // a forced teleport moved the bot far from the block it was digging, and the timer still sent FINISHED for a
  // block out of reach (unloaded/air to Grim). Vanilla: after the teleport the crosshair no longer hits that
  // block, Minecraft.continueAttack -> MultiPlayerGameMode.stopDestroyBlock sends ABORT (face DOWN) and the
  // dig ends. Same here once the block is beyond dig reach (5.1, canDigBlock). Old: MCAI_DIG_TP_ABORT_LEGACY=1.
  bot.on('forcedMove', () => {
    if (process.env.MCAI_DIG_TP_ABORT_LEGACY === '1' || !bot.targetDigBlock || !bot.entity?.position) return
    try {
      const far = bot.targetDigBlock.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.65, 0)) > 5.1
      if (far) bot.stopDigging()
    } catch (_) {}
  })

  bot.on('death', () => {
    try {
      bot.removeAllListeners('diggingAborted')
      bot.removeAllListeners('diggingCompleted')
      bot.stopDigging()
    } catch (_) {}
  })

  function canDigBlock (block) {
    return (
      block &&
      block.diggable &&
      block.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.65, 0)) <= 5.1
    )
  }

  function digTime (block) {
    let type = null
    let enchantments = []

    // Retrieve currently held item ID and active enchantments from heldItem
    const currentlyHeldItem = bot.heldItem
    if (currentlyHeldItem) {
      type = currentlyHeldItem.type
      enchantments = currentlyHeldItem.enchants
    }

    // Append helmet enchantments (because Aqua Affinity actually affects dig speed)
    const headEquipmentSlot = bot.getEquipmentDestSlot('head')
    const headEquippedItem = bot.inventory.slots[headEquipmentSlot]
    if (headEquippedItem) {
      const helmetEnchantments = headEquippedItem.enchants
      enchantments = enchantments.concat(helmetEnchantments)
    }

    const creative = bot.game.gameMode === 'creative'
    return block.digTime(
      type,
      creative,
      ['water', 'flowing_water'].includes(bot._getBlockAtEyeLevel()?.name),
      !bot.entity.onGround,
      enchantments,
      bot.entity.effects
    )
  }

  bot._getBlockAtEyeLevel = () => bot.entity.position && bot.blockAt(bot.entity.position.offset(0, bot.entity.eyeHeight, 0))
  bot.dig = dig
  bot.stopDigging = noop
  bot.canDigBlock = canDigBlock
  bot.digTime = digTime
}

function noop (err) {
  if (err) throw err
}
