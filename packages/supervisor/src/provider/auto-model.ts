// Görev 27: `model: "auto"` of a claude-agent role is resolved before the SDK sees it. It used to reach the Claude
// Agent SDK as the literal model id "auto", which the API refuses ("There's an issue with the selected model (auto)"),
// so a fresh open-source install (setup writes "auto") never played. Order (docs/providers.md: "auto picks the
// recommended model for the role from the catalog"):
//   1. the cached model catalog (<install root>/.runtime/models-cache.json, written by `mcmate models`; no network here);
//   2. the built-in default of the role (the pair the live 30-minute runs use: Haiku player, Sonnet advisor).
// Only claude-agent roles are resolved here; gateway and harness adapters already refuse "auto" (roles.ts).
// Old behaviour (pass "auto" through): MCMATE_AUTO_MODEL_LEGACY=1.
import path from 'node:path'
import { ModelCatalog } from './catalog.js'
import { resolveRoles, type RolesSource } from './roles.js'
import { DANISMAN_VARSAYILAN } from '../advisor/rules.js'

export const AUTO_DEFAULTS = Object.freeze({ player: 'claude-haiku-5-5', advisor: DANISMAN_VARSAYILAN.model })

export type AutoRole = keyof typeof AUTO_DEFAULTS
export interface AutoChoice { model: string; source: 'catalog' | 'default'; note?: string }
export type AutoResolution = Partial<Record<AutoRole, AutoChoice>>

/** Catalog lookup seam (tests inject one); resolves from the cache file only. */
export type CatalogLookup = (role: AutoRole, provider: { id: string; kind: string; baseUrl?: string }) => Promise<string | undefined>

export function cacheCatalogLookup(root: string): CatalogLookup {
  return async (role, p) => {
    const cat = new ModelCatalog({ sources: [{ name: p.id, kind: p.kind as never, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) }], cachePath: path.join(root, '.runtime', 'models-cache.json') })
    await cat.load()
    return cat.resolve(role, { model: 'auto' }, { provider: p.id }).model
  }
}

export async function resolveAutoModels(settings: RolesSource, lookup: CatalogLookup, env: NodeJS.ProcessEnv = process.env): Promise<AutoResolution> {
  if (env.MCMATE_AUTO_MODEL_LEGACY === '1') return {}
  let roles
  try {
    roles = resolveRoles(settings)
  } catch {
    return {} // invalid roles are reported (and refused) by the provider setup that runs next
  }
  const out: AutoResolution = {}
  for (const role of ['player', 'advisor'] as const) {
    const r = roles[role]
    if (r.model !== 'auto' || r.provider.adapter !== 'claude-agent') continue
    let model: string | undefined
    let note: string | undefined
    try {
      model = await lookup(role, { id: r.provider.id, kind: String(r.provider.kind), ...(r.provider.baseUrl ? { baseUrl: r.provider.baseUrl } : {}) })
    } catch (err) {
      note = `model catalog unreadable (${err instanceof Error ? err.message : String(err)})`
    }
    out[role] = model ? { model, source: 'catalog' } : { model: AUTO_DEFAULTS[role], source: 'default', ...(note ? { note } : {}) }
  }
  return out
}
