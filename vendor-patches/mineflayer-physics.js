// SPDX-License-Identifier: MIT
// Modified copy of mineflayer 4.39.0 `lib/plugins/physics.js` (Copyright (c) 2015 Andrew Kelley, MIT License; full text in THIRD_PARTY_NOTICES.md).
// Changes for vanilla movement parity are marked with `mcai` comments and documented in vendor/yamalar/BENIOKU.md.
const { Vec3 } = require('vec3')
const assert = require('assert')
const math = require('../math')
const conv = require('../conversions')
const { performance } = require('perf_hooks')
const { createDoneTask, createTask } = require('../promise_utils')

const { Physics, PlayerState } = require('prismarine-physics')

module.exports = inject

const PI = Math.PI
const PI_2 = Math.PI * 2
const PHYSICS_INTERVAL_MS = 50
const PHYSICS_TIMESTEP = PHYSICS_INTERVAL_MS / 1000 // 0.05

function inject (bot, { physicsEnabled, maxCatchupTicks }) {
  // mcai (Grim TimerLimit): bursts of catch-up ticks after an event-loop stall look like a fast timer; drop them.
  const PHYSICS_CATCHUP_TICKS = maxCatchupTicks ?? Number(process.env.MCAI_CATCHUP_TICKS || 1)
  const world = { getBlock: (pos) => { return bot.blockAt(pos, false) } }
  const physics = Physics(bot.registry, world)

  const positionUpdateSentEveryTick = bot.supportFeature('positionUpdateSentEveryTick')
  const hasConfigurationState = bot.supportFeature('hasConfigurationState') // 1.20.2+

  bot.jumpQueued = false
  bot.jumpTicks = 0 // autojump cooldown

  const controlState = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false
  }
  let lastSentYaw = null
  let lastSentPitch = null
  let doPhysicsTimer = null
  let lastPhysicsFrameTime = null
  let shouldUsePhysics = false
  bot.physicsEnabled = physicsEnabled ?? true
  let deadTicks = 21

  const lastSent = {
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    onGround: false,
    time: 0,
    flags: { onGround: false, hasHorizontalCollision: false }
  }

  // This function should be executed each tick (every 0.05 seconds)
  // How it works: https://gafferongames.com/post/fix_your_timestep/

  // WARNING: THIS IS NOT ACCURATE ON WINDOWS (15.6 Timer Resolution)
  // use WSL or switch to Linux
  // see: https://discord.com/channels/413438066984747026/519952494768685086/901948718255833158
  let timeAccumulator = 0
  let catchupTicks = 0
  function doPhysics () {
    const now = performance.now()
    const deltaSeconds = (now - lastPhysicsFrameTime) / 1000
    lastPhysicsFrameTime = now

    timeAccumulator += deltaSeconds
    catchupTicks = 0
    while (timeAccumulator >= PHYSICS_TIMESTEP) {
      tickPhysics(now)
      timeAccumulator -= PHYSICS_TIMESTEP
      catchupTicks++
      if (catchupTicks >= PHYSICS_CATCHUP_TICKS) break
    }
    // Whole ticks past the cap are dropped, never replayed: the accumulator holds less than one tick here.
    timeAccumulator %= PHYSICS_TIMESTEP
  }

  // mcai (A01-1): Windows timers fire on a ~15.6 ms grid, so setInterval(50) callbacks came every 47-63 ms and
  // with the catch-up cap of 1 the bot ran at ~17.4 ticks/s (trace mean 57.4 ms). Scheduled loop instead: one
  // tick per callback, the next callback aimed at the absolute deadline base + k*50 ms, so early and late
  // callbacks cancel out (20 ticks/s). A callback late by less than a tick is followed by at most one immediate
  // catch-up tick; more than one tick behind the schedule (event-loop stall) re-bases at
  // "now": missed ticks are dropped, never sent as a burst (Grim Timer/TimerLimit). MCAI_TICK_SCHED=interval:
  // the old setInterval loop.
  const TICK_SCHEDULED = process.env.MCAI_TICK_SCHED !== 'interval'
  let tickBase = 0
  let tickIndex = 0
  let catchingUp = false
  function startPhysicsLoop () {
    if (!TICK_SCHEDULED) {
      lastPhysicsFrameTime = performance.now()
      doPhysicsTimer = setInterval(doPhysics, PHYSICS_INTERVAL_MS)
      return
    }
    tickBase = performance.now()
    tickIndex = 0
    catchingUp = false
    doPhysicsTimer = setTimeout(scheduledTick, PHYSICS_INTERVAL_MS)
  }
  function scheduledTick () {
    if (doPhysicsTimer === null) return // stopped (bot ended)
    try {
      tickPhysics(performance.now())
    } finally {
      if (doPhysicsTimer !== null) {
        tickIndex++
        let due = tickBase + (tickIndex + 1) * PHYSICS_INTERVAL_MS
        const now = performance.now()
        // At most ONE immediate catch-up tick after a late callback (two ticks back to back; Grim's Timer drift
        // of 120 ms flags a third), then re-base.
        if (now - due > PHYSICS_INTERVAL_MS || (now >= due && catchingUp)) { tickBase = now; tickIndex = 0; due = now + PHYSICS_INTERVAL_MS }
        catchingUp = now >= due
        doPhysicsTimer = setTimeout(scheduledTick, Math.max(0, due - now))
      }
    }
  }
  function stopPhysicsLoop () {
    if (doPhysicsTimer !== null) { clearInterval(doPhysicsTimer); clearTimeout(doPhysicsTimer) }
    doPhysicsTimer = null
  }

  // 1.21.2+ clients end every tick with a tick_end packet, sent after that tick's movement packet
  const sendsTickEnd = bot.supportFeature('sendsClientTickEndPacket')

  // 1.21.6+ (newPlayerInputPacket): the vanilla client sends ServerboundPlayerInputPacket every tick its key state
  // changed, before that tick's movement. Anti-cheats (Grim) predict movement from these keys; without them every
  // step looks like movement with no input ("Simulation" setbacks). mcai: all 7 keys, not only shift.
  const sendsPlayerInput = bot.supportFeature('newPlayerInputPacket')
  let lastSentInput = null
  // mcai (Grim MultiActionsC): while the player's own inventory is "open" on the server (a window-0 click
  // until its container_close, see inventory.js) the vanilla client has no movement input: opening a screen
  // releases every key. Simulate and report zero input for those ticks; the held controls resume afterwards.
  let windowSeenAt = 0
  let windowSeen = null
  function screenOpen () {
    if (bot.__mcaiInvOpen) return true
    if (pendingChats.length) return true // chat screen open (A04-4)
    const w = bot.currentWindow
    if (!w || process.env.MCAI_INV_CLOSE === '0') { windowSeen = null; return false }
    if (w !== windowSeen) { windowSeen = w; windowSeenAt = Date.now() }
    // Safety: a container a skill forgot to close must not freeze the player forever.
    return Date.now() - windowSeenAt < 30_000
  }
  function effectiveControls () {
    if (!screenOpen()) return controlState
    return { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false }
  }
  // Grim MultiActionsC/D judge clicks/closes by the last player_input the server received.
  bot.__mcaiInputMoving = () => {
    if (!sendsPlayerInput) return false
    const i = lastSentInput
    return Boolean(i && (i.forward || i.backward || i.left || i.right || i.jump || i.shift || i.sprint))
  }
  function sendPlayerInputIfChanged () {
    if (!sendsPlayerInput) return
    const controlState = effectiveControls()
    // mcai (Grim GroundSpoof/Simulation 0.42): a jump pressed and released between two ticks leaves
    // bot.jumpQueued set and the physics jumps on the next tick. The server must see the jump key held for
    // that tick (vanilla only jumps on a key that is down during the tick); a screen swallows it entirely.
    if (screenOpen()) bot.jumpQueued = false
    const queuedJump = process.env.MCAI_JUMPQ_LEGACY !== '1' && bot.jumpQueued
    const inputs = {
      forward: !!controlState.forward,
      backward: !!controlState.back,
      left: !!controlState.left,
      right: !!controlState.right,
      jump: !!controlState.jump || !!queuedJump,
      shift: !!controlState.sneak,
      sprint: !!controlState.sprint
    }
    if (lastSentInput && Object.keys(inputs).every((k) => inputs[k] === lastSentInput[k])) return
    lastSentInput = inputs
    bot._client.write('player_input', { inputs })
  }

  // Increment the yaw in baby steps so that notchian clients (not the server) can keep up.
  // mcai: advanced once per tick BEFORE the movement simulation, and the simulation uses this sent rotation:
  // the server/anti-cheat predicts movement from the rotation in the packet, not from the look target.
  let lookAdvancedThisTick = false
  // mcai (A04-3): a real client turns by whole mouse counts: every rotation change is a multiple of
  // g = (s*0.6+0.2)^3 * 8 * 0.15 degrees for its mouse sensitivity s (Grim AimProcessor and other aim checks
  // estimate s from that GCD). Upstream rounded the look target to 0.15 deg, but the per-tick clamp made the
  // big steps arbitrary floats (only 6% of 28-41 deg yaw steps on the lattice). Every sent step is now a whole
  // multiple of g, at most the per-tick ceiling; a zero step sends no rotation. s is fixed per account
  // (bot.__mcaiSensitivity, else derived from the username: humans do not change it between sessions).
  // OFF by default (Gorev 5 P3): 100% of steps on the lattice and Grim 2.3.74 has no GCD check, but the
  // escape scenario showed RotationPlace in 2 of 8 runs with it (0 of 17 without). MCAI_LOOK_GCD=1: on.
  const LOOK_GCD = process.env.MCAI_LOOK_GCD === '1'
  function lookGcdRad () {
    let s = Number(bot.__mcaiSensitivity)
    if (!(s >= 0 && s <= 1)) {
      let h = 0x811c9dc5
      for (const c of String(bot.username || '').toLowerCase()) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0 }
      s = 0.30 + 0.40 * (h / 4294967296)
    }
    const f = s * 0.6 + 0.2
    return f * f * f * 8 * 0.15 * PI / 180
  }
  bot.__mcaiLookGcdDeg = () => lookGcdRad() * 180 / PI
  /** A step of whole g units toward d (radians), never longer than max. */
  function gcdStep (d, max) {
    const g = lookGcdRad()
    let k = Math.round(d / g)
    const kMax = Math.floor(max / g + 1e-9)
    if (Math.abs(k) > kMax) k = Math.sign(k) * kMax
    return k * g
  }
  // mcai (Gorev 5 P8, Grim BadPacketsJ "Rotation in use item packet did not match tick rotation"): use_item carries
  // a rotation that must equal the rotation of that tick's movement packet (vanilla: same client tick, no mouse
  // move in between). Mineflayer wrote the look TARGET (bot.entity.yaw, wrapped / mid-turn) while the movement
  // packets carry the continuous, per-tick clamped sent rotation (360 deg or a turn step apart). At the start of
  // the tick the queued use_item now carries the rotation already sent, and that tick does not turn further
  // (one 50 ms pause of the turn). Old: MCAI_USE_ROT_LEGACY=1.
  const USE_ROT_SYNC = process.env.MCAI_USE_ROT_LEGACY !== '1'
  const PITCH_CLAMP = process.env.MCAI_PITCH_NO_CLAMP !== '1'
  let freezeLookThisTick = false
  function syncUseItemRotation (params, freeze) {
    if (!params || typeof params !== 'object') return
    if (lastSentYaw === null || lastSentYaw === undefined) lastSentYaw = bot.entity.yaw
    if (lastSentPitch === null || lastSentPitch === undefined) lastSentPitch = bot.entity.pitch
    if (freeze) freezeLookThisTick = true
    params.rotation = { x: Math.fround(conv.toNotchianYaw(lastSentYaw)), y: Math.fround(conv.toNotchianPitch(lastSentPitch)) }
  }
  function advanceLook () {
    if (freezeLookThisTick) { lookAdvancedThisTick = true; return }
    if (lastSentYaw === null || lastSentYaw === undefined) lastSentYaw = bot.entity.yaw
    if (lastSentPitch === null || lastSentPitch === undefined) lastSentPitch = bot.entity.pitch
    const dYaw = deltaYaw(bot.entity.yaw, lastSentYaw)
    const dPitch = bot.entity.pitch - (lastSentPitch || 0)
    // Vanilla doesn't clamp yaw, so we don't want to do it either
    const maxDeltaYaw = PHYSICS_TIMESTEP * physics.yawSpeed
    const maxDeltaPitch = PHYSICS_TIMESTEP * physics.pitchSpeed
    if (LOOK_GCD) {
      lastSentYaw += gcdStep(dYaw, maxDeltaYaw)
      const pitchStep = gcdStep(dPitch, maxDeltaPitch)
      if (Math.abs(lastSentPitch + pitchStep) <= PI / 2 + 1e-9) lastSentPitch += pitchStep
    } else {
      lastSentYaw += math.clamp(-maxDeltaYaw, dYaw, maxDeltaYaw)
      lastSentPitch += math.clamp(-maxDeltaPitch, dPitch, maxDeltaPitch)
    }
    lookAdvancedThisTick = true
  }

  function tickPhysics (now) {
    if (bot._client.state !== 'play') return // do nothing outside of the play state (e.g. server transfer configuration phase)
    const writesBefore = replyPositionWrites
    const answeredTeleport = flushReplies()
    // mcai (Grim Simulation after airborne teleports): with 26.3 the teleport reply is accept_teleportation alone
    // (it carries the position); the vanilla client then simulates AND sends this tick's movement. Skipping the
    // movement packet while still simulating put two ticks of fall into the next packet -> setback chain
    // (/tp in the air, every Grim setback mid-fall). Only a reply that wrote its own position_look still
    // takes this tick's position slot.
    const replyTookPositionSlot = process.env.MCAI_TP_SKIP_MOVE === '1' ? answeredTeleport : replyPositionWrites !== writesBefore
    freezeLookThisTick = false
    flushingReplies = true
    try { while (pendingActions.length) pendingActions.shift()() } finally { flushingReplies = false }
    flushChats()
    sendPlayerInputIfChanged()
    if (!bot.entity?.position || !Number.isFinite(bot.entity.position.x)) return // entity not ready
    if (bot.blockAt(bot.entity.position) != null) { // otherwise the chunk is unloaded: no simulation
      if (bot.physicsEnabled && shouldUsePhysics) {
        const simPrev = process.env.MCAI_SIM_YAW === 'prev'
        if (!simPrev) advanceLook()
        const state = new PlayerState(bot, effectiveControls())
        state.yaw = lastSentYaw ?? bot.entity.yaw
        state.pitch = lastSentPitch ?? bot.entity.pitch
        if (simPrev) advanceLook()
        physics.simulatePlayer(state, world).apply(bot)
        bot.emit('physicsTick')
        bot.emit('physicTick') // Deprecated, only exists to support old plugins. May be removed in the future
      }
      // mcai (Grim Simulation): LocalPlayer.sendIsSprintingIfNeeded - the sprint state the physics decided this
      // tick (it stops on a wall hit or when forward ends, restarts while the key is held) goes to the server
      // before the movement packet. Mineflayer only wrote it when control.sprint changed, so after a wall
      // bump the server kept predicting a sprint (0.13 vs 0.10 speed) and Grim flagged every tick.
      if (SPRINT_SYNC) syncSprinting()
      // Paper 26.3 accepts at most one position-bearing packet per client tick.
      // A queued teleport reply already sent position_look in this tick.
      if (shouldUsePhysics && !(bot.version === '26.3' && replyTookPositionSlot)) {
        updatePosition(now)
      }
    }
    if (sendsTickEnd) bot._client.write('tick_end', {})
  }

  // remove this when 'physicTick' is removed
  bot.on('newListener', (name) => {
    if (name === 'physicTick') console.warn('Mineflayer detected that you are using a deprecated event (physicTick)! Please use this event (physicsTick) instead.')
  })

  const SPRINT_SYNC = process.env.MCAI_SPRINT_LEGACY !== '1'
  let sentSprinting = false
  function syncSprinting () {
    const want = Boolean(bot.entity?.isSprinting)
    if (want === sentSprinting || !bot.entity) return
    sentSprinting = want
    const wasFlushing = flushingReplies
    flushingReplies = true // straight to the wire: this tick, before its movement packet
    try {
      bot._client.write('entity_action', { entityId: bot.entity.id, actionId: want ? 'start_sprinting' : 'stop_sprinting', jumpBoost: 0 })
    } finally { flushingReplies = wasFlushing }
  }
  bot._client.on('respawn', () => { sentSprinting = false; if (bot.entity) bot.entity.isSprinting = false })
  bot._client.on('login', () => { sentSprinting = false })

  function cleanup () {
    stopPhysicsLoop()
    cancelRespawnReply()
    clearTimeout(replyTimer)
    replyTimer = null
    pendingReplies.length = 0
    pendingActions.length = 0
    pendingChats.length = 0
  }

  function sendPacketPosition (position, onGround) {
    // sends data, no logic
    if (bot._client.state !== 'play') return
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) return
    const oldPos = new Vec3(lastSent.x, lastSent.y, lastSent.z)
    lastSent.x = position.x
    lastSent.y = position.y
    lastSent.z = position.z
    lastSent.onGround = onGround
    lastSent.flags = { onGround, hasHorizontalCollision: undefined } // 1.21.3+
    bot._client.write('position', lastSent)
    bot.emit('move', oldPos)
  }

  function sendPacketLook (yaw, pitch, onGround) {
    // sends data, no logic
    if (bot._client.state !== 'play') return
    const oldPos = new Vec3(lastSent.x, lastSent.y, lastSent.z)
    lastSent.yaw = yaw
    lastSent.pitch = pitch
    lastSent.onGround = onGround
    lastSent.flags = { onGround, hasHorizontalCollision: undefined } // 1.21.3+
    bot._client.write('look', lastSent)
    bot.emit('move', oldPos)
  }

  function sendPacketPositionAndLook (position, yaw, pitch, onGround) {
    // sends data, no logic
    if (bot._client.state !== 'play') return
    replyPositionWrites++
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) return
    const oldPos = new Vec3(lastSent.x, lastSent.y, lastSent.z)
    lastSent.x = position.x
    lastSent.y = position.y
    lastSent.z = position.z
    lastSent.yaw = yaw
    lastSent.pitch = pitch
    lastSent.onGround = onGround
    lastSent.flags = { onGround, hasHorizontalCollision: undefined } // 1.21.3+
    bot._client.write('position_look', lastSent)
    bot.emit('move', oldPos)
  }

  function deltaYaw (yaw1, yaw2) {
    let dYaw = (yaw1 - yaw2) % PI_2
    if (dYaw < -PI) dYaw += PI_2
    else if (dYaw > PI) dYaw -= PI_2

    return dYaw
  }

  // returns false if bot should send position packets
  function isEntityRemoved () {
    if (bot.isAlive === true) deadTicks = 0
    if (bot.isAlive === false && deadTicks <= 20) deadTicks++
    if (deadTicks >= 20) return true
    return false
  }

  // mcai (Gorev 22 E, Grim Simulation 0,0028/0,0024 x0,8 in koy-sekil A): Grim predicts only ticks that carry a
  // position. On 26.x a tick without one is merely noted at tick_end (CheckManagerListener CLIENT_TICK_END:
  // didLastMovementIncludePosition = false, no prediction), so the velocity Grim carries is the one after the last
  // position packet. When a drift ends, the client's next tick zeroes the leftover horizontal velocity (< 0.003,
  // LivingEntity.aiStep 9.0E-6, Grim PredictionEngine.applyMovementThreshold) without moving, sends nothing, and
  // Grim keeps e.g. 0.0028274 (= 0.0035343 x 0.8 in water). If the next movement is driven by something new (a
  // placed block turns the water current: push -0.014), Grim predicts stale + push = -0.0111726 against -0.014;
  // its 0.03 candidate (addZeroPointThreeToPossibilities) drops the horizontal push too. Offset 0.0028 then decays
  // x0.8 per tick (4-5 flags). A vanilla client stopping in water has the same gap. The first silent tick after a
  // tick that sent a position now sends the position anyway (an early vanilla 20-tick position reminder: no
  // movement), so Grim simulates the tick that zeroed the velocity (stale 0.0028 -> threshold -> 0 = actual 0) and
  // both sides carry 0. At most one extra packet per stop. Old: MCAI_SETTLE_REMINDER_LEGACY=1.
  const SETTLE_REMINDER = process.env.MCAI_SETTLE_REMINDER_LEGACY !== '1'
  let lastTickMoved = false
  function updatePosition (now) {
    // Only send updates for 20 ticks after death
    if (isEntityRemoved()) return
    // Don't send position with invalid coordinates (NaN after death)
    if (!Number.isFinite(bot.entity.position.x)) return

    if (!lookAdvancedThisTick) advanceLook()
    lookAdvancedThisTick = false

    const yaw = Math.fround(conv.toNotchianYaw(lastSentYaw))
    const pitch = Math.fround(conv.toNotchianPitch(lastSentPitch))
    const position = bot.entity.position
    const onGround = bot.entity.onGround

    // Only send a position update if necessary, select the appropriate packet
    const moved = lastSent.x !== position.x || lastSent.y !== position.y || lastSent.z !== position.z
    const positionUpdated = moved ||
      // Send a position update every second, even if no other update was made
      // This function rounds to the nearest 50ms (or PHYSICS_INTERVAL_MS) and checks if a second has passed.
      (Math.round((now - lastSent.time) / PHYSICS_INTERVAL_MS) * PHYSICS_INTERVAL_MS) >= 1000 ||
      (SETTLE_REMINDER && lastTickMoved)
    lastTickMoved = moved
    const lookUpdated = lastSent.yaw !== yaw || lastSent.pitch !== pitch

    if (positionUpdated && lookUpdated) {
      sendPacketPositionAndLook(position, yaw, pitch, onGround)
      lastSent.time = now // only reset if positionUpdated is true
    } else if (positionUpdated) {
      sendPacketPosition(position, onGround)
      lastSent.time = now // only reset if positionUpdated is true
    } else if (lookUpdated) {
      sendPacketLook(yaw, pitch, onGround)
    } else if (positionUpdateSentEveryTick || onGround !== lastSent.onGround) {
      // For versions < 1.12, one player packet should be sent every tick
      // for the server to update health correctly
      // For versions >= 1.12, onGround !== lastSent.onGround should be used, but it doesn't ever trigger outside of login
      bot._client.write('flying', {
        onGround: bot.entity.onGround,
        flags: { onGround: bot.entity.onGround, hasHorizontalCollision: undefined } // 1.21.3+
      })
    }

    lastSent.onGround = bot.entity.onGround // onGround is always set
  }

  bot.physics = physics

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

  bot.elytraFly = async () => {
    if (bot.entity.elytraFlying) {
      throw new Error('Already elytra flying')
    } else if (bot.entity.onGround) {
      throw new Error('Unable to fly from ground')
    } else if (bot.entity.isInWater) {
      throw new Error('Unable to elytra fly while in water')
    }

    const mcData = require('minecraft-data')(bot.version)
    if (getEffectLevel(mcData, 'Levitation', bot.entity.effects) > 0) {
      throw new Error('Unable to elytra fly with levitation effect')
    }

    const torsoSlot = bot.getEquipmentDestSlot('torso')
    const item = bot.inventory.slots[torsoSlot]
    if (item == null || item.name !== 'elytra') {
      throw new Error('Elytra must be equip to start flying')
    }
    bot._client.write('entity_action', {
      entityId: bot.entity.id,
      actionId: 'start_fall_flying',
      jumpBoost: 0
    })
  }

  bot.setControlState = (control, state) => {
    assert.ok(control in controlState, `invalid control: ${control}`)
    assert.ok(typeof state === 'boolean', `invalid state: ${state}`)
    if (controlState[control] === state) return
    controlState[control] = state
    if (control === 'jump' && state) {
      bot.jumpQueued = true
    } else if (control === 'sprint' && !SPRINT_SYNC) {
      bot._client.write('entity_action', {
        entityId: bot.entity.id,
        actionId: state ? 'start_sprinting' : 'stop_sprinting',
        jumpBoost: 0
      })
    } else if (control === 'sneak') {
      if (bot.supportFeature('newPlayerInputPacket')) {
        // In 1.21.6+, sneak is part of player_input; sent with every other key on the next tick
        // (a lone {shift} write would also clear forward/jump/sprint on the server).
      } else {
        // Legacy entity_action approach for older versions
        bot._client.write('entity_action', {
          entityId: bot.entity.id,
          actionId: state ? 'start_sneaking' : 'stop_sneaking',
          jumpBoost: 0
        })
      }
    }
  }

  bot.getControlState = (control) => {
    assert.ok(control in controlState, `invalid control: ${control}`)
    return controlState[control]
  }

  bot.clearControlStates = () => {
    for (const control in controlState) {
      bot.setControlState(control, false)
    }
  }

  bot.controlState = {}

  for (const control of Object.keys(controlState)) {
    Object.defineProperty(bot.controlState, control, {
      enumerable: true,
      get () {
        return controlState[control]
      },
      set (state) {
        bot.setControlState(control, state)
        return state
      }
    })
  }

  let lookingTask = createDoneTask()

  // mcai (Gorev 5 P8, Grim RotationPlace "post-flying"): a look finished as soon as the sent YAW reached the
  // target, the pitch could still be several 35-40 deg steps away (dig above the head, then place at the feet:
  // same yaw, ~100 deg pitch). block_place then left with a rotation whose ray missed the block. The task now
  // also waits for the sent pitch. Old: MCAI_LOOK_DONE_YAW=1.
  const LOOK_DONE_PITCH = process.env.MCAI_LOOK_DONE_YAW !== '1'
  bot.on('move', () => {
    if (!lookingTask.done && Math.abs(deltaYaw(bot.entity.yaw, lastSentYaw)) < 0.001 &&
      (!LOOK_DONE_PITCH || Math.abs(bot.entity.pitch - (lastSentPitch ?? bot.entity.pitch)) < 0.001)) {
      lookingTask.finish()
    }
  })

  bot._client.on('explosion', explosion => {
    // TODO: emit an explosion event with more info
    if (bot.physicsEnabled && bot.game.gameMode !== 'creative') {
      if (explosion.playerKnockback) { // 1.21.3+
        // Fixes issue #3635
        bot.entity.velocity.x += explosion.playerKnockback.x
        bot.entity.velocity.y += explosion.playerKnockback.y
        bot.entity.velocity.z += explosion.playerKnockback.z
      }
      if ('playerMotionX' in explosion) {
        bot.entity.velocity.x += explosion.playerMotionX
        bot.entity.velocity.y += explosion.playerMotionY
        bot.entity.velocity.z += explosion.playerMotionZ
      }
    }
  })

  bot.look = async (yaw, pitch, force) => {
    if (!lookingTask.done) {
      lookingTask.finish() // finish the previous one
    }
    lookingTask = createTask()

    // this is done to bypass certain anticheat checks that detect the player's sensitivity
    // by calculating the gcd of how much they move the mouse each tick
    if (LOOK_GCD) {
      // mcai (A04-3): the target sits on the account's g lattice relative to the last SENT rotation, so the
      // whole-g steps of advanceLook land on it exactly (and the look task finishes).
      const g = lookGcdRad()
      const fromYaw = lastSentYaw ?? bot.entity.yaw
      const fromPitch = lastSentPitch ?? bot.entity.pitch
      const yawTarget = fromYaw + Math.round(deltaYaw(yaw, fromYaw) / g) * g
      let kPitch = Math.round((pitch - fromPitch) / g)
      while (kPitch !== 0 && Math.abs(fromPitch + kPitch * g) > PI / 2 + 1e-9) kPitch -= Math.sign(kPitch)
      const pitchTarget = fromPitch + kPitch * g
      bot.entity.yaw = yawTarget
      bot.entity.pitch = pitchTarget
      // Already sent: nothing to turn (no rotation packet, no task that would wait for one).
      if (Math.abs(deltaYaw(yawTarget, fromYaw)) < 1e-9 && kPitch === 0) return
    } else {
      const sensitivity = conv.fromNotchianPitch(0.15) // this is equal to 100% sensitivity in vanilla
      const yawChange = Math.round((yaw - bot.entity.yaw) / sensitivity) * sensitivity
      const pitchChange = Math.round((pitch - bot.entity.pitch) / sensitivity) * sensitivity

      if (yawChange === 0 && pitchChange === 0) {
        return
      }

      bot.entity.yaw += yawChange
      bot.entity.pitch += pitchChange
      // mcai (Gorev 5 P11, Grim BadPacketsD "invalid pitch" 90.05): rounding the change to 0.15 deg steps
      // overshot straight down/up (escape looking at its feet); vanilla Entity.setXRot clamps to +-90.
      // Old: MCAI_PITCH_NO_CLAMP=1.
      if (PITCH_CLAMP) bot.entity.pitch = Math.max(-PI / 2, Math.min(PI / 2, bot.entity.pitch))
    }

    if (force) {
      // mcai: keep the sent yaw continuous (vanilla never wraps yRot); a wrapped atan2 value here was a
      // 360-degree jump for Grim AimModulo360.
      if (LOOK_GCD) { lastSentYaw = bot.entity.yaw; lastSentPitch = bot.entity.pitch; return }
      lastSentYaw = lastSentYaw === null || lastSentYaw === undefined ? yaw : lastSentYaw + deltaYaw(yaw, lastSentYaw)
      lastSentPitch = pitch
      return
    }

    await lookingTask.promise
  }

  bot.lookAt = async (point, force) => {
    const delta = point.minus(bot.entity.position.offset(0, bot.entity.eyeHeight, 0))
    const yaw = Math.atan2(-delta.x, -delta.z)
    const groundDistance = Math.sqrt(delta.x * delta.x + delta.z * delta.z)
    const pitch = Math.atan2(delta.y, groundDistance)
    await bot.look(yaw, pitch, force)
  }

  // 1.21.3+
  bot._client.on('player_rotation', (packet) => {
    bot.entity.yaw = conv.fromNotchianYaw(packet.yaw)
    bot.entity.pitch = conv.fromNotchianPitch(packet.pitch)
  })

  // player position and look (clientbound)
  // The vanilla client hands every play packet to the client thread, which drains the queue at the
  // start of a tick (PacketUtils.ensureRunningOnSameThread) and writes each reply as the packet is
  // handled. So a teleport is answered at most once per tick however fast the server sends them,
  // and replies to different packets (a pong, a teleport confirm) leave in packet arrival order.
  const pendingReplies = []
  let replyPositionWrites = 0
  // Vanilla tick order: replies to packets handled this tick (pong, teleport) -> input actions -> movement.
  const pendingActions = []
  let flushingReplies = false
  let replyTimer = null

  function flushReplies () {
    clearTimeout(replyTimer)
    replyTimer = null
    if (bot._client.state !== 'play') return false
    let answeredTeleport = false
    flushingReplies = true
    try {
      while (pendingReplies.length) {
        const reply = pendingReplies.shift()
        reply()
        answeredTeleport ||= reply.teleport === true
      }
    } finally {
      flushingReplies = false
    }
    return answeredTeleport
  }

  // mcai (Grim "Post"): the vanilla client sends action packets (swing/punch, digging, use, interact, held slot,
  // sprint/sneak action) while handling input at the START of a client tick, before that tick's movement packet.
  // Mineflayer wrote them whenever the calling code ran, i.e. after the movement packet of the current tick.
  const TICK_ACTION_PACKETS = new Set(['punch', 'arm_animation', 'swing', 'block_dig', 'player_action', 'use_item',
    'use_item_on', 'block_place', 'use_entity', 'interact', 'held_item_slot', 'entity_action', 'pick_item'])
  // mcai (Gorev 5 P8, Grim Post "attack v26.3" + PacketOrderB "post-attack"): 26.3 attacks with its own `attack`
  // packet (no longer use_entity). It went out at once while the following punch waited for the next tick, so
  // the server saw attack -> pong -> punch: the attack after the tick's movement (Post) and a non-async packet
  // between attack and swing (PacketOrderB). Queued like every other tick action, attack and punch leave
  // together at the start of the next tick. Also the other 26.3 names on Grim's Post list. Old: MCAI_ATTACK_IMMEDIATE=1.
  if (process.env.MCAI_ATTACK_IMMEDIATE !== '1') {
    for (const name of ['attack', 'pick_item_from_block', 'pick_item_from_entity', 'spectate', 'abilities']) TICK_ACTION_PACKETS.add(name)
  }
  if (process.env.MCAI_ACTIONS_IMMEDIATE !== '1') {
    const rawWrite = bot._client.write.bind(bot._client)
    bot._client.write = (name, params) => {
      if (TICK_ACTION_PACKETS.has(name) && bot._client.state === 'play' && doPhysicsTimer !== null && !flushingReplies) {
        if (name === 'use_item' && USE_ROT_SYNC) pendingActions.push(() => { syncUseItemRotation(params, true); rawWrite(name, params) })
        else if (name === 'block_place' && PLACE_PREDICT) pendingActions.push(() => { rawWrite(name, params); predictPlacement(params) })
        else pendingActions.push(() => rawWrite(name, params))
        return
      }
      if (name === 'use_item' && USE_ROT_SYNC && bot._client.state === 'play') syncUseItemRotation(params, false)
      const out = rawWrite(name, params)
      if (name === 'block_place' && PLACE_PREDICT && bot._client.state === 'play') predictPlacement(params)
      return out
    }
  }

  // mcai (Gorev 10 SU devam 2, Grim Simulation 0,007 x0,8 next to a waterfall, 60 min B' run 2026-12-16 01:49:36Z,
  // survival.build_emergency_shelter): the vanilla client places the block in its own level the moment it uses the
  // item (BlockItem.place -> ClientLevel.setBlock under BlockStatePredictionHandler), in handleKeybinds, before
  // that tick's travel(). Grim does the same: a legit block_place is queued and applied to its compensated world at
  // the next flying packet, before predicting that movement (CheckManagerListener.java:711 handleQueuedPlaces ->
  // BlockPlace.java:611 compensatedWorld.updateBlock). Mineflayer waited for the server's block_change, so the tick
  // that sent block_place (and the next one or two, until the server answers) still saw the old block. Replacing a
  // water cell next to the bot changes the flow around it: bot push 0,0119, Grim 0,0006 -> Simulation, and the
  // velocity difference then decays x0,8 per tick in water. Now, when block_place goes to the wire (tick start,
  // before the simulation), a full-cube block from the held item is written silently into the world column at
  // reference+face if that cell is replaceable (air/fluid) and outside the bot's box; the next server update for
  // that cell first restores the old state silently (so place_block.js still sees old -> new), and an unanswered
  // prediction is undone after PLACE_PREDICT_MS. Interactable references and replaceable reference blocks (vanilla
  // places INTO them) are not predicted; non-cube blocks only as below (Gorev 11). Old: MCAI_PLACE_PREDICT_LEGACY=1.
  const PLACE_PREDICT = process.env.MCAI_PLACE_PREDICT_LEGACY !== '1'
  const PLACE_PREDICT_MS = 2000
  // mcai (Gorev 11 madde 3): non-cube blocks get the state vanilla getStateForPlacement would give, so the predicted
  // collision box (slab, stairs, door, trapdoor, carpet, ladder; torches have none) matches Grim's from the same tick.
  //   slab: SlabBlock (clicked DOWN -> top, UP -> bottom, side -> cursorY > 0.5 ? top : bottom; waterlogged in a
  //     water SOURCE only, FluidState.getType() == WATER; an existing slab in the cell = double -> not predicted).
  //   stairs: StairBlock (facing = context.getHorizontalDirection(), half as slab top/bottom); the shape comes from
  //     neighbouring stairs (getStairsShape), so any horizontal stairs neighbour -> not predicted, otherwise straight.
  //   door: DoorBlock (both cells replaceable, sturdy floor, facing = horizontal direction, lower + upper, closed;
  //     hinge left: the closed shape depends on facing only). A powered door opens on placement (hasNeighborSignal),
  //     so a redstone component within 2 blocks of either cell -> not predicted.
  //   trapdoor: TrapDoorBlock (side face: facing = face, half = cursorY > 0.5 ? top : bottom; top/bottom face:
  //     facing = horizontal direction opposite, half = UP ? bottom : top; closed; same redstone rule as doors).
  //   torch: StandingAndWallBlockItem with a full-cube reference: UP -> standing, side -> wall_<torch> facing = face,
  //     DOWN or a fluid cell -> not predicted. ladder: side face only, facing = face. carpet: default state.
  // Everything else that is not a full cube (fences, walls, panes, bars, ... connect to their neighbours; beds,
  // chests, signs, plants, rails, ...) is still not predicted. Horizontal direction = Direction.fromYRot of the last
  // yaw sent (the server's yRot when it handles use_item_on). Old (full cubes only, Gorev 10):
  // MCAI_PLACE_PREDICT_SHAPES_LEGACY=1.
  const PLACE_PREDICT_SHAPES = process.env.MCAI_PLACE_PREDICT_SHAPES_LEGACY !== '1'
  const FACE_VECTORS = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)]
  const FACE_NAMES = ['down', 'up', 'north', 'south', 'west', 'east']
  const HORIZONTAL_BY_2D = ['south', 'west', 'north', 'east'] // Direction.from2DDataValue
  const OPPOSITE_FACE = { north: 'south', south: 'north', west: 'east', east: 'west' }
  const HORIZONTAL_VECTORS = FACE_VECTORS.slice(2)
  const REPLACEABLE_PREDICT = new Set(['air', 'cave_air', 'void_air', 'water', 'lava'])
  const AIR_PREDICT = new Set(['air', 'cave_air', 'void_air'])
  const REDSTONE_NEAR = /redstone|lever|_button$|pressure_plate|observer|daylight_detector|^target$|lectern|tripwire_hook|sculk_sensor|comparator|repeater|trapped_chest|lightning_rod/
  const TORCHES = new Set(['torch', 'soul_torch', 'redstone_torch', 'copper_torch'])
  const INTERACTABLE_REF = /table|chest|furnace|barrel|shulker|smoker|hopper|dispenser|dropper|anvil|beacon|loom|grindstone|stonecutter|lectern|cartography|enchanting|brewing|bell|door|gate|button|lever|_bed$|note_block|jukebox|composter|cauldron|respawn_anchor|repeater|comparator|daylight|command_block|structure|jigsaw|crafter|vault|trial_spawner|decorated_pot|bookshelf|cake|sign|campfire/
  const predictedPlaces = new Map() // key "x,y,z" -> { pos, oldStateId, group } (a door's two cells share one group)
  let PrismarineBlock = null
  const isFullCube = (block) => Boolean(block && block.boundingBox === 'block' && Array.isArray(block.shapes) && block.shapes.length === 1 &&
    block.shapes[0][0] === 0 && block.shapes[0][1] === 0 && block.shapes[0][2] === 0 && block.shapes[0][3] === 1 && block.shapes[0][4] === 1 && block.shapes[0][5] === 1)
  function setStateSilently (pos, stateId) {
    const column = bot.world?.getColumnAt?.(pos)
    if (!column) return false
    column.setBlockStateId(new Vec3(pos.x & 15, pos.y, pos.z & 15), stateId)
    return true
  }
  function endPrediction (key, restore) {
    const entry = predictedPlaces.get(key)
    if (!entry) return
    clearTimeout(entry.group.timer)
    // A door is one placement: the server's update for either cell (or a rejection, which only resends the clicked
    // and the lower cell) ends both; the other cell's own update, if it comes, then reads old -> new as usual.
    for (const cell of entry.group.cells) {
      if (predictedPlaces.get(cell.key) !== cell) continue
      predictedPlaces.delete(cell.key)
      if (restore) setStateSilently(cell.pos, cell.oldStateId)
    }
  }
  function horizontalDirection () {
    const yaw = lastSentYaw === null || lastSentYaw === undefined ? Math.fround(conv.toNotchianYaw(bot.entity.yaw)) : lastSent.yaw
    return HORIZONTAL_BY_2D[Math.floor(yaw / 90 + 0.5) & 3]
  }
  const nameAt = (pos) => bot.blockAt(pos, false)?.name
  function redstoneNear (cells) {
    for (const c of cells) {
      for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
        const n = nameAt(c.offset(dx, dy, dz))
        if (n && REDSTONE_NEAR.test(n)) return true
      }
    }
    return false
  }
  // [{ pos, block }] the vanilla client would write for this use_item_on, or null (no prediction).
  function placementPlan (def, dest, old, params) {
    PrismarineBlock ??= require('prismarine-block')(bot.registry)
    const plain = PrismarineBlock.fromStateId(def.defaultState, 0)
    if (isFullCube(plain)) return [{ pos: dest, block: plain }]
    if (!PLACE_PREDICT_SHAPES) return null
    const name = def.name
    const faceName = FACE_NAMES[params.direction]
    const sideFace = params.direction >= 2
    const cursorY = Number(params.cursorY)
    if (sideFace && !Number.isFinite(cursorY)) return null
    // SlabBlock / StairBlock: direction != DOWN && (direction == UP || clickLocation.y - pos.y <= 0.5) -> bottom.
    const topHalf = faceName === 'down' || (faceName !== 'up' && cursorY > 0.5)
    const waterSource = old.name === 'water' && String(old.getProperties().level) === '0'
    const make = (blockName, props) => PrismarineBlock.fromProperties(blockName, props, 0)
    if (name.endsWith('_slab')) {
      if (old.name === name) return null // would become double
      return [{ pos: dest, block: make(name, { type: topHalf ? 'top' : 'bottom', waterlogged: waterSource }) }]
    }
    if (name.endsWith('_stairs')) {
      if (HORIZONTAL_VECTORS.some((v) => nameAt(dest.plus(v))?.endsWith('_stairs'))) return null
      return [{ pos: dest, block: make(name, { facing: horizontalDirection(), half: topHalf ? 'top' : 'bottom', shape: 'straight', waterlogged: waterSource }) }]
    }
    if (name.endsWith('_door')) {
      const upper = dest.offset(0, 1, 0)
      const upperOld = bot.blockAt(upper, false)
      if (!upperOld || !REPLACEABLE_PREDICT.has(upperOld.name) || !isFullCube(bot.blockAt(dest.offset(0, -1, 0), false))) return null
      if (redstoneNear([dest, upper])) return null
      const props = { facing: horizontalDirection(), hinge: 'left', open: false, powered: false }
      return [{ pos: dest, block: make(name, { ...props, half: 'lower' }) }, { pos: upper, block: make(name, { ...props, half: 'upper' }), old: upperOld }]
    }
    if (name.endsWith('_trapdoor')) {
      if (redstoneNear([dest])) return null
      const facing = sideFace ? faceName : OPPOSITE_FACE[horizontalDirection()]
      const half = sideFace ? (cursorY > 0.5 ? 'top' : 'bottom') : (faceName === 'up' ? 'bottom' : 'top')
      return [{ pos: dest, block: make(name, { facing, half, open: false, powered: false, waterlogged: waterSource }) }]
    }
    if (TORCHES.has(name)) {
      if (!AIR_PREDICT.has(old.name) || faceName === 'down') return null
      if (faceName === 'up') return [{ pos: dest, block: plain }]
      const wallName = name.replace(/torch$/, 'wall_torch')
      const wall = bot.registry.blocksByName[wallName]
      if (!wall) return null
      const wallProps = { facing: faceName }
      if (wall.states?.some((s) => s.name === 'lit')) wallProps.lit = true
      return [{ pos: dest, block: make(wallName, wallProps) }]
    }
    if (name === 'ladder') {
      if (!sideFace) return null
      return [{ pos: dest, block: make(name, { facing: faceName, waterlogged: waterSource }) }]
    }
    if (name.endsWith('_carpet')) {
      const below = nameAt(dest.offset(0, -1, 0))
      if (!below || AIR_PREDICT.has(below)) return null
      return [{ pos: dest, block: plain }]
    }
    return null
  }
  function predictPlacement (params) {
    try {
      const held = params.hand === 1 ? bot.inventory?.slots?.[45] : bot.heldItem
      const def = held && bot.registry.blocksByName[held.name]
      const face = FACE_VECTORS[params.direction]
      if (!def || !face || !params.location || !bot.entity?.position) return
      const ref = new Vec3(params.location.x, params.location.y, params.location.z)
      const refBlock = bot.blockAt(ref, false)
      if (!isFullCube(refBlock) || INTERACTABLE_REF.test(refBlock.name)) return
      const dest = ref.plus(face)
      const old = bot.blockAt(dest, false)
      if (!old || !REPLACEABLE_PREDICT.has(old.name)) return
      const plan = placementPlan(def, dest, old, params)
      if (!plan) return
      // Vanilla isUnobstructed: the placed state's collision shape must not intersect the player.
      const p = bot.entity.position
      const hw = (bot.entity.width ?? 0.6) / 2
      const h = bot.entity.height ?? 1.8
      for (const cell of plan) {
        cell.key = `${cell.pos.x},${cell.pos.y},${cell.pos.z}`
        if (predictedPlaces.has(cell.key)) return
        for (const s of cell.block.shapes ?? []) {
          const d = cell.pos
          if (p.x + hw > d.x + s[0] && p.x - hw < d.x + s[3] && p.y + h > d.y + s[1] && p.y < d.y + s[4] && p.z + hw > d.z + s[2] && p.z - hw < d.z + s[5]) return
        }
      }
      const group = { cells: [], timer: null }
      for (const cell of plan) {
        const before = cell.old ?? old
        if (!setStateSilently(cell.pos, cell.block.stateId)) break
        const entry = { key: cell.key, pos: cell.pos, oldStateId: before.stateId, group }
        group.cells.push(entry)
        predictedPlaces.set(cell.key, entry)
      }
      if (!group.cells.length) return
      group.timer = setTimeout(() => endPrediction(group.cells[0].key, true), PLACE_PREDICT_MS)
      group.timer.unref?.()
    } catch { /* prediction is best effort; the server update still arrives */ }
  }
  if (PLACE_PREDICT) {
    bot._client.prependListener('block_change', (packet) => {
      if (predictedPlaces.size) endPrediction(`${packet.location.x},${packet.location.y},${packet.location.z}`, true)
    })
    bot._client.prependListener('multi_block_change', (packet) => {
      if (!predictedPlaces.size || !packet.chunkCoordinates) return
      const c = packet.chunkCoordinates
      for (const record of packet.records) {
        // Same decoding as blocks.js (usesMultiblockSingleLong + usesMultiblock3DChunkCoords).
        const r = typeof record === 'bigint' ? Number(record & 0xfffn) : Number(record)
        const x = c.x * 16 + ((r >> 8) & 15), y = c.y * 16 + (r & 15), z = c.z * 16 + ((r >> 4) & 15)
        endPrediction(`${x},${y},${z}`, true)
      }
    })
    const clearPredictions = () => { for (const key of [...predictedPlaces.keys()]) endPrediction(key, false) }
    bot._client.on('respawn', clearPredictions)
    bot._client.on('login', clearPredictions)
    bot._client.on('map_chunk', clearPredictions)
  }

  // mcai (Grim ChatC "Moving while chatting", experimental; A04-4): a vanilla player types in the chat screen,
  // and opening a screen releases every key, so a chat message or command never arrives while the server
  // still has movement keys / sprint / sneak from the last player_input. A chat packet written while the bot
  // moves is held: the "chat screen" zeroes the input (screenOpen), and the packet leaves at the start of the
  // first tick after the server has the idle input and the stop_sprinting (usually 2 ticks, at most
  // CHAT_MAX_WAIT_TICKS); then the held keys resume. An idle bot's chat goes out at once. MCAI_CHAT_STOP=0: old.
  const CHAT_PACKETS = new Set(['chat_message', 'chat_command', 'chat_command_signed'])
  const CHAT_MAX_WAIT_TICKS = 10
  const pendingChats = []
  let chatWaitTicks = 0
  function chatInputIdle () {
    return !(bot.__mcaiInputMoving && bot.__mcaiInputMoving()) && !sentSprinting
  }
  function flushChats () {
    if (!pendingChats.length) return
    if (!chatInputIdle() && ++chatWaitTicks < CHAT_MAX_WAIT_TICKS) return
    chatWaitTicks = 0
    // Tick actions held behind a screen packet go straight to the wire here (start of the tick, in order).
    const wasFlushing = flushingReplies
    flushingReplies = true
    try { while (pendingChats.length) pendingChats.shift()() } finally { flushingReplies = wasFlushing }
  }
  // mcai (Gorev 5 P8, Grim MultiActionsC "Clicked in inventory while moving" / D "Closed inventory while moving",
  // input=true): the strict profile paces window clicks (PacketPacer 90-150 ms, the outermost write wrapper).
  // inventory.js cleared its "inventory open" flag when it WROTE close_window, but a paced click + close still
  // waited in the pacer; the next tick sent the held movement keys and the click/close reached the server with
  // moving input. This layer sees the real wire order: a window_click/close_window that arrives while the server
  // still has movement input (or sprint) is held like a chat packet (the "screen" zeroes the input) and leaves at
  // the start of the first tick after the idle input; tick actions written meanwhile queue behind it
  // (equip -> place stays in order). MCAI_INV_HOLD=0: old.
  const CHAT_HOLD = process.env.MCAI_CHAT_STOP !== '0'
  const INV_HOLD = process.env.MCAI_INV_HOLD !== '0'
  const INV_PACKETS = new Set(['window_click', 'close_window'])
  if (CHAT_HOLD || INV_HOLD) {
    const chatWrite = bot._client.write.bind(bot._client)
    bot._client.write = (name, params) => {
      if (bot._client.state === 'play' && doPhysicsTimer !== null) {
        const screenPacket = (CHAT_HOLD && CHAT_PACKETS.has(name)) || (INV_HOLD && INV_PACKETS.has(name))
        if (screenPacket && (pendingChats.length || !chatInputIdle())) {
          pendingChats.push(() => chatWrite(name, params))
          return
        }
        if (INV_HOLD && pendingChats.length && !flushingReplies && TICK_ACTION_PACKETS.has(name)) {
          pendingChats.push(() => chatWrite(name, params))
          return
        }
      }
      return chatWrite(name, params)
    }
  }

  bot._replyOnNextTick = (reply) => {
    pendingReplies.push(reply)
    // While no tick is running (the login packet starts it) a reply waits at most one tick.
    if (doPhysicsTimer === null && replyTimer === null) replyTimer = setTimeout(flushReplies, PHYSICS_INTERVAL_MS)
  }
  // The teleport's state is applied as the packet arrives, like the handlers around it
  // (player_rotation, entity_velocity), so a later packet is not overwritten by an earlier teleport.
  // Only the reply waits for the next tick, carrying the values this teleport set.
  bot._client.on('position', (packet) => {
    // A newer teleport supersedes the one a deferred reply would answer.
    cancelRespawnReply()
    // Is this necessary? Feels like it might wrongly overwrite hitbox size sometimes
    // e.g. when crouching/crawling/swimming. Can someone confirm?
    bot.entity.height = 1.8

    const vel = bot.entity.velocity
    const pos = bot.entity.position
    let newYaw, newPitch

    // Note: 1.20.5+ uses a bitflags object, older versions use a bitmask number
    if (typeof packet.flags === 'object') {
      // Modern path with bitflags object
      // Velocity is only set to 0 if the flag is not set, otherwise keep current velocity
      vel.set(
        packet.flags.x ? vel.x : 0,
        packet.flags.y ? vel.y : 0,
        packet.flags.z ? vel.z : 0
      )
      // If flag is set, then the corresponding value is relative, else it is absolute
      pos.set(
        packet.flags.x ? (pos.x + packet.x) : packet.x,
        packet.flags.y ? (pos.y + packet.y) : packet.y,
        packet.flags.z ? (pos.z + packet.z) : packet.z
      )
      newYaw = (packet.flags.yaw ? conv.toNotchianYaw(lastSentYaw ?? bot.entity.yaw) : 0) + packet.yaw
      newPitch = (packet.flags.pitch ? conv.toNotchianPitch(lastSentPitch ?? bot.entity.pitch) : 0) + packet.pitch
    } else {
      // Legacy path with bitmask number
      // Velocity is only set to 0 if the flag is not set, otherwise keep current velocity
      vel.set(
        packet.flags & 1 ? vel.x : 0,
        packet.flags & 2 ? vel.y : 0,
        packet.flags & 4 ? vel.z : 0
      )
      // If flag is set, then the corresponding value is relative, else it is absolute
      pos.set(
        packet.flags & 1 ? (pos.x + packet.x) : packet.x,
        packet.flags & 2 ? (pos.y + packet.y) : packet.y,
        packet.flags & 4 ? (pos.z + packet.z) : packet.z
      )
      newYaw = (packet.flags & 8 ? conv.toNotchianYaw(lastSentYaw ?? bot.entity.yaw) : 0) + packet.yaw
      newPitch = (packet.flags & 16 ? conv.toNotchianPitch(lastSentPitch ?? bot.entity.pitch) : 0) + packet.pitch
    }

    bot.entity.yaw = conv.fromNotchianYaw(newYaw)
    bot.entity.pitch = conv.fromNotchianPitch(newPitch)
    // mcai (Grim Simulation setback loop): vanilla keeps LivingEntity.noJumpDelay across a teleport. Resetting
    // it let the bot jump on the first tick after every setback while Grim still waited out the 10-tick delay,
    // so each setback caused the next one (forward+jump under a low ceiling, 0.037 every tick -> kick).
    if (process.env.MCAI_TELEPORT_JUMP_RESET === '1') bot.jumpTicks = 0

    const teleportPos = pos.clone()
    const reply = () => answerTeleport(packet.teleportId, teleportPos, newYaw, newPitch)
    reply.teleport = true
    // Two teleports in one tick (join + /tp, say): only the newest one is awaited by the server. 26.3 kicks
    // ("Invalid move player packet received") when the stale one is still confirmed with its old position.
    // Older servers ignore a stale id, and every queued teleport keeps its reply, in arrival order.
    if (bot.supportFeature('teleportConfirmHasPosition')) {
      for (let i = pendingReplies.length - 1; i >= 0; i--) {
        if (pendingReplies[i].teleport) pendingReplies.splice(i, 1)
      }
    }
    bot._replyOnNextTick(reply)
  })

  function answerTeleport (teleportId, pos, yaw, pitch) {
    if (bot.supportFeature('teleportUsesOwnPacket')) {
      // 26.3+ (protocol 777): accept_teleportation echoes back the resolved position/rotation, not just the id
      // (the server kicks with "Failed to decode packet 'serverbound/minecraft:accept_teleportation'" otherwise).
      // Older versions only serialize teleportId, so the extra fields are ignored there.
      bot._client.write('teleport_confirm', { teleportId, x: pos.x, y: pos.y, z: pos.z, yRot: yaw, xRot: pitch })
    }

    const confirmMove = () => {
      shouldUsePhysics = true
      // mcai (Grim AimModulo360): unwrapped. fromNotchianYaw wraps into 0..2pi, so after a relative-rotation
      // setback the next rotation packet jumped by a multiple of 360 degrees from the yaw just confirmed.
      lastSentYaw = process.env.MCAI_YAW_WRAP === '1' ? conv.fromNotchianYaw(yaw) : Math.PI - yaw * Math.PI / 180
      lastSentPitch = conv.fromNotchianPitch(pitch)
      bot.emit('forcedMove')
    }

    // After death/respawn, delay the forced position_look response.
    // Sending it immediately causes "Invalid move player packet" kicks
    // on older servers, but the server needs it to complete the respawn.
    if (respawnTimer > 0 && Date.now() - respawnTimer < 2000) {
      respawnTimer = 0 // only delay once
      respawnReply = setTimeout(() => {
        respawnReply = null
        const completeRespawn = () => {
          sendPacketPositionAndLook(pos, yaw, pitch, false)
          confirmMove()
        }
        if (bot.version === '26.3') {
          // Keep the delayed reply inside a physics tick, before tick_end.
          // A timer callback can otherwise race that tick's normal position.
          completeRespawn.teleport = true
          bot._replyOnNextTick(completeRespawn)
        } else {
          completeRespawn()
        }
      }, 1500)
      return
    }

    // mcai: 26.3 accept_teleportation already carries the resolved position and rotation. A second
    // position_look with the same rotation is a "duplicate look" to Grim (AimDuplicateLook) and is not
    // sent by the vanilla 26.3 client (checked against Grim on Paper 26.3, 2026-12-14).
    if (!bot.supportFeature('teleportConfirmHasPosition') || process.env.MCAI_TELEPORT_ECHO === '1') sendPacketPositionAndLook(pos, yaw, pitch, false)
    else if (process.env.MCAI_TP_LASTSENT_LEGACY !== '1') {
      // mcai (Gorev 10 SU): vanilla handleMovePlayer does not touch LocalPlayer.xLast/yLast/zLast, so the next
      // sendPosition writes a position whenever the teleport target differs from the last position the client
      // sent, even without movement. Marking the target as already sent left a silent tick after every /tp and
      // Grim setback; Grim then predicted the next packet from rest (bubble column: Simulation 0.115 + setback
      // loop, notlar/gorev10/su/SONUC.md). Old: MCAI_TP_LASTSENT_LEGACY=1.
      lastSent.yaw = yaw; lastSent.pitch = pitch; lastSent.onGround = false
    } else { lastSent.x = pos.x; lastSent.y = pos.y; lastSent.z = pos.z; lastSent.yaw = yaw; lastSent.pitch = pitch; lastSent.onGround = false; lastSent.time = performance.now() }
    confirmMove()
  }

  bot.waitForTicks = async function (ticks) {
    if (ticks <= 0) return
    await new Promise((resolve, reject) => {
      // Assuming 20 ticks per second, add extra time for lag
      const timeout = setTimeout(() => {
        bot.removeListener('physicsTick', tickListener)
        reject(new Error(`Timeout waiting for ${ticks} ticks after ${(ticks * 50 + 5000)}ms`))
      }, ticks * 50 + 5000) // 50ms per tick + 5s buffer

      const tickListener = () => {
        ticks--
        if (ticks === 0) {
          clearTimeout(timeout)
          bot.removeListener('physicsTick', tickListener)
          resolve()
        }
      }

      bot.on('physicsTick', tickListener)
    })
  }

  let respawnTimer = 0
  // The deferred respawn reply answers one teleport of the current play session. The server only
  // accepts a reply to its latest teleport, and once the client leaves play (start_configuration)
  // or a new session begins (login) the position it carries means nothing to the server and the
  // play-state packet cannot be written anyway.
  let respawnReply = null
  function cancelRespawnReply () {
    clearTimeout(respawnReply)
    respawnReply = null
  }
  bot.on('mount', () => { shouldUsePhysics = false })
  bot.on('death', () => {
    shouldUsePhysics = false
    respawnTimer = Date.now()
    // mcai (Gorev 10): the vanilla death screen is a Screen, and opening one releases every key
    // (KeyMapping.releaseAll). Keys held through death kept forward+jump pressed after respawn and the
    // first setback there turned into a setback every tick (notlar/gorev10/su/olcum/uz1: 4449 in 300 s).
    // Old: MCAI_DEATH_KEYS_LEGACY=1.
    if (process.env.MCAI_DEATH_KEYS_LEGACY !== '1') {
      for (const key of Object.keys(controlState)) controlState[key] = false
    }
  })
  bot.on('respawn', () => {
    shouldUsePhysics = false
    // A teleport queued before the respawn positioned the bot in the old world; answering it now
    // would turn physics back on before the server has placed the bot in the new one. Pongs stay
    // queued, as transaction-ordering anticheats expect every ping answered in order.
    for (let i = pendingReplies.length - 1; i >= 0; i--) {
      if (pendingReplies[i].teleport) pendingReplies.splice(i, 1)
    }
  })
  bot.on('login', () => {
    shouldUsePhysics = false
    cancelRespawnReply()
    // A reply still queued here belongs to the world the bot just left, and its id means nothing
    // to the server it is about to talk to.
    pendingReplies.length = 0
    if (doPhysicsTimer === null) startPhysicsLoop()
  })
  // A proxy (e.g. Velocity) transferring us to another server makes the client
  // re-enter the configuration phase, during which play-state movement packets
  // are not allowed. Physics is re-enabled by the position packet handler once
  // the server finishes configuration and play resumes.
  if (hasConfigurationState) {
    bot._client.on('start_configuration', () => {
      shouldUsePhysics = false
      cancelRespawnReply()
    })
  }
  // Replies queued in play are meaningless once the client leaves it (e.g. reconfiguration).
  bot._client.on('state', (state) => {
    if (state !== 'play') pendingReplies.length = 0
  })
  bot.on('end', cleanup)
}
