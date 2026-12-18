// Subscription-login opt-in (TASARIM §20.B, owner decision EK 10).
// Using a consumer subscription (Claude login, ChatGPT/Codex sign-in, GitHub Copilot) from an automated bot
// may break the provider's terms. These adapters stay off unless the provider config carries
// `subscriptionLogin: { acceptedRisk: true }`; creation throws SubscriptionRiskError otherwise.
// Antigravity internal endpoints are never supported (no code path exists, TASARIM §20.C).
import type { ProviderConfig } from './types.js'

/** Exact warning shown at setup and in errors (EN). */
export const SUBSCRIPTION_RISK_WARNING =
  "This may violate the provider's terms of service. The risk is yours. Do not share the subscription or use it excessively."

export class SubscriptionRiskError extends Error {
  constructor(readonly providerId: string, readonly login: string) {
    super(
      `provider '${providerId}': ${login} subscription login is opt-in. ${SUBSCRIPTION_RISK_WARNING} ` +
        `To enable it, set providers.${providerId}.subscriptionLogin = { "acceptedRisk": true }.`,
    )
    this.name = 'SubscriptionRiskError'
  }
}

/** Configs derived from the legacy bot/ayarlar.json fields (the existing private claude-login setup). */
const legacyConfigs = new WeakSet<object>()

/** Marks a config object as derived from legacy fields (roles.ts). Grandfathered: no new opt-in needed. */
export function markLegacyConfig<T extends object>(cfg: T): T {
  legacyConfigs.add(cfg)
  return cfg
}

export function isLegacyConfig(cfg: object): boolean {
  return legacyConfigs.has(cfg)
}

/** True when the config uses a subscription login. */
export function usesSubscriptionLogin(cfg: Pick<ProviderConfig, 'adapter' | 'auth'>): string | null {
  if (cfg.adapter === 'claude-agent' && (cfg.auth ?? 'claude-login') === 'claude-login') return 'claude-login'
  if (cfg.adapter === 'chatgpt-login') return 'chatgpt-login'
  if (cfg.adapter === 'copilot-login') return 'copilot-login'
  return null
}

/** Throws SubscriptionRiskError unless the config opted in (or is the grandfathered legacy config). */
export function requireSubscriptionOptIn(cfg: ProviderConfig & { id: string }): void {
  const login = usesSubscriptionLogin(cfg)
  if (!login || isLegacyConfig(cfg)) return
  if (cfg.subscriptionLogin?.acceptedRisk === true) return
  throw new SubscriptionRiskError(cfg.id, login)
}
