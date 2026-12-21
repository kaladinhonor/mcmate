// mcmate CLI: komut tablosu, bayrak ayrıştırma, öneri, yardım metni, özel kurulum delegeleri (cli.mjs'ten bölündü).
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Global flags accepted before or after the command. `null` = boolean flag, string = value placeholder. */
export const GLOBAL_FLAGS = Object.freeze({ '--lang': 'CODE', '--root': 'DIR', '--config': 'FILE', '--help': null })

/** Command table. Help text: `help.<command>`, `help.<command>.<sub>`, `flag.<command>.<flag without -->`. */
export const COMMANDS = Object.freeze({
  start: {
    delegate: true,
    flags: {
      '--real': null, '--duration-min': 'N', '--no-voice': null, '--no-discord': null, '--no-mcp': null, '--no-sync': null,
      '--server': null, '--watchdog': null, '--watchdog-restart': null, '--reset-connection': null, '--wait-sec': 'N',
      '--force': null, '--dry-run': null, '--detach': null,
    },
  },
  stop: { delegate: true, flags: { '--server': null, '--clean': null, '--dry-run': null } },
  status: { delegate: true, flags: { '--json': null } },
  doctor: { flags: { '--real': null, '--quick': null, '--json': null } },
  logs: { flags: { '--lines': 'N', '--follow': null, '--file': 'NAME', '--delete': null, '--days': 'N' } },
  watch: { delegate: true, positional: true, flags: { '--live': null, '--cost': null, '--full': null, '--interval': 'SEC', '--count': 'N' } },
  test: { delegate: true, flags: { '--no-build': null, '--only': 'LIST', '--live': null } },
  setup: { flags: { '--answers': 'FILE', '--force': null, '--skip-knowledge': null } },
  knowledge: { subs: ['update', 'status'], flags: { '--version': 'V', '--game': 'MODE', '--skip-wiki': null, '--java': 'PATH', '--force': null, '--json': null } },
  config: { subs: ['list', 'get', 'set'], flags: { '--json': null } },
  models: { subs: ['list', 'refresh'], flags: { '--provider': 'ID', '--json': null } },
  login: { flags: { '--provider': 'ID', '--accept-risk': 'TEXT', '--microsoft': null } },
  service: { subs: ['install', 'uninstall', 'status'], flags: { '--dry-run': null } },
  create: { subs: ['plugin'], flags: { '--kind': 'KIND', '--name': 'NAME', '--dir': 'DIR', '--force': null, '--dry-run': null } },
  mcp: { flags: { '--profile': 'NAME', '--no-connect': null, '--dry-run': null } },
  plugin: { subs: ['build', 'validate', 'service', 'install'], flags: { '--harness': 'LIST', '--launcher': 'KIND', '--out': 'DIR', '--fetch-schemas': null, '--voice': null, '--no-bridge': null, '--quiet': null, '--json': null, '--dry-run': null } },
  colab: {
    subs: ['run', 'save', 'restore', 'status', 'remote'],
    // Görev 41 B3: help and the bare `mcmate colab` list the subcommands in these groups (keys help.colab.<words>).
    groups: [
      { title: 'help.colab.group.local', subs: ['remote start', 'remote status', 'remote stop', 'remote save'] },
      { title: 'help.colab.group.vm', subs: ['run', 'save', 'restore', 'status'] },
    ],
    flags: {
      '--state-dir': 'DIR', '--save-min': 'N', '--max-hours': 'H', '--answers': 'FILE', '--keep': 'N', '--no-restore': null,
      '--force-restore': null, '--no-build': null, '--real': null, '--stdin-guard': null, '--json': null,
      // Görev 32 (`colab remote`):
      '--session': 'NAME', '--high-mem': null, '--interval': 'TIME', '--source': 'KIND', '--repo': 'URL', '--ref': 'REF', '--foreground': null,
      // Görev 35 (`colab remote stop --force`: close the machine even without a verified last save):
      '--force': null,
      // Görev 49: `colab run` / `colab remote start --reset-connection` (clear a persisted connection stop after the restore).
      '--reset-connection': null,
    },
  },
  update: { flags: { '--yes': null, '--json': null } },
  // Görev 39: local voice set-up (speech model download with progress, speech output environment).
  voice: { subs: ['install'], flags: { '--yes': null } },
  help: { positional: true, flags: {} },
})

// ---------------------------------------------------------------- suggestions

export function levenshtein(a, b) {
  a = String(a); b = String(b)
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[b.length]
}

/** Closest candidate, or null when nothing is reasonably close. A unique prefix match also counts. */
export function suggest(input, candidates) {
  const s = String(input ?? '').toLowerCase()
  if (!s) return null
  let best = null, bestD = Infinity
  for (const c of candidates) {
    const d = levenshtein(s, c.toLowerCase())
    if (d < bestD) { best = c; bestD = d }
  }
  const limit = Math.max(2, Math.floor(s.replace(/^-+/, '').length / 3))
  if (bestD <= limit) return best
  const pre = candidates.filter((c) => c.toLowerCase().startsWith(s) || (s.length >= 3 && s.startsWith(c.toLowerCase())))
  return pre.length === 1 ? pre[0] : null
}

// ---------------------------------------------------------------- argument parsing

export class UsageError extends Error {
  constructor(key, vars) {
    super(key)
    this.key = key
    this.vars = vars
  }
}

/**
 * Splits argv into command, positionals and flags. Flags may appear anywhere; `--flag=value` and `--flag value`.
 * Throws UsageError for unknown flags (with a suggestion) or a missing value.
 */
export function parseArgs(argv) {
  const global = {}
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h') { global['--help'] = true; continue }
    const [name, inline] = a.startsWith('--') ? a.split(/=(.*)/s, 2) : [a]
    if (Object.prototype.hasOwnProperty.call(GLOBAL_FLAGS, name)) {
      if (GLOBAL_FLAGS[name] === null) global[name] = true
      else {
        const v = inline ?? argv[++i]
        if (v === undefined) throw new UsageError('cli.missingValue', { flag: name })
        global[name] = v
      }
    } else rest.push(a)
  }
  const command = rest.shift()
  return { global, command, rest }
}

/** Parses command-level flags against the command's table. Returns { positionals, flags, raw }. */
export function parseCommandArgs(command, rest) {
  const spec = COMMANDS[command]
  const positionals = [], flags = {}, raw = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a.startsWith('--')) { positionals.push(a); raw.push(a); continue }
    const [name, inline] = a.split(/=(.*)/s, 2)
    if (!Object.prototype.hasOwnProperty.call(spec.flags, name)) {
      const s = suggest(name, Object.keys(spec.flags))
      throw new UsageError(s ? 'cli.unknownFlagSuggest' : 'cli.unknownFlag', { flag: name, command, suggestion: s })
    }
    if (spec.flags[name] === null) {
      if (inline !== undefined) throw new UsageError('cli.flagNoValue', { flag: name })
      flags[name] = true
      raw.push(name)
    } else {
      const v = inline ?? rest[++i]
      if (v === undefined || (inline === undefined && v.startsWith('--'))) throw new UsageError('cli.missingValue', { flag: name })
      flags[name] = v
      raw.push(name, v)
    }
  }
  return { positionals, flags, raw }
}

// ---------------------------------------------------------------- help

/**
 * Görev 41 B3: the grouped subcommand lines of a command ("  <group title>" then "    <sub>  <one line>"), all groups
 * or only those whose subcommands start with `prefix` (e.g. 'remote ').
 */
export function subGroupLines(t, name, { prefix = '' } = {}) {
  const lines = []
  for (const g of COMMANDS[name].groups ?? []) {
    const subs = g.subs.filter((s) => s.startsWith(prefix))
    if (!subs.length) continue
    lines.push(`  ${t(g.title)}`)
    for (const s of subs) lines.push(`    ${s.padEnd(22)} ${t(`help.${name}.${s.split(' ').join('.')}`)}`)
  }
  return lines
}

function commandUsage(t, name) {
  const spec = COMMANDS[name]
  const lines = [`mcmate ${name}${spec.subs ? ` <${spec.subs.join('|')}>` : ''}${spec.positional && name !== 'help' ? ' [N]' : name === 'help' ? ' [command]' : ''}`, `  ${t(`help.${name}`)}`]
  if (spec.groups) lines.push(...subGroupLines(t, name))
  else if (spec.subs) for (const s of spec.subs) lines.push(`    ${s.padEnd(22)} ${t(`help.${name}.${s}`)}`)
  for (const [f, v] of Object.entries(spec.flags)) lines.push(`    ${(v ? `${f} ${v}` : f).padEnd(22)} ${t(`flag.${name}.${f.slice(2)}`)}`)
  return lines.join('\n')
}

export function helpText(t, command) {
  if (command && COMMANDS[command]) return commandUsage(t, command)
  const lines = [t('help.title'), '', t('help.usage'), '', t('help.commands')]
  for (const c of Object.keys(COMMANDS)) lines.push(`  ${c.padEnd(10)} ${t(`help.${c}`)}`)
  lines.push('', t('help.globalFlags'))
  for (const [f, v] of Object.entries(GLOBAL_FLAGS)) lines.push(`  ${(v ? `${f} ${v}` : f).padEnd(16)} ${t(`flag.global.${f.slice(2)}`)}`)
  lines.push('', t('help.more'))
  return lines.join('\n')
}

// ---------------------------------------------------------------- command handlers

/** English `start` flags -> the supervisor's current flag names (open-source layout runs the supervisor directly). */
export const SUPERVISOR_FLAGS = Object.freeze({ '--real': '--gercek', '--no-mcp': '--mcpsiz', '--no-sync': '--sync-yok', '--duration-min': '--sure-dk' })
/** `start` flags consumed by the CLI itself. */
const START_OWN_FLAGS = new Set(['--force', '--dry-run', '--detach', '--wait-sec', '--reset-connection'])
/** `start` flags that only mean something with the private launcher (voice/Discord are separate processes there). */
const START_PRIVATE_ONLY = new Set(['--no-voice', '--no-discord', '--server', '--watchdog', '--watchdog-restart'])

export function supervisorArgs(raw) {
  const out = [], ignored = []
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]
    const hasValue = COMMANDS.start.flags[a] !== null && COMMANDS.start.flags[a] !== undefined
    if (START_OWN_FLAGS.has(a)) { if (hasValue) i++; continue }
    if (START_PRIVATE_ONLY.has(a)) { ignored.push(a); continue }
    if (SUPERVISOR_FLAGS[a]) { out.push(SUPERVISOR_FLAGS[a]); if (hasValue) out.push(raw[++i]); continue }
    out.push(a)
  }
  return { args: out, ignored }
}
