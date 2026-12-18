// Config migrations (TASARIM §15): an ordered list of pure `{from, to, migrate}` steps. loadSettings() reads
// the file, runs every step from the file's version up to SETTINGS_VERSION, validates the result, and (when
// something changed) keeps a `.bak` copy of the original before rewriting the file. A file newer than this
// build is refused with a clear error instead of being guessed at.
import fs from 'node:fs'
import { atomicWriteFileSync } from '../atomic-write.js'
import { SETTINGS_VERSION, SettingsError, parseSettings, type Settings } from './schema.js'

type Json = Record<string, unknown>

export interface Migration {
  from: number
  to: number
  /** Pure: returns a new object, never mutates the input. Pushes one line per change into `log`. */
  migrate(input: Json, log: string[]): Json
}

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

/** Moves `obj[from]` to `obj[to]` when `to` is unset. */
function move(obj: Json, from: string, to: string, log: string[], label = `${from} → ${to}`): void {
  if (!(from in obj)) return
  if (obj[to] === undefined) obj[to] = obj[from]
  delete obj[from]
  log.push(label)
}

/**
 * 0 → 1. Version 0 is the unversioned draft used in the Stage A design notes (TASARIM §7, §10):
 * `bot.{name,wakeWords}`, `discord.*`, singular `budget`, `memory.vaultDir`. Version 1 renames them.
 */
export const migrate0to1: Migration = {
  from: 0,
  to: 1,
  migrate(input, log) {
    const out: Json = structuredClone(input)
    if (isObj(out.bot)) {
      const bot = out.bot as Json
      if (bot.name !== undefined) {
        if (out.botName === undefined) out.botName = bot.name
        log.push('bot.name → botName')
      }
      if (Array.isArray(bot.wakeWords)) {
        const voice = isObj(out.voice) ? (out.voice as Json) : (out.voice = {} as Json)
        if (voice.wakeWords === undefined) voice.wakeWords = bot.wakeWords
        log.push('bot.wakeWords → voice.wakeWords')
      }
      delete out.bot
    }
    if (isObj(out.discord)) {
      const channels = isObj(out.channels) ? (out.channels as Json) : (out.channels = {} as Json)
      if (channels.discord === undefined) channels.discord = out.discord
      delete out.discord
      log.push('discord → channels.discord')
    }
    move(out, 'budget', 'budgets', log)
    if (isObj(out.memory) && 'vaultDir' in (out.memory as Json)) {
      // The vault was only used for an end-of-session sync command; that is a hook now.
      const mem = out.memory as Json
      delete mem.vaultDir
      log.push('memory.vaultDir removed (use hooks.onSessionEnd)')
    }
    out.version = 1
    log.push('version 0 → 1')
    return out
  },
}

export const MIGRATIONS: readonly Migration[] = Object.freeze([migrate0to1])

/** Version of a raw config object: missing → 0 (unversioned draft). */
export function versionOf(raw: Json): number {
  const v = raw.version
  if (v === undefined) return 0
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new SettingsError(`config: version must be a non-negative integer (got ${JSON.stringify(v)})`)
  return v
}

export interface MigrationResult {
  output: Json
  from: number
  to: number
  changes: string[]
}

/** Runs the ordered steps from the object's version to `target`. Pure (input untouched). */
export function runMigrations(raw: Json, migrations: readonly Migration[] = MIGRATIONS, target = SETTINGS_VERSION): MigrationResult {
  const from = versionOf(raw)
  if (from > target)
    throw new SettingsError(`config: version ${from} is newer than this build supports (${target}); update the software or restore the .bak copy`)
  let cur: Json = raw
  let v = from
  const changes: string[] = []
  while (v < target) {
    const step = migrations.find((m) => m.from === v)
    if (!step) throw new SettingsError(`config: no migration from version ${v}`)
    if (step.to <= v) throw new SettingsError(`config: migration ${step.from} → ${step.to} does not move forward`)
    cur = step.migrate(cur, changes)
    cur.version = step.to
    v = step.to
  }
  return { output: cur, from, to: v, changes }
}

export interface LoadedSettings {
  settings: Settings
  file: string
  /** Version found in the file before migration. */
  fromVersion: number
  /** Human-readable list of what the migrations changed (empty when the file was current). */
  changes: string[]
  /** Backup written before the file was rewritten. */
  backupFile?: string
}

export interface LoadOptions {
  migrations?: readonly Migration[]
  /** Rewrite the file after migrating (default true). The original is kept as `<file>.bak`. */
  write?: boolean
}

export function readJsonFile(file: string): unknown {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '')
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new SettingsError(`${file}: broken JSON (${(e as Error).message})`)
  }
}

/** Reads, migrates (with `.bak` + rewrite), validates. Throws SettingsError with every issue listed. */
export function loadSettings(file: string, opts: LoadOptions = {}): LoadedSettings {
  if (!fs.existsSync(file)) throw new SettingsError(`config file not found: ${file}`)
  const raw = readJsonFile(file)
  if (!isObj(raw)) throw new SettingsError(`${file}: the top level must be a JSON object`)
  const m = runMigrations(raw, opts.migrations ?? MIGRATIONS)
  const settings = parseSettings(m.output, file)
  const out: LoadedSettings = { settings, file, fromVersion: m.from, changes: m.changes }
  if (m.changes.length && opts.write !== false) {
    // One backup per source version, so a later migration never overwrites the oldest original.
    const bak = `${file}.v${m.from}.bak`
    fs.copyFileSync(file, bak)
    atomicWriteFileSync(file, JSON.stringify(m.output, null, 2) + '\n') // Görev 20 A40(2)
    out.backupFile = bak
  }
  return out
}
