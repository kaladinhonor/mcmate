// Görev 39: what the setup wizard knows about keys, without a model call.
//   maskSecret      "sk-ant-…abcd": the only form a key is ever shown in
//   looksLikeKey    a pasted key in the wrong field (the variable-name field of the advanced settings)
//   mayBeKey        the same, or a value that starts like a key (masking while typing)
//   looksLikeKeyName the key's NAME from the provider's console ("mcmate-agent") pasted where the key belongs
//   checkKey        the provider's model list (free: no tokens are used): does the key work, and which models it offers
// A key never appears in an error, a log line or a return value.

/** Prefixes kept visible in the masked form (longest first). */
const PREFIXES = ['sk-ant-api03-', 'sk-ant-', 'sk-or-v1-', 'sk-proj-', 'sk-', 'AIza', 'gsk_', 'xai-']

/** "sk-ant-…abcd"; short or unknown values: "••••••••…abcd" (≥ 12 chars) or "••••••••". */
export function maskSecret(value) {
  const v = String(value ?? '').trim()
  if (!v) return ''
  if (v.length < 12) return '••••••••'
  const prefix = PREFIXES.find((p) => v.startsWith(p) && v.length > p.length + 8)
  const shown = prefix === 'sk-ant-api03-' ? 'sk-ant-' : prefix
  return `${shown ?? '••••'}…${v.slice(-4)}`
}

const KEY_SHAPES = [/^sk-ant-[\w-]{20,}$/, /^sk-or-[\w-]{20,}$/, /^sk-(proj-)?[\w-]{20,}$/, /^AIza[\w-]{30,}$/, /^gsk_\w{20,}$/, /^xai-\w{20,}$/]

/** True for a value shaped like an API key or token (known prefix, or a long random-looking string without spaces). */
export function looksLikeKey(value) {
  const v = String(value ?? '').trim()
  if (v.length < 20 || /\s/.test(v)) return false
  if (KEY_SHAPES.some((r) => r.test(v))) return true
  // Görev 40 (Codex 9 E01): a variable name made of short words joined by "_" (My_Provider_Key_Number_2) is a name,
  // not an opaque secret, even when it is long and mixes letters and digits.
  if (/^[A-Za-z][A-Za-z0-9]*(_[A-Za-z0-9]+){2,}$/.test(v) && v.split('_').every((w) => w.length <= 12)) return false
  // Discord bot tokens and other opaque secrets: long, letters and digits mixed, dots/dashes allowed.
  return v.length >= 32 && /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v) && /^[\w.-]+$/.test(v)
}

/** Known key prefixes: a value that starts with one is masked from there on while it is typed (Görev 40, E01). */
const KEY_STARTS = ['sk-', 'AIza', 'gsk_', 'xai-']

/** True while a value being typed into a NAME field may be a key: shaped like one, or starts like one. */
export function mayBeKey(value) {
  const v = String(value ?? '').trim()
  return looksLikeKey(v) || KEY_STARTS.some((p) => v.startsWith(p))
}

/**
 * True for a short label such as "mcmate-agent" or "my key" (what a console shows as the key's name): letters, digits,
 * spaces, dashes or dots, at most 40 characters, not shaped like a key.
 */
export function looksLikeKeyName(value) {
  const v = String(value ?? '').trim()
  if (!v || v.length > 40 || looksLikeKey(v)) return false
  return /^[\p{L}\d][\p{L}\d ._-]*$/u.test(v) && !/^\d+$/.test(v)
}

/** The key shape a provider uses, for the "this is not a key" hint (null: any shape is accepted). */
export function expectedKeyPrefix(presetId) {
  return { anthropic: 'sk-ant-', openrouter: 'sk-or-', gemini: 'AIza' }[presetId] ?? null
}

const BASES = { anthropic: 'https://api.anthropic.com/v1', openai: 'https://api.openai.com/v1', gemini: 'https://generativelanguage.googleapis.com/v1beta/openai' }

/**
 * Asks the provider's model list endpoint (no tokens are used). Returns
 *   { ok: true, models: [ids] }                 the key works (models may be empty when the endpoint lists none)
 *   { ok: false, reason: 'refused', status }    the key was refused (401 / 403)
 *   { ok: null, reason, status? }               not known: 'network', 'timeout', 'noCheck' (no list endpoint), 'server', 'limited'
 * `preset`: providers.mjs preset; `baseUrl`: the configured base URL (OpenAI-compatible presets).
 */
export async function checkKey({ preset, key, baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  if (!preset || typeof fetchImpl !== 'function') return { ok: null, reason: 'noCheck' }
  const k = String(key ?? '').trim()
  let url, headers = {}
  if (preset.adapter === 'claude-agent') {
    if (!k) return { ok: null, reason: 'noCheck' }
    url = `${BASES.anthropic}/models?limit=1000`
    headers = { 'x-api-key': k, 'anthropic-version': '2023-06-01' }
  } else if (preset.adapter === 'openai-compatible') {
    const base = String(baseUrl ?? preset.baseUrl ?? BASES[preset.kind] ?? '').replace(/\/+$/, '')
    if (!/^https?:\/\//.test(base)) return { ok: null, reason: 'noCheck' }
    if (!k && !preset.noKey) return { ok: null, reason: 'noCheck' }
    // OpenRouter lists models without a key; its key endpoint says whether the key itself works.
    if (preset.id === 'openrouter') {
      const r = await get(fetchImpl, `${base}/key`, { Authorization: `Bearer ${k}` }, timeoutMs)
      if (r.ok !== true) return r
      const list = await get(fetchImpl, `${base}/models`, {}, timeoutMs)
      return { ok: true, models: list.ok ? list.models : [] }
    }
    url = `${base}/models`
    if (k) headers = { Authorization: `Bearer ${k}` }
  } else return { ok: null, reason: 'noCheck' }
  return get(fetchImpl, url, headers, timeoutMs)
}

async function get(fetchImpl, url, headers, timeoutMs) {
  let res
  try {
    res = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    return { ok: null, reason: e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network' }
  }
  const status = res.status
  if (status === 401 || status === 403) return { ok: false, reason: 'refused', status }
  if (status === 404 || status === 405) return { ok: null, reason: 'noCheck', status }
  if (status === 429) return { ok: true, models: [], reason: 'limited', status }
  if (status >= 500) return { ok: null, reason: 'server', status }
  if (status < 200 || status >= 300) return { ok: null, reason: 'server', status }
  let body = null
  try { body = await res.json() } catch {}
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  const models = [...new Set(rows.map((m) => (typeof m === 'string' ? m : m?.id ?? m?.name)).filter((x) => typeof x === 'string' && x).map((x) => x.replace(/^models\//, '')))]
  return { ok: true, models }
}

/**
 * Models the wizard recommends per provider (marked in the list; the default with Enter). Anthropic: the pair the
 * supervisor resolves `auto` to (provider/auto-model.ts AUTO_DEFAULTS). Others: none built in (the live list is used).
 */
export const RECOMMENDED_MODELS = Object.freeze({
  anthropic: Object.freeze({ player: 'claude-haiku-5-5', advisor: 'claude-sonnet-5-5', list: Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']) }),
  'claude-subscription': Object.freeze({ player: 'claude-haiku-5-5', advisor: 'claude-sonnet-5-5', list: Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']) }),
})

/**
 * The model list the wizard offers for one role: recommended first (when the provider offers it or no live list is
 * known), then the live list. Returns { options: [{ value, recommended }], initial }.
 */
export function modelChoices({ presetId, role, live = [], fallback = [] }) {
  const rec = RECOMMENDED_MODELS[presetId]
  const known = live.length ? live : [...(rec?.list ?? []), ...fallback]
  const ids = [...new Set(known)]
  const want = rec?.[role]
  const initial = want && ids.includes(want) ? want : ids[0]
  const ordered = want && ids.includes(want) ? [want, ...ids.filter((m) => m !== want)] : ids
  return { options: ordered.map((m) => ({ value: m, recommended: m === want })), initial }
}
