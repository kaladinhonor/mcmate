// Status/result views of the compact (fast) profile. Moved from mcp-server.ts (Gorev 16).
import { compactQuickStatus, storedFoodAdvice, roundDeep } from '../status-compact.js'
import { countSwallowed } from '../mcp-log.js'
import { fairStatusView } from '../fairplay.js'
import type { McpContext } from './context.js'

export function createStatusViews(ctx: McpContext) {
  // Gorev 18 A.3-4: the model sees hostiles behind walls only as heard (<=16 blocks, direction, no position); MCAI_FAIRPLAY=0 off.
  const statusView = (status: ReturnType<typeof ctx.rawBody.quickStatus>) => ctx.compactStatus ? compactWithStore(status) : fairStatusView(status)
  // Adds stored-food advice from the container memory (declared further down;
  // only called once the server runs).
  const compactWithStore = (status: ReturnType<typeof ctx.rawBody.quickStatus>) => {
    const out = compactQuickStatus(fairStatusView(status))
    try {
      const tip = storedFoodAdvice(status, ctx.memory.listContainers(undefined, 300))
      if (tip) out.advice = [tip, ...((out.advice as string[] | undefined) ?? [])].slice(0, 4)
    } catch (error) { countSwallowed('memory.storedFoodAdvice', error) /* plain advice */ }
    return out
  }
  const resultView = <T,>(value: T): T => ctx.compactStatus ? roundDeep(value) : value
  return { compactWithStore, resultView, statusView }
}
