// Built-in provider plugins (TASARIM §15): the one place where adapters are registered so roles.ts
// createRoleProviders() can build any configured adapter by id.
import { claudeAgentProviderPlugin } from './claude-agent.js'
import { cliSubprocessProviderPlugin } from './cli-subprocess.js'
import { codexAppServerProviderPlugin } from './harness/codex.js'
import { openCodeServeProviderPlugin } from './harness/opencode.js'
import { fakeProviderPlugin } from './fake.js'
import { openAiCompatibleProviderPlugin } from './openai-compatible/index.js'
import { Registry, type ProviderPlugin } from './registry.js'
import { subscriptionLoginPlugins } from './subscription-plugins.js'

export const BUILTIN_PROVIDER_PLUGINS: readonly ProviderPlugin[] = Object.freeze([
  fakeProviderPlugin,
  claudeAgentProviderPlugin,
  openAiCompatibleProviderPlugin,
  cliSubprocessProviderPlugin,
  ...subscriptionLoginPlugins,
  openCodeServeProviderPlugin,
  codexAppServerProviderPlugin,
])

/** New registry with every built-in provider adapter registered. */
export function createProviderRegistry(extra: readonly ProviderPlugin[] = []): Registry<ProviderPlugin> {
  const r = new Registry<ProviderPlugin>('provider')
  for (const p of [...BUILTIN_PROVIDER_PLUGINS, ...extra]) r.register(p)
  return r
}
