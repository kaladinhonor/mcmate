// "Logged in? yes/no" for subscription logins (TASARIM §20.B: doctor / models only report presence, never values).
// No network, no token values in the result: ChatGPT / Copilot look at the local secrets store, the Claude
// subscription at the official Claude Code CLI credentials file (existence only, the file is not read).
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChatGptCredentials } from './auth/chatgpt.js'
import type { CopilotCredentials } from './auth/copilot.js'
import { defaultSecretsFile, SecretsStore, SECRETS_KEYS } from './auth/store.js'
import { usesSubscriptionLogin } from './subscription.js'
import type { ProviderConfig } from './types.js'

export type SubscriptionLogin = 'claude-login' | 'chatgpt-login' | 'copilot-login'

export interface SubscriptionLoginStatus {
  login: SubscriptionLogin
  /** null: cannot tell locally (Claude Code on macOS keeps its login in the keychain). */
  loggedIn: boolean | null
  /** Epoch ms of the stored credential's expiry when known (ChatGPT access token, expiring GitHub tokens). */
  expiresAt?: number
  /** True when the provider config carries the opt-in. */
  optedIn: boolean
}

/**
 * Login status of one provider config, or null when it does not use a subscription login.
 * `secretsPath` defaults to the install's secrets file (auth/store.ts).
 */
export function subscriptionLoginStatus(
  cfg: Pick<ProviderConfig, 'adapter' | 'auth' | 'subscriptionLogin'> & { claudeProfileDir?: string },
  secretsPath: string = defaultSecretsFile(),
  o: { platform?: NodeJS.Platform; homedir?: string } = {},
): SubscriptionLoginStatus | null {
  const login = usesSubscriptionLogin(cfg) as SubscriptionLogin | null
  if (!login) return null
  const optedIn = cfg.subscriptionLogin?.acceptedRisk === true
  if (login === 'claude-login') {
    const home = cfg.claudeProfileDir ?? o.homedir ?? os.homedir()
    const file = existsSync(path.join(home, '.claude', '.credentials.json'))
    const platform = o.platform ?? process.platform
    return { login, loggedIn: file ? true : platform === 'darwin' ? null : false, optedIn }
  }
  const store = new SecretsStore(secretsPath)
  if (login === 'chatgpt-login') {
    const c = store.get<ChatGptCredentials>(SECRETS_KEYS.chatgpt)
    const ok = !!c && typeof c.access === 'string' && !!c.access && typeof c.refresh === 'string'
    return { login, loggedIn: ok, ...(ok && typeof c!.expires === 'number' ? { expiresAt: c!.expires } : {}), optedIn }
  }
  const c = store.get<CopilotCredentials>(SECRETS_KEYS.copilot)
  const ok = !!c && typeof c.github === 'string' && !!c.github
  return { login, loggedIn: ok, ...(ok && typeof c!.githubExpires === 'number' ? { expiresAt: c!.githubExpires } : {}), optedIn }
}
