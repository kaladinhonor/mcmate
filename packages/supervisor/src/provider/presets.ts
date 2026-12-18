// Provider and CLI presets as data (TASARIM §17.b, §20.A):
//   supervisor/presets/providers/<id>.json  → openai-compatible provider configs (official-API subscriptions)
//   supervisor/presets/cli/<id>.json        → cli-subprocess presets (claude, codex, agy)
// mergeProviderPresets() fills `providers.<id>` entries that name a preset; explicit config fields win.
// Endpoint URLs in the provider presets were cross-checked against opencodex (MIT) registry data; see
// THIRD_PARTY_NOTICES.md. Unverified entries carry `"verified": false`.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { PROVIDER_KINDS } from './model-info.js'
import type { ProviderConfig, ProviderKind } from './types.js'

/** supervisor/presets (same relative path from src/provider and dist/provider). */
export const PRESETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../presets')

export class PresetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PresetError'
  }
}

/** Hosts that are never allowed (Antigravity internal endpoints, TASARIM §20.C). */
const FORBIDDEN_HOSTS = [/(^|\.)cloudcode-pa\.googleapis\.com$/i]

export function assertAllowedEndpoint(url: string, where: string): void {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    throw new PresetError(`${where}: invalid URL`)
  }
  if (FORBIDDEN_HOSTS.some((re) => re.test(host))) throw new PresetError(`${where}: Antigravity internal endpoints are not supported`)
}

const ID = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)

const ProviderPresetSchema = z
  .object({
    id: ID,
    label: z.string().min(1),
    adapter: z.literal('openai-compatible'),
    kind: z.enum(PROVIDER_KINDS as unknown as [ProviderKind, ...ProviderKind[]]),
    baseUrl: z.string().regex(/^https:\/\/[^\s]+$/),
    apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    modelsUrl: z.string().regex(/^https:\/\/[^\s]+$/).optional(),
    schemaDialect: z.enum(['openai', 'gemini']).optional(),
    costMode: z.enum(['auto', 'unknown']),
    /** Flat-rate subscription (call limits only). */
    subscription: z.boolean(),
    /** false: endpoint / auth not verified against an official source yet. */
    verified: z.boolean(),
    source: z.string().optional(),
    docs: z.string().optional(),
    notes: z.string().optional(),
    /** Görev 19: player reaction-speed defaults for this provider (provider/pace.ts). */
    pace: z
      .object({
        urgentPreempt: z.boolean().optional(),
        maxToolsPerTurn: z.number().int().min(0).max(500).optional(),
        maxTurnSec: z.number().int().min(0).max(3600).optional(),
        advisorTimeoutSec: z.number().min(5).max(180).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
export type ProviderPreset = z.infer<typeof ProviderPresetSchema>

const CliPresetSchema = z
  .object({
    id: ID,
    label: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()),
    modelArgs: z.array(z.string()).optional(),
    effortArgs: z.array(z.string()).optional(),
    webArgs: z.array(z.string()).optional(),
    parser: z.enum(['claude-json', 'codex-jsonl', 'text']),
    timeoutSec: z.number().int().positive().max(3600).optional(),
    modelsCommand: z.object({ args: z.array(z.string()), parser: z.enum(['lines', 'json-ids']) }).strict().optional(),
    verified: z.boolean(),
    docs: z.string().optional(),
    notes: z.string().optional(),
  })
  .strict()
export type CliPreset = z.infer<typeof CliPresetSchema>

function readDir<T>(dir: string, schema: z.ZodType<T>, what: string): Map<string, T> {
  const out = new Map<string, T>()
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  } catch {
    return out
  }
  for (const f of files) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path.join(dir, f), 'utf8'))
    } catch (e) {
      throw new PresetError(`${what} preset ${f}: invalid JSON (${(e as Error).message})`)
    }
    const r = schema.safeParse(raw)
    if (!r.success) throw new PresetError(`${what} preset ${f}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`)
    const id = (r.data as { id: string }).id
    if (`${id}.json` !== f) throw new PresetError(`${what} preset ${f}: id '${id}' must match the file name`)
    out.set(id, r.data)
  }
  return out
}

export function loadProviderPresets(dir = path.join(PRESETS_DIR, 'providers')): Map<string, ProviderPreset> {
  const m = readDir(dir, ProviderPresetSchema, 'provider')
  for (const p of m.values()) {
    assertAllowedEndpoint(p.baseUrl, `provider preset '${p.id}'`)
    if (p.modelsUrl) assertAllowedEndpoint(p.modelsUrl, `provider preset '${p.id}'`)
  }
  return m
}

export function loadCliPresets(dir = path.join(PRESETS_DIR, 'cli')): Map<string, CliPreset> {
  return readDir(dir, CliPresetSchema, 'cli')
}

export function loadCliPreset(id: string, dir?: string): CliPreset {
  const all = loadCliPresets(dir)
  const p = all.get(id)
  if (!p) throw new PresetError(`cli preset '${id}' not found (known: ${[...all.keys()].join(', ') || '-'})`)
  return p
}

/**
 * Görev 20: older preset / provider ids → preset file id (`mcmate setup` wrote `command-code`, the preset file is
 * `commandcode.json`).
 */
export const PRESET_ALIASES: Readonly<Record<string, string>> = Object.freeze({ 'command-code': 'commandcode' })

/** Preset by id or alias. */
export function findProviderPreset(id: string | undefined, presets: Map<string, ProviderPreset>): ProviderPreset | undefined {
  if (!id) return undefined
  return presets.get(id) ?? (Object.prototype.hasOwnProperty.call(PRESET_ALIASES, id) ? presets.get(PRESET_ALIASES[id]!) : undefined)
}

let cachedPresets: Map<string, ProviderPreset> | undefined
/** Built-in provider presets, loaded once per process (production role resolution). */
export function builtinProviderPresets(): Map<string, ProviderPreset> {
  return (cachedPresets ??= loadProviderPresets())
}

/**
 * Görev 20 A6: one provider entry as used at run time: a `preset` (openai-compatible) fills missing fields (explicit
 * fields win) and every endpoint is checked against forbidden hosts (user settings too, not only preset files).
 */
export function applyProviderPreset(id: string, cfg: ProviderConfig, presets?: Map<string, ProviderPreset>): ProviderConfig {
  let merged: ProviderConfig = { ...cfg }
  if (cfg.preset && cfg.adapter === 'openai-compatible') {
    const all = presets ?? builtinProviderPresets()
    const p = findProviderPreset(cfg.preset, all)
    if (!p) throw new PresetError(`providers.${id}: unknown preset '${cfg.preset}' (known: ${[...all.keys()].join(', ') || '-'})`)
    merged = { ...presetToConfig(p) }
    for (const [k, v] of Object.entries(cfg)) if (v !== undefined) (merged as unknown as Record<string, unknown>)[k] = v
  }
  if (merged.baseUrl) assertAllowedEndpoint(merged.baseUrl, `providers.${id}`)
  if (merged.modelsUrl) assertAllowedEndpoint(merged.modelsUrl, `providers.${id}`)
  return merged
}

/** Provider config produced by a preset (no undefined keys). */
export function presetToConfig(p: ProviderPreset): ProviderConfig {
  const c: ProviderConfig = { kind: p.kind, adapter: p.adapter, baseUrl: p.baseUrl, apiKeyEnv: p.apiKeyEnv, costMode: p.costMode, preset: p.id }
  if (p.modelsUrl) c.modelsUrl = p.modelsUrl
  if (p.schemaDialect) c.schemaDialect = p.schemaDialect
  return c
}

/**
 * Merges presets into provider configs. An entry with `preset: '<id>'` (openai-compatible) gets the preset's
 * fields as defaults; explicit fields win. `addMissing` also exposes every preset under its own id when the
 * config does not define that id (the default provider list). Every resulting baseUrl is checked against
 * forbidden hosts.
 */
export function mergeProviderPresets(
  providers: Record<string, ProviderConfig> = {},
  presets: Map<string, ProviderPreset> = loadProviderPresets(),
  o: { addMissing?: boolean } = {},
): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = {}
  for (const [id, cfg] of Object.entries(providers)) out[id] = applyProviderPreset(id, cfg, presets)
  if (o.addMissing) for (const p of presets.values()) if (!Object.prototype.hasOwnProperty.call(out, p.id)) out[p.id] = presetToConfig(p)
  return out
}
