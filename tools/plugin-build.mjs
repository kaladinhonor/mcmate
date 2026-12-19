#!/usr/bin/env node
// mcmate harness plugin generator (Gorev 15). One source (plugin/plugin.source.json, plugin/skills, plugin/opencode)
// -> thin manifests per harness under dist/plugin/<harness>/ (git-ignored). `mcmate plugin build` runs this.
//
// Formats, verified against the official docs on 2026-12-16 (FORMAT_SOURCES below; re-check when a harness changes):
//   claude       .claude-plugin/plugin.json + .claude-plugin/marketplace.json, .mcp.json, skills/, commands/, hooks/hooks.json
//   codex        .codex-plugin/plugin.json (skills, mcpServers, hooks, interface), .mcp.json, .agents/plugins/marketplace.json
//   opencode     npm package, no dependency: index.js default export serves OpenCode 1.x (`server` hooks) and v2 (`setup`)
//   antigravity  plugin.json, mcp_config.json, hooks.json (named group, SessionStart), skills/
//   gemini       gemini-extension.json (mcpServers, contextFileName), GEMINI.md, commands/*.toml, skills/, hooks/hooks.json
//   cursor       .cursor-plugin/plugin.json, mcp.json, skills/, commands/*.md, rules/*.mdc, hooks/hooks.json (sessionStart)
//
// Launchers: `npx` (default; `npx -y mcmate mcp`, needs the published npm package) or `local` (absolute node + this
// checkout's tools/cli.mjs, MCMATE_ROOT set; for trying a plugin from a clone). Nothing here starts a server.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as commandcodeHarness from './plugin-harness/commandcode.mjs'
import * as dshHarness from './plugin-harness/dsh.mjs'
import { codeRootFor } from './mcmate/config-store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_ROOT = path.resolve(HERE, '..')
export const HARNESSES = Object.freeze(['claude', 'codex', 'opencode', 'antigravity', 'gemini', 'cursor', 'commandcode', 'dsh'])
/** Görev 24: harnesses whose builder, validator and installer live in tools/plugin-harness/<id>.mjs. */
export const HARNESS_MODULES = Object.freeze({ commandcode: commandcodeHarness, dsh: dshHarness })
export const LAUNCHERS = Object.freeze(['npx', 'local'])

/** Where each format was checked (URL + date). */
export const FORMAT_SOURCES = Object.freeze({
  claude: [
    { url: 'https://code.claude.com/docs/en/plugins-reference', checked: '2026-12-16' },
    { url: 'https://code.claude.com/docs/en/channels-reference', checked: '2026-12-16' },
    { url: 'https://json.schemastore.org/claude-code-plugin-manifest.json', checked: '2026-12-16' },
    { url: 'https://json.schemastore.org/claude-code-marketplace.json', checked: '2026-12-16' },
  ],
  codex: [
    { url: 'https://developers.openai.com/codex/plugins/build', checked: '2026-12-16' },
    { url: 'https://learn.chatgpt.com/docs/hooks', checked: '2026-12-16' },
    { url: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', checked: '2026-12-16' },
  ],
  opencode: [
    { url: 'https://opencode.ai/docs/build/plugins/', checked: '2026-12-16' },
    { url: 'https://opencode.ai/docs/build/plugins/server/', checked: '2026-12-16' },
    { url: 'https://opencode.ai/docs/mcp-servers/', checked: '2026-12-16' },
  ],
  antigravity: [
    { url: 'https://antigravity.google/docs/build-plugins', checked: '2026-12-16' },
    { url: 'https://antigravity.google/schemas/v1/plugin.json', checked: '2026-12-16' },
  ],
  gemini: [
    { url: 'https://geminicli.com/docs/extensions/reference/', checked: '2026-12-16', note: 'Gemini CLI was succeeded by Antigravity CLI on 2026-06-18; the extension format still loads in Gemini CLI.' },
  ],
  cursor: [
    { url: 'https://cursor.com/docs/reference/plugins', checked: '2026-12-16' },
    { url: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', checked: '2026-12-16' },
  ],
  commandcode: commandcodeHarness.FORMAT_SOURCES,
  dsh: dshHarness.FORMAT_SOURCES,
})

export class PluginBuildError extends Error {}

export function readSource(root = DEFAULT_ROOT) {
  const dir = path.join(root, 'plugin')
  const source = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.source.json'), 'utf8'))
  const skillsDir = path.join(dir, 'skills')
  const skills = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
    const text = fs.readFileSync(path.join(skillsDir, d.name, 'SKILL.md'), 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    const field = (k) => fm && new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm[1])?.[1]?.trim()
    if (field('name') !== d.name) throw new PluginBuildError(`skill ${d.name}: frontmatter name must equal the folder name`)
    if (!field('description')) throw new PluginBuildError(`skill ${d.name}: description missing`)
    return { name: d.name, description: field('description'), text: text.replace(/\r\n/g, '\n'), body: text.replace(/\r\n/g, '\n').replace(/^---[\s\S]*?---\n+/, '') }
  }).sort((a, b) => a.name.localeCompare(b.name))
  const opencodeIndex = fs.readFileSync(path.join(dir, 'opencode', 'index.js'), 'utf8')
  // Görev 24 (plan step 1): the event -> turn core every class 1 plugin shares; copied next to each entry file.
  const wakerCore = fs.readFileSync(path.join(dir, 'shared', 'waker-core.js'), 'utf8')
  return { source, skills, opencodeIndex, wakerCore }
}

/** The MCP launch and the service hook as { command, args, env }. */
export function launchSpec(source, { launcher = 'npx', root = DEFAULT_ROOT, execPath = process.execPath, configFile, codeRoot = root } = {}) {
  if (!LAUNCHERS.includes(launcher)) throw new PluginBuildError(`launcher must be one of ${LAUNCHERS.join(', ')}`)
  if (launcher === 'npx') {
    const base = ['-y', source.server.npmPackage]
    return {
      mcp: { command: 'npx', args: [...base, ...source.server.args], env: { ...source.server.env } },
      service: { command: 'npx', args: [...base, ...source.serviceHook.args], env: {} },
      keyFile: null,
    }
  }
  // Görev 30: `codeRoot` holds tools/cli.mjs (the root itself in a checkout; the package folder when packaged).
  const cli = path.join(codeRoot, 'tools', 'cli.mjs')
  const env = { MCMATE_ROOT: root, ...(configFile ? { MCMATE_CONFIG: configFile } : {}) }
  const installRoot = fs.existsSync(path.join(root, 'packages', 'mcp')) ? path.join(root, 'packages') : root
  return {
    mcp: { command: execPath, args: [cli, ...source.server.args], env: { ...source.server.env, ...env } },
    // Hooks run through a shell (PowerShell on Windows treats a quoted first token as a string): plain `node`.
    // Görev 20 A39: hook commands are one string without env, so a custom settings file goes in as --config.
    service: { command: 'node', args: [cli, ...(configFile ? ['--config', configFile] : []), ...source.serviceHook.args], env },
    keyFile: path.join(installRoot, '.runtime', 'olay-anahtari'),
  }
}

const json = (v) => `${JSON.stringify(v, null, 2)}\n`
const q = (s) => { const v = String(s).replace(/\\/g, '/'); return /^[A-Za-z0-9_./:=@+-]+$/.test(v) ? v : `"${v.replace(/"/g, '\\"')}"` }
/** One shell command line (hooks that only take a string). No env: the CLI finds its root from its own path and the settings file from --config (launchSpec). */
export const commandLine = (spec) => [spec.command, ...spec.args].map(q).join(' ')

function skillFiles(skills, prefix = 'skills') {
  const out = {}
  for (const s of skills) out[`${prefix}/${s.name}/SKILL.md`] = s.text
  return out
}

function commandMarkdown(cmd, { withName = false } = {}) {
  return `---\n${withName ? `name: ${cmd.name}\n` : ''}description: ${cmd.description}\n---\n\n${cmd.prompt}\n`
}

const tomlString = (s) => `"""\n${String(s).replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"')}\n"""`

function stdioServer(spec) {
  return { command: spec.command, args: spec.args, ...(Object.keys(spec.env).length ? { env: spec.env } : {}) }
}

/**
 * Görev 25: the declared harness class from plugin.source.json `harnessClass` (the one table): 1 = a harness plugin
 * turns mcmate events into prompts (OpenCode, Command Code, DeepSeek Harness), 2 = mcmate drives the harness over ACP
 * (no such client yet), 3 = the model polls wait_for_events (Codex, Antigravity, Gemini CLI, Cursor). undefined = not declared (Claude Code: a channel push cannot be verified
 * by the MCP server, so it keeps the old behaviour unless the user sets MCMATE_HARNESS_CLASS=1 with channels).
 * The MCP server reads it as MCMATE_HARNESS_CLASS; removing that env var (or MCMATE_WAIT_LEGACY=1) is the old behaviour.
 */
export function harnessClass(source, harness) {
  const c = source?.harnessClass?.[harness]
  return c === 1 || c === 2 || c === 3 ? c : undefined
}

const CLASS_BLOCK = /<!-- mcmate:class1 -->\n([\s\S]*?)<!-- mcmate:else -->\n([\s\S]*?)<!-- mcmate:end -->\n/g
/** Görev 25: resolves the `<!-- mcmate:class1 --> ... <!-- mcmate:else --> ... <!-- mcmate:end -->` blocks of a skill. */
export const forClass = (text, cls) => String(text).replace(CLASS_BLOCK, (_, one, other) => (cls === 1 ? one : other))

/** Görev 25: skills and commands as a harness of this class sees them (class 1: promptClass1 and the class1 blocks). */
export function classView({ source, skills }, cls) {
  return {
    source: { ...source, commands: source.commands.map(({ promptClass1, ...c }) => ({ ...c, prompt: cls === 1 && promptClass1 ? promptClass1 : c.prompt })) },
    skills: skills.map((s) => ({ ...s, text: forClass(s.text, cls), body: forClass(s.body, cls) })),
  }
}

/** The source plugins import the core from plugin/shared/; the package carries it next to the entry file. */
export const sharedImport = (code) => code.replace(/(['"])\.\.\/shared\/waker-core\.js\1/g, "'./waker-core.js'")

// ---------------------------------------------------------------- per harness

const BUILDERS = {
  claude(ctx) {
    const { source, launch } = ctx
    const plugin = {
      name: source.name,
      displayName: source.displayName,
      version: source.version,
      description: source.description,
      author: source.author,
      homepage: source.homepage,
      repository: source.repository,
      license: source.license,
      keywords: source.keywords,
    }
    const marketplace = {
      name: `${source.name}-local`,
      owner: { name: source.author.name },
      metadata: { description: `Local marketplace for the ${source.name} plugin` },
      plugins: [{ name: source.name, source: './', description: source.description, version: source.version }],
    }
    const hooks = { hooks: { SessionStart: [{ matcher: 'startup|resume', hooks: [{ type: 'command', command: commandLine(launch.service), timeout: source.serviceHook.timeoutSec }] }] } }
    const files = {
      '.claude-plugin/plugin.json': json(plugin),
      '.claude-plugin/marketplace.json': json(marketplace),
      '.mcp.json': json({ mcpServers: { [source.server.name]: stdioServer(launch.mcp) } }),
      'hooks/hooks.json': json(hooks),
      ...skillFiles(ctx.skills),
    }
    for (const c of source.commands) files[`commands/${c.name}.md`] = commandMarkdown(c)
    return files
  },

  codex(ctx) {
    const { source, launch } = ctx
    const plugin = {
      name: source.name,
      version: source.version,
      description: source.description,
      author: source.author,
      homepage: source.homepage,
      repository: source.repository,
      license: source.license,
      keywords: source.keywords,
      skills: './skills/',
      mcpServers: './.mcp.json',
      hooks: './hooks/hooks.json',
      interface: {
        displayName: source.displayName,
        shortDescription: source.shortDescription,
        longDescription: source.description,
        developerName: source.author.name,
        category: 'Productivity',
        websiteURL: source.homepage,
        defaultPrompt: [source.commands.find((c) => c.name === 'start')?.prompt ?? 'Play Minecraft with me.'],
      },
    }
    const marketplace = {
      name: `${source.name}-local`,
      plugins: [{ name: source.name, source: { source: 'local', path: './' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }],
    }
    const hooks = { description: 'mcmate background service (event hub)', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: commandLine(launch.service), timeout: ctx.source.serviceHook.timeoutSec, statusMessage: 'Starting the mcmate background service' }] }] } }
    return {
      '.codex-plugin/plugin.json': json(plugin),
      '.mcp.json': json({ mcpServers: { [source.server.name]: stdioServer(launch.mcp) } }),
      '.agents/plugins/marketplace.json': json(marketplace),
      'hooks/hooks.json': json(hooks),
      ...skillFiles(ctx.skills),
    }
  },

  opencode(ctx) {
    const { source, launch } = ctx
    const pkg = {
      name: `opencode-${source.name}`,
      version: source.version,
      description: `OpenCode plugin: ${source.description}`,
      type: 'module',
      license: source.license,
      homepage: source.homepage,
      repository: source.repository,
      keywords: ['opencode', 'opencode-plugin', ...source.keywords],
      exports: { '.': './index.js' },
      files: ['index.js', 'waker-core.js', 'skills'],
      // No runtime dependency: index.js serves both the OpenCode 1.x hooks API and the v2 Plugin.define shape.
      engines: { opencode: '>=1.19.0' },
    }
    // Görev 20 A39: replacer functions, so `$&`, `$'`, `$$` in command texts or paths are copied literally.
    const index = sharedImport(ctx.opencodeIndex)
      .replace('__MCMATE_LAUNCH__', () => JSON.stringify(launch.mcp))
      .replace('__MCMATE_SERVICE__', () => JSON.stringify(launch.service))
      .replace('__MCMATE_KEY_FILE__', () => JSON.stringify(launch.keyFile))
      .replace('__MCMATE_COMMANDS__', () => JSON.stringify(source.commands.map(({ name, description, prompt }) => ({ name, description, prompt }))))
    return { 'package.json': json(pkg), 'index.js': index, 'waker-core.js': ctx.wakerCore, ...skillFiles(ctx.skills) }
  },

  antigravity(ctx) {
    const { source, launch } = ctx
    const plugin = {
      $schema: 'https://antigravity.google/schemas/v1/plugin.json',
      name: source.name,
      displayName: source.displayName,
      description: source.description,
      version: source.version,
      author: source.author,
      homepage: source.homepage,
      repository: source.repository,
      license: source.license,
      keywords: source.keywords,
      suggestedPrompts: ['Play Minecraft with me', 'What is the bot doing?', 'Stop the bot'],
    }
    const hooks = { mcmate: { enabled: true, SessionStart: [{ type: 'command', command: commandLine(launch.service), timeout: source.serviceHook.timeoutSec }] } }
    return {
      'plugin.json': json(plugin),
      'mcp_config.json': json({ mcpServers: { [source.server.name]: stdioServer(launch.mcp) } }),
      'hooks.json': json(hooks),
      ...skillFiles(ctx.skills),
    }
  },

  gemini(ctx) {
    const { source, launch } = ctx
    const ext = {
      name: source.name,
      version: source.version,
      description: source.description,
      mcpServers: { [source.server.name]: { ...stdioServer(launch.mcp), timeout: 120000 } },
      contextFileName: 'GEMINI.md',
    }
    const context = `# ${source.displayName}\n\nUse the \`${source.server.name}\` MCP tools to play Minecraft as a companion. The skills \`${ctx.skills.map((s) => s.name).join('`, `')}\` hold the rules and the play loop; the MCP server's \`play_guide\` tool has your configured name, persona and friends.\n\n${ctx.skills.find((s) => s.name === 'mcmate-companion')?.body ?? ''}`
    const files = {
      'gemini-extension.json': json(ext),
      'GEMINI.md': context,
      'hooks/hooks.json': json({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: commandLine(launch.service), timeout: source.serviceHook.timeoutSec * 1000 }] }] } }),
      ...skillFiles(ctx.skills),
    }
    for (const c of source.commands) files[`commands/${source.name}/${c.name}.toml`] = `description = ${JSON.stringify(c.description)}\nprompt = ${tomlString(c.prompt)}\n`
    return files
  },

  cursor(ctx) {
    const { source, launch } = ctx
    const plugin = {
      name: source.name,
      version: source.version,
      description: source.description,
      author: { name: source.author.name },
      homepage: source.homepage,
      repository: source.repository,
      license: source.license,
      keywords: source.keywords,
    }
    const files = {
      '.cursor-plugin/plugin.json': json(plugin),
      // Agent Plugins 1.0.0 mcp.json (Cursor loads it; transport declared, official schema applies).
      'mcp.json': json({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { [source.server.name]: { type: 'stdio', ...stdioServer(launch.mcp) } } }),
      'hooks/hooks.json': json({ hooks: { sessionStart: [{ command: commandLine(launch.service) }] } }),
      'rules/mcmate.mdc': `---\ndescription: Rules for controlling the mcmate Minecraft companion through its MCP tools\nalwaysApply: false\n---\n\n${ctx.skills.find((s) => s.name === 'mcmate-companion')?.body ?? ''}`,
      ...skillFiles(ctx.skills),
    }
    for (const c of source.commands) files[`commands/${c.name}.md`] = commandMarkdown(c, { withName: true })
    return files
  },
}

for (const [id, m] of Object.entries(HARNESS_MODULES)) {
  BUILDERS[id] = (ctx) => m.build({ ...ctx, sharedImport, json, skillFiles })
}

const INSTALL = {
  claude: 'claude plugin marketplace add <this folder>, then claude plugin install mcmate@mcmate-local (or try it once with claude --plugin-dir <this folder>).',
  codex: 'codex plugin marketplace add <this folder>, then enable mcmate in /plugins (hooks must be trusted in /hooks).',
  opencode: 'add the folder (or the published opencode-mcmate package) to "plugin" (OpenCode 1.x) or "plugins" (v2) in opencode.json.',
  antigravity: 'agy plugin install <this folder> (check first with agy plugin validate --strict <this folder>).',
  gemini: 'gemini extensions link <this folder> (or gemini extensions install <this folder>).',
  cursor: 'add the folder as a local plugin (Cursor plugin settings), or publish it in a marketplace repository.',
  commandcode: commandcodeHarness.INSTALL,
  dsh: dshHarness.INSTALL,
}

function readme(source, harness, launcher) {
  return `# ${source.displayName} plugin for ${harness}\n\n${source.description}\n\n` +
    'It starts the mcmate MCP server in plugin mode (`mcmate mcp`): the Minecraft bot body and skills, memory notes, ' +
    'game and chat events (`wait_for_events`), budgets and the stop rules. Skills teach the model the companion rules and ' +
    'how to play; the session-start hook starts the mcmate background service (event hub for voice and chat).\n\n' +
    `Install: ${INSTALL[harness]}\n\n` +
    (launcher === 'npx' ? 'Launcher: npx -y mcmate (needs the published npm package and a configured install, see docs/plugins).\n' : 'Launcher: this checkout (local build).\n') +
    '\nGenerated by tools/plugin-build.mjs; edit plugin/ in the mcmate repository instead of these files.\n'
}

/** Builds the file map of one harness: { 'rel/path': content }. Pure (no writes). */
export function harnessFiles(harness, { root = DEFAULT_ROOT, launcher = 'npx', execPath, configFile, read = readSource, codeRoot = codeRootFor(root) } = {}) {
  if (!BUILDERS[harness]) throw new PluginBuildError(`unknown harness ${harness}; one of ${HARNESSES.join(', ')}`)
  // Görev 30: plugin sources are program files (the code folder of a packaged install); MCMATE_ROOT stays the root.
  const raw = read(codeRoot)
  const { opencodeIndex, wakerCore } = raw
  const cls = harnessClass(raw.source, harness)
  const { source, skills } = classView(raw, cls)
  const base = launchSpec(source, { launcher, root, execPath, configFile, codeRoot })
  // Görev 19: the MCP server learns which harness runs it (plugin_status shows the host's own web tools for research).
  // Görev 25: and its declared class (MCMATE_HARNESS_CLASS; class 1 = events arrive as prompts, see harnessClass).
  const launch = { ...base, mcp: { ...base.mcp, env: { ...base.mcp.env, MCMATE_HARNESS: harness, ...(cls ? { MCMATE_HARNESS_CLASS: String(cls) } : {}) } } }
  const files = BUILDERS[harness]({ root: codeRoot, launcher, source, skills, opencodeIndex, wakerCore, launch })
  files['README.md'] ??= readme(source, harness, launcher)
  files['MCMATE-PLUGIN.json'] = json({ generator: 'tools/plugin-build.mjs', harness, launcher, version: source.version, formatSources: FORMAT_SOURCES[harness] })
  return files
}

/** Writes dist/plugin/<harness>/ for each harness (each folder is replaced). Returns [{ harness, dir, files }]. */
export function buildPlugins({ root = DEFAULT_ROOT, outDir, harnesses = HARNESSES, launcher = 'npx', execPath, configFile } = {}) {
  const out = outDir ?? path.join(root, 'dist', 'plugin')
  const result = []
  for (const harness of harnesses) {
    const files = harnessFiles(harness, { root, launcher, execPath, configFile })
    const dir = path.join(out, harness)
    // Only ever delete a folder below the output dir that this generator owns.
    if (fs.existsSync(dir)) {
      if (!fs.existsSync(path.join(dir, 'MCMATE-PLUGIN.json'))) throw new PluginBuildError(`${dir} exists and was not written by this generator; remove it yourself`)
      fs.rmSync(dir, { recursive: true, force: true })
    }
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(dir, ...rel.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, 'utf8')
    }
    result.push({ harness, dir, files: Object.keys(files).sort() })
  }
  return result
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined }
  try {
    const harnesses = arg('--harness') ? arg('--harness').split(',') : HARNESSES
    const res = buildPlugins({ launcher: arg('--launcher') ?? 'npx', outDir: arg('--out') ? path.resolve(arg('--out')) : undefined, harnesses })
    for (const r of res) process.stdout.write(`${r.harness}: ${r.dir} (${r.files.length} files)\n`)
  } catch (e) {
    process.stderr.write(`${e.message}\n`)
    process.exitCode = 1
  }
}
