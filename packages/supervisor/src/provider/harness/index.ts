// Harness player selection (Task 15, EK 1): which `query()` drives the in-game player.
import { spawnSync } from 'node:child_process'
import { query, type Options, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { filterCliEnv, isSafeShellFile, resolveCommand, shellLine } from '../cli-subprocess.js'
import { resolveRoles } from '../roles.js'
import type { ProviderConfig, RolesConfig } from '../types.js'
import { CodexDriver } from './codex.js'
import { harnessOptions, OpenCodeDriver } from './opencode.js'
import type { HarnessDriver } from './driver.js'
import { harnessQuery } from './query-adapter.js'
import { catalogPricingFor } from '../catalog-hints.js'

/** Adapters that run a logged-in harness as the player (provider/types.ts AdapterId). */
export const HARNESS_ADAPTERS = ['opencode-serve', 'codex-app-server'] as const
export type HarnessAdapterId = (typeof HARNESS_ADAPTERS)[number]

export function isHarnessAdapter(a: unknown): a is HarnessAdapterId {
  return typeof a === 'string' && (HARNESS_ADAPTERS as readonly string[]).includes(a)
}

export function harnessDriverFor(cfg: ProviderConfig): HarnessDriver {
  const o = harnessOptions(cfg)
  if (cfg.adapter === 'opencode-serve') return new OpenCodeDriver(o)
  if (cfg.adapter === 'codex-app-server') return new CodexDriver(o)
  throw new Error(`adapter '${cfg.adapter}' is not a harness`)
}

type QueryFn = (args: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => Query

/**
 * The player's query function for these settings: the Agent SDK `query` unless `roles.player` uses a harness
 * adapter. Settings without roles (legacy / tests) keep the SDK.
 */
export function playerQuery(a: { roles?: RolesConfig; providers?: Record<string, ProviderConfig> }, log?: (o: Record<string, unknown>) => void): QueryFn {
  if (!a.roles?.player) return query
  let p: ProviderConfig & { id: string }
  try {
    p = resolveRoles({ roles: a.roles, providers: a.providers }).player.provider
  } catch (e) {
    // Unreachable after the start check (validate-config refuses unresolved roles). Not silent any more: the fallback
    // is the Agent SDK query, and which model process runs must be visible in the log.
    log?.({ t: 'player_roles_unresolved', msg: String((e as Error)?.message ?? e).slice(0, 200) })
    return query
  }
  if (!isHarnessAdapter(p.adapter)) return query
  const driver = harnessDriverFor(p)
  // Görev 20 A23(4): calls without a harness-reported cost (Codex) get the catalog price (MCMATE_PROVIDER_CATALOG=0: off).
  const pricingFor = (model: string) => catalogPricingFor({ name: p.id, kind: p.kind }, model)
  return (args) => harnessQuery(args, { driver, pricingFor, ...(log ? { log } : {}) })
}

export { harnessQuery } from './query-adapter.js'
export { McpGateway } from './mcp-gateway.js'

/**
 * Doctor / start check: the harness binary of a harness-adapter provider answers `--version` (15 s). Returns a
 * problem message or null (non-harness adapters: null). Never reads the harness's login files.
 */
export function harnessBinaryProblem(cfg: ProviderConfig & { id: string }, run: typeof spawnSync = spawnSync): string | null {
  if (!isHarnessAdapter(cfg.adapter)) return null
  const command = harnessOptions(cfg).command ?? (cfg.adapter === 'opencode-serve' ? 'opencode' : 'codex')
  const env = filterCliEnv(process.env)
  const { file, viaShell } = resolveCommand(command, env)
  // Same rule as spawnHarness / runCli (shellLine): the start check and the real start accept the same paths.
  if (viaShell && !isSafeShellFile(file)) return `providers.${cfg.id}.harness.command: unsafe characters`
  const r = viaShell ? run(shellLine(file, ['--version']), { shell: true, encoding: 'utf8', timeout: 15_000, windowsHide: true, env }) : run(file, ['--version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true, env })
  if (r.error || r.status !== 0 || !String(r.stdout ?? '').trim())
    return `roles.player: harness '${command}' (provider '${cfg.id}', adapter ${cfg.adapter}) not found or not runnable; install it or set providers.${cfg.id}.harness.command to its full path.`
  return null
}
