// MCP tool registration wrapper: output schema, metrics, plugin guard, NOT_CONNECTED gate.
// Moved from mcp-server.ts (Gorev 16); registration order is the call order in mcp-server.ts.
import { isPermanentStop } from '../kick-policy.js'
import { guardToolName } from '../plugin-mode.js'
import { SELF_QUIT_STATE } from '../self-quit.js'
import { PLUGIN_TOOL_NAMES, type GuardDecision } from '../plugin-mode.js'
import { envInt } from './util.js'
import { toolOutputSchemas } from './output-schemas.js'
import { keepObjectAdditionalProperties } from './json-schema.js'
import type { McpContext } from './context.js'

export function createToolRegistrar(ctx: McpContext) {
  const registeredTools = new Map<string, { disable(): void }>()
  // Tools that work from memory alone, without the Minecraft session.
  const offlineTools = new Set([
    'connection_status', 'recent_events', 'semantic_upsert', 'semantic_search', 'redstone_synthesize',
    'coordination_create_task', 'coordination_claim_task', 'coordination_list_tasks',
    'list_permissions', 'revoke_permission', 'find_location', 'export_locations_markdown',
    'list_skills', 'learning_status', 'list_projects', 'cancel_action',
    // Görev 28: the knowledge library needs no game session.
    'knowledge_obtain', 'minecraft_lookup', 'minecraft_library_add',
    ...(ctx.plugin.enabled ? PLUGIN_TOOL_NAMES : [])
  ])
  const toolConnectWaitMs = envInt('MCP_TOOL_CONNECT_WAIT_MS', 30_000, 0, 120_000)
  const notConnectedResult = () => ({
    isError: true,
    content: [{
      type: 'text' as const,
      text: JSON.stringify({
        ok: false,
        code: 'NOT_CONNECTED',
        state: ctx.connectionState,
        nextReconnectAt: ctx.nextReconnectAt ?? null,
        lastIssue: ctx.lastConnectionIssue ?? null,
        message: ctx.connectionState.startsWith('stopped')
          ? `Not in the game: ${ctx.connectionState}. The bot will not log in by itself; tell the humans (Discord).`
          : `Not in the game yet (${ctx.connectionState}); the login runs in the background. Use connection_status and try again later.`
      })
    }]
  })
  // Gorev 15 plugin mode: a permanent connection stop or a finished safe quit (self-quit, emergency quit) stops actions.
  const safeQuitDone = (): boolean => ctx.safeQuitResult !== undefined
  const syncPluginStop = (): void => {
    if (!ctx.pluginGuard) return
    const state = ctx.rawBody.getConnectionState() === 'connected' ? 'connected' : ctx.connectionState
    if (isPermanentStop(state)) ctx.pluginGuard.stop({ source: state === SELF_QUIT_STATE ? 'self_quit' : 'connection', reason: `connection ${state}`, permanent: true })
    else if (safeQuitDone()) ctx.pluginGuard.stop({ source: 'self_quit', reason: 'the bot logged out (safe quit)', permanent: true })
  }
  const pluginDeniedResult = (denied: GuardDecision) => ({
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(denied) }]
  })
  const registerTool = ((name: string, config: unknown, callback: (...args: any[]) => unknown) => {
    const outputSchema = toolOutputSchemas[name]
    if (!outputSchema) throw new Error(`MCP_OUTPUT_SCHEMA_MISSING: ${name}`)
    const configWithOutput = { ...(config as Record<string, unknown>), outputSchema }
    // zod 4: tools/list keeps the additionalProperties zod 3 + zod-to-json-schema wrote (see json-schema.ts).
    keepObjectAdditionalProperties((config as { inputSchema?: unknown }).inputSchema)
    keepObjectAdditionalProperties(outputSchema)
    const timed = ctx.metricsEnabled
      ? async (...args: any[]) => {
          const started = performance.now()
          try {
            const result = await callback(...args)
            let bytes: number | undefined
            try { bytes = Buffer.byteLength(JSON.stringify(result)) } catch { /* best effort */ }
            console.error(`[mcp] ${name} ${(performance.now() - started).toFixed(1)}ms${bytes == null ? '' : ` ${bytes}B`}`)
            return result
          } catch (error) {
            console.error(`[mcp] ${name} ${(performance.now() - started).toFixed(1)}ms ERROR`)
            throw error
          }
        }
      : callback
    const wrapped = async (...args: any[]) => {
      ctx.lastClientActivityAt = Date.now()
      if (ctx.pluginGuard) {
        syncPluginStop()
        // Gorev 26: the guard also reads the input (GUI lock: which skills a run_skill call would run).
        const denied = ctx.pluginGuard.check(guardToolName(name, args[0]), undefined, { tool: name, input: args[0] })
        if (denied) return pluginDeniedResult(denied)
      }
      if (!offlineTools.has(name) && ctx.rawBody.getConnectionState() !== 'connected') {
        // A login in flight (first start, scheduled reconnect firing) gets a
        // short grace so early calls do not fail needlessly; otherwise an
        // explicit NOT_CONNECTED with the state instead of a body exception.
        if (ctx.connectPromise) await Promise.race([ctx.connectPromise.catch(() => undefined), new Promise((resolveWait) => setTimeout(resolveWait, toolConnectWaitMs).unref())])
        if (ctx.rawBody.getConnectionState() !== 'connected') return notConnectedResult()
      }
      return timed(...args)
    }
    const handle = (ctx.server.registerTool as any)(name, configWithOutput, wrapped) as { disable(): void }
    registeredTools.set(name, handle)
    return handle
  }) as typeof ctx.server.registerTool
  return { registerTool, registeredTools }
}
