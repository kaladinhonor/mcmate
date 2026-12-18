// executePrimitive dispatcher, cancellation and abortable sleep.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import { classifyActionError, classifyPathError } from '../mcp-guards.js'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { cancelWaitLegacy, now } from './shared.js'
import { runMovementPrimitive } from './primitives-movement.js'
import { runMiningPrimitive } from './primitives-mining.js'
import { runCraftingPrimitive } from './primitives-crafting.js'
import { runUsePrimitive } from './primitives-use.js'
import { runInteractPrimitive } from './primitives-interact.js'
import { runWorldPrimitive } from './primitives-world.js'
import { runTradePrimitive } from './primitives-trade.js'

export async function executePrimitive(body: MineflayerBody, action: PrimitiveAction): Promise<SkillResult> {
  const bot = body.requireBot()
  const startedAt = now()
  if (body.activeAction) {
    return body.fail(
      startedAt,
      'ACTION_IN_PROGRESS',
      `Cannot start ${action.type}; ${body.activeAction.skillId} has been active since ${body.activeAction.startedAt}`,
      true
    )
  }
  const quietLeft = body.quietUntil - Date.now()
  if (quietLeft > 0 && action.type !== 'wait') {
    return body.fail(startedAt, 'LOGIN_QUIET', `Login silence: no movement, chat or commands for ${Math.ceil(quietLeft / 1000)} more seconds after joining (anti-bot checks watch the first seconds). Observe only, then retry.`, true, { retryAfterMs: quietLeft })
  }
  const actionId = `${startedAt}-${Math.random().toString(36).slice(2)}`
  const controller = new AbortController()
  body.actionController = controller
  body.activeAction = { id: actionId, skillId: action.type, startedAt }
  const signal = controller.signal
  try {
    // Mineflayer mirrors the player's inventory into non-player windows and
    // can leave bot.inventory stale until that window closes. Primitive
    // actions below use canonical player-inventory slots/APIs (equip,
    // consume, craft, place, smelt, etc.), so never let them operate against
    // a stale bot.inventory snapshot. Generic window actions deliberately
    // keep the window open and use the mirrored range instead.
    const needsCanonicalPlayerInventory = new Set<PrimitiveAction['type']>([
      'goto_with_scaffold', 'mine', 'place', 'equip', 'equip_match',
      'use', 'use_item_on_block', 'hold_use_at_block', 'use_item_on_entity_at',
      'place_entity', 'write_book', 'attack', 'ranged_attack', 'craft',
      'smelt', 'brew_step', 'deposit', 'withdraw', 'consume', 'toss', 'fish',
      'tame_entity', 'trade', 'enchant', 'anvil_combine', 'elytra_fly_to'
    ])
    if (needsCanonicalPlayerInventory.has(action.type) && bot.currentWindow && bot.currentWindow !== bot.inventory) {
      await bot.closeWindow(bot.currentWindow)
      await bot.waitForTicks(1)
      body.throwIfAborted(signal)
    }
    // An elytra flight left running between calls owns the controls.
    if (body.activeFlight && action.type !== 'elytra_fly_to' && !['wait', 'look_at', 'chat'].includes(action.type)) {
      const phase = String((body.activeFlight as any).phase ?? '')
      if (phase === 'IDLE' || phase === 'FAIL') body.endFlight()
      else return body.fail(startedAt, 'ELYTRA_IN_FLIGHT', `An elytra flight is under way (${phase}); call navigation.elytra_fly_to again to keep flying or cancel_action to stop it`, true, { phase })
    }
    switch (action.type) {
      case 'flee':
      case 'approach_item':
      case 'swim_up':
      case 'escape_lava':
      case 'breathe':
      case 'goto':
      case 'goto_parkour':
      case 'goto_with_scaffold': {
        const result = await runMovementPrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
      case 'mine':
      case 'equip':
      case 'equip_match':
      case 'attack':
      case 'ranged_attack': {
        const result = await runMiningPrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
      case 'craft':
      case 'smelt':
      case 'brew_step': {
        const result = await runCraftingPrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
      case 'chat':
      case 'custom_payload':
      case 'wait':
      case 'use':
      case 'use_item_on_block':
      case 'hold_use_at_block':
      case 'use_item_on_entity_at':
      case 'place_entity':
      case 'update_sign':
      case 'write_book':
      case 'consume': {
        const result = await runUsePrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
      case 'place':
      case 'deposit':
      case 'withdraw':
      case 'interact_block':
      case 'interact_entity':
      case 'toss':
      case 'look_at':
      case 'whisper':
      case 'open_window_block':
      case 'window_transfer_item':
      case 'window_take_slot':
      case 'window_button':
      case 'window_click':
      case 'close_window': {
        const result = await runInteractPrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
      case 'fish':
      case 'sleep':
      case 'wake':
      case 'respawn':
      case 'mount':
      case 'dismount':
      case 'move_vehicle':
      case 'drive_vehicle_to':
      case 'tame_entity':
      case 'set_control':
      case 'elytra_fly_to': {
        const result = await runWorldPrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
      case 'trade':
      case 'enchant':
      case 'anvil_combine': {
        const result = await runTradePrimitive(body, bot, action, startedAt, signal)
        if (result) return result
        break
      }
    }
    return { ok: true, code: 'OK', message: `${action.type} executed`, startedAt, endedAt: now(), evidence: {}, retryable: false }
  } catch (error) {
    if (signal.aborted || body.isAbortError(error)) {
      return body.fail(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Action cancelled'), false)
    }
    const pathError = classifyPathError(error)
    if (pathError) return body.fail(startedAt, pathError.code, pathError.message, pathError.retryable)
    const known = classifyActionError(error)
    if (known) return body.fail(startedAt, known.code, known.message, known.retryable)
    // Keep the top frames: an unexpected library error is otherwise
    // impossible to trace from the skill log.
    const where = error instanceof Error ? (error.stack ?? '').split('\n').slice(1, 4).map((line) => line.trim().replace(/^at /, '').replace(/\(?file:\/\/\/[^)]*\/(dist|node_modules)\//, '$1/')).join(' < ') : undefined
    return body.fail(startedAt, 'EXECUTION_ERROR', error instanceof Error ? error.message : String(error), true, where ? { where, primitive: action.type } : { primitive: action.type })
  } finally {
    if (body.actionController === controller) body.actionController = undefined
    if (body.activeAction?.id === actionId) body.activeAction = null
  }
}

/** Gorev 20 A26(1): longest wait in cancelCurrentAction for the cancelled primitive to unwind. */
export const CANCEL_SETTLE_MS = 500

export async function cancelCurrentAction(body: MineflayerBody, reason = 'cancelled'): Promise<void> {
  const bot = body.requireBot()
  const activeType = body.activeAction?.skillId
  const activeId = body.activeAction?.id
  body.actionController?.abort(new Error(reason))
  try { body.activeFlight?.stop(reason) } catch { /* best effort */ }
  body.endFlight()
  try { (bot as any).hawkEye?.stop?.() } catch { /* best effort */ }
  try { (bot as any).hawkEye?.stopRadar?.() } catch { /* best effort */ }
  body.melee?.stop()
  try { bot.pathfinder.stop() } catch { /* best effort */ }
  // stop() is asynchronous inside mineflayer-pathfinder and can leave the
  // previous goal/control state alive until a later physics tick. A hard
  // cancellation must synchronously clear that goal as well, otherwise an
  // MCP timeout can return while the bot keeps walking in the background.
  try { bot.pathfinder.setGoal(null) } catch { /* best effort */ }
  try { bot.deactivateItem() } catch { /* best effort */ }
  // A running bot.dig ignores the abort signal: after a cancel / job timeout the hand dig went on for up to
  // ~20 s and every new primitive got ACTION_IN_PROGRESS (Gorev 5 P10, loop 1). stopDigging sends the vanilla
  // ABORT_DESTROY_BLOCK (face DOWN, digging.js patch) and rejects the pending dig. Old: MCAI_CANCEL_KEEP_DIG=1.
  if (process.env.MCAI_CANCEL_KEEP_DIG !== '1') {
    try { if ((bot as any).targetDigBlock) bot.stopDigging() } catch { /* best effort */ }
  }
  if (activeType === 'fish') {
    // Mineflayer's fishing task resolves/cancels when the bobber is reeled in.
    // There is no public stopFishing() API; activating the equipped rod again
    // is the same cancellation mechanism used by Mineflayer's own example.
    try { bot.activateItem() } catch { /* best effort */ }
  }
  try { bot.moveVehicle(0, 0) } catch { /* best effort */ }
  try { bot.clearControlStates() } catch { /* best effort */ }
  body.pushEvent('action_cancelled', reason)
  // Gorev 20 A26(1): the primitive clears activeAction only in its own finally, after the slow Mineflayer call it was
  // in (consume, openContainer, a lookAt) settles. Returning before that made the reflex's escape that starts right
  // after this call fail ACTION_IN_PROGRESS (then a 4 s backoff). Wait for it, bounded. Old: MCAI_CANCEL_WAIT_LEGACY=1.
  if (activeId && !cancelWaitLegacy()) {
    const deadline = Date.now() + CANCEL_SETTLE_MS
    while (body.activeAction?.id === activeId && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export async function abortableSleep(body: MineflayerBody, ms: number, signal: AbortSignal): Promise<void> {
  body.throwIfAborted(signal)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      error ? reject(error) : resolve()
    }
    const onAbort = (): void => finish(body.abortError(signal))
    const timer = setTimeout(() => finish(), Math.max(0, ms))
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
