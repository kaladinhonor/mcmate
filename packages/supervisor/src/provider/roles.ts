// Role → provider/model resolution (TASARIM §2.1, §2.5). Reads only the English `roles` / `providers` settings
// (Task 12 B3a). Every provider a role names must be defined in `providers` (except the implicit test ids
// 'fake' / 'fake:<kind>'); there is no implicit claude-login default and no derivation from old Turkish-keyed
// fields: that mapping lives in the private one-off converter (private/legacy/convert-settings.mjs).
// Defaults: advisor follows player, researcher follows advisor, summarizer follows player.
import type { Registry, ProviderPlugin } from './registry.js'
import { requireSubscriptionOptIn } from './subscription.js'
import { applyProviderPreset } from './presets.js'
import { ROLES, type Effort, type ModelProvider, type ProviderConfig, type ProviderKind, type Role, type RoleConfig, type RolesConfig } from './types.js'

export interface ResolvedRole {
  provider: ProviderConfig & { id: string }
  model: string | 'auto'
  effort?: Effort
  autoUpgrade?: boolean
  /** 'roles' when set explicitly, or the role it follows. */
  source: 'roles' | Role
}
export type ResolvedRoles = Record<Role, ResolvedRole>

export interface RolesSource {
  roles?: RolesConfig
  providers?: Record<string, ProviderConfig>
}

export class RolesError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RolesError'
  }
}

const FAKE_ID = /^fake(?::(anthropic|openai|openrouter|gemini|ollama|custom))?$/

/**
 * Provider id → config. Order: explicit `providers[id]`; 'fake' / 'fake:<kind>' → implicit fake adapter (tests,
 * mixed pairings). Unknown id → RolesError.
 */
export function resolveProvider(id: string, providers: Record<string, ProviderConfig> = {}): ProviderConfig & { id: string } {
  const p = Object.prototype.hasOwnProperty.call(providers, id) ? providers[id] : undefined
  // Görev 20 A6: `preset` entries get the preset's endpoint / key env (explicit fields win); forbidden hosts are refused.
  if (p) return { ...applyProviderPreset(id, p), id }
  const f = FAKE_ID.exec(id)
  if (f) return { kind: (f[1] ?? 'custom') as ProviderKind, adapter: 'fake', id }
  const known = Object.keys(providers)
  throw new RolesError(`provider '${id}' not defined in providers (known: ${known.length ? known.join(', ') : 'none'})`)
}

function explicit(rc: RoleConfig, providers: Record<string, ProviderConfig>): ResolvedRole {
  const r: ResolvedRole = {
    provider: resolveProvider(rc.provider, providers),
    model: typeof rc.model === 'string' && rc.model.trim() ? rc.model.trim() : 'auto',
    source: 'roles',
  }
  if (rc.effort) r.effort = rc.effort
  if (rc.autoUpgrade !== undefined) r.autoUpgrade = rc.autoUpgrade
  return r
}

export function resolveRoles(a: RolesSource): ResolvedRoles {
  const providers = a.providers ?? {}
  const roles = a.roles ?? {}
  if (!roles.player) throw new RolesError('roles.player is not set (settings: roles.player = { provider, model })')
  const player = explicit(roles.player, providers)
  const follow = (r: ResolvedRole, from: Role): ResolvedRole => ({ ...r, provider: { ...r.provider }, source: from })
  const advisor = roles.advisor ? explicit(roles.advisor, providers) : follow(player, 'player')
  return {
    player,
    advisor,
    researcher: roles.researcher ? explicit(roles.researcher, providers) : follow(advisor, 'advisor'),
    summarizer: roles.summarizer ? explicit(roles.summarizer, providers) : follow(player, 'player'),
  }
}

/** Builds one provider instance per distinct provider id used by the roles (adapter looked up in the registry). */
export function createRoleProviders(resolved: ResolvedRoles, registry: Registry<ProviderPlugin>): Record<Role, ModelProvider> {
  const byId = new Map<string, ModelProvider>()
  const out = {} as Record<Role, ModelProvider>
  for (const role of ROLES) {
    const cfg = resolved[role].provider
    let p = byId.get(cfg.id)
    if (!p) {
      p = registry.require(cfg.adapter).create(cfg)
      byId.set(cfg.id, p)
    }
    out[role] = p
  }
  return out
}

/**
 * Görev 15: adapters whose player runs through the Anthropic translation gateway (player-gateway.ts): the Claude Agent
 * SDK loop stays, only the model call goes to the provider (experimental).
 */
export const GATEWAY_PLAYER_ADAPTERS: ReadonlySet<string> = new Set(['openai-compatible', 'chatgpt-login', 'copilot-login'])

/** Görev 15 EK 1: adapters that run the user's logged-in harness as the player (= provider/harness HARNESS_ADAPTERS). */
export const HARNESS_PLAYER_ADAPTERS: ReadonlySet<string> = new Set(['opencode-serve', 'codex-app-server'])

/**
 * The in-game player loop runs through the Claude Agent SDK (supervisor.ts): claude-agent directly, Chat Completions
 * adapters through the translation gateway (Görev 15). Other adapters (fake, cli-subprocess) refuse to start instead of
 * silently falling back to the machine's Claude login. A subscription-login player needs the opt-in (legacy private
 * config excepted). Returns a problem message or null.
 */
export function playerRoleProblem(resolved: ResolvedRoles): string | null {
  const p = resolved.player.provider
  // Görev 15 EK 1: harness adapters drive the player themselves (provider/harness/; experimental).
  if (HARNESS_PLAYER_ADAPTERS.has(p.adapter)) {
    const m = resolved.player.model
    return m === 'auto' || !m ? `roles.player: provider '${p.id}' (adapter ${p.adapter}) needs a concrete model (e.g. opencode/big-pickle), not 'auto'.` : null
  }
  if (p.adapter !== 'claude-agent' && !GATEWAY_PLAYER_ADAPTERS.has(p.adapter))
    return (
      `roles.player: provider '${p.id}' (adapter ${p.adapter}) cannot drive the in-game player; the player needs ` +
      `the claude-agent adapter or a Chat Completions adapter (openai-compatible, chatgpt-login, copilot-login).`
    )
  if (GATEWAY_PLAYER_ADAPTERS.has(p.adapter) && (resolved.player.model === 'auto' || !resolved.player.model))
    return `roles.player: provider '${p.id}' runs through the translation gateway and needs a concrete model name (not 'auto').`
  try {
    requireSubscriptionOptIn(p)
  } catch (e) {
    return `roles.player: ${(e as Error).message}`
  }
  return null
}

/** Non-blocking notice for the player role (experimental gateway path), or null. */
export function playerRoleNotice(resolved: ResolvedRoles): string | null {
  const p = resolved.player.provider
  if (HARNESS_PLAYER_ADAPTERS.has(p.adapter)) return `roles.player: experimental: player runs through your logged-in harness (provider '${p.id}', adapter ${p.adapter}).`
  if (!GATEWAY_PLAYER_ADAPTERS.has(p.adapter)) return null
  return `roles.player: experimental: non-Anthropic player via translation gateway (provider '${p.id}', adapter ${p.adapter}).`
}
