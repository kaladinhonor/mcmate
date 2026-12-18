// Görev 19: research in plugin mode uses the HOST harness's own web tools (mcmate has no web code there).
// Same table and detection as the MCP server (minecraft-agent-mcp/src/plugin-research.ts; tools/test/host-web.test.mjs
// checks they match). `mcmate doctor` shows it; the MCP `plugin_status` shows it as `research`.

/** harness -> { webSearch, webFetch: yes|depends|no|unknown, tools, note } */
export const HOST_WEB_TOOLS = Object.freeze({
  claude: { webSearch: 'yes', webFetch: 'yes', tools: ['WebSearch', 'WebFetch'], note: 'Claude Code: WebSearch and WebFetch (the user may deny them in permissions).' },
  opencode: { webSearch: 'depends', webFetch: 'yes', tools: ['webfetch', 'websearch'], note: 'OpenCode: webfetch always; websearch only with the OpenCode provider or OPENCODE_ENABLE_EXA=1.' },
  codex: { webSearch: 'depends', webFetch: 'unknown', tools: ['web_search'], note: 'Codex: web_search when enabled in its config (web_search / tools.web_search).' },
  gemini: { webSearch: 'yes', webFetch: 'yes', tools: ['google_web_search', 'web_fetch'], note: 'Gemini CLI: google_web_search and web_fetch.' },
  antigravity: { webSearch: 'depends', webFetch: 'depends', tools: ['search_web', 'read_url_content'], note: 'Antigravity: its agent web tools when enabled.' },
  cursor: { webSearch: 'depends', webFetch: 'unknown', tools: ['web_search'], note: 'Cursor: web search when enabled in the agent settings.' },
  commandcode: { webSearch: 'yes', webFetch: 'yes', tools: ['web_search', 'web_fetch'], note: 'Command Code: web_search and web_fetch (built-in tools).' },
  dsh: { webSearch: 'depends', webFetch: 'yes', tools: ['web_search', 'web_fetch'], note: 'DeepSeek Harness: web_fetch; web_search when a search provider is set in its settings.' },
})

const ALIASES = Object.freeze({ 'claude-code': 'claude', claudecode: 'claude', 'gemini-cli': 'gemini', 'codex-cli': 'codex', 'command-code': 'commandcode', 'deepseek-harness': 'dsh' })

/** { harness, detectedBy: MCMATE_HARNESS|env-marker|none } */
export function detectHarness(env = process.env) {
  const raw = String(env.MCMATE_HARNESS ?? '').trim().toLowerCase()
  if (raw && /^[a-z0-9-]{1,30}$/.test(raw)) return { harness: ALIASES[raw] ?? raw, detectedBy: 'MCMATE_HARNESS' }
  const set = (k) => typeof env[k] === 'string' && env[k] !== '' && env[k] !== '0'
  if (set('CLAUDECODE')) return { harness: 'claude', detectedBy: 'env-marker' }
  if (set('OPENCODE')) return { harness: 'opencode', detectedBy: 'env-marker' }
  if (set('GEMINI_CLI')) return { harness: 'gemini', detectedBy: 'env-marker' }
  if (set('CURSOR_AGENT') || set('CURSOR_TRACE_ID')) return { harness: 'cursor', detectedBy: 'env-marker' }
  return { harness: 'unknown', detectedBy: 'none' }
}

/** The host's web tools; unknown harness -> 'unknown'. */
export function hostWebTools(env = process.env) {
  const d = detectHarness(env)
  const k = HOST_WEB_TOOLS[d.harness]
  if (!k) return { ...d, webSearch: 'unknown', webFetch: 'unknown', tools: [], note: 'Unknown harness: use a web search/fetch tool only if your tool list has one; otherwise say you cannot look it up.' }
  return { ...d, webSearch: k.webSearch, webFetch: k.webFetch, tools: [...k.tools], note: k.note }
}

/** One-line summary: "webfetch: yes, websearch: depends (webfetch, websearch)". */
export function webToolsLine(h) {
  return `web search: ${h.webSearch}, web fetch: ${h.webFetch}${h.tools.length ? ` (${h.tools.join(', ')})` : ''}`
}
