import type { EventEmitter } from 'node:events'
import type { createRequire } from 'node:module'

type NodeRequire = ReturnType<typeof createRequire>

interface MineflayerTask<T = unknown> {
  done: boolean
  promise: Promise<T>
  cancel(error: unknown): void
  finish(result: T): void
}

interface PromiseUtilsModule {
  createTask<T = unknown>(): MineflayerTask<T>
  onceWithCleanup: (...args: any[]) => Promise<unknown[]>
  once: (...args: any[]) => Promise<unknown[]>
  withTimeout: <T>(promise: Promise<T>, timeout: number) => Promise<T>
  __mcAgentTimerFix?: boolean
}

/**
 * Mineflayer's current promise helpers create timeout promises with `sleep()`.
 * When the awaited event/promise succeeds early, those sleep timers remain
 * referenced until their original deadline. Long GUI-heavy runs therefore
 * leave many 20s timers behind and short-lived CLI/test processes can linger
 * long after a clean disconnect.
 *
 * This compatibility shim preserves the public/internal helper semantics while
 * making the timeout handles cancellable. It is installed before Mineflayer is
 * required so its plugins capture these corrected functions at load time.
 */
export function installMineflayerPromiseTimerFix(requireFn: NodeRequire): void {
  const helpers = requireFn('mineflayer/lib/promise_utils.js') as PromiseUtilsModule
  if (helpers.__mcAgentTimerFix) return

  helpers.onceWithCleanup = function onceWithCleanup(
    emitter: EventEmitter,
    event: string | symbol,
    options: { timeout?: number; checkCondition?: (...data: unknown[]) => unknown; signal?: AbortSignal } = {}
  ): Promise<unknown[]> {
    const { timeout = 0, checkCondition, signal } = options
    const task = helpers.createTask<unknown[]>()

    const onEvent = (...data: unknown[]): void => {
      if (typeof checkCondition === 'function') {
        let matches: unknown
        try { matches = checkCondition(...data) } catch (error) { task.cancel(error); return }
        if (!matches) return
      }
      task.finish(data)
    }

    emitter.addListener(event, onEvent)
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined

    if (signal) {
      const abortError = (): Error => signal.reason instanceof Error
        ? signal.reason
        : new Error(`Waiting for event ${String(event)} was aborted`)
      if (signal.aborted) task.cancel(abortError())
      else {
        onAbort = () => task.cancel(abortError())
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    if (typeof timeout === 'number' && timeout > 0) {
      const timeoutError = new Error(`Event ${String(event)} did not fire within timeout of ${timeout}ms`)
      timer = setTimeout(() => {
        if (!task.done) task.cancel(timeoutError)
      }, timeout)
    }

    task.promise.catch(() => {}).finally(() => {
      emitter.removeListener(event, onEvent)
      if (timer) clearTimeout(timer)
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
    })
    return task.promise
  }

  helpers.once = function once(emitter: EventEmitter, event: string | symbol, timeout = 20_000): Promise<unknown[]> {
    return helpers.onceWithCleanup(emitter, event, { timeout })
  }

  helpers.withTimeout = async function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Promise timed out.')), timeout)
    })
    try {
      return await Promise.race([promise, timeoutPromise])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  helpers.__mcAgentTimerFix = true
}
