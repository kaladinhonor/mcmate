// catalog_search and knowledge_obtain. Moved from mcp-server.ts (Gorev 16).
import { z } from 'zod'
import { capabilityStatus } from '../capabilities.js'
import { disabledSkillIds } from '../server-profile.js'
import { slimCatalogResult } from '../tool-output.js'
import { skillIdAliases, skillIdToolHints } from '../skill-compat.js'
import { normalizeSearchText, jsonResult } from './util.js'
import { skillSearchAliases } from './search-aliases.js'
import type { McpContext } from './context.js'
import { libraryFor } from './tools-library.js'

export function registerCatalogTools(ctx: McpContext) {
  ctx.registerTool('catalog_search', {
    description: 'Search skills/capabilities/registry by natural language or exact id. Top skill matches include callable parameter schemas; use before unfamiliar run_skill.',
    inputSchema: z.object({
      query: z.string().min(1).max(256),
      domains: z.array(z.enum(['skills', 'capabilities', 'registry'])).min(1).max(3).default(['skills', 'capabilities', 'registry']),
      limit: z.number().int().min(1).max(50).default(20),
      includeSkillSchemas: z.boolean().default(true)
    })
  }, async ({ query, domains, limit, includeSkillSchemas }) => {
    const needle = normalizeSearchText(query.trim())
    const requestedId = query.trim().toLowerCase()
    const aliasCanonicalSkill = skillIdAliases[requestedId]
    const requestedTool = skillIdToolHints[requestedId]
    const tokens = needle.split(/[^a-z0-9_.-]+/).filter(Boolean)
    // Small intent-synonym expansion keeps high-level recovery skills
    // discoverable when the planner searches in natural Minecraft language
    // ("stuck", "jump", "climb", "rescue") instead of remembering an exact
    // skill id such as navigation.escape_to_surface/navigation.pillar_up.
    const recoverySynonyms: Record<string, string[]> = {
      jump: ['pillar', 'tower', 'scaffold', 'upward'],
      climb: ['pillar', 'tower', 'scaffold', 'surface', 'shaft'],
      stuck: ['escape', 'rescue', 'pillar', 'surface', 'shaft', 'staircase'],
      trapped: ['escape', 'rescue', 'pillar', 'surface', 'shaft', 'staircase'],
      rescue: ['escape', 'pillar', 'surface', 'shaft', 'staircase'],
      strand: ['escape', 'rescue', 'pillar', 'surface'],
      stranded: ['escape', 'rescue', 'pillar', 'surface'],
      pit: ['pillar', 'tower', 'scaffold', 'escape'],
      shaft: ['pillar', 'tower', 'scaffold', 'escape'],
      underground: ['escape', 'surface', 'staircase', 'pillar'],
      cave: ['escape', 'surface', 'staircase', 'pillar'],
      tunnel: ['escape', 'surface', 'staircase', 'pillar'],
      elevator: ['pillar', 'tower', 'scaffold']
    }
    const recoveryIntent = tokens.some((token) => recoverySynonyms[token] != null)
    const expandedTokens = [...new Set(tokens.flatMap((token) => [token, ...(recoverySynonyms[token] ?? [])]))]
    const score = (text: string): number => {
      const lower = normalizeSearchText(text)
      const words = lower.split(/[^a-z0-9_.-]+/).filter(Boolean)
      let total = lower === needle ? 100 : lower.startsWith(needle) ? 40 : lower.includes(needle) ? 20 : 0
      for (const token of expandedTokens) {
        if (lower === token) {
          total += 25
          continue
        }
        if (words.includes(token)) {
          total += tokens.includes(token) ? 9 : 5
          continue
        }
        // Natural-language queries often carry suffixes (e.g. Turkish
        // "ziplayip", "itemleri") while aliases use a short imperative/root
        // ("zipla", "item"). Match that relation only for reasonably long
        // words so short tokens such as "gec" do not accidentally rank
        // unrelated "gece"/"gecit" skills above the intended action.
        const stemMatch = token.length >= 4 && words.some((word) =>
          word.length >= 4 && (word.startsWith(token) || token.startsWith(word))
        )
        if (stemMatch) {
          total += tokens.includes(token) ? 6 : 4
          continue
        }
        if (token.length >= 5 && lower.includes(token)) total += tokens.includes(token) ? 3 : 2
      }
      return total
    }
    const results: Array<Record<string, unknown> & { score: number }> = []
    if (domains.includes('skills')) {
      for (const skill of ctx.registry.list()) {
        const aliases = skillSearchAliases[skill.id] ?? []
        let relevance = score(`${skill.id} ${skill.category} ${skill.description} ${aliases.join(' ')}`)
        // Aliases are curated intent phrases rather than incidental words in a
        // long description, so reward direct alias overlap enough to keep the
        // intended skill in the small schema-expanded result set.
        for (const alias of aliases) {
          const normalizedAlias = normalizeSearchText(alias)
          if (normalizedAlias === needle) relevance += 60
          else if (tokens.some((token) => normalizedAlias.includes(token))) relevance += 8
        }
        if (aliasCanonicalSkill === skill.id) relevance += 120
        if (recoveryIntent && skill.id === 'navigation.escape_to_surface') relevance += 80
        if (recoveryIntent && skill.id === 'navigation.pillar_up') relevance += 75
        if (relevance > 0) results.push({ domain: 'skills', score: relevance, ...skill })
      }
    }
    if (domains.includes('capabilities')) {
      for (const capability of capabilityStatus) {
        const relevance = score(`${capability.id} ${capability.group} ${capability.status} ${capability.notes}`)
        if (relevance > 0) results.push({ domain: 'capabilities', score: relevance, ...capability })
      }
    }
    if (domains.includes('registry')) {
      const snapshot = ctx.rawBody.registrySnapshot()
      for (const [kind, names] of Object.entries({ blocks: snapshot.blocks, items: snapshot.items, entities: snapshot.entities })) {
        for (const name of names) {
          const relevance = score(name)
          if (relevance > 0) results.push({ domain: 'registry', kind, name, score: relevance })
        }
      }
    }
    results.sort((a, b) => b.score - a.score || String(a.domain).localeCompare(String(b.domain)))
    let schemaCount = 0
    const selected = results.slice(0, limit).map(({ score: _score, ...entry }) => {
      if (!includeSkillSchemas || schemaCount >= 4 || entry.domain !== 'skills' || typeof entry.id !== 'string' || typeof entry.version !== 'number') return entry
      schemaCount++
      return { ...entry, paramsSchema: ctx.skillParamSchema(entry.id, entry.version) }
    })
    const hints: Record<string, unknown> = {}
    if (aliasCanonicalSkill) {
      hints.skillAlias = {
        requested: requestedId,
        canonical: aliasCanonicalSkill,
        note: `Use ${aliasCanonicalSkill} as the canonical run_skill id.`
      }
    }
    if (requestedTool) {
      hints.toolInsteadOfSkill = {
        requested: requestedId,
        tool: requestedTool,
        note: `${requestedId} is an MCP tool, not a run_skill skill id.`
      }
    }
    if (recoveryIntent) {
      const disabled = new Set(disabledSkillIds(ctx.serverProfile))
      hints.selfRescueSkills = ['navigation.escape_to_surface', 'navigation.pillar_up', 'navigation.hand_stair_up'].filter((id) => !disabled.has(id))
      hints.note = 'For stuck/trapped/pit/shaft recovery, prefer these dedicated skills before generic goto, parkour, manual block placement or asking another player for help.'
    }
    return jsonResult({
      query,
      hints: Object.keys(hints).length ? hints : undefined,
      results: ctx.slimOutput ? selected.map(slimCatalogResult) : selected
    }, ctx.mirrorMode)
  })

  ctx.registerTool('knowledge_obtain', {
    description: 'Plan how to obtain an item with the current inventory (recipe dependency tree from version-matched minecraft-data, direct recipes, blocks that drop it). With the local game data installed it also returns `loot`: for a block id the harvest tool tier and what it drops (silk touch/fortune), for a mob id (e.g. zombie) what it drops (looting, killed-by-player), for an item the loot tables that produce it and its tags. Use it for crafting plans and drop questions instead of guessing; for explanations use minecraft_lookup.',
    inputSchema: z.object({ item: z.string().min(1).max(256).describe('Item, block or mob id, e.g. iron_pickaxe, diamond_ore, zombie.'), count: z.number().int().min(1).max(4096).default(1) })
  }, async ({ item, count }) => {
    // Görev 28: works before the login too (plan with an empty inventory; said in inventoryNote).
    const connected = ctx.rawBody.getConnectionState() === 'connected'
    const inventory = connected ? ctx.rawBody.inventorySnapshot().inventory.reduce<Record<string, number>>((out, entry) => {
      out[entry.name] = (out[entry.name] ?? 0) + entry.count
      return out
    }, {}) : {}
    const id = item.trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_')
    const library = libraryFor(ctx)
    const game = library.game(ctx.runtimeVersion)
    let loot: Record<string, unknown>
    try {
      if (!game) {
        // Görev 29: a damaged or locked install is not "no game data" (the fix differs).
        const problem = library.gameProblem(ctx.runtimeVersion)
        loot = { available: false, note: !problem ? `No local game data for ${ctx.runtimeVersion}; run "mcmate knowledge update".`
          : problem.startsWith('GAME_INDEX_BUSY') ? `The local game data for ${ctx.runtimeVersion} is in use or locked by another program; retry when it is done (for example a running "mcmate knowledge update").`
            : `The local game data for ${ctx.runtimeVersion} is damaged and could not be rebuilt from its JSON files; run "mcmate knowledge update" (or "mcmate knowledge update --force").` }
      } else {
        const readLoot = (g: NonNullable<typeof game>): Record<string, unknown> => {
          const kinds = (['block', 'entity_type', 'item'] as const).filter((r) => g.has(r, id))
          // Block first (harvest + drops), then the item (ender_pearl is also a thrown-pearl entity), then a mob (zombie).
          const lines = kinds.includes('block') ? g.facts({ registry: 'block', id }, { harvestTools: (b) => ctx.knowledge.harvestTools(b) })
            : kinds.includes('item') ? g.facts({ registry: 'item', id })
              : kinds.includes('entity_type') ? g.facts({ registry: 'entity_type', id }) : []
          return lines.length ? { available: true, source: `${g.manifest.source} ${g.manifest.version}`, facts: lines.slice(1) } : { available: true, note: `"${id}" is not a block, mob or item id in ${g.manifest.version}` }
        }
        try { loot = readLoot(game) } catch (error) {
          // Damage deeper than the open check reads is rebuilt once from the local JSON (Görev 29 F2); a damaged game
          // file must not take the crafting plan down with it.
          let failure = error
          let again: ReturnType<typeof library.game>
          try { again = library.rebuildAfterReadError(ctx.runtimeVersion, error) } catch (repairError) { failure = repairError }
          try { loot = again ? { ...readLoot(again), rebuilt: 'the damaged game data index was rebuilt from the local JSON files' } : { available: false } } catch (retryError) { failure = retryError; loot = { available: false } } finally { again?.release() }
          if (loot.available === false) loot.note = `Reading the local game data for ${game.manifest.version} failed (${(failure as Error).message}); it may be damaged. Run "mcmate knowledge update" if this repeats.`
        }
      }
    } finally {
      // No open index file between calls: Windows refuses to swap game/<version> (mcmate knowledge update) otherwise.
      game?.release()
    }
    return jsonResult({
      version: ctx.runtimeVersion,
      item,
      count,
      ...(connected ? {} : { inventoryNote: 'not connected: planned with an empty inventory' }),
      plan: ctx.knowledge.planObtain(item, count, inventory),
      recipes: ctx.knowledge.recipesFor(item).slice(0, 12),
      blocksDropping: ctx.knowledge.blocksDropping(item).slice(0, 64),
      loot
    }, ctx.mirrorMode)
  })
}
