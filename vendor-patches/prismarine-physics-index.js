// SPDX-License-Identifier: MIT
// Modified copy of prismarine-physics 1.11.1 `index.js` (Copyright (c) 2020 PrismarineJS, MIT License; full text in THIRD_PARTY_NOTICES.md).
// Changes for vanilla movement parity are marked with `mcai` comments and documented in vendor/yamalar/BENIOKU.md.
const Vec3 = require('vec3').Vec3
const AABB = require('./lib/aabb')
const math = require('./lib/math')
const features = require('./lib/features')
const attribute = require('./lib/attribute')

// mcai (Gorev 10 ZEMIN, G5 D5 "terracotta basamak" 0,0979 sabit Simulation): vanilla VoxelShape.collide / Grim
// SimpleCollisionBox.collideX/Y/Z (COLLISION_EPSILON 1e-7) treat a face within 1e-7 as touching and need more
// than 1e-7 overlap on the other two axes. lib/aabb.js compares exactly: a player logged in at z=512.3 has
// minZ = 512.3 - 0.3 = 511.99999999999994, so the block face at 512 counted as "already overlapping" and the
// bot walked 0.098 a tick into the block; Grim set it back every tick (VL 150 kick at the same spot on every
// login). Applied to the AABB class of this package only (all collision, step-up and edge code paths).
// Old exact comparison: MCAI_COLLIDE_EPS_LEGACY=1.
// Clean-room implementation (Gorev 12, notlar/acik-kaynak/temiz-oda/computeOffset-spec.md): written from the
// vanilla behaviour spec only. Tested by temiz-oda/aabb-offset.test.mjs and the physics golden tests.

// Axis-aligned collision with a tolerance `eps`:
//  - the two boxes block each other only if they overlap by MORE than eps on both other axes;
//  - on the movement axis a face within eps counts as touching (gap >= -eps in front,
//    gap <= eps behind), and the movement is clipped to that gap (which may be a tiny
//    negative/positive number, like vanilla).
// `this` = obstacle (block) box, `other` = moving (player) box, argument = requested movement.

// Clip a positive or negative movement `d` against the gap on the movement axis.
// `gapPos` = obstacle.min - mover.max, `gapNeg` = obstacle.max - mover.min.
function clipAxis (d, gapPos, gapNeg, eps) {
  if (d > 0) {
    if (gapPos >= -eps && gapPos < d) return gapPos
  } else if (d < 0) {
    if (gapNeg <= eps && gapNeg > d) return gapNeg
  }
  return d
}

/**
 * Installs epsilon-tolerant computeOffsetX/Y/Z on AABB.prototype (same signature as upstream:
 * `blockBox.computeOffsetX(playerBox, offsetX) -> clipped offsetX`).
 * Does not read any flag: the caller decides whether to install, e.g.
 *   if (process.env.MCAI_COLLIDE_EPS_LEGACY !== '1') installEpsilonCollision(AABB)
 * Returns true if installed, false if AABB.prototype already carries `__mcaiEps`.
 */
function installEpsilonCollision (AABB, eps = 1e-7) {
  if (typeof AABB !== 'function' || !AABB.prototype) throw new TypeError('AABB class expected')
  if (typeof eps !== 'number' || !Number.isFinite(eps) || eps < 0) throw new TypeError('eps must be a finite number >= 0')
  const proto = AABB.prototype
  if (Object.prototype.hasOwnProperty.call(proto, '__mcaiEps') && proto.__mcaiEps !== undefined) return false

  proto.computeOffsetX = function computeOffsetX (other, offsetX) {
    if (other.maxY - this.minY > eps && this.maxY - other.minY > eps &&
        other.maxZ - this.minZ > eps && this.maxZ - other.minZ > eps) {
      return clipAxis(offsetX, this.minX - other.maxX, this.maxX - other.minX, eps)
    }
    return offsetX
  }

  proto.computeOffsetY = function computeOffsetY (other, offsetY) {
    if (other.maxX - this.minX > eps && this.maxX - other.minX > eps &&
        other.maxZ - this.minZ > eps && this.maxZ - other.minZ > eps) {
      return clipAxis(offsetY, this.minY - other.maxY, this.maxY - other.minY, eps)
    }
    return offsetY
  }

  proto.computeOffsetZ = function computeOffsetZ (other, offsetZ) {
    if (other.maxX - this.minX > eps && this.maxX - other.minX > eps &&
        other.maxY - this.minY > eps && this.maxY - other.minY > eps) {
      return clipAxis(offsetZ, this.minZ - other.maxZ, this.maxZ - other.minZ, eps)
    }
    return offsetZ
  }

  proto.__mcaiEps = eps
  return true
}

if (process.env.MCAI_COLLIDE_EPS_LEGACY !== '1') installEpsilonCollision(AABB)

// mcai (Gorev 5 P11): the 26.x fork listed only 26.1 for several features (fluidHeightFromFeet,
// shallowLavaMovement, sprintSurvivesMinorCollision; climbUsingJump up to 26.2), so on 26.3 water used
// the 1.8 rule (box shrunk by 0.4): a player falling into 1-deep water kept air physics for 1-2 ticks,
// Grim set it back (Simulation + GroundSpoof "claimed true"). A feature still present in 26.1 is
// vanilla behaviour in every later 26.x release unless its list says otherwise. Old: MCAI_FEATURES_26_EXACT=1.
function makeSupportFeature (mcData) {
  const major = mcData.version.majorVersion
  const later26 = process.env.MCAI_FEATURES_26_EXACT !== '1' && /^26\.(\d+)$/.test(major) && Number(major.split('.')[1]) > 1
  return feature => features.some(({ name, versions }) => name === feature && (versions.includes(major) || (later26 && versions.includes('26.1'))))
}

function Physics (mcData, world) {
  const supportFeature = makeSupportFeature(mcData)
  const horizontalNegligible = (() => { try { return mcData.version['>=']('1.21.5') } catch (_) { return false } })()
  const blocksByName = mcData.blocksByName

  // Block Slipperiness
  // https://www.mcpk.wiki/w/index.php?title=Slipperiness
  const blockSlipperiness = {}
  const slimeBlockId = blocksByName.slime_block ? blocksByName.slime_block.id : blocksByName.slime.id
  blockSlipperiness[slimeBlockId] = 0.8
  blockSlipperiness[blocksByName.ice.id] = 0.98
  blockSlipperiness[blocksByName.packed_ice.id] = 0.98
  if (blocksByName.frosted_ice) { // 1.9+
    blockSlipperiness[blocksByName.frosted_ice.id] = 0.98
  }
  if (blocksByName.blue_ice) { // 1.13+
    blockSlipperiness[blocksByName.blue_ice.id] = 0.989
  }

  // Block ids
  const soulsandId = blocksByName.soul_sand.id
  const honeyblockId = blocksByName.honey_block ? blocksByName.honey_block.id : -1 // 1.15+
  const webId = blocksByName.cobweb ? blocksByName.cobweb.id : blocksByName.web.id
  const waterIds = [blocksByName.water.id, blocksByName.flowing_water ? blocksByName.flowing_water.id : -1]
  const lavaIds = [blocksByName.lava.id, blocksByName.flowing_lava ? blocksByName.flowing_lava.id : -1]
  const ladderId = blocksByName.ladder.id
  const vineId = blocksByName.vine.id
  const scaffoldingId = blocksByName.scaffolding ? blocksByName.scaffolding.id : -1 // 1.14+

  // NOTE: Copper trapdoors is coming in 1.21.
  const trapdoorIds = new Set()
  if (blocksByName.iron_trapdoor) { trapdoorIds.add(blocksByName.iron_trapdoor.id) } // 1.8+
  if (blocksByName.acacia_trapdoor) { trapdoorIds.add(blocksByName.acacia_trapdoor.id) } // 1.13+
  if (blocksByName.birch_trapdoor) { trapdoorIds.add(blocksByName.birch_trapdoor.id) } // 1.13+
  if (blocksByName.jungle_trapdoor) { trapdoorIds.add(blocksByName.jungle_trapdoor.id) } // 1.13+
  if (blocksByName.oak_trapdoor) { trapdoorIds.add(blocksByName.oak_trapdoor.id) } // 1.13+
  if (blocksByName.dark_oak_trapdoor) { trapdoorIds.add(blocksByName.dark_oak_trapdoor.id) } // 1.13+
  if (blocksByName.spruce_trapdoor) { trapdoorIds.add(blocksByName.spruce_trapdoor.id) } // 1.13+
  if (blocksByName.crimson_trapdoor) { trapdoorIds.add(blocksByName.crimson_trapdoor.id) } // 1.16+
  if (blocksByName.warped_trapdoor) { trapdoorIds.add(blocksByName.warped_trapdoor.id) } // 1.16+
  if (blocksByName.mangrove_trapdoor) { trapdoorIds.add(blocksByName.mangrove_trapdoor.id) } // 1.19+
  if (blocksByName.cherry_trapdoor) { trapdoorIds.add(blocksByName.cherry_trapdoor.id) } // 1.20+

  const waterLike = new Set()
  if (blocksByName.seagrass) waterLike.add(blocksByName.seagrass.id) // 1.13+
  if (blocksByName.tall_seagrass) waterLike.add(blocksByName.tall_seagrass.id) // 1.13+
  if (blocksByName.kelp) waterLike.add(blocksByName.kelp.id) // 1.13+
  if (blocksByName.kelp_plant) waterLike.add(blocksByName.kelp_plant.id) // 1.13+
  const bubblecolumnId = blocksByName.bubble_column ? blocksByName.bubble_column.id : -1 // 1.13+
  if (blocksByName.bubble_column) waterLike.add(bubblecolumnId)

  const physics = {
    gravity: 0.08, // blocks/tick^2 https://minecraft.gamepedia.com/Entity#Motion_of_entities
    airdrag: Math.fround(1 - 0.02), // actually (1 - drag)
    yawSpeed: 3.0,
    pitchSpeed: 3.0,
    playerSpeed: 0.1,
    sprintSpeed: 0.3,
    minorCollisionAngle: Math.fround(0.13962634), // LocalPlayer.MINOR_COLLISION_ANGLE_THRESHOLD_RADIAN (8 degrees)
    sneakSpeed: 0.3,
    stepHeight: 0.6, // how much height can the bot step on without jump
    negligeableVelocity: 0.003, // actually 0.005 for 1.8, but seems fine
    soulsandSpeed: 0.4,
    honeyblockSpeed: 0.4,
    honeyblockJumpSpeed: 0.4,
    ladderMaxSpeed: 0.15,
    ladderClimbSpeed: 0.2,
    playerHalfWidth: 0.3,
    playerHeight: 1.8,
    waterInertia: 0.8,
    lavaInertia: 0.5,
    liquidAcceleration: 0.02,
    airborneInertia: 0.91,
    airborneAcceleration: 0.02,
    defaultSlipperiness: 0.6,
    outOfLiquidImpulse: 0.3,
    fluidJumpThreshold: 0.4, // LivingEntity.getFluidJumpThreshold for a standing player
    autojumpCooldown: 10, // ticks (0.5s)
    bubbleColumnSurfaceDrag: {
      down: 0.03,
      maxDown: -0.9,
      up: 0.1,
      maxUp: 1.8
    },
    bubbleColumnDrag: {
      down: 0.03,
      maxDown: -0.3,
      up: 0.06,
      maxUp: 0.7
    },
    slowFalling: 0.125,
    movementSpeedAttribute: mcData.attributesByName.movementSpeed.resource,
    sprintingUUID: '662a6b8d-da3e-4c1c-8813-96ea6097278d' // SPEED_MODIFIER_SPRINTING_UUID is from LivingEntity.java
  }

  if (supportFeature('independentLiquidGravity')) {
    physics.waterGravity = 0.02
    physics.lavaGravity = 0.02
  } else if (supportFeature('proportionalLiquidGravity')) {
    physics.waterGravity = physics.gravity / 16
    physics.lavaGravity = physics.gravity / 4
  } else {
    throw new Error('No liquid gravity settings, have you made sure the liquid gravity features are up to date?')
  }

  function getPlayerBB (pos) {
    const w = physics.playerHalfWidth
    return new AABB(-w, 0, -w, w, physics.playerHeight, w).offset(pos.x, pos.y, pos.z)
  }

  function setPositionToBB (bb, pos) {
    pos.x = bb.minX + physics.playerHalfWidth
    pos.y = bb.minY
    pos.z = bb.minZ + physics.playerHalfWidth
  }

  const AXIS_ORDER = process.env.MCAI_AXIS_XZ !== '1'
  // mcai (Gorev 10 ZEMIN): sneak slow-down one tick behind the shift key (see the input code). Old: MCAI_SNEAK_DELAY_LEGACY=1.
  const SNEAK_DELAY = process.env.MCAI_SNEAK_DELAY_LEGACY !== '1'
  const STEP_121 = process.env.MCAI_STEP_OLD !== '1' && (() => { try { return mcData.version['>=']('1.20.5') } catch (_) { return false } })()
  // mcai: max horizontal offset of blocks whose collision box is shifted per position (vanilla getOffset).
  const XZ_OFFSET_BLOCKS = { pointed_dripstone: 0.125, bamboo: 0.25 }
  function vanillaXZOffset (x, z, maxOff) {
    // Mth.getSeed(x, 0, z): int multiply for x, long arithmetic afterwards.
    let l = BigInt.asIntN(64, BigInt(Math.imul(x, 3129871)) ^ (BigInt(z) * 116129781n))
    l = BigInt.asIntN(64, l * l * 42317861n + l * 11n)
    const seed = l >> 16n
    const clamp = (v) => Math.max(-maxOff, Math.min(maxOff, v))
    const fx = Math.fround(Number(seed & 15n) / 15) - 0.5
    const fz = Math.fround(Number((seed >> 8n) & 15n) / 15) - 0.5
    return [clamp(fx * 0.5), clamp(fz * 0.5)]
  }

  function getSurroundingBBs (world, queryBB) {
    const surroundingBBs = []
    const cursor = new Vec3(0, 0, 0)
    for (cursor.y = Math.floor(queryBB.minY) - 1; cursor.y <= Math.floor(queryBB.maxY); cursor.y++) {
      for (cursor.z = Math.floor(queryBB.minZ); cursor.z <= Math.floor(queryBB.maxZ); cursor.z++) {
        for (cursor.x = Math.floor(queryBB.minX); cursor.x <= Math.floor(queryBB.maxX); cursor.x++) {
          const block = world.getBlock(cursor)
          if (block) {
            const blockPos = block.position
            // mcai: XZ-offset blocks (vanilla OffsetType.XZ with collision). minecraft-data bakes the offset of
            // position 0,0,0 (-maxOffset on both axes) into their shapes; vanilla/Grim shift the box per position.
            const maxOff = process.env.MCAI_NO_XZ_OFFSET ? undefined : XZ_OFFSET_BLOCKS[block.name]
            let ox = 0
            let oz = 0
            if (maxOff !== undefined) {
              const off = vanillaXZOffset(blockPos.x, blockPos.z, maxOff)
              ox = maxOff + off[0]
              oz = maxOff + off[1]
            }
            for (const shape of block.shapes) {
              const blockBB = new AABB(shape[0], shape[1], shape[2], shape[3], shape[4], shape[5])
              blockBB.offset(blockPos.x + ox, blockPos.y, blockPos.z + oz)
              surroundingBBs.push(blockBB)
            }
          }
        }
      }
    }
    return surroundingBBs
  }

  physics.adjustPositionHeight = (pos) => {
    const playerBB = getPlayerBB(pos)
    const queryBB = playerBB.clone().extend(0, -1, 0)
    const surroundingBBs = getSurroundingBBs(world, queryBB)

    let dy = -1
    for (const blockBB of surroundingBBs) {
      dy = blockBB.computeOffsetY(playerBB, dy)
    }
    pos.y += dy
  }

  function moveEntity (entity, world, dx, dy, dz) {
    const vel = entity.vel
    const pos = entity.pos

    if (entity.isInWeb) {
      dx *= 0.25
      dy *= 0.05
      dz *= 0.25
      vel.x = 0
      vel.y = 0
      vel.z = 0
      entity.isInWeb = false
    }

    let oldVelX = dx
    const oldVelY = dy
    let oldVelZ = dz

    if (entity.control.sneak && entity.onGround) {
      const step = 0.05

      // In the 3 loops bellow, y offset should be -1, but that doesnt reproduce vanilla behavior.
      for (; dx !== 0 && getSurroundingBBs(world, getPlayerBB(pos).offset(dx, 0, 0)).length === 0; oldVelX = dx) {
        if (dx < step && dx >= -step) dx = 0
        else if (dx > 0) dx -= step
        else dx += step
      }

      for (; dz !== 0 && getSurroundingBBs(world, getPlayerBB(pos).offset(0, 0, dz)).length === 0; oldVelZ = dz) {
        if (dz < step && dz >= -step) dz = 0
        else if (dz > 0) dz -= step
        else dz += step
      }

      while (dx !== 0 && dz !== 0 && getSurroundingBBs(world, getPlayerBB(pos).offset(dx, 0, dz)).length === 0) {
        if (dx < step && dx >= -step) dx = 0
        else if (dx > 0) dx -= step
        else dx += step

        if (dz < step && dz >= -step) dz = 0
        else if (dz > 0) dz -= step
        else dz += step

        oldVelX = dx
        oldVelZ = dz
      }
    }

    let playerBB = getPlayerBB(pos)
    const queryBB = playerBB.clone().extend(dx, dy, dz)
    const surroundingBBs = getSurroundingBBs(world, queryBB)
    const oldBB = playerBB.clone()

    for (const blockBB of surroundingBBs) {
      dy = blockBB.computeOffsetY(playerBB, dy)
    }
    playerBB.offset(0, dy, 0)

    // mcai: vanilla Entity.collideWithShapes resolves Y, then the larger horizontal axis first (Z first when
    // |x| < |z|). Always X-then-Z ends differently at corners and small boxes (dripstone, fences) -> Grim Simulation.
    const zFirst = AXIS_ORDER && Math.abs(dx) < Math.abs(dz)
    if (zFirst) {
      for (const blockBB of surroundingBBs) {
        dz = blockBB.computeOffsetZ(playerBB, dz)
      }
      playerBB.offset(0, 0, dz)
    }

    for (const blockBB of surroundingBBs) {
      dx = blockBB.computeOffsetX(playerBB, dx)
    }
    playerBB.offset(dx, 0, 0)

    if (!zFirst) {
      for (const blockBB of surroundingBBs) {
        dz = blockBB.computeOffsetZ(playerBB, dz)
      }
      playerBB.offset(0, 0, dz)
    }

    if (STEP_121) {
      // mcai: vanilla 1.21 Entity.collide step-up. Candidate step heights are the tops/bottoms of nearby collision
      // boxes that lie within maxUpStep (0.6) above the feet; the move is retried at each height (lowest first)
      // and the first one that gets further horizontally wins, ending AT that height. The legacy algorithm
      // below always lifted by the full stepHeight and combined it with a jump: a 0.6875 dripstone tip was
      // climbed by jump+step in one tick (Grim: predicted y 0.42, sent 0.75 -> Simulation setback loop).
      const collidedX = dx !== oldVelX
      const collidedZ = dz !== oldVelZ
      const landing = dy !== oldVelY && oldVelY < 0
      if (physics.stepHeight > 0 && (landing || entity.onGround) && (collidedX || collidedZ)) {
        const base = landing ? oldBB.clone().offset(0, dy, 0) : oldBB.clone()
        const reach = base.clone().extend(oldVelX, physics.stepHeight, oldVelZ)
        if (!landing) reach.extend(0, -1.0e-5, 0)
        const colliders = getSurroundingBBs(world, reach)
        const skip = Math.fround(dy)
        const heights = new Set()
        for (const bb of colliders) {
          for (const y of [bb.minY, bb.maxY]) {
            const h = Math.fround(y - base.minY)
            if (h >= 0 && h !== skip && h <= physics.stepHeight) heights.add(h)
          }
        }
        const collidedHorizontal = dx * dx + dz * dz
        for (const h of [...heights].sort((p, q) => p - q)) {
          const box = base.clone()
          let sy = h
          let sx = oldVelX
          let sz = oldVelZ
          if (sy !== 0) {
            for (const bb of colliders) sy = bb.computeOffsetY(box, sy)
            box.offset(0, sy, 0)
          }
          const zFirstStep = Math.abs(sx) < Math.abs(sz)
          if (zFirstStep && sz !== 0) {
            for (const bb of colliders) sz = bb.computeOffsetZ(box, sz)
            box.offset(0, 0, sz)
          }
          if (sx !== 0) {
            for (const bb of colliders) sx = bb.computeOffsetX(box, sx)
            box.offset(sx, 0, 0)
          }
          if (!zFirstStep && sz !== 0) {
            for (const bb of colliders) sz = bb.computeOffsetZ(box, sz)
            box.offset(0, 0, sz)
          }
          if (sx * sx + sz * sz > collidedHorizontal) {
            const lift = oldBB.minY - base.minY
            dx = sx
            dy = sy - lift
            dz = sz
            playerBB = oldBB.clone().offset(dx, dy, dz)
            break
          }
        }
      }
    } else
if (physics.stepHeight > 0 &&
      (entity.onGround || (dy !== oldVelY && oldVelY < 0)) &&
      (dx !== oldVelX || dz !== oldVelZ)) {
      const oldVelXCol = dx
      const oldVelYCol = dy
      const oldVelZCol = dz
      const oldBBCol = playerBB.clone()

      dy = physics.stepHeight
      const queryBB = oldBB.clone().extend(oldVelX, dy, oldVelZ)
      const surroundingBBs = getSurroundingBBs(world, queryBB)

      const BB1 = oldBB.clone()
      const BB2 = oldBB.clone()
      const BB_XZ = BB1.clone().extend(oldVelX, 0, oldVelZ)

      let dy1 = dy
      let dy2 = dy
      for (const blockBB of surroundingBBs) {
        dy1 = blockBB.computeOffsetY(BB_XZ, dy1)
        dy2 = blockBB.computeOffsetY(BB2, dy2)
      }
      BB1.offset(0, dy1, 0)
      BB2.offset(0, dy2, 0)

      let dx1 = oldVelX
      let dx2 = oldVelX
      let dz1 = oldVelZ
      let dz2 = oldVelZ
      const stepZFirst = AXIS_ORDER && Math.abs(oldVelX) < Math.abs(oldVelZ)
      const stepZ = () => {
        for (const blockBB of surroundingBBs) {
          dz1 = blockBB.computeOffsetZ(BB1, dz1)
          dz2 = blockBB.computeOffsetZ(BB2, dz2)
        }
        BB1.offset(0, 0, dz1)
        BB2.offset(0, 0, dz2)
      }
      if (stepZFirst) stepZ()
      for (const blockBB of surroundingBBs) {
        dx1 = blockBB.computeOffsetX(BB1, dx1)
        dx2 = blockBB.computeOffsetX(BB2, dx2)
      }
      BB1.offset(dx1, 0, 0)
      BB2.offset(dx2, 0, 0)
      if (!stepZFirst) stepZ()

      const norm1 = dx1 * dx1 + dz1 * dz1
      const norm2 = dx2 * dx2 + dz2 * dz2

      if (norm1 > norm2) {
        dx = dx1
        dy = -dy1
        dz = dz1
        playerBB = BB1
      } else {
        dx = dx2
        dy = -dy2
        dz = dz2
        playerBB = BB2
      }

      for (const blockBB of surroundingBBs) {
        dy = blockBB.computeOffsetY(playerBB, dy)
      }
      playerBB.offset(0, dy, 0)

      if (oldVelXCol * oldVelXCol + oldVelZCol * oldVelZCol >= dx * dx + dz * dz) {
        dx = oldVelXCol
        dy = oldVelYCol
        dz = oldVelZCol
        playerBB = oldBBCol
      }
    }

    // Update flags
    setPositionToBB(playerBB, pos)
    entity.isCollidedHorizontally = dx !== oldVelX || dz !== oldVelZ
    entity.minorHorizontalCollision = entity.isCollidedHorizontally && isHorizontalCollisionMinor(entity, dx, dz)
    entity.isCollidedVertically = dy !== oldVelY
    entity.onGround = entity.isCollidedVertically && oldVelY < 0

    // mcai (P12): 26.1-26.3 Entity.move (checkFallDamage) re-runs the fluid update when not in water, and that
    // pushes the lava current a second time on the moved box, before the collided axes are zeroed (Grim
    // MovementTicker -> PlayerBaseTick.updateFluidInteraction). Old behaviour: MCAI_LAVA_PUSH=0.
    // mcai (Gorev 9): one update for both fluids (Grim PlayerBaseTick.updateFluidInteraction), so entering water
    // during the move refreshes isInWater and pushes the water current too. Old: MCAI_WATER_PUSH_LEGACY=1.
    const wasInWaterBeforeMove = entity.isInWater
    if (postMoveWaterUpdate && !wasInWaterBeforeMove) updateWater(world, getPlayerBB(pos).contract(0.001, 0.001, 0.001), entity)
    if (postMoveLavaUpdate && !wasInWaterBeforeMove) {
      const movedBB = getPlayerBB(pos).contract(0.001, 0.001, 0.001)
      const lava = scanFluid(world, movedBB, (block) => block && lavaIds.includes(block.type))
      entity.isInLava = lava.blocks.length > 0
      entity.lavaHeight = lava.height
      if (entity.isInLava && !entity.flying) applyLavaPush(world, movedBB, entity)
    }

    const blockAtFeet = world.getBlock(pos.offset(0, -0.2, 0))

    if (dx !== oldVelX) vel.x = 0
    if (dz !== oldVelZ) vel.z = 0
    if (dy !== oldVelY) {
      if (blockAtFeet && blockAtFeet.type === slimeBlockId && !entity.control.sneak) {
        vel.y = -vel.y
      } else {
        vel.y = 0
      }
    }

    // Finally, apply block collisions (web, soulsand...)
    playerBB.contract(0.001, 0.001, 0.001)
    const cursor = new Vec3(0, 0, 0)
    for (cursor.y = Math.floor(playerBB.minY); cursor.y <= Math.floor(playerBB.maxY); cursor.y++) {
      for (cursor.z = Math.floor(playerBB.minZ); cursor.z <= Math.floor(playerBB.maxZ); cursor.z++) {
        for (cursor.x = Math.floor(playerBB.minX); cursor.x <= Math.floor(playerBB.maxX); cursor.x++) {
          const block = world.getBlock(cursor)
          if (block) {
            if (supportFeature('velocityBlocksOnCollision')) {
              if (block.type === soulsandId) {
                vel.x *= physics.soulsandSpeed
                vel.z *= physics.soulsandSpeed
              } else if (block.type === honeyblockId) {
                vel.x *= physics.honeyblockSpeed
                vel.z *= physics.honeyblockSpeed
              }
            }
            if (block.type === webId) {
              entity.isInWeb = true
            } else if (block.type === bubblecolumnId) {
              const down = !block.metadata
              const aboveBlock = world.getBlock(cursor.offset(0, 1, 0))
              // mcai (Gorev 9): Grim Collisions.handleInsideBlocks: blockAbove.getType().isAir() (air, cave_air, void_air)
              const aboveAir = aboveBlock && (waterTravel ? airIds.has(aboveBlock.type) : aboveBlock.type === 0 /* air */)
              const bubbleDrag = aboveAir ? physics.bubbleColumnSurfaceDrag : physics.bubbleColumnDrag
              if (bubbleAfterTravel && entity._mcaiBubbles) {
                // mcai (Gorev 9): 1.21.2+ applies block effects after the whole travel (friction included):
                // Grim MovementTicker.livingEntityTravel -> Collisions.applyEffectsFromBlocks (onInsideBlock per
                // visited bubble-column cell). Old (inside the move, before friction): MCAI_BUBBLE_LEGACY=1.
                entity._mcaiBubbles.push({ down, bubbleDrag, y: cursor.y })
                entity._mcaiBubbles.dy = dy
              } else if (down) {
                vel.y = Math.max(bubbleDrag.maxDown, vel.y - bubbleDrag.down)
              } else {
                vel.y = Math.min(bubbleDrag.maxUp, vel.y + bubbleDrag.up)
              }
            }
          }
        }
      }
    }
    if (supportFeature('velocityBlocksOnTop')) {
      const blockBelow = world.getBlock(entity.pos.floored().offset(0, -0.5, 0))
      if (blockBelow) {
        if (blockBelow.type === soulsandId) {
          vel.x *= physics.soulsandSpeed
          vel.z *= physics.soulsandSpeed
        } else if (blockBelow.type === honeyblockId) {
          vel.x *= physics.honeyblockSpeed
          vel.z *= physics.honeyblockSpeed
        }
      }
    }
  }

  function getLookingVector (entity) {
    // given a yaw pitch, we need the looking vector

    // yaw is right handed rotation about y (up) starting from -z (north)
    // pitch is -90 looking down, 90 looking up, 0 looking at horizon
    // lets get its coordinate system.
    // let x' = -z (north)
    // let y' = -x (west)
    // let z' = y (up)

    // the non normalized looking vector in x', y', z' space is
    // x' is cos(yaw)
    // y' is sin(yaw)
    // z' is tan(pitch)

    // substituting back in x, y, z, we get the looking vector in the normal x, y, z space
    // -z = cos(yaw) => z = -cos(yaw)
    // -x = sin(yaw) => x = -sin(yaw)
    // y = tan(pitch)

    // normalizing the vectors, we divide each by |sqrt(x*x + y*y + z*z)|
    // x*x + z*z = sin^2 + cos^2 = 1
    // so |sqrt(xx+yy+zz)| = |sqrt(1+tan^2(pitch))|
    //     = |sqrt(1+sin^2(pitch)/cos^2(pitch))|
    //     = |sqrt((cos^2+sin^2)/cos^2(pitch))|
    //     = |sqrt(1/cos^2(pitch))|
    //     = |+/- 1/cos(pitch)|
    //     = 1/cos(pitch) since pitch in [-90, 90]

    // the looking vector is therefore
    // x = -sin(yaw) * cos(pitch)
    // y = tan(pitch) * cos(pitch) = sin(pitch)
    // z = -cos(yaw) * cos(pitch)

    const yaw = entity.yaw
    const pitch = entity.pitch
    const sinYaw = Math.sin(yaw)
    const cosYaw = Math.cos(yaw)
    const sinPitch = Math.sin(pitch)
    const cosPitch = Math.cos(pitch)
    const lookX = -sinYaw * cosPitch
    const lookY = sinPitch
    const lookZ = -cosYaw * cosPitch
    const lookDir = new Vec3(lookX, lookY, lookZ)
    return {
      yaw,
      pitch,
      sinYaw,
      cosYaw,
      sinPitch,
      cosPitch,
      lookX,
      lookY,
      lookZ,
      lookDir
    }
  }

  // The single input-to-world transform LocalPlayer uses: a (strafe, forward) impulse becomes a world direction under the
  // entity's yaw. applyHeading and isHorizontalCollisionMinor MUST share it so their conventions cannot drift (the strafe
  // sign in particular): x = -(strafe*cos + forward*sin), z = forward*cos - strafe*sin.
  function inputToWorld (strafe, forward, yaw) {
    const a = Math.PI - yaw
    const sin = Math.sin(a)
    const cos = Math.cos(a)
    return { x: -(strafe * cos + forward * sin), z: forward * cos - strafe * sin }
  }

  function applyHeading (entity, strafe, forward, multiplier) {
    let speed = Math.sqrt(strafe * strafe + forward * forward)
    if (speed < 0.01) return new Vec3(0, 0, 0)

    speed = multiplier / Math.max(speed, 1)

    strafe *= speed
    forward *= speed

    const dir = inputToWorld(strafe, forward, entity.yaw)
    const vel = entity.vel
    vel.x += dir.x
    vel.z += dir.z
  }

  const climbableTrapdoorFeature = supportFeature('climbableTrapdoor')
  const sprintSurvivesMinorCollision = supportFeature('sprintSurvivesMinorCollision')
  const sneakStopsSprinting = supportFeature('sneakStopsSprinting')
  function isOnLadder (world, pos) {
    const block = world.getBlock(pos)
    if (!block) { return false }
    if (block.type === ladderId || block.type === vineId) { return true }
    if (scaffoldingId !== -1 && block.type === scaffoldingId) { return true }

    // Since 1.9, when a trapdoor satisfies the following conditions, it also becomes climbable:
    //  1. The trapdoor is placed directly above a ladder.
    //  2. The trapdoor is opened.
    //  3. The trapdoor and the ladder directly below it face the same direction.
    if (climbableTrapdoorFeature && trapdoorIds.has(block.type)) {
      const blockBelow = world.getBlock(pos.offset(0, -1, 0))
      if (blockBelow.type !== ladderId) { return false } // condition 1.
      const blockProperties = block._properties
      if (!blockProperties.open) { return false } // condition 2.
      if (blockProperties.facing !== blockBelow.getProperties().facing) { return false } // condition 3
      return true
    }

    return false
  }

  // Entity.isFree(AABB): level.noCollision && !level.containsAnyLiquid (any fluid state, floor(min) .. ceil(max) - 1)
  function isFreeOfBlocksAndFluid (world, bb) {
    if (getSurroundingBBs(world, bb).some(x => bb.intersects(x))) return false
    const cursor = new Vec3(0, 0, 0)
    for (cursor.x = Math.floor(bb.minX); cursor.x < Math.ceil(bb.maxX); cursor.x++) {
      for (cursor.y = Math.floor(bb.minY); cursor.y < Math.ceil(bb.maxY); cursor.y++) {
        for (cursor.z = Math.floor(bb.minZ); cursor.z < Math.ceil(bb.maxZ); cursor.z++) {
          if (isAnyFluid(world.getBlock(cursor))) return false
        }
      }
    }
    return true
  }

  function doesNotCollide (world, pos) {
    const pBB = getPlayerBB(pos)
    return !getSurroundingBBs(world, pBB).some(x => pBB.intersects(x)) && getWaterInBB(world, pBB).length === 0
  }

  // LocalPlayer.isHorizontalCollisionMinor: a collision counts as minor when the move that survived it still
  // points within 8 degrees of where the inputs wanted to go (brushing a wall), which keeps the sprint
  function isHorizontalCollisionMinor (entity, dx, dz) {
    // Use the same input-to-world transform as applyHeading so the desired direction matches where the move actually went
    // (an earlier local copy flipped the strafe sign, so diagonal input was compared against the wrong direction).
    const want = inputToWorld(entity.inputStrafe, entity.inputForward, entity.yaw)
    const wantSq = want.x * want.x + want.z * want.z
    const moveSq = dx * dx + dz * dz
    if (wantSq < 1e-5 || moveSq < 1e-5) return false
    const angle = Math.acos((want.x * dx + want.z * dz) / Math.sqrt(wantSq * moveSq))
    return angle < physics.minorCollisionAngle
  }

  // LocalPlayer.aiStep: the sprint key only starts a sprint with forward input and while not sneaking; a
  // sprint stops when the forward input ends, when sneaking (before 1.14: forward impulse below 0.8), or
  // after the previous tick's move hit something horizontally (a minor brush against a wall no longer
  // counts since 1.18). A held key starts the sprint again on the next tick that allows it. One
  // deliberate difference: the client keeps sprinting after the key is released until the forward input
  // ends, here releasing the key stops at once, which is what control.sprint has always meant.
  function updateSprinting (entity) {
    const hasForwardImpulse = entity.control.forward && !entity.control.back
    // mcai (Gorev 9): no sprint while touching water. Vanilla LocalPlayer.aiStep stops a sprint that is in water but not
    // under water (Grim SprintG) and starts one under water only as sprint-swimming (Pose.SWIMMING, 0.6 high box,
    // look-pitch vertical steering) which this engine does not model; a held key without sprinting is legal.
    // Old behaviour (sprint kept in water): MCAI_WATER_SPRINT_LEGACY=1.
    if (waterSprintStop && entity.isInWater && !entity.flying) {
      entity.isSprinting = false
      return
    }
    if (!entity.control.sprint) {
      entity.isSprinting = false
      return
    }
    if (!entity.isSprinting && entity.control.sprint && hasForwardImpulse && !entity.control.sneak) {
      entity.isSprinting = true
    }
    if (entity.isSprinting) {
      const collided = entity.isCollidedHorizontally && !(sprintSurvivesMinorCollision && entity.minorHorizontalCollision)
      if (!hasForwardImpulse || collided || (sneakStopsSprinting && entity.control.sneak)) entity.isSprinting = false
    }
  }

  function moveEntityWithHeading (entity, world, strafe, forward) {
    const vel = entity.vel
    const pos = entity.pos

    const gravityMultiplier = (vel.y <= 0 && entity.slowFalling > 0) ? physics.slowFalling : 1

    // Player.isAffectedByFluids is false while flying, so a flying player in water or lava takes
    // the flight movement below rather than the fluid one.
    if (!entity.flying && (entity.isInWater || entity.isInLava)) {
      // Water / Lava movement
      const lastY = pos.y
      let acceleration = physics.liquidAcceleration
      // mcai (Gorev 9): the regime is chosen before the move; the 26.1-26.3 post-move fluid update may set isInWater
      // in lava travel and must not switch the friction (LivingEntity.travelInFluid). Old: MCAI_WATER_TRAVEL_LEGACY=1.
      const inWaterTravel = entity.isInWater
      const inWaterAfter = () => (waterTravel ? inWaterTravel : entity.isInWater)
      // LivingEntity.travelInWater: a sprinting player keeps 0.9 instead of 0.8 and does not sink by gravity / 16
      // (getFluidFallingAdjustedMovement returns the velocity unchanged while sprinting; Grim MovementTicker
      // livingEntityTravel swimFriction, FluidFallingAdjustedMovement). Old: MCAI_WATER_TRAVEL_LEGACY=1.
      const sprintSwim = waterTravel && inWaterTravel && entity.isSprinting
      const inertia = entity.isInWater ? (waterTravel ? (sprintSwim ? Math.fround(0.9) : Math.fround(0.8)) : physics.waterInertia) : physics.lavaInertia
      let horizontalInertia = inertia

      if (entity.isInWater) {
        let strider = Math.min(entity.depthStrider, 3)
        if (!entity.onGround) {
          strider *= 0.5
        }
        if (strider > 0) {
          horizontalInertia += (0.546 - horizontalInertia) * strider / 3
          acceleration += (0.7 - acceleration) * strider / 3
        }

        if (entity.dolphinsGrace > 0) horizontalInertia = 0.96
      }

      const isFalling = vel.y <= 0
      let exitVelY
      applyHeading(entity, strafe, forward, acceleration)
      moveEntity(entity, world, vel.x, vel.y, vel.z)
      if (fluidHeightFromFeet) {
        // LivingEntity.travelInWater / travelInLava (1.13+)
        const gravity = physics.gravity * gravityMultiplier
        if (!inWaterAfter()) {
          // Entity.move refreshes the fluid state after moving when not in water
          // (LivingEntity.checkFallDamage), so the lava regime below sees the moved box
          entity.lavaHeight = scanFluid(world, getPlayerBB(pos).contract(0.001, 0.001, 0.001), (block) => block && lavaIds.includes(block.type)).height
        }
        // getFluidFallingAdjustedMovement: sink by gravity / 16, except the narrow band the game
        // clamps to -0.003 so a floating player does not creep down
        const fallingAdjusted = (y) => sprintSwim ? y : ((isFalling && Math.abs(y - 0.005) >= 0.003 && Math.abs(y - gravity / 16) < 0.003) ? -0.003 : y - gravity / 16)
        if (inWaterAfter()) {
          vel.x *= horizontalInertia
          vel.y *= waterTravel ? Math.fround(0.8) : physics.waterInertia
          vel.z *= horizontalInertia
          // travelInWater tests isFree with the velocity BEFORE the falling adjustment
          exitVelY = vel.y
          vel.y = fallingAdjusted(vel.y)
        } else if (shallowLavaMovement && entity.lavaHeight <= physics.fluidJumpThreshold) {
          // Shallow-lava regime, 1.16+ only. Before 1.16 LivingEntity.travel has no shallow/deep split - lava always
          // takes the deep branch below (scale by lavaInertia, subtract gravity/4).
          vel.x *= physics.lavaInertia
          vel.y *= 0.8
          vel.z *= physics.lavaInertia
          vel.y = fallingAdjusted(vel.y) - gravity / 4
        } else {
          vel.x *= physics.lavaInertia
          vel.y *= physics.lavaInertia
          vel.z *= physics.lavaInertia
          vel.y -= gravity / 4
        }
      } else {
        vel.y *= inertia
        vel.y -= (entity.isInWater ? physics.waterGravity : physics.lavaGravity) * gravityMultiplier
        vel.x *= horizontalInertia
        vel.z *= horizontalInertia
      }

      if (waterTravel && fluidHeightFromFeet) {
        // mcai (Gorev 9): travelInWater / travelInLava: horizontalCollision && isFree(vec3.x, vec3.y + 0.6F - y + startY,
        // vec3.z) -> y = 0.3F; isFree = no collision and no fluid block at all in the moved box (containsAnyLiquid).
        // Old: MCAI_WATER_TRAVEL_LEGACY=1.
        const ey = exitVelY ?? vel.y
        if (entity.isCollidedHorizontally && isFreeOfBlocksAndFluid(world, getPlayerBB(pos).offset(vel.x, ey + Math.fround(0.6) - pos.y + lastY, vel.z))) {
          vel.y = Math.fround(0.3) // jump out of liquid
          entity._mcaiSwimHop = true
        }
      } else if (entity.isCollidedHorizontally && doesNotCollide(world, pos.offset(vel.x, vel.y + 0.6 - pos.y + lastY, vel.z))) {
        vel.y = physics.outOfLiquidImpulse // jump out of liquid
      }
    } else if (entity.elytraFlying) {
      const {
        pitch,
        sinPitch,
        cosPitch,
        lookDir
      } = getLookingVector(entity)
      const horizontalSpeed = Math.sqrt(vel.x * vel.x + vel.z * vel.z)
      const cosPitchSquared = cosPitch * cosPitch
      vel.y += physics.gravity * gravityMultiplier * (-1.0 + cosPitchSquared * 0.75)
      // cosPitch is in [0, 1], so cosPitch > 0.0 is just to protect against
      // divide by zero errors
      if (vel.y < 0.0 && cosPitch > 0.0) {
        const movingDownSpeedModifier = vel.y * (-0.1) * cosPitchSquared
        vel.x += lookDir.x * movingDownSpeedModifier / cosPitch
        vel.y += movingDownSpeedModifier
        vel.z += lookDir.z * movingDownSpeedModifier / cosPitch
      }

      if (pitch > 0.0 && cosPitch > 0.0) {
        const lookDownSpeedModifier = horizontalSpeed * sinPitch * 0.04
        vel.x += -lookDir.x * lookDownSpeedModifier / cosPitch
        vel.y += lookDownSpeedModifier * 3.2
        vel.z += -lookDir.z * lookDownSpeedModifier / cosPitch
      }

      if (cosPitch > 0.0) {
        vel.x += (lookDir.x / cosPitch * horizontalSpeed - vel.x) * 0.1
        vel.z += (lookDir.z / cosPitch * horizontalSpeed - vel.z) * 0.1
      }

      vel.x *= 0.99
      vel.y *= 0.98
      vel.z *= 0.99
      moveEntity(entity, world, vel.x, vel.y, vel.z)

      if (entity.onGround) {
        entity.elytraFlying = false
      }
    } else {
      // Normal movement
      let acceleration = 0.0
      let inertia = 0.0
      const blockUnder = world.getBlock(pos.offset(0, -1, 0))
      // Player.travel wraps the move while flying and puts back the vertical velocity the tick
      // started with, damped, so it is read before anything below touches it.
      const flightEntryVelY = vel.y
      if (entity.onGround && blockUnder) {
        let playerSpeedAttribute
        if (entity.attributes && entity.attributes[physics.movementSpeedAttribute]) {
          // Use server-side player attributes
          playerSpeedAttribute = entity.attributes[physics.movementSpeedAttribute]
        } else {
          // Create an attribute if the player does not have it
          playerSpeedAttribute = attribute.createAttributeValue(physics.playerSpeed)
        }
        // Client-side sprinting (don't rely on server-side sprinting)
        // setSprinting in LivingEntity.java
        playerSpeedAttribute = attribute.deleteAttributeModifier(playerSpeedAttribute, physics.sprintingUUID) // always delete sprinting (if it exists)
        if (entity.isSprinting) {
          if (!attribute.checkAttributeModifier(playerSpeedAttribute, physics.sprintingUUID)) {
            playerSpeedAttribute = attribute.addAttributeModifier(playerSpeedAttribute, {
              uuid: physics.sprintingUUID,
              amount: physics.sprintSpeed,
              operation: 2
            })
          }
        }
        // Calculate what the speed is (0.1 if no modification)
        const attributeSpeed = attribute.getAttributeValue(playerSpeedAttribute)
        inertia = (blockSlipperiness[blockUnder.type] || physics.defaultSlipperiness) * 0.91
        acceleration = attributeSpeed * (0.1627714 / (inertia * inertia * inertia))
        if (acceleration < 0) acceleration = 0 // acceleration should not be negative
      } else if (entity.flying) {
        // Player.getFlyingSpeed: creative flight accelerates at the abilities' flying speed,
        // doubled while sprinting, in place of the 0.02 / 0.026 of a falling player.
        acceleration = entity.control.sprint ? entity.flyingSpeed * 2 : entity.flyingSpeed
        inertia = physics.airborneInertia
      } else {
        acceleration = physics.airborneAcceleration
        inertia = physics.airborneInertia

        if (entity.isSprinting) {
          const airSprintFactor = physics.airborneAcceleration * 0.3
          acceleration += airSprintFactor
        }
      }

      applyHeading(entity, strafe, forward, acceleration)

      if (!entity.flying && isOnLadder(world, pos)) {
        vel.x = math.clamp(-physics.ladderMaxSpeed, vel.x, physics.ladderMaxSpeed)
        vel.z = math.clamp(-physics.ladderMaxSpeed, vel.z, physics.ladderMaxSpeed)
        vel.y = Math.max(vel.y, entity.control.sneak ? 0 : -physics.ladderMaxSpeed)
      }

      moveEntity(entity, world, vel.x, vel.y, vel.z)

      if (!entity.flying && isOnLadder(world, pos) && (entity.isCollidedHorizontally ||
        (supportFeature('climbUsingJump') && entity.control.jump))) {
        vel.y = physics.ladderClimbSpeed // climb ladder
      }

      // Apply friction and gravity
      if (entity.flying) {
        vel.y = flightEntryVelY * 0.6
      } else {
        if (entity.levitation > 0) {
          vel.y += (0.05 * entity.levitation - vel.y) * 0.2
        } else {
          vel.y -= physics.gravity * gravityMultiplier
        }
        vel.y *= physics.airdrag
      }
      vel.x *= inertia
      vel.z *= inertia
    }
  }

  function isMaterialInBB (world, queryBB, types) {
    const cursor = new Vec3(0, 0, 0)
    for (cursor.y = Math.floor(queryBB.minY); cursor.y <= Math.floor(queryBB.maxY); cursor.y++) {
      for (cursor.z = Math.floor(queryBB.minZ); cursor.z <= Math.floor(queryBB.maxZ); cursor.z++) {
        for (cursor.x = Math.floor(queryBB.minX); cursor.x <= Math.floor(queryBB.maxX); cursor.x++) {
          const block = world.getBlock(cursor)
          if (block && types.includes(block.type)) return true
        }
      }
    }
    return false
  }

  function getLiquidHeightPcent (block) {
    return (getRenderedDepth(block) + 1) / 9
  }

  function getRenderedDepth (block) {
    if (!block) return -1
    if (waterLike.has(block.type)) return 0
    if (block.isWaterlogged) return 0
    if (!waterIds.includes(block.type) && !lavaIds.includes(block.type)) return -1
    const meta = block.metadata
    return meta >= 8 ? 0 : meta
  }

  function getFlow (world, block) {
    const curlevel = getRenderedDepth(block)
    const flow = new Vec3(0, 0, 0)
    for (const [dx, dz] of [[0, 1], [-1, 0], [0, -1], [1, 0]]) {
      const adjBlock = world.getBlock(block.position.offset(dx, 0, dz))
      const adjLevel = getRenderedDepth(adjBlock)
      if (adjLevel < 0) {
        if (adjBlock && adjBlock.boundingBox !== 'empty') {
          const adjLevel = getRenderedDepth(world.getBlock(block.position.offset(dx, -1, dz)))
          if (adjLevel >= 0) {
            const f = adjLevel - (curlevel - 8)
            flow.x += dx * f
            flow.z += dz * f
          }
        }
      } else {
        const f = adjLevel - curlevel
        flow.x += dx * f
        flow.z += dz * f
      }
    }

    if (block.metadata >= 8) {
      for (const [dx, dz] of [[0, 1], [-1, 0], [0, -1], [1, 0]]) {
        const adjBlock = world.getBlock(block.position.offset(dx, 0, dz))
        const adjUpBlock = world.getBlock(block.position.offset(dx, 1, dz))
        if ((adjBlock && adjBlock.boundingBox !== 'empty') || (adjUpBlock && adjUpBlock.boundingBox !== 'empty')) {
          flow.normalize().translate(0, -6, 0)
        }
      }
    }

    return flow.normalize()
  }

  // Since 1.13 (Entity.updateFluidHeightAndDoFluidPushing) a fluid counts as soon as its surface
  // is above the bottom of the box deflated by 0.001; before that (handleMaterialAcceleration)
  // the box was shrunk by 0.4 at the top and compared through ceil(maxY).
  const fluidHeightFromFeet = supportFeature('fluidHeightFromFeet')
  const shallowLavaMovement = supportFeature('shallowLavaMovement')

  function isWaterBlock (block) {
    return block && (waterIds.includes(block.type) || waterLike.has(block.type) || block.isWaterlogged)
  }

  function getWaterInBB (world, bb) {
    return getFluidInBB(world, bb, isWaterBlock)
  }

  function getFluidInBB (world, bb, isFluid) {
    return scanFluid(world, bb, isFluid).blocks
  }

  // Entity.updateFluidHeightAndDoFluidPushing: the fluid blocks the box is in, and how far the
  // highest fluid surface reaches above the bottom of the box
  function scanFluid (world, bb, isFluid) {
    const blocks = []
    let height = 0
    const cursor = new Vec3(0, 0, 0)
    for (cursor.y = Math.floor(bb.minY); cursor.y <= Math.floor(bb.maxY); cursor.y++) {
      for (cursor.z = Math.floor(bb.minZ); cursor.z <= Math.floor(bb.maxZ); cursor.z++) {
        for (cursor.x = Math.floor(bb.minX); cursor.x <= Math.floor(bb.maxX); cursor.x++) {
          const block = world.getBlock(cursor)
          if (isFluid(block)) {
            const fluidLevel = cursor.y + 1 - getLiquidHeightPcent(block)
            if (fluidHeightFromFeet ? fluidLevel >= bb.minY : Math.ceil(bb.maxY) >= fluidLevel) {
              blocks.push(block)
              height = Math.max(height, fluidLevel - bb.minY)
            }
          }
        }
      }
    }
    return { blocks, height }
  }

  function isInWaterApplyCurrent (world, bb, vel, pushed) {
    const acceleration = new Vec3(0, 0, 0)
    const waterBlocks = getWaterInBB(world, bb)
    const isInWater = waterBlocks.length > 0
    if (!pushed) return isInWater
    for (const block of waterBlocks) {
      const flow = getFlow(world, block)
      acceleration.add(flow)
    }

    const len = acceleration.norm()
    if (len > 0) {
      vel.x += acceleration.x / len * 0.014
      vel.y += acceleration.y / len * 0.014
      vel.z += acceleration.z / len * 0.014
    }
    return isInWater
  }

  // mcai (Gorev 5 P12): lava pushes the player like water does (Entity.updateInWaterStateAndDoFluidPushing:
  // updateFluidHeightAndDoFluidPushing(LAVA, ultraWarm ? 0.007 : 0.0023333333333333335)); upstream had no lava current,
  // so in flowing/falling lava every tick was a Grim Simulation (~0.005) and the setbacks dragged the player into the
  // stream (Gorev 5 loop-4 lava death). Player rules: flows averaged over the touching cells (not normalised), scaled by
  // the depth so far when it is below 0.4, then by motionScale; a slow player gets at least 0.0045. Flow per cell is
  // FlowingFluid.getFlow (own heights; air without collision looks one block down; falling: -6 down at a solid side).
  // Old behaviour: MCAI_LAVA_PUSH=0.
  const lavaPush = process.env.MCAI_LAVA_PUSH !== '0' && fluidHeightFromFeet
  // mcai (Gorev 9): water uses the same player rules (Grim 2.3.74 EntityFluidInteraction.update / CurrentAccumulator
  // .applyCurrentTo with scale 0.014, PlayerBaseTick.updateFluidInteraction). Upstream normalised the summed flows
  // (the non-player rule) and its getFlow looked one block down next to a SOLID side instead of next to an open one
  // (FluidTypeFlowing.modern$getFlow: isSolidBlockingBlacklist = "does not block motion"), so still source water beside
  // a stone wall with water under the wall (aquifers) pushed an idle player 0.014 per tick toward the wall.
  // Old behaviour: MCAI_WATER_PUSH_LEGACY=1.
  const waterPush = process.env.MCAI_WATER_PUSH_LEGACY !== '1' && fluidHeightFromFeet
  // 26.1-26.3 only (Grim: newer than 1.21.11, older than 26.4): fluid update + current again after the move
  const postMoveLavaUpdate = lavaPush && /^26\.[123]$/.test(String(mcData.version.majorVersion))
  // mcai (Gorev 9): the same post-move update also refreshes isInWater and pushes the water current
  // (Grim MovementTicker: !wasTouchingWater -> PlayerBaseTick.updateFluidInteraction). Old: MCAI_WATER_PUSH_LEGACY=1.
  const postMoveWaterUpdate = waterPush && /^26\.[123]$/.test(String(mcData.version.majorVersion))
  // mcai (Gorev 9) water fallbacks, see the comments where each is used
  const waterTravel = process.env.MCAI_WATER_TRAVEL_LEGACY !== '1' && fluidHeightFromFeet
  const waterJump = process.env.MCAI_WATER_JUMP_LEGACY !== '1' && fluidHeightFromFeet
  const waterSprintStop = process.env.MCAI_WATER_SPRINT_LEGACY !== '1' && fluidHeightFromFeet
  const waterSneak = process.env.MCAI_WATER_SNEAK_LEGACY !== '1' && fluidHeightFromFeet
  const bubbleAfterTravel = process.env.MCAI_BUBBLE_LEGACY !== '1' && (() => { try { return mcData.version['>=']('1.21.2') } catch (_) { return false } })()
  // mcai (Gorev 10): bubble cells in movement order (see simulatePlayer). Old (bottom-up): MCAI_BUBBLE_ORDER_LEGACY=1.
  const bubbleOrder = bubbleAfterTravel && process.env.MCAI_BUBBLE_ORDER_LEGACY !== '1'
  // mcai (Gorev 10 SU): swim hop y kept through the next base tick (see simulatePlayer). Old: MCAI_SWIM_HOP_LEGACY=1.
  const swimHopKeepY = waterTravel && process.env.MCAI_SWIM_HOP_LEGACY !== '1'
  const airIds = new Set(['air', 'cave_air', 'void_air'].filter((n) => blocksByName[n]).map((n) => blocksByName[n].id))
  const isLavaBlock = (block) => !!block && lavaIds.includes(block.type)
  const LAVA = { is: isLavaBlock, falling: (block) => isLavaBlock(block) && block.metadata >= 8 }
  const WATER = { is: (block) => !!isWaterBlock(block), falling: (block) => !!block && waterIds.includes(block.type) && block.metadata >= 8 }
  const isAnyFluid = (block) => isLavaBlock(block) || !!isWaterBlock(block)
  // FluidState.getOwnHeight (amount / 9; source and falling 8/9). Waterlogged blocks, seagrass, kelp and bubble
  // columns are water sources.
  function fluidOwnHeight (block, kind) {
    if (!kind.is(block)) return 0
    if (kind === WATER && !waterIds.includes(block.type)) return 8 / 9
    const meta = block.metadata
    return meta >= 8 ? 8 / 9 : (8 - meta) / 9
  }
  function lavaOwnHeight (block) { return fluidOwnHeight(block, LAVA) }
  function fluidFlow (world, block, kind) {
    const own = fluidOwnHeight(block, kind)
    let fx = 0
    let fz = 0
    for (const [dx, dz] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const adj = world.getBlock(block.position.offset(dx, 0, dz))
      if (adj && !kind.is(adj) && isAnyFluid(adj)) continue // other fluid: no effect (affectsFlow)
      let h = fluidOwnHeight(adj, kind)
      let f = 0
      if (h === 0) {
        if (!adj || adj.boundingBox === 'empty') {
          const below = world.getBlock(block.position.offset(dx, -1, dz))
          if (!below || kind.is(below) || !isAnyFluid(below)) {
            h = fluidOwnHeight(below, kind)
            if (h > 0) f = own - (h - 8 / 9)
          }
        }
      } else {
        f = own - h
      }
      fx += dx * f
      fz += dz * f
    }
    let v = new Vec3(fx, 0, fz)
    if (kind.falling(block)) {
      for (const [dx, dz] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
        const side = world.getBlock(block.position.offset(dx, 0, dz))
        const sideUp = world.getBlock(block.position.offset(dx, 1, dz))
        if ((side && !kind.is(side) && side.boundingBox === 'block') || (sideUp && !kind.is(sideUp) && sideUp.boundingBox === 'block')) {
          const len = v.norm()
          v = len < 1.0e-5 ? new Vec3(0, -6, 0) : new Vec3(v.x / len, -6, v.z / len)
          break
        }
      }
    }
    const len = v.norm()
    return len < 1.0e-5 ? new Vec3(0, 0, 0) : new Vec3(v.x / len, v.y / len, v.z / len)
  }
  function lavaFlow (world, block) { return fluidFlow(world, block, LAVA) }
  // EntityFluidInteraction.update + CurrentAccumulator.applyCurrentTo for one fluid: returns how far its highest
  // surface reaches above the feet (0 = not in it) and, when pushed, adds the averaged current to entity.vel.
  function fluidPush (world, bb, entity, kind, motionScale, pushed) {
    let depth = 0
    let n = 0
    const push = new Vec3(0, 0, 0)
    const cursor = new Vec3(0, 0, 0)
    for (cursor.x = Math.floor(bb.minX); cursor.x < Math.ceil(bb.maxX); cursor.x++) {
      for (cursor.y = Math.floor(bb.minY); cursor.y < Math.ceil(bb.maxY); cursor.y++) {
        for (cursor.z = Math.floor(bb.minZ); cursor.z < Math.ceil(bb.maxZ); cursor.z++) {
          const block = world.getBlock(cursor)
          if (!kind.is(block)) continue
          const above = world.getBlock(cursor.offset(0, 1, 0))
          const top = cursor.y + (kind.is(above) ? 1 : fluidOwnHeight(block, kind))
          if (top < bb.minY) continue
          // Grim 2.3.74 EntityFluidInteraction.update: skip test on the deflated box, height from the real one
          depth = Math.max(top - (bb.minY - 0.001), depth)
          if (!pushed) continue
          let flow = fluidFlow(world, block, kind)
          if (depth < 0.4) flow = flow.scaled(depth)
          push.add(flow)
          n++
        }
      }
    }
    // Grim CurrentAccumulator.getImpulse: no impulse when the summed current is below 1e-5 squared length
    if (n === 0 || push.x * push.x + push.y * push.y + push.z * push.z < Math.fround(1.0e-5)) return depth
    push.scale(1 / n)
    push.scale(motionScale)
    const vel = entity.vel
    if (Math.abs(vel.x) < 0.003 && Math.abs(vel.z) < 0.003 && push.norm() < 0.0045000000000000005) {
      const len = push.norm()
      push.scale(0.0045000000000000005 / len)
    }
    vel.add(push)
    return depth
  }
  function applyLavaPush (world, bb, entity) {
    fluidPush(world, bb, entity, LAVA, entity.ultraWarm ? 0.007 : 0.0023333333333333335, true)
  }
  // Base-tick (and 26.1-26.3 post-move) fluid update for water: isInWater, waterHeight, current.
  function updateWater (world, bb, entity) {
    entity.waterHeight = fluidPush(world, bb, entity, WATER, 0.014, !entity.flying)
    entity.isInWater = entity.waterHeight > 0
  }

  physics.simulatePlayer = (entity, world) => {
    const vel = entity.vel
    const pos = entity.pos

    // Player.isPushedByFluid is false while flying, so currents leave a flying player alone.
    if (fluidHeightFromFeet) {
      const fluidBB = getPlayerBB(pos).contract(0.001, 0.001, 0.001)
      if (waterPush) updateWater(world, fluidBB, entity)
      else {
        entity.isInWater = isInWaterApplyCurrent(world, fluidBB, vel, !entity.flying)
        entity.waterHeight = fluidPush(world, fluidBB, entity, WATER, 0, false)
      }
      const lava = scanFluid(world, fluidBB, (block) => block && lavaIds.includes(block.type))
      entity.isInLava = lava.blocks.length > 0
      entity.lavaHeight = lava.height
      if (lavaPush && entity.isInLava && !entity.flying) applyLavaPush(world, fluidBB, entity)
    } else {
      const waterBB = getPlayerBB(pos).contract(0.001, 0.401, 0.001)
      const lavaBB = getPlayerBB(pos).contract(0.1, 0.4, 0.1)
      entity.isInWater = isInWaterApplyCurrent(world, waterBB, vel, !entity.flying)
      entity.isInLava = isMaterialInBB(world, lavaBB, lavaIds)
    }

    if (entity.flying) {
      // LocalPlayer.aiStep: jump and sneak climb and descend at three times the flying speed,
      // added before the move so Player.travel damps it with the rest of the vertical velocity.
      const vertical = (entity.control.jump ? 1 : 0) - (entity.control.sneak ? 1 : 0)
      vel.y += vertical * Math.fround(entity.flyingSpeed * 3)
    }

    // Reset velocity component if it falls under the threshold
    // mcai: 1.21.5+ (LivingEntity.aiStep) zeroes x and z TOGETHER when the horizontal speed squared is
    // below 9.0E-6 (0.003^2), instead of per axis; y is still per axis. Matches Grim
    // PredictionEngine.applyMovementThreshold. Per-axis zeroing made every turn a Simulation flag.
    if (horizontalNegligible && !entity.vehicle) {
      if (vel.x * vel.x + vel.z * vel.z < 9.0E-6) { vel.x = 0; vel.z = 0 }
    } else {
      if (Math.abs(vel.x) < physics.negligeableVelocity) vel.x = 0
      if (Math.abs(vel.z) < physics.negligeableVelocity) vel.z = 0
    }
    if (Math.abs(vel.y) < physics.negligeableVelocity) vel.y = 0

    updateSprinting(entity)

    // mcai (Gorev 9): sneaking in water sinks by 0.04F a tick (LocalPlayer.aiStep goDownInWater; Grim
    // PlayerBaseTick.doBaseTick adds (0, -0.04f, 0) before the 0.003 threshold). Old: MCAI_WATER_SNEAK_LEGACY=1.
    if (waterSneak && entity.isInWater && entity.control.sneak && !entity.flying) vel.y -= Math.fround(0.04)

    // mcai (Gorev 10 SU): the tick after a swim hop (0.3F out of liquid) keeps that vertical velocity: Grim builds the
    // hop as clientVelocity.setY(0.3) AFTER doBaseTick (GrimPlayer.getPossibleVelocitiesMinusKnockback :368-378), so
    // the base-tick fluid push / sneak sink never reaches y on that tick. In falling water (vertical current) the bot
    // moved 0.3 - 0.007 and Grim flagged 0.007, x0.98 in the air (waterfall exit, escape_water swimUp).
    // Old (base tick applied on top of the hop): MCAI_SWIM_HOP_LEGACY=1.
    if (swimHopKeepY && typeof entity.swimHopY === 'number' && !entity.flying) vel.y = entity.swimHopY
    entity.swimHopY = null

    // Handle inputs
    // A flying player does not jump: LivingEntity.aiStep gates it on isAffectedByFluids, and
    // the jump key already climbs above.
    if (!entity.flying && (entity.control.jump || entity.jumpQueued)) {
      if (entity.jumpTicks > 0) entity.jumpTicks--
      // mcai (P12): LivingEntity.aiStep: standing in lava no deeper than the fluid jump threshold (thin flowing
      // lava on the floor) is a normal ground jump, not the +0.04 swim-up. Old behaviour: MCAI_LAVA_PUSH=0.
      const shallowLavaGround = lavaPush && entity.isInLava && !entity.isInWater && entity.onGround && (entity.lavaHeight ?? 0) <= physics.fluidJumpThreshold
      // mcai (Gorev 9): LivingEntity.aiStep with the fluid height: in water off the ground (or deeper than the
      // fluid jump threshold 0.4) jumpInLiquid +0.04F; standing in water no deeper than 0.4 (thin flowing water on
      // the floor) is a normal ground jump. Grim PredictionEngineWater.addJumpsToPossibilities offers both.
      // Old behaviour (always +0.04 in water): MCAI_WATER_JUMP_LEGACY=1.
      const d = entity.isInLava ? (entity.lavaHeight ?? 0) : (entity.waterHeight ?? 0)
      const swimUp = waterJump
        ? ((entity.isInWater && d > 0) || entity.isInLava) && !(entity.onGround && !(d > physics.fluidJumpThreshold))
        : (entity.isInWater || entity.isInLava) && !shallowLavaGround
      if (swimUp) {
        vel.y += waterJump ? Math.fround(0.04) : 0.04
      } else if (entity.onGround && entity.jumpTicks === 0) {
        const blockBelow = world.getBlock(entity.pos.floored().offset(0, -0.5, 0))
        vel.y = Math.fround(0.42) * ((blockBelow && blockBelow.type === honeyblockId) ? physics.honeyblockJumpSpeed : 1)
        if (entity.jumpBoost > 0) {
          vel.y += 0.1 * entity.jumpBoost
        }
        if (entity.isSprinting) {
          const yaw = Math.PI - entity.yaw
          vel.x -= Math.sin(yaw) * 0.2
          vel.z += Math.cos(yaw) * 0.2
        }
        entity.jumpTicks = physics.autojumpCooldown
      }
    } else {
      entity.jumpTicks = 0 // reset autojump cooldown
    }
    entity.jumpQueued = false

    let strafe = (entity.control.right - entity.control.left) * 0.98
    let forward = (entity.control.forward - entity.control.back) * 0.98

    // mcai (Gorev 10 ZEMIN, A04-6 0,0098 -> x0,546 serisi): LocalPlayer.aiStep computes `crouching` BEFORE
    // input.tick(), i.e. from the previous tick's shift key, and the sneak slow-down (isMovingSlowly) uses it: the
    // first tick with shift is NOT slowed, the first tick after releasing it still is. Grim models the same
    // (PlayerBaseTick.java:84-87 isSlowMovement from wasSneaking; PredictionEngine.java loopVectors only tries the
    // other slow state on 0.03 ticks). Slowing on the press tick put pathfinder's back+sneak (moveToEdge) 0,0098
    // off (Grim's nearest candidate was the 0.2 item-use slow-down). The edge back-off keeps the current key
    // (isStayingOnGroundSurface). Old: MCAI_SNEAK_DELAY_LEGACY=1.
    const slowed = SNEAK_DELAY ? (entity.mcaiCrouching && !entity.flying) : entity.control.sneak
    entity.mcaiCrouching = !!entity.control.sneak
    if (slowed) {
      strafe *= physics.sneakSpeed
      forward *= physics.sneakSpeed
    }
    entity.inputStrafe = strafe
    entity.inputForward = forward

    entity.elytraFlying = entity.elytraFlying && entity.elytraEquipped && !entity.onGround && !entity.levitation

    if (entity.fireworkRocketDuration > 0) {
      if (!entity.elytraFlying) {
        entity.fireworkRocketDuration = 0
      } else {
        const { lookDir } = getLookingVector(entity)
        vel.x += lookDir.x * 0.1 + (lookDir.x * 1.5 - vel.x) * 0.5
        vel.y += lookDir.y * 0.1 + (lookDir.y * 1.5 - vel.y) * 0.5
        vel.z += lookDir.z * 0.1 + (lookDir.z * 1.5 - vel.z) * 0.5
        --entity.fireworkRocketDuration
      }
    }

    entity._mcaiBubbles = bubbleAfterTravel ? [] : null
    moveEntityWithHeading(entity, world, strafe, forward)
    if (entity._mcaiBubbles) {
      // mcai (Gorev 10): cells are visited in the direction of this tick's movement (Grim
      // BlockEffectsResolverV1_21_10.forEachBlockIntersectedBetween -> betweenCornersInDirection: y from the top when
      // dy < 0). Moving down a magma column the surface cell (cap -0.9) comes first and the inner cells clamp at -0.3;
      // bottom-up order ended at -0.33 (Grim Simulation 0.03). Old (always bottom-up): MCAI_BUBBLE_ORDER_LEGACY=1.
      if (bubbleOrder && entity._mcaiBubbles.dy < 0) entity._mcaiBubbles.sort((a, b) => b.y - a.y)
      for (const { down, bubbleDrag } of entity._mcaiBubbles) {
        vel.y = down ? Math.max(bubbleDrag.maxDown, vel.y - bubbleDrag.down) : Math.min(bubbleDrag.maxUp, vel.y + bubbleDrag.up)
      }
      entity._mcaiBubbles = null
    }
    // Swim hop velocity as it ends this tick (block effects included, like Grim's resolveBlockEffects on the hop vector).
    entity.swimHopY = entity._mcaiSwimHop ? vel.y : null
    entity._mcaiSwimHop = false

    return entity
  }

  return physics
}

function getEffectLevel (mcData, effectName, effects) {
  const effectDescriptor = mcData.effectsByName[effectName]
  if (!effectDescriptor) {
    return 0
  }
  const effectInfo = effects[effectDescriptor.id]
  if (!effectInfo) {
    return 0
  }
  return effectInfo.amplifier + 1
}

function getEnchantmentLevel (mcData, enchantmentName, enchantments) {
  const enchantmentDescriptor = mcData.enchantmentsByName[enchantmentName]
  if (!enchantmentDescriptor) {
    return 0
  }

  for (const enchInfo of enchantments) {
    if (typeof enchInfo.id === 'string') {
      if (enchInfo.id.includes(enchantmentName)) {
        return enchInfo.lvl
      }
    } else if (enchInfo.id === enchantmentDescriptor.id) {
      return enchInfo.lvl
    }
  }
  return 0
}

class PlayerState {
  constructor (bot, control) {
    // Prefer the bot's already-resolved registry: it is correct for every edition, whereas re-resolving by bot.version
    // is redundant on Java and picks the wrong edition on Bedrock (its version is a bare id). Fall back to minecraft-data
    // for bare, non-mineflayer callers that construct a PlayerState without a registry.
    const mcData = bot.registry ?? require('minecraft-data')(bot.version)
    const nbt = require('prismarine-nbt')

    // Input / Outputs
    this.pos = bot.entity.position.clone()
    this.vel = bot.entity.velocity.clone()
    this.onGround = bot.entity.onGround
    this.isInWater = bot.entity.isInWater
    this.isInLava = bot.entity.isInLava
    this.lavaHeight = bot.entity.lavaHeight ?? 0
    this.waterHeight = bot.entity.waterHeight ?? 0
    this.swimHopY = bot.entity.swimHopY ?? null // mcai (Gorev 10 SU)
    this.isInWeb = bot.entity.isInWeb
    this.isCollidedHorizontally = bot.entity.isCollidedHorizontally
    this.minorHorizontalCollision = bot.entity.minorHorizontalCollision ?? false
    this.isCollidedVertically = bot.entity.isCollidedVertically
    this.isSprinting = bot.entity.isSprinting ?? false
    this.mcaiCrouching = bot.entity.mcaiCrouching ?? false // Gorev 10: previous tick's shift key (vanilla `crouching`)
    this.elytraFlying = bot.entity.elytraFlying
    this.jumpTicks = bot.jumpTicks
    this.jumpQueued = bot.jumpQueued
    this.fireworkRocketDuration = bot.fireworkRocketDuration

    // Input only (not modified)
    // The server owns these: it grants flight in the abilities packet and the client obeys.
    this.flying = bot.entity.flying ?? false
    this.flyingSpeed = bot.entity.flyingSpeed ?? 0.05
    this.attributes = bot.entity.attributes
    this.yaw = bot.entity.yaw
    this.pitch = bot.entity.pitch
    this.control = control

    // effects
    const effects = bot.entity.effects

    this.jumpBoost = getEffectLevel(mcData, 'JumpBoost', effects)
    this.speed = getEffectLevel(mcData, 'Speed', effects)
    this.slowness = getEffectLevel(mcData, 'Slowness', effects)

    this.dolphinsGrace = getEffectLevel(mcData, 'DolphinsGrace', effects)
    this.slowFalling = getEffectLevel(mcData, 'SlowFalling', effects)
    // mcai (P12): lava current is 3x stronger in an ultrawarm dimension (the nether)
    this.ultraWarm = /nether/.test(String(bot.game?.dimension ?? ''))
    this.levitation = getEffectLevel(mcData, 'Levitation', effects)

    // armour enchantments
    const boots = bot.inventory.slots[8]
    if (boots && boots.nbt) {
      const simplifiedNbt = nbt.simplify(boots.nbt)
      const enchantments = simplifiedNbt.Enchantments ?? simplifiedNbt.ench ?? []
      this.depthStrider = getEnchantmentLevel(mcData, 'depth_strider', enchantments)
    } else {
      this.depthStrider = 0
    }

    // extra elytra requirements
    const item = bot.inventory.slots[6]
    this.elytraEquipped = item != null && item.name === 'elytra'
  }

  apply (bot) {
    bot.entity.position = this.pos
    bot.entity.velocity = this.vel
    bot.entity.onGround = this.onGround
    bot.entity.isInWater = this.isInWater
    bot.entity.isInLava = this.isInLava
    bot.entity.lavaHeight = this.lavaHeight
    bot.entity.waterHeight = this.waterHeight
    bot.entity.swimHopY = this.swimHopY
    bot.entity.isInWeb = this.isInWeb
    bot.entity.isCollidedHorizontally = this.isCollidedHorizontally
    bot.entity.minorHorizontalCollision = this.minorHorizontalCollision
    bot.entity.isCollidedVertically = this.isCollidedVertically
    bot.entity.isSprinting = this.isSprinting
    bot.entity.mcaiCrouching = this.mcaiCrouching
    bot.entity.elytraFlying = this.elytraFlying
    bot.jumpTicks = this.jumpTicks
    bot.jumpQueued = this.jumpQueued
    bot.fireworkRocketDuration = this.fireworkRocketDuration
  }
}

module.exports = { Physics, PlayerState }
