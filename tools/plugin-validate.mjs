#!/usr/bin/env node
// Validates the generated harness plugins in dist/plugin/<harness>/ (Gorev 15). `mcmate plugin validate` runs this.
// Two layers:
//  1. Built-in checks per harness, written from the official docs (tools/plugin-build.mjs FORMAT_SOURCES lists the
//     URLs and the date they were read): required fields, name rules, allowed top-level keys, ./ paths that exist,
//     hook event names, SKILL.md frontmatter, MCP server entries, command files, no leftover placeholders.
//  2. Official JSON schemas, when present in the schema folder (`--fetch-schemas` downloads them; they are not
//     shipped because of their licences): Claude Code plugin + marketplace (schemastore), Antigravity plugin.json,
//     Agent Plugins mcp.json (Cursor).
// Authoritative CLIs, when installed: `claude plugin validate <dir>`, `agy plugin validate --strict <dir>`.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateSchema } from './mcmate/json-schema-lite.mjs'
import { HARNESSES, HARNESS_MODULES } from './plugin-build.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_DIR = path.resolve(HERE, '..', 'dist', 'plugin')
/** The shared waker source every class 1 package carries a copy of (tools/plugin-build.mjs copies it). */
export const WAKER_FILE = 'waker-core.js'
export const DEFAULT_WAKER_SOURCE = path.resolve(HERE, '..', 'plugin', 'shared', WAKER_FILE)
/** Harnesses whose package cannot work without its copy of the waker. */
const WAKER_REQUIRED = Object.freeze({ opencode: WAKER_FILE, dsh: WAKER_FILE, commandcode: `mod/${WAKER_FILE}` })

/** Every waker-core.js inside a built package, as paths relative to it (node_modules skipped). */
function wakerCopies(dir, rel = '', depth = 0) {
  const out = []
  let entries = []
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const child = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) { if (e.name !== 'node_modules' && depth < 4) out.push(...wakerCopies(dir, child, depth + 1)) }
    else if (e.name === WAKER_FILE) out.push(child)
  }
  return out
}

/**
 * Release fix 26 (second round): a package built before a waker fix kept passing validation, because only its
 * manifests were checked; the stale copy is what the harness would run. Every copy of waker-core.js in the package
 * must equal the source (line endings aside); a package that needs the waker must have its copy.
 * No switch: the way out is `mcmate plugin build` (the install command builds anew by itself).
 */
function checkWaker(c, harness, dir, wakerSource) {
  const need = WAKER_REQUIRED[harness]
  const copies = wakerCopies(dir)
  if (need && !copies.includes(need)) c.fail(need, 'missing (the shared waker is not in the package; build again)')
  if (!copies.length) return
  let source
  try { source = fs.readFileSync(wakerSource, 'utf8') } catch { c.warn(copies[0], `not compared with the source (${wakerSource} not found)`); return }
  const same = (a, b) => a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n')
  for (const rel of copies) {
    if (!same(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8'), source)) c.fail(rel, 'differs from plugin/shared/waker-core.js (stale build: run `mcmate plugin build` again)')
  }
}

export const OFFICIAL_SCHEMAS = Object.freeze([
  { file: 'claude-code-plugin-manifest.json', url: 'https://json.schemastore.org/claude-code-plugin-manifest.json', target: 'claude/.claude-plugin/plugin.json' },
  { file: 'claude-code-marketplace.json', url: 'https://json.schemastore.org/claude-code-marketplace.json', target: 'claude/.claude-plugin/marketplace.json' },
  { file: 'antigravity-plugin.json', url: 'https://antigravity.google/schemas/v1/plugin.json', target: 'antigravity/plugin.json' },
  { file: 'agent-plugins-mcp.json', url: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', target: 'cursor/mcp.json' },
])

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/
const CLAUDE_KEYS = ['$schema', 'name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'metadata', 'icon', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'defaultEnabled', 'engines', 'dependencies', 'network', 'userConfig', 'types', 'channels', 'skills', 'commands', 'agents', 'hooks', 'mcpServers', 'lspServers', 'outputStyles', 'workflows', 'experimental']
const CLAUDE_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PermissionRequest']
const CODEX_EVENTS = ['SessionStart', 'SessionEnd', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreModelRequest', 'PostModelRequest', 'PreCompact', 'PostCompact', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt']
const ANTIGRAVITY_KEYS = ['$schema', 'name', 'displayName', 'display_name', 'description', 'version', 'disabled', 'logo', 'suggestedPrompts', 'suggested_prompts', 'skills', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']
const ANTIGRAVITY_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop']
const GEMINI_EVENTS = ['SessionStart', 'SessionEnd', 'BeforeAgent', 'AfterAgent', 'BeforeModel', 'AfterModel', 'BeforeTool', 'AfterTool', 'BeforeToolSelection', 'PreCompress', 'Notification']
const CURSOR_KEYS = ['name', 'description', 'version', 'author', 'homepage', 'repository', 'license', 'keywords', 'logo', 'rules', 'agents', 'skills', 'commands', 'hooks', 'mcpServers', 'variables']
const CURSOR_EVENTS = ['sessionStart', 'sessionEnd', 'preToolUse', 'postToolUse', 'postToolUseFailure', 'subagentStart', 'subagentStop', 'beforeShellExecution', 'afterShellExecution', 'beforeMCPExecution', 'afterMCPExecution', 'beforeReadFile', 'afterFileEdit', 'beforeSubmitPrompt', 'preCompact', 'stop', 'afterAgentResponse', 'afterAgentThought', 'beforeTabFileRead', 'afterTabFileEdit', 'workspaceOpen']

function makeChecker(dir) {
  const errors = []
  const warnings = []
  const fail = (file, message) => errors.push({ file, message })
  const warn = (file, message) => warnings.push({ file, message })
  const exists = (rel) => fs.existsSync(path.join(dir, ...rel.split('/')))
  const readJson = (rel) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8')) } catch (e) { fail(rel, e.code === 'ENOENT' ? 'missing' : `invalid JSON: ${e.message}`); return null }
  }
  const relPath = (file, key, value) => {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v !== 'string') continue
      if (!v.startsWith('./')) fail(file, `${key}: path must start with ./ (${v})`)
      else if (v.split('/').includes('..')) fail(file, `${key}: path may not contain ..`)
      else if (!exists(v.slice(2).replace(/\/$/, '') || '.')) fail(file, `${key}: path not found (${v})`)
    }
  }
  const onlyKeys = (file, obj, keys) => { for (const k of Object.keys(obj ?? {})) if (!keys.includes(k)) fail(file, `unknown top-level key ${k}`) }
  const mcpServers = (file, servers, { requireType = false } = {}) => {
    if (!servers || typeof servers !== 'object' || !Object.keys(servers).length) return fail(file, 'mcpServers is empty')
    for (const [name, s] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(file, `server name ${name}: letters, digits, - and _ only`)
      if (requireType && s.type !== 'stdio') fail(file, `${name}: type must be stdio`)
      if (typeof s.command !== 'string' || !s.command.trim()) fail(file, `${name}: command missing`)
      if (s.args !== undefined && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== 'string'))) fail(file, `${name}: args must be strings`)
      if (s.env !== undefined && (typeof s.env !== 'object' || Object.values(s.env).some((v) => typeof v !== 'string'))) fail(file, `${name}: env values must be strings`)
      if (!(s.args ?? []).includes('mcp')) fail(file, `${name}: must launch "mcmate mcp"`)
    }
  }
  const skills = (base = 'skills') => {
    const root = path.join(dir, base)
    if (!fs.existsSync(root)) return fail(base, 'skills folder missing')
    for (const d of fs.readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory())) {
      const rel = `${base}/${d.name}/SKILL.md`
      if (!exists(rel)) { fail(rel, 'missing'); continue }
      const text = fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8')
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
      if (!fm) { fail(rel, 'frontmatter missing'); continue }
      const name = /^name:\s*(.+)$/m.exec(fm[1])?.[1]?.trim()
      const desc = /^description:\s*(.+)$/m.exec(fm[1])?.[1]?.trim()
      if (name !== d.name) fail(rel, 'name must equal the folder name')
      if (!name || !KEBAB.test(name) || name.length > 64) fail(rel, 'name must be kebab-case, 1-64 characters')
      if (!desc || desc.length > 1024) fail(rel, 'description must be 1-1024 characters')
      // Görev 25: the generator resolves the class blocks of plugin/skills; a leftover marker means a broken build.
      if (/<!--\s*mcmate:/.test(text)) fail(rel, 'unresolved <!-- mcmate:... --> class block')
    }
  }
  const hookCommands = (file, handlers) => {
    for (const h of handlers ?? []) {
      if (typeof h?.command !== 'string' || !h.command.trim()) fail(file, 'hook handler without command')
      else if (!/\bplugin service start\b/.test(h.command)) fail(file, 'hook does not start the mcmate service')
    }
  }
  const noPlaceholders = (rel) => {
    const text = fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8')
    if (/__MCMATE_[A-Z_]+__/.test(text)) fail(rel, 'unreplaced generator placeholder')
  }
  const frontmatter = (rel, fields) => {
    const text = fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    for (const f of fields) if (!fm || !new RegExp(`^${f}:\\s*\\S`, 'm').test(fm[1])) fail(rel, `frontmatter ${f} missing`)
  }
  const listFiles = (sub, ext) => {
    const root = path.join(dir, sub)
    const out = []
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(ext)) out.push(path.relative(dir, p).split(path.sep).join('/')) } }
    if (fs.existsSync(root)) walk(root)
    return out
  }
  return { errors, warnings, fail, warn, exists, readJson, relPath, onlyKeys, mcpServers, skills, hookCommands, noPlaceholders, frontmatter, listFiles }
}

const CHECKS = {
  claude(c) {
    const f = '.claude-plugin/plugin.json'
    const p = c.readJson(f)
    if (p) {
      if (!p.name || !KEBAB.test(p.name)) c.fail(f, 'name must be kebab-case')
      if (/^(claude|anthropic|anthropics|cc-plugin)-/.test(p.name ?? '')) c.fail(f, 'reserved name prefix')
      c.onlyKeys(f, p, CLAUDE_KEYS)
      for (const k of ['version', 'description']) if (typeof p[k] !== 'string' || !p[k]) c.warn(f, `${k} missing (claude plugin validate warns)`)
      if (p.author !== undefined && !p.author?.name) c.fail(f, 'author.name is required')
      for (const k of ['skills', 'commands', 'agents', 'outputStyles']) if (p[k] !== undefined) c.relPath(f, k, p[k])
    }
    const m = c.readJson('.claude-plugin/marketplace.json')
    if (m) {
      if (!m.name || !KEBAB.test(m.name)) c.fail('.claude-plugin/marketplace.json', 'name must be kebab-case')
      if (!m.owner?.name) c.fail('.claude-plugin/marketplace.json', 'owner.name is required')
      if (!Array.isArray(m.plugins) || !m.plugins.length) c.fail('.claude-plugin/marketplace.json', 'plugins is empty')
      for (const e of m.plugins ?? []) {
        if (!e.name || !e.source) c.fail('.claude-plugin/marketplace.json', 'plugin entry needs name and source')
        if (typeof e.source === 'string' && !e.source.startsWith('./')) c.fail('.claude-plugin/marketplace.json', 'relative source must start with ./')
        if (p && e.name !== p.name) c.fail('.claude-plugin/marketplace.json', 'entry name differs from plugin.json name')
      }
    }
    const mcp = c.readJson('.mcp.json')
    if (mcp) c.mcpServers('.mcp.json', mcp.mcpServers)
    const h = c.readJson('hooks/hooks.json')
    if (h) {
      if (!h.hooks || typeof h.hooks !== 'object') c.fail('hooks/hooks.json', 'top-level "hooks" wrapper missing')
      for (const [ev, groups] of Object.entries(h.hooks ?? {})) {
        if (!CLAUDE_EVENTS.includes(ev)) c.fail('hooks/hooks.json', `unknown event ${ev}`)
        for (const g of groups) { for (const x of g.hooks ?? []) if (x.type !== 'command') c.fail('hooks/hooks.json', 'type must be command'); c.hookCommands('hooks/hooks.json', g.hooks) }
      }
      if (!h.hooks?.SessionStart) c.fail('hooks/hooks.json', 'SessionStart hook missing')
    }
    for (const cmd of c.listFiles('commands', '.md')) c.frontmatter(cmd, ['description'])
    if (c.exists('CLAUDE.md')) c.warn('CLAUDE.md', 'a CLAUDE.md at the plugin root is not loaded')
    c.skills()
  },
  codex(c) {
    const f = '.codex-plugin/plugin.json'
    const p = c.readJson(f)
    if (p) {
      if (!p.name || !KEBAB.test(p.name)) c.fail(f, 'name must be kebab-case')
      for (const k of ['version', 'description']) if (typeof p[k] !== 'string' || !p[k]) c.fail(f, `${k} missing`)
      for (const k of ['skills', 'mcpServers', 'hooks', 'apps']) if (typeof p[k] === 'string') c.relPath(f, k, p[k])
      if (p.interface && typeof p.interface !== 'object') c.fail(f, 'interface must be an object')
      if (p.interface?.defaultPrompt && !Array.isArray(p.interface.defaultPrompt)) c.fail(f, 'interface.defaultPrompt must be an array')
    }
    const mcp = c.readJson('.mcp.json')
    if (mcp) c.mcpServers('.mcp.json', mcp.mcpServers)
    const h = c.readJson('hooks/hooks.json')
    if (h) for (const [ev, groups] of Object.entries(h.hooks ?? {})) {
      if (!CODEX_EVENTS.includes(ev)) c.fail('hooks/hooks.json', `unknown event ${ev}`)
      for (const g of groups) c.hookCommands('hooks/hooks.json', g.hooks)
    }
    const m = c.readJson('.agents/plugins/marketplace.json')
    if (m) for (const e of m.plugins ?? []) {
      if (e.source?.source !== 'local' || !String(e.source?.path ?? '').startsWith('./')) c.fail('.agents/plugins/marketplace.json', 'source must be { source: "local", path: "./..." }')
      if (!['AVAILABLE', 'INSTALLED_BY_DEFAULT', 'NOT_AVAILABLE'].includes(e.policy?.installation)) c.fail('.agents/plugins/marketplace.json', 'policy.installation invalid')
      if (!e.policy?.authentication) c.fail('.agents/plugins/marketplace.json', 'policy.authentication missing')
      if (!e.category) c.fail('.agents/plugins/marketplace.json', 'category missing')
    }
    c.skills()
  },
  opencode(c) {
    const pkg = c.readJson('package.json')
    if (pkg) {
      if (!pkg.name || !/^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name)) c.fail('package.json', 'invalid npm name')
      if (pkg.type !== 'module') c.fail('package.json', 'type must be module')
      if (!pkg.exports?.['.'] || !c.exists(pkg.exports['.'].replace(/^\.\//, ''))) c.fail('package.json', 'exports["."] missing or not found')
    }
    if (c.exists('index.js')) {
      c.noPlaceholders('index.js')
      const text = fs.readFileSync(path.join(c.dir, 'index.js'), 'utf8')
      if (!/export default \{ id: '[a-z0-9-]+', server: \w+, setup: \w+ \}/.test(text)) c.fail('index.js', 'default export must be { id, server (OpenCode 1.x), setup (v2 Plugin.define shape) }')
      const r = spawnSync(process.execPath, ['--check', path.join(c.dir, 'index.js')], { encoding: 'utf8' })
      if (r.status !== 0) c.fail('index.js', `syntax error: ${(r.stderr || '').split('\n').find(Boolean) ?? ''}`)
    } else c.fail('index.js', 'missing')
    c.skills()
  },
  antigravity(c) {
    const p = c.readJson('plugin.json')
    if (p) {
      if (!p.name || !KEBAB.test(p.name)) c.fail('plugin.json', 'name must match ^[a-z0-9]+(-[a-z0-9]+)*$')
      c.onlyKeys('plugin.json', p, ANTIGRAVITY_KEYS)
      if (Array.isArray(p.suggestedPrompts) && p.suggestedPrompts.length > 3) c.fail('plugin.json', 'at most 3 suggestedPrompts')
    }
    const mcp = c.readJson('mcp_config.json')
    if (mcp) c.mcpServers('mcp_config.json', mcp.mcpServers)
    const h = c.readJson('hooks.json')
    if (h) for (const [group, def] of Object.entries(h)) {
      if (typeof def !== 'object' || typeof def.enabled !== 'boolean') c.fail('hooks.json', `group ${group}: enabled (boolean) missing`)
      for (const [ev, handlers] of Object.entries(def)) {
        if (ev === 'enabled') continue
        if (!ANTIGRAVITY_EVENTS.includes(ev)) c.fail('hooks.json', `unknown event ${ev}`)
        if (ev === 'SessionStart') { for (const x of handlers) if (x.type !== 'command' || typeof x.timeout !== 'number') c.fail('hooks.json', 'SessionStart handler needs type command and timeout'); c.hookCommands('hooks.json', handlers) }
      }
    }
    c.skills()
  },
  gemini(c) {
    const e = c.readJson('gemini-extension.json')
    if (e) {
      if (!e.name || !/^[a-z0-9-]+$/.test(e.name)) c.fail('gemini-extension.json', 'name: lowercase letters, digits and dashes')
      if (!e.version) c.fail('gemini-extension.json', 'version missing')
      c.mcpServers('gemini-extension.json', e.mcpServers)
      if (e.contextFileName && !c.exists(e.contextFileName)) c.fail('gemini-extension.json', `contextFileName ${e.contextFileName} not found`)
    }
    for (const t of c.listFiles('commands', '.toml')) {
      const text = fs.readFileSync(path.join(c.dir, t), 'utf8')
      if (!/^prompt\s*=/m.test(text)) c.fail(t, 'prompt missing')
      if (!/^description\s*=/m.test(text)) c.warn(t, 'description missing')
    }
    const h = c.readJson('hooks/hooks.json')
    if (h) for (const [ev, groups] of Object.entries(h.hooks ?? {})) {
      if (!GEMINI_EVENTS.includes(ev)) c.fail('hooks/hooks.json', `unknown event ${ev}`)
      for (const g of groups) c.hookCommands('hooks/hooks.json', g.hooks)
    }
    c.skills()
  },
  cursor(c) {
    const f = '.cursor-plugin/plugin.json'
    const p = c.readJson(f)
    if (p) {
      if (!p.name || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(p.name)) c.fail(f, 'name: lowercase kebab-case (alphanumerics, -, .)')
      c.onlyKeys(f, p, CURSOR_KEYS)
      if (p.author !== undefined && !p.author?.name) c.fail(f, 'author.name is required')
    }
    const mcp = c.readJson('mcp.json')
    if (mcp) c.mcpServers('mcp.json', mcp.mcpServers, { requireType: Boolean(mcp.$schema) })
    const h = c.readJson('hooks/hooks.json')
    if (h) for (const [ev, handlers] of Object.entries(h.hooks ?? {})) {
      if (!CURSOR_EVENTS.includes(ev)) c.fail('hooks/hooks.json', `unknown event ${ev}`)
      c.hookCommands('hooks/hooks.json', handlers)
    }
    for (const cmd of c.listFiles('commands', '.md')) c.frontmatter(cmd, ['name', 'description'])
    for (const r of c.listFiles('rules', '.mdc')) c.frontmatter(r, ['description'])
    c.skills()
  },
}

/** Validates one harness folder. Returns { harness, dir, errors, warnings, schemaChecked: [...] }. */
export function validateHarness(harness, dir, { schemaDir, wakerSource = DEFAULT_WAKER_SOURCE } = {}) {
  const c = makeChecker(dir)
  c.dir = dir
  if (!fs.existsSync(dir)) return { harness, dir, errors: [{ file: '.', message: 'not built' }], warnings: [], schemaChecked: [] }
  if (!c.exists('MCMATE-PLUGIN.json')) c.fail('MCMATE-PLUGIN.json', 'missing (not written by tools/plugin-build.mjs)')
  ;(CHECKS[harness] ?? HARNESS_MODULES[harness].validate)(c)
  checkWaker(c, harness, dir, wakerSource)
  const schemaChecked = []
  if (schemaDir) {
    for (const s of OFFICIAL_SCHEMAS.filter((x) => x.target.startsWith(`${harness}/`))) {
      const schemaFile = path.join(schemaDir, s.file)
      if (!fs.existsSync(schemaFile)) continue
      const rel = s.target.slice(harness.length + 1)
      const value = c.readJson(rel)
      if (!value) continue
      let schema
      try { schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8')) } catch { c.warn(rel, `schema ${s.file} unreadable`); continue }
      for (const e of validateSchema(schema, value)) c.fail(rel, `schema ${s.file}: ${e.path} ${e.message}`)
      schemaChecked.push(s.url)
    }
  }
  return { harness, dir, errors: c.errors, warnings: c.warnings, schemaChecked }
}

export function validatePlugins({ dir = DEFAULT_DIR, harnesses = HARNESSES, schemaDir = path.join(dir, '.schemas'), wakerSource = DEFAULT_WAKER_SOURCE } = {}) {
  return harnesses.map((h) => validateHarness(h, path.join(dir, h), { schemaDir: fs.existsSync(schemaDir) ? schemaDir : undefined, wakerSource }))
}

/** Downloads the official schemas (network; user-invoked only). */
export async function fetchSchemas(schemaDir, fetchImpl = globalThis.fetch) {
  fs.mkdirSync(schemaDir, { recursive: true })
  const out = []
  for (const s of OFFICIAL_SCHEMAS) {
    try {
      const r = await fetchImpl(s.url, { signal: AbortSignal.timeout(20_000) })
      const text = await r.text()
      JSON.parse(text)
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      fs.writeFileSync(path.join(schemaDir, s.file), text, 'utf8')
      out.push({ url: s.url, ok: true })
    } catch (e) {
      out.push({ url: s.url, ok: false, error: e.message })
    }
  }
  return out
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  const dir = arg('--dir') ? path.resolve(arg('--dir')) : DEFAULT_DIR
  const main = async () => {
    if (process.argv.includes('--fetch-schemas')) for (const r of await fetchSchemas(path.join(dir, '.schemas'))) process.stdout.write(`schema ${r.ok ? 'ok' : 'FAILED'} ${r.url}${r.error ? ` (${r.error})` : ''}\n`)
    const res = validatePlugins({ dir })
    for (const r of res) {
      process.stdout.write(`${r.errors.length ? 'FAIL' : 'OK  '} ${r.harness}${r.schemaChecked.length ? ` (+${r.schemaChecked.length} official schema)` : ''}\n`)
      for (const e of r.errors) process.stdout.write(`  error ${e.file}: ${e.message}\n`)
      for (const w of r.warnings) process.stdout.write(`  warn  ${w.file}: ${w.message}\n`)
    }
    process.exitCode = res.some((r) => r.errors.length) ? 1 : 0
  }
  main()
}
