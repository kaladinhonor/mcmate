// Finds and loads the install settings (TASARIM §4): MCMATE_CONFIG, else config.local.json, else config.json.
// When no file exists the caller may supply a fallback (the private install uses a legacy converter); otherwise
// the defaults apply. Results are plain v1 objects validated by schema.ts.
import fs from 'node:fs'
import { installPaths, type InstallPaths } from './paths.js'
import { loadSettings, runMigrations, type LoadOptions } from './migrations.js'
import { SettingsError, defaultSettings, parseSettings, type Settings } from './schema.js'

export type SettingsSource = 'file' | 'fallback' | 'defaults'

export interface InstallSettings {
  settings: Settings
  source: SettingsSource
  /** Config file that was read (source 'file'). */
  file?: string
  root: string
  /** Migration notes (source 'file') or fallback warnings. */
  notes: string[]
}

export interface InstallSettingsOptions extends LoadOptions {
  env?: NodeJS.ProcessEnv
  /** Location of the calling module; used to find the checkout root when MCMATE_ROOT is unset. */
  here?: string
  exists?: (p: string) => boolean
  /** Called only when no config file exists. Returns a raw settings object (any version) or null. */
  fallback?: (root: string) => { settings: unknown; warnings?: string[] } | null
}

/** First existing config file, or null. An explicit MCMATE_CONFIG that does not exist is an error. */
export function findConfigFile(paths: InstallPaths, exists: (p: string) => boolean = fs.existsSync): string | null {
  if (paths.explicitConfig) {
    if (!exists(paths.explicitConfig)) throw new SettingsError(`MCMATE_CONFIG points to a missing file: ${paths.explicitConfig}`)
    return paths.explicitConfig
  }
  return paths.configCandidates.find((f) => exists(f)) ?? null
}

export function loadInstallSettings(opts: InstallSettingsOptions = {}): InstallSettings {
  const paths = installPaths(opts.env ?? process.env, opts.here)
  const file = findConfigFile(paths, opts.exists)
  if (file) {
    const r = loadSettings(file, opts)
    return { settings: r.settings, source: 'file', file, root: paths.root, notes: r.changes }
  }
  const fb = opts.fallback?.(paths.root)
  if (fb) {
    const raw = fb.settings
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SettingsError('settings fallback: expected an object')
    const m = runMigrations(raw as Record<string, unknown>)
    return { settings: parseSettings(m.output, 'settings fallback'), source: 'fallback', root: paths.root, notes: [...(fb.warnings ?? []), ...m.changes] }
  }
  return { settings: defaultSettings(), source: 'defaults', root: paths.root, notes: [] }
}
