import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Provider presets offered by `mcmate setup` (TASARIM §2, §19, §20).
// A preset becomes a `providers.<id>` entry in config.json. Only the NAME of the environment variable that holds a key
// is stored there; the key itself goes to the local .env file (mode 600).
// Base URLs of the OpenAI-compatible subscription plans follow the providers' public documentation; the wizard shows
// them as defaults the user can change, and docs/providers.md tells users to check the provider's page.
//
// subscriptionLogin presets use the user's own subscription login instead of an API key. They are opt-in: the user must
// type the confirmation phrase after reading the risk warning (§20 B). Antigravity has no preset on purpose (§20 C):
// it is used only as an MCP client or through the official `agy` CLI.

/**
 * Player adapter classes, one list for setup and doctor (= supervisor provider/roles.ts GATEWAY_PLAYER_ADAPTERS /
 * HARNESS_PLAYER_ADAPTERS; tools/test/g20-w11.test.mjs checks they stay equal).
 * Gateway: Chat Completions adapters served through the Anthropic translation gateway. Harness: the user's logged-in
 * harness runs as the player (Görev 15 EK 1).
 */
export const GATEWAY_PLAYER_ADAPTERS = Object.freeze(['openai-compatible', 'chatgpt-login', 'copilot-login'])
export const HARNESS_PLAYER_ADAPTERS = Object.freeze(['opencode-serve', 'codex-app-server'])

/** Exact phrase the user types to accept the subscription-login risk (same in every interface language). */
export const RISK_PHRASE = 'I understand'

const RAW_PRESETS = [
  { id: 'anthropic', kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY', keyPage: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'OPENAI_API_KEY', keyPage: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', kind: 'gemini', adapter: 'openai-compatible', apiKeyEnv: 'GEMINI_API_KEY', keyPage: 'https://aistudio.google.com/apikey' },
  { id: 'openrouter', kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', keyPage: 'https://openrouter.ai/keys' },
  { id: 'ollama', kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', keyPage: 'https://ollama.com/download', noKey: true },
  { id: 'commandcode', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'COMMANDCODE_API_KEY', baseUrl: 'https://api.commandcode.ai/provider/v1', keyPage: 'https://commandcode.ai', subscription: true },
  { id: 'opencode-zen', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'OPENCODE_API_KEY', baseUrl: 'https://opencode.ai/zen/v1', keyPage: 'https://opencode.ai/zen', subscription: true },
  { id: 'opencode-go', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'OPENCODE_API_KEY', baseUrl: 'https://opencode.ai/zen/go/v1', keyPage: 'https://opencode.ai/zen', subscription: true },
  { id: 'zai', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'ZAI_API_KEY', baseUrl: 'https://api.z.ai/api/coding/paas/v4', keyPage: 'https://z.ai', subscription: true },
  // Kimi Code plan: same variable and endpoint as supervisor/presets/providers/kimi.json (A33-3). The Moonshot
  // platform API (api.moonshot.ai/v1) is a separate product; add it with the `custom` preset.
  { id: 'kimi', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'KIMI_API_KEY', baseUrl: 'https://api.kimi.com/coding/v1', keyPage: 'https://platform.kimi.com', subscription: true },
  { id: 'minimax', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'MINIMAX_API_KEY', baseUrl: 'https://api.minimax.io/v1', keyPage: 'https://www.minimax.io', subscription: true },
  { id: 'custom', kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'CUSTOM_API_KEY', keyPage: '', needsBaseUrl: true },
  // Opt-in subscription logins (§20 B). No key is asked; `mcmate login --provider <id>` signs in later.
  { id: 'claude-subscription', kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: true, loginHint: 'claude' },
  { id: 'chatgpt-subscription', kind: 'openai', adapter: 'chatgpt-login', subscriptionLogin: true, loginHint: 'chatgpt' },
  { id: 'copilot-subscription', kind: 'custom', adapter: 'copilot-login', subscriptionLogin: true, loginHint: 'copilot' },
  // Installed harnesses run headless as the player with their own login (Görev 15 EK 1; experimental). No key is asked.
  { id: 'opencode', kind: 'custom', adapter: 'opencode-serve', noKey: true, harness: true, command: 'opencode', defaultModel: 'opencode/big-pickle', keyPage: 'https://opencode.ai/docs' },
  { id: 'codex', kind: 'openai', adapter: 'codex-app-server', noKey: true, harness: true, command: 'codex', keyPage: 'https://developers.openai.com/codex' },
]

/** Older answer files and configs wrote the wizard id 'command-code'; the preset id is now the supervisor's 'commandcode'. */
const PRESET_ALIASES = Object.freeze({ 'command-code': 'commandcode' })

/**
 * Görev 20 A6: subscription-plan rows (openai-compatible, with a key) come from supervisor/presets/providers/<id>.json
 * when that file is readable (single source with the supervisor); otherwise the rows above stay.
 */
function supervisorPresetDir() {
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  return [path.join(checkout, 'packages', 'supervisor', 'presets', 'providers'), path.join(checkout, 'supervisor', 'presets', 'providers')].find((d) => fs.existsSync(d))
}
export function withSupervisorPresets(rows, dir = supervisorPresetDir()) {
  if (!dir) return rows
  return rows.map((p) => {
    if (!p.subscription || p.adapter !== 'openai-compatible') return p
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, `${p.id}.json`), 'utf8'))
      if (j.id !== p.id || j.adapter !== 'openai-compatible' || typeof j.apiKeyEnv !== 'string' || typeof j.baseUrl !== 'string') return p
      return { ...p, kind: typeof j.kind === 'string' ? j.kind : p.kind, apiKeyEnv: j.apiKeyEnv, baseUrl: j.baseUrl }
    } catch { return p }
  })
}

export const PROVIDER_PRESETS = Object.freeze(withSupervisorPresets(RAW_PRESETS))

/** How the player runs (setup wizard first question): preset ids offered per mode. */
export const PLAYER_MODES = Object.freeze(['api-key', 'local', 'harness'])
export const HARNESS_CHOICES = Object.freeze({ opencode: 'opencode', codex: 'codex', 'claude-code': 'claude-subscription' })

export function findPreset(id) {
  return PROVIDER_PRESETS.find((p) => p.id === (PRESET_ALIASES[id] ?? id))
}

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Görev 21 EK 2: how each configured role signs in to its model (doctor and the private launcher show/use it).
 * Returns [{ role, provider, adapter, mode, keyEnv }] with mode 'api-key' | 'subscription' | 'harness' | 'none' and
 * keyEnv = NAME of the variable that must hold the key (values are never read here).
 * claude-agent follows supervisor provider/claude-agent.ts authEnv(): only `auth: 'api-key'` (or a baseUrl with a key)
 * passes a key to the child; anything else uses the subscription login.
 */
export function roleAuth(cfg) {
  const out = []
  for (const [role, r] of Object.entries(cfg?.roles ?? {})) {
    if (!r?.provider) continue
    const p = cfg?.providers?.[r.provider]
    let mode = 'none'
    let keyEnv = null
    if (p && HARNESS_PLAYER_ADAPTERS.includes(p.adapter)) mode = 'harness'
    else if (p?.adapter === 'claude-agent') {
      if (p.auth === 'api-key' || (p.baseUrl && p.apiKeyEnv)) { mode = 'api-key'; keyEnv = p.apiKeyEnv ?? 'ANTHROPIC_API_KEY' }
      else if (!p.baseUrl) mode = 'subscription'
    } else if (p && (p.subscriptionLogin || p.adapter === 'chatgpt-login' || p.adapter === 'copilot-login')) mode = 'subscription'
    else if (p?.apiKeyEnv) { mode = 'api-key'; keyEnv = p.apiKeyEnv }
    out.push({ role, provider: r.provider, adapter: p?.adapter ?? null, mode, keyEnv })
  }
  return out
}

/** True when the phrase matches RISK_PHRASE (surrounding spaces and letter case are ignored). */
export function riskAccepted(text) {
  return typeof text === 'string' && text.trim().toLowerCase() === RISK_PHRASE.toLowerCase()
}

/**
 * Builds the `providers.<id>` config entry for one preset. Throws on a missing base URL or an invalid env var name.
 * `acceptedAt` is stamped for subscription logins (the caller has already checked the risk phrase).
 */
export function providerEntry(preset, { apiKeyEnv, baseUrl, acceptedAt, command } = {}) {
  const e = { kind: preset.kind, adapter: preset.adapter }
  if (preset.harness) {
    const cmd = command ?? preset.command
    if (cmd && cmd !== preset.command) e.harness = { command: cmd }
    return e
  }
  if (preset.auth) e.auth = preset.auth
  if (!preset.noKey && !preset.subscriptionLogin) {
    const env = apiKeyEnv ?? preset.apiKeyEnv
    if (!ENV_NAME.test(String(env ?? ''))) throw new Error(`provider '${preset.id}': invalid environment variable name (${String(env ?? '').length} characters; write the NAME, never the key)`)
    e.apiKeyEnv = env
  }
  const url = baseUrl ?? preset.baseUrl
  if (url) e.baseUrl = url
  else if (preset.needsBaseUrl) throw new Error(`provider '${preset.id}' needs a base URL`)
  if (preset.subscriptionLogin) e.subscriptionLogin = { acceptedRisk: true, acceptedAt: acceptedAt ?? new Date().toISOString() }
  return e
}
