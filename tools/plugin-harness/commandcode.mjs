// mcmate commandcode harness package (Görev 24, plan step 4). tools/plugin-build.mjs and tools/plugin-validate.mjs
// call these hooks; `mcmate plugin install --harness commandcode` runs installSteps(). Interface (keep it):
//   FORMAT_SOURCES: [{ url, checked, note? }]
//   INSTALL: one-line install text for the generated README
//   build(ctx) -> { 'rel/path': content }      ctx = { root, source, skills, wakerCore, launch, launcher, sharedImport, json, skillFiles }
//   validate(c)                                 c = the validator's checker (fail/warn/exists/readJson/skills/noPlaceholders/dir)
//   installSteps({ dir, launcher, execPath, env }) -> [{ command, args, note?, shell? }]
//
// Command Code needs two parts (an Agent Plugin cannot carry code, a mod cannot register an MCP server):
//   dist/plugin/commandcode/            Agent Plugins 1.0.0: plugin.json, mcp.json (mcmate mcp, stdio), skills/
//   dist/plugin/commandcode/mod/        mod package: package.json (commandcode.mods, keyword cmd-mod), index.js
//                                       (plugin/commandcode/mod.js), waker-core.js (plugin/shared/waker-core.js)
// Rules read from the CLI itself (command-code 1.99.1, dist/cli.mjs) besides the docs:
//   - plugin.json: "$schema" must be the Agent Plugins 1.0.0 plugin schema; name ^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$
//     without "--"/".."; known fields $schema, name, version, description, author, homepage, repository, license,
//     keywords, extensions (others: ignored with a warning).
//   - mcp.json: only "$schema" (the 1.0.0 mcp schema) and "mcpServers"; a stdio entry needs "type": "stdio" and
//     allows type/command/args/env/cwd; "command" must be a bare executable name or start with "./" (an absolute
//     path is refused), env may not set PLUGIN_ROOT/PLUGIN_DATA.
//   - mods: .ts/.js/.mts/.mjs entries; package.json "commandcode.mods" lists the entry files.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { shellStep } from '../platform.mjs'

export const PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
export const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const NAME = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/
const PLUGIN_KEYS = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']
const STDIO_KEYS = ['type', 'command', 'args', 'env', 'cwd']

export const FORMAT_SOURCES = [
  { url: 'https://commandcode.ai/docs/plugins', checked: '2026-12-18', note: 'Agent Plugins 1.0.0: plugin.json at the root, skills/, mcp.json; cmd plugins add <dir>, cmd --plugin-dir <dir>.' },
  { url: 'https://commandcode.ai/docs/mods', checked: '2026-12-18', note: 'Experimental ModApi; the same reference ships in the CLI package (dist/bundled/mod-builder/reference/*.md, command-code 1.99.1).' },
  { url: PLUGIN_SCHEMA, checked: '2026-12-18' },
  { url: MCP_SCHEMA, checked: '2026-12-18' },
]

export const INSTALL = 'cmd plugins add <this folder> (skills + the mcmate MCP server), then cmd mods add -g <this folder>/mod (the event -> turn mod); or `mcmate plugin install --harness commandcode`. One session only: cmd --plugin-dir <this folder> --mod <this folder>/mod. On Windows the CLI is named cmdc.'

/** Agent Plugin stdio commands must be bare names: the absolute node of the local launcher becomes "node". */
function bareCommand(command) {
  const base = path.basename(String(command)).replace(/\.exe$/i, '')
  return /[\\/]/.test(String(command)) ? (/^node$/i.test(base) ? 'node' : base) : String(command)
}

export function build(ctx) {
  const { source, launch, json, sharedImport, skillFiles } = ctx
  const modSource = fs.readFileSync(path.join(ctx.root, 'plugin', 'commandcode', 'mod.js'), 'utf8')
  const plugin = {
    $schema: PLUGIN_SCHEMA,
    name: source.name,
    version: source.version,
    description: source.description,
    author: source.author,
    homepage: source.homepage,
    repository: source.repository,
    license: source.license,
    keywords: source.keywords,
  }
  const mcp = {
    $schema: MCP_SCHEMA,
    mcpServers: {
      [source.server.name]: {
        type: 'stdio',
        command: bareCommand(launch.mcp.command),
        args: launch.mcp.args,
        ...(Object.keys(launch.mcp.env).length ? { env: launch.mcp.env } : {}),
      },
    },
  }
  const pkg = {
    name: `cmd-mod-${source.name}`,
    version: source.version,
    description: `Command Code mod: wakes the session for ${source.name} events (voice, Discord, chat, game) from the local event hub.`,
    type: 'module',
    license: source.license,
    homepage: source.homepage,
    repository: source.repository,
    keywords: ['cmd-mod', 'cmd-mod-hook', 'cmd-mod-command', 'cmd-mod-flag', ...source.keywords],
    files: ['index.js', 'waker-core.js'],
    commandcode: { mods: ['./index.js'] },
  }
  // Replacer functions: `$&`, `$'`, `$$` in command texts or paths are copied literally (Görev 20 A39).
  const index = sharedImport(modSource)
    .replace('__MCMATE_SERVICE__', () => JSON.stringify(launch.service))
    .replace('__MCMATE_KEY_FILE__', () => JSON.stringify(launch.keyFile))
    .replace('__MCMATE_COMMANDS__', () => JSON.stringify(source.commands.map(({ name, description, prompt }) => ({ name, description, prompt }))))
  return {
    'plugin.json': json(plugin),
    'mcp.json': json(mcp),
    ...skillFiles(ctx.skills),
    'mod/package.json': json(pkg),
    'mod/index.js': index,
    'mod/waker-core.js': ctx.wakerCore,
  }
}

export function validate(c) {
  const p = c.readJson('plugin.json')
  if (p) {
    if (p.$schema !== PLUGIN_SCHEMA) c.fail('plugin.json', `$schema must be ${PLUGIN_SCHEMA}`)
    if (typeof p.name !== 'string' || !NAME.test(p.name) || p.name.includes('--') || p.name.includes('..')) c.fail('plugin.json', 'name: 1-64 lowercase letters, digits, - or ., start and end with a letter or digit')
    for (const k of ['version', 'description', 'homepage', 'repository', 'license']) if (p[k] !== undefined && typeof p[k] !== 'string') c.fail('plugin.json', `${k} must be a string`)
    if (p.keywords !== undefined && (!Array.isArray(p.keywords) || p.keywords.some((k) => typeof k !== 'string'))) c.fail('plugin.json', 'keywords must be an array of strings')
    for (const k of Object.keys(p)) if (!PLUGIN_KEYS.includes(k)) c.warn('plugin.json', `unknown field ${k} (Command Code ignores it)`)
  }
  const m = c.readJson('mcp.json')
  if (m) {
    if (m.$schema !== MCP_SCHEMA) c.fail('mcp.json', `$schema must be ${MCP_SCHEMA}`)
    c.onlyKeys('mcp.json', m, ['$schema', 'mcpServers'])
    c.mcpServers('mcp.json', m.mcpServers, { requireType: true })
    for (const [name, s] of Object.entries(m.mcpServers ?? {})) {
      for (const k of Object.keys(s ?? {})) if (!STDIO_KEYS.includes(k)) c.fail('mcp.json', `${name}: unknown field ${k}`)
      if (typeof s?.command === 'string' && /[\\/]/.test(s.command) && !s.command.startsWith('./')) c.fail('mcp.json', `${name}: command must be a bare executable name or start with ./ (Command Code refuses paths)`)
      for (const k of Object.keys(s?.env ?? {})) if (/^PLUGIN_(ROOT|DATA)$/i.test(k)) c.fail('mcp.json', `${name}: env may not set ${k}`)
      if (s?.env?.MCMATE_HARNESS !== 'commandcode') c.warn('mcp.json', `${name}: MCMATE_HARNESS=commandcode missing (plugin_status research line)`)
    }
  }
  c.skills()
  const pkg = c.readJson('mod/package.json')
  if (pkg) {
    if (!pkg.name || !/^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name)) c.fail('mod/package.json', 'invalid npm name')
    if (pkg.type !== 'module') c.fail('mod/package.json', 'type must be module')
    if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes('cmd-mod')) c.fail('mod/package.json', 'keyword cmd-mod missing')
    const mods = pkg.commandcode?.mods
    if (!Array.isArray(mods) || !mods.length) c.fail('mod/package.json', 'commandcode.mods must list the mod entry')
    for (const e of mods ?? []) {
      if (typeof e !== 'string' || !/\.(ts|js|mts|mjs)$/.test(e)) c.fail('mod/package.json', `commandcode.mods entry ${e}: a .ts/.js/.mts/.mjs file`)
      else if (e.split('/').includes('..') || !c.exists(`mod/${e.replace(/^\.\//, '')}`)) c.fail('mod/package.json', `commandcode.mods entry ${e} not found inside mod/`)
    }
  }
  for (const f of ['mod/index.js', 'mod/waker-core.js']) {
    if (!c.exists(f)) { c.fail(f, 'missing'); continue }
    c.noPlaceholders(f)
    const r = spawnSync(process.execPath, ['--check', path.join(c.dir, ...f.split('/'))], { encoding: 'utf8' })
    if (r.status !== 0) c.fail(f, `syntax error: ${(r.stderr || '').split('\n').find(Boolean) ?? ''}`)
  }
  if (c.exists('mod/index.js')) {
    const text = fs.readFileSync(path.join(c.dir, 'mod', 'index.js'), 'utf8')
    if (/\.\.\/shared\//.test(text)) c.fail('mod/index.js', 'imports ../shared (the package carries ./waker-core.js)')
    if (!/export default createMod\(\)/.test(text)) c.fail('mod/index.js', 'default export must be the mod factory')
  }
}

/**
 * The Command Code CLI as a spawnable command. Order: MCMATE_COMMANDCODE_CLI (path to the package's dist/index.mjs, or
 * a command name), the npm package next to a `cmdc`/`cmd` shim on PATH (run as `node <index.mjs>`, no shell: Windows
 * .cmd shims and install paths with spaces need none), else the shim itself (Windows: `cmdc` through a shell; the
 * Windows binary is cmdc because cmd is cmd.exe).
 */
export function resolveCli({ env = process.env, execPath = process.execPath, platform = process.platform, exists = fs.existsSync } = {}) {
  const explicit = env.MCMATE_COMMANDCODE_CLI
  if (explicit) return /\.(c|m)?js$/i.test(explicit) ? { command: execPath, args: [explicit] } : { command: explicit, args: [], shell: platform === 'win32' }
  const names = platform === 'win32' ? ['cmdc.cmd', 'cmdc'] : ['cmd', 'cmdc']
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  for (const d of String(env[pathKey] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
    if (!names.some((n) => exists(join(d, n)))) continue
    for (const pkg of [join(d, 'node_modules', 'command-code', 'dist', 'index.mjs'), join(d, '..', 'lib', 'node_modules', 'command-code', 'dist', 'index.mjs')]) {
      if (exists(pkg)) return { command: execPath, args: [pkg] }
    }
  }
  return platform === 'win32' ? { command: 'cmdc', args: [], shell: true } : { command: 'cmd', args: [] }
}

export function installSteps({ dir, execPath = process.execPath, env = process.env, platform = process.platform, exists } = {}) {
  const cli = resolveCli({ env, execPath, platform, ...(exists ? { exists } : {}) })
  // Görev 26 B8: a shell step (Windows shim) quotes the command path (MCMATE_COMMANDCODE_CLI may hold spaces) and its
  // arguments through the shared helper (tools/platform.mjs shellStep), which refuses values cmd.exe would expand
  // (%NAME%, a double quote) by throwing ShellArgError. The node form needs no shell and passes values untouched.
  const step = (args, note) => ({ ...shellStep(cli.command, [...cli.args, ...args], { shell: Boolean(cli.shell) }), display: [cli.command, ...cli.args, ...args].join(' '), ...(note ? { note } : {}) })
  return [
    step(['plugins', 'add', dir], 'Agent Plugin: skills + the mcmate MCP server (copied to ~/.commandcode/plugins/mcmate).'),
    step(['mods', 'add', '-g', path.join(dir, 'mod')], 'Mod (user scope, used where it is): event hub -> turns, /mcmate-start|stop|status. Rebuilding keeps the path; run /reload in a running session.'),
  ]
}
