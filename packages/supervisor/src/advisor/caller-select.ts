// Görev 18 (K4 bulgusu): danışman rolü Anthropic dışı bir sağlayıcıdaysa (openai-compatible vb.) kendi başına modda da
// sağlayıcının kendi complete() yolu kullanılır. Önceden danışman her zaman Claude Agent SDK'yla (sdkCagirici) çağrılıyordu:
// çeviri geçidi yalnız oyuncuya kurulduğu için model adı ("deepseek/...") doğrudan Claude Code'a gidiyor ve her danışma
// "There's an issue with the selected model" ile düşüyordu. claude-agent danışman (Sonnet; araştırmalı danışma) değişmedi.
// Görev 20 A5: harness / CLI adaptörleri (opencode-serve, codex-app-server, cli-subprocess) de kendi complete() yollarını
// kullanır (önceden SDK'ya düşüp rol modelini, ör. `opencode/big-pickle`, Claude CLI'ya veriyordu). claude-agent danışman
// sağlayıcı ayarını (auth / apiKeyEnv / baseUrl) korur: SDK çağırıcısı o ayarla kurulan ClaudeAgentProvider'ı kullanır.
// Eski yol: MCMATE_ADVISOR_HARNESS_SDK=1 (harness / CLI danışman yine SDK'ya gider).
import type { query } from '@anthropic-ai/claude-agent-sdk'
import { BOT_DIR } from '../config.js'
import { ClaudeAgentProvider } from '../provider/claude-agent.js'
import { resolveRoles, type RolesSource } from '../provider/roles.js'
import { createProviderRegistry } from '../provider/builtin.js'
import type { ProviderPlugin, Registry } from '../provider/registry.js'
import { ADVISOR_DISABLED_REASON, advisorDisabledReason, saglayiciCagirici, sdkCagirici, type Cagirici } from './prompt.js'

export { ADVISOR_DISABLED_REASON, advisorDisabledReason }

/**
 * 'disabled' (release fix 26, class 5): the roles could not be resolved, so no advisor call is made at all. Before, a
 * broken role (a provider id that is not defined, say) silently selected 'sdk': consultations went out on the machine's
 * default Claude login, a different and possibly paid identity than the one the settings name.
 * Old behaviour: MCMATE_ADVISOR_ROLE_FALLBACK=1.
 */
export type AdvisorCallerKind = 'sdk' | 'provider' | 'disabled'

/** Role configuration problem that keeps the advisor closed, or null (no roles block at all is the legacy default, not a problem). */
export function advisorRoleProblem(source: RolesSource): string | null {
  if (!source.roles?.player) return null
  try {
    resolveRoles(source)
    return null
  } catch (e) {
    return String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 200) || 'roles could not be resolved'
  }
}

const roleFallback = (env: NodeJS.ProcessEnv): boolean => env.MCMATE_ADVISOR_ROLE_FALLBACK === '1'
const reported = new Set<string>()

/** A caller that never reaches a provider: every call fails with the configuration error. */
function refusingCaller(problem: string): Cagirici {
  const c: Cagirici = async () => {
    throw new Error(`advisor_config: ${problem}`)
  }
  Object.defineProperty(c, ADVISOR_DISABLED_REASON, { value: problem, enumerable: true })
  return c
}

const HARNESS_CLI_ADAPTERS = new Set(['cli-subprocess', 'opencode-serve', 'codex-app-server'])

/**
 * Which caller the advisor role needs; 'sdk' when roles are missing or the advisor is a claude-agent provider,
 * 'disabled' when the roles are set but cannot be resolved (fail closed; see AdvisorCallerKind).
 */
export function advisorCallerKind(source: RolesSource, env: NodeJS.ProcessEnv = process.env): AdvisorCallerKind {
  if (!source.roles?.player) return 'sdk'
  try {
    const adapter = resolveRoles(source).advisor.provider.adapter
    if (adapter === 'claude-agent') return 'sdk'
    if (HARNESS_CLI_ADAPTERS.has(adapter) && env.MCMATE_ADVISOR_HARNESS_SDK === '1') return 'sdk'
    return 'provider'
  } catch {
    // Reported by selectAdvisorCaller (console + the advisor's `yapilandirma` log line); here only the decision.
    return roleFallback(env) ? 'sdk' : 'disabled'
  }
}

export function selectAdvisorCaller(
  source: RolesSource,
  o: { cwd?: string; registry?: Registry<ProviderPlugin>; sdk?: () => Cagirici; env?: NodeJS.ProcessEnv; queryImpl?: typeof query } = {},
): { kind: AdvisorCallerKind; caller: Cagirici; problem?: string } {
  const env = o.env ?? process.env
  const kind = advisorCallerKind(source, env)
  if (kind === 'disabled') {
    const problem = advisorRoleProblem(source) ?? 'roles could not be resolved'
    if (!reported.has(problem)) {
      reported.add(problem)
      console.error(`advisor disabled: role configuration error: ${problem}`)
    }
    return { kind, caller: refusingCaller(problem), problem }
  }
  if (kind === 'provider') {
    const provider = resolveRoles(source).advisor.provider
    return { kind, caller: saglayiciCagirici((o.registry ?? createProviderRegistry()).require(provider.adapter).create(provider)) }
  }
  if (o.sdk) return { kind, caller: o.sdk() }
  // claude-agent advisor: keep its auth / key env / gateway URL (authEnv) instead of the bare default login.
  let advisorCfg: ReturnType<typeof resolveRoles>['advisor']['provider'] | undefined
  try {
    const p = source.roles?.player ? resolveRoles(source).advisor.provider : undefined
    if (p?.adapter === 'claude-agent') advisorCfg = p
  } catch (e) {
    // Only reachable with MCMATE_ADVISOR_ROLE_FALLBACK=1 (otherwise the selection above is 'disabled'): the old
    // default-login fallback, now said out loud.
    advisorCfg = undefined
    console.error(`advisor: roles could not be resolved (${String((e as Error)?.message ?? e).slice(0, 200)}); MCMATE_ADVISOR_ROLE_FALLBACK=1 keeps the default Claude login`)
  }
  if (!advisorCfg) return { kind, caller: sdkCagirici({ cwd: o.cwd, ...(o.queryImpl ? { queryImpl: o.queryImpl } : {}) }) }
  const provider = new ClaudeAgentProvider({
    kind: advisorCfg.kind,
    auth: advisorCfg.auth,
    apiKeyEnv: advisorCfg.apiKeyEnv,
    baseUrl: advisorCfg.baseUrl,
    // Görev 21 EK 6: 1 sa önbellek ayarı oyuncuyla aynı (yalnız api-key'de etkili).
    ...((source as { session?: { promptCache1h?: unknown } }).session?.promptCache1h === true ? { promptCache1h: true } : {}),
    cwd: o.cwd ?? BOT_DIR,
    ...(o.env ? { env: o.env } : {}),
    ...(o.queryImpl ? { queryImpl: o.queryImpl } : {}),
  })
  return { kind, caller: sdkCagirici({ provider }) }
}
