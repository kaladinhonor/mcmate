// Compact, model-friendly summaries of vanilla loot tables (Java Edition 1.21+ / 26.x data-pack JSON).
// The summary only restates what the JSON says: probabilities are never invented, unknown functions and
// conditions are surfaced by id instead of being dropped.

export interface LootDrop { item: string; count?: string; chance?: string; when?: string[]; notes?: string[] }
export interface LootSummary { table: string; type?: string; rolls: string[]; drops: LootDrop[]; truncated?: boolean }

export interface LootSummaryOptions {
  maxDrops?: number
  resolveTable?: (id: string) => unknown | undefined
  depth?: number
}

type Obj = Record<string, unknown>

const DEFAULT_MAX_DROPS = 24
const MAX_REFERENCE_DEPTH = 2

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** Strip the `minecraft:` namespace (and a leading '#'), keep other namespaces. */
function shortId(id: string): string {
  const raw = id.startsWith('#') ? id.slice(1) : id
  return raw.startsWith('minecraft:') ? raw.slice('minecraft:'.length) : raw
}

/** Add the `minecraft:` namespace when an id has none. */
function fullId(id: string): string {
  const raw = id.startsWith('#') ? id.slice(1) : id
  return raw.includes(':') ? raw : `minecraft:${raw}`
}

/** Type id of a function/condition: `function` / `condition` (up to 1.21) or `type` (26.x). */
function kind(v: unknown, key: string): string {
  if (!isObj(v)) return ''
  const t = str(v[key]) ?? str(v.type)
  return t ? shortId(t) : ''
}

function fmtNum(n: number): string {
  if (Number.isInteger(n)) return String(n)
  return String(Number(n.toFixed(4)))
}

function pct(n: number): string {
  return `${Number((n * 100).toFixed(2))}%`
}

function dedupe(list: string[]): string[] {
  return [...new Set(list.filter(s => s !== ''))]
}

/** Number provider formatting. `mode` selects the binomial wording (count vs rolls). */
function fmtProvider(v: unknown, mode: 'count' | 'rolls' = 'count'): string {
  if (typeof v === 'number') return fmtNum(v)
  if (!isObj(v)) return '?'
  const t = kind(v, 'type') || (('min' in v || 'max' in v) ? 'uniform' : ('n' in v && 'p' in v) ? 'binomial' : '')
  if (t === 'constant') return fmtProvider(v.value, mode)
  if (t === 'uniform') {
    const a = fmtProvider(v.min, mode)
    const b = fmtProvider(v.max, mode)
    return a === b ? a : a.startsWith("-") ? `${a} to ${b}` : `${a}-${b}`
  }
  if (t === 'binomial') {
    const n = fmtProvider(v.n, mode)
    const p = fmtProvider(v.p, mode)
    return mode === 'rolls' ? `binomial n=${n} p=${p}` : `0-${n} (binomial ${p})`
  }
  return t || '?'
}

function fmtRolls(pool: Obj): string {
  const base = 'rolls' in pool ? fmtProvider(pool.rolls, 'rolls') : '1'
  const bonus = pool.bonus_rolls
  if (bonus === undefined || bonus === 0) return base
  return `${base} (+${fmtProvider(bonus, 'rolls')} per luck)`
}

// ---------------------------------------------------------------------------------------------
// Conditions

function enchantmentMentions(list: unknown, wanted: string): boolean {
  for (const e of asArray(list)) {
    if (!isObj(e)) continue
    const names = [...asArray(e.enchantments), e.enchantments, e.enchantment]
    for (const n of names) if (typeof n === 'string' && shortId(n) === wanted) return true
  }
  return false
}

function hasSilkTouch(predicate: unknown): boolean {
  if (!isObj(predicate)) return false
  if (enchantmentMentions(predicate.enchantments, 'silk_touch')) return true
  const comps = predicate.predicates
  if (isObj(comps) && enchantmentMentions(comps['minecraft:enchantments'] ?? comps.enchantments, 'silk_touch')) return true
  return false
}

function toolItems(items: unknown): string | undefined {
  const list = typeof items === 'string' ? [items] : asArray(items).filter((s): s is string => typeof s === 'string')
  if (list.length === 0) return undefined
  return list.map(s => (s.startsWith('#') ? `#${shortId(s)}` : shortId(s))).join('/')
}

function describeMatchTool(cond: Obj): string {
  const predicate = isObj(cond.predicate) ? cond.predicate : {}
  const silk = hasSilkTouch(predicate)
  const items = toolItems(predicate.items ?? cond.items)
  if (silk && items) return `tool: ${items} with silk touch`
  if (silk) return 'silk touch'
  if (items) return `tool: ${items}`
  return 'tool matches'
}

function joinTerms(terms: unknown, op: 'or' | 'and'): string {
  const parts = dedupe(asArray(terms).map(describeCondition))
  if (parts.length === 0) return ''
  if (parts.length === 1) return parts[0] ?? ''
  return `(${parts.join(` ${op} `)})`
}

function describeBlockState(cond: Obj): string {
  const props = isObj(cond.properties) ? cond.properties : {}
  const parts = Object.entries(props).map(([k, v]) => {
    if (isObj(v)) {
      const min = v.min === undefined ? '' : String(v.min)
      const max = v.max === undefined ? '' : String(v.max)
      return `${k}=${min}..${max}`
    }
    return `${k}=${String(v)}`
  })
  return parts.length > 0 ? `block state ${parts.join(',')}` : 'block state'
}

function levelBasedChance(v: unknown, base: number | undefined, ench: string): string {
  if (typeof v === 'number') return `${ench}: ${pct(v)}`
  if (isObj(v) && kind(v, 'type') === 'linear' && typeof v.base === 'number' && typeof v.per_level_above_first === 'number') {
    const per = v.per_level_above_first
    if (base !== undefined && Math.abs(v.base - base - per) < 1e-9) return `+${pct(per)} per ${ench} level`
    return `${ench} I: ${pct(v.base)}, +${pct(per)} per extra level`
  }
  return `higher with ${ench}`
}

/** 26.x writes `modifier` / `condition` (one object, a reference id or an array); older versions `functions` / `conditions`. */
function oneOrMany(v: unknown): unknown[] {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}
function fnsOf(o: Obj): unknown[] {
  return [...asArray(o.functions), ...oneOrMany(o.modifier), ...oneOrMany(o.modifiers)]
}
function condsOf(o: Obj): unknown[] {
  return [...asArray(o.conditions), ...oneOrMany(o.condition)]
}

/** A condition given as a predicate reference id ("minecraft:tool/can_silk_touch"). */
function describeReference(ref: string): string {
  const id = shortId(ref)
  if (/silk_touch/.test(id)) return 'silk touch'
  if (/shear/.test(id)) return 'tool: shears'
  return `predicate ${id}`
}

/** Chance text for probability conditions, or undefined when the condition is not a chance roll. */
function chanceText(cond: unknown): string | undefined {
  if (!isObj(cond)) return undefined
  const id = kind(cond, 'condition')
  if (id === 'random_chance') {
    return typeof cond.chance === 'number' ? pct(cond.chance) : `${fmtProvider(cond.chance)} chance`
  }
  if (id === 'random_chance_with_enchanted_bonus') {
    const ench = shortId(str(cond.enchantment) ?? 'looting')
    const un = typeof cond.unenchanted_chance === 'number' ? cond.unenchanted_chance : undefined
    const head = un === undefined ? '?' : pct(un)
    return `${head} (${levelBasedChance(cond.enchanted_chance, un, ench)})`
  }
  if (id === 'random_chance_with_looting') {
    const c = typeof cond.chance === 'number' ? pct(cond.chance) : '?'
    const m = typeof cond.looting_multiplier === 'number' ? pct(cond.looting_multiplier) : '?'
    return `${c} (+${m} per looting level)`
  }
  if (id === 'table_bonus') {
    const ench = shortId(str(cond.enchantment) ?? 'fortune')
    const chances = asArray(cond.chances).filter((n): n is number => typeof n === 'number').map(pct)
    return `${chances.join('/')} by ${ench} level`
  }
  return undefined
}

/** Short human text for a loot condition; '' for noise (survives_explosion) or non-objects. */
export function describeCondition(cond: unknown): string {
  if (typeof cond === 'string') return describeReference(cond)
  if (!isObj(cond)) return ''
  const id = kind(cond, 'condition')
  const chance = chanceText(cond)
  if (chance !== undefined) return `${chance} chance`
  switch (id) {
    case 'survives_explosion': return ''
    case 'match_tool': return describeMatchTool(cond)
    case 'inverted': {
      const inner = describeCondition(cond.term)
      if (inner === '') return 'not survives explosion'
      return inner.startsWith('not ') ? inner.slice(4) : `not ${inner}`
    }
    case 'any_of':
    case 'alternative': return joinTerms(cond.terms, 'or')
    case 'all_of': return joinTerms(cond.terms, 'and')
    case 'killed_by_player': return 'killed by player'
    case 'block_state_property': return describeBlockState(cond)
    case 'entity_properties': {
      const pred = isObj(cond.predicate) ? cond.predicate : {}
      const flags = isObj(pred.flags) ? pred.flags : {}
      if (flags.is_on_fire === true) return 'on fire'
      if (flags.is_on_fire === false) return 'not on fire'
      return 'entity properties'
    }
    case 'damage_source_properties': return 'damage source matches'
    case 'location_check': return 'location check'
    case 'weather_check': return 'weather check'
    case 'time_check': return 'time check'
    case 'reference': return `predicate ${shortId(str(cond.name) ?? '?')}`
    case '': return 'unknown condition'
    default: return id
  }
}

interface CondParts { when: string[]; chance: string[]; all: string[] }

function splitConditions(conds: unknown): CondParts {
  const out: CondParts = { when: [], chance: [], all: [] }
  for (const c of asArray(conds)) {
    const ch = chanceText(c)
    if (ch !== undefined) out.chance.push(ch)
    else {
      const d = describeCondition(c)
      if (d !== '') out.when.push(d)
    }
    const all = describeCondition(c)
    if (all !== '') out.all.push(all)
  }
  return out
}

function negate(parts: string[]): string | undefined {
  if (parts.length === 0) return undefined
  if (parts.length === 1) {
    const p = parts[0] ?? ''
    return p.startsWith('not ') ? p.slice(4) : `not ${p}`
  }
  return `not (${parts.join(' and ')})`
}

// ---------------------------------------------------------------------------------------------
// Functions

function describeFunction(fn: Obj): string {
  const id = kind(fn, 'function')
  switch (id) {
    case 'apply_bonus': {
      const ench = shortId(str(fn.enchantment) ?? 'fortune')
      const formula = kind(fn, 'formula')
      if (formula === 'ore_drops') return `${ench}: ore_drops`
      if (formula === 'uniform_bonus_count') {
        const params = isObj(fn.parameters) ? fn.parameters : {}
        const k = typeof params.bonusMultiplier === 'number' ? fmtNum(params.bonusMultiplier) : '?'
        return `${ench}: +0..${k}*level (uniform)`
      }
      if (formula === 'binomial_with_bonus_count') return `${ench}: binomial`
      return `${ench}: ${formula || 'bonus'}`
    }
    case 'enchanted_count_increase': {
      const ench = shortId(str(fn.enchantment) ?? 'looting')
      const limit = typeof fn.limit === 'number' && fn.limit > 0 ? ` (max ${fmtNum(fn.limit)})` : ''
      return `${ench}: +${fmtProvider(fn.count)} per level${limit}`
    }
    case 'looting_enchant': {
      const limit = typeof fn.limit === 'number' && fn.limit > 0 ? ` (max ${fmtNum(fn.limit)})` : ''
      return `looting: +${fmtProvider(fn.count)} per level${limit}`
    }
    case 'furnace_smelt': return 'smelted if on fire'
    case 'explosion_decay': return 'explosion decay'
    case 'limit_count': {
      const lim = isObj(fn.limit) ? fn.limit : typeof fn.limit === 'number' ? { max: fn.limit } : {}
      const parts: string[] = []
      if (lim.min !== undefined) parts.push(`min ${fmtProvider(lim.min)}`)
      if (lim.max !== undefined) parts.push(`max ${fmtProvider(lim.max)}`)
      return parts.length > 0 ? parts.join(', ') : 'limit count'
    }
    case 'enchant_randomly': return 'random enchantment'
    case 'enchant_with_levels': return `enchanted (levels ${fmtProvider(fn.levels)})`
    case 'set_enchantments': return 'enchanted'
    case 'set_components': return 'set components'
    case 'set_nbt':
    case 'set_custom_data': return 'custom data'
    case 'set_name': return 'custom name'
    case 'set_lore': return 'lore'
    case 'set_potion': return `potion: ${shortId(str(fn.id) ?? '?')}`
    case 'set_damage': return `durability ${fmtProvider(fn.damage)}`
    case 'set_stew_effect': return 'random stew effect'
    case 'set_instrument': return 'random instrument'
    case 'exploration_map': return 'explorer map'
    case 'copy_name': return 'keeps custom name'
    case 'copy_state': return 'keeps block state'
    case 'copy_components':
    case 'copy_nbt':
    case 'copy_custom_data': return 'keeps block data'
    case 'set_contents': return 'has contents'
    case 'set_loot_table': return 'contains loot'
    case '': return 'unknown function'
    default: return id
  }
}

interface FnResult { count?: string; notes: string[] }

function applyFunctions(fns: unknown[]): FnResult {
  let count: string | undefined
  const notes: string[] = []
  for (const fn of fns) {
    if (!isObj(fn)) continue
    const id = kind(fn, 'function')
    const condText = condsOf(fn).map(describeCondition).filter(s => s !== '')
    if (id === 'set_count') {
      const c = fmtProvider(fn.count)
      const value = fn.add === true ? `+${c}` : c
      if (condText.length > 0) {
        // A conditional count must not override the unconditional one; keep it as a note.
        notes.push(`count ${value} if ${condText.join(' and ')}`)
      } else if (fn.add === true && count !== undefined) {
        count = `${count} +${c}`
      } else {
        count = value
      }
      continue
    }
    let note = describeFunction(fn)
    const extra = id === 'furnace_smelt' ? condText.filter(s => s !== 'on fire') : condText
    if (extra.length > 0) note = `${note} if ${extra.join(' and ')}`
    notes.push(note)
  }
  return count === undefined ? { notes } : { count, notes }
}

// ---------------------------------------------------------------------------------------------
// Walking

interface Inherit {
  when: string[]
  chance: string[]
  /** Functions applied after the entry's own functions (pool, then table, then outer tables). */
  fns: unknown[]
  notes: string[]
  depth: number
}

interface Ctx {
  drops: LootDrop[]
  resolveTable: ((id: string) => unknown | undefined) | undefined
}

function emit(ctx: Ctx, item: string, inh: Inherit, extraNotes: string[] = []): void {
  const fr = applyFunctions(inh.fns)
  const drop: LootDrop = { item }
  if (fr.count !== undefined) drop.count = fr.count
  const chance = dedupe(inh.chance)
  if (chance.length > 0) drop.chance = chance.join(', ')
  const when = dedupe(inh.when)
  if (when.length > 0) drop.when = when
  const notes = dedupe([...extraNotes, ...fr.notes, ...inh.notes])
  if (notes.length > 0) drop.notes = notes
  ctx.drops.push(drop)
}

function walkTable(ctx: Ctx, table: Obj, inh: Inherit, nested: boolean): string[] {
  const rolls: string[] = []
  const tableFns = fnsOf(table)
  for (const pool of asArray(table.pools)) {
    if (!isObj(pool)) continue
    const r = fmtRolls(pool)
    rolls.push(r)
    const pc = splitConditions(condsOf(pool))
    const poolInh: Inherit = {
      when: [...inh.when, ...pc.when],
      chance: [...inh.chance, ...pc.chance],
      fns: [...fnsOf(pool), ...tableFns, ...inh.fns],
      notes: nested && r !== '1' ? [`rolls ${r}`, ...inh.notes] : inh.notes,
      depth: inh.depth
    }
    const entries = asArray(pool.entries).filter(isObj)
    const weightOf = (e: Obj): number => (typeof e.weight === 'number' ? e.weight : 1)
    const total = entries.reduce((s, e) => s + weightOf(e), 0)
    const weighted = entries.length > 1
    for (const entry of entries) {
      const weightChance = weighted ? [`weight ${fmtNum(weightOf(entry))}/${fmtNum(total)}`] : []
      const entryInh: Inherit = { ...poolInh, chance: [...poolInh.chance, ...weightChance] }
      if (kind(entry, 'type') === 'empty') {
        if (weighted && typeof entry.weight === 'number') {
          const ec = splitConditions(condsOf(entry))
          ctx.drops.push(compactNothing(entryInh, ec))
        }
        continue
      }
      walkEntry(ctx, entry, entryInh)
    }
  }
  return rolls
}

function compactNothing(inh: Inherit, ec: CondParts): LootDrop {
  const drop: LootDrop = { item: 'nothing' }
  const chance = dedupe([...inh.chance, ...ec.chance])
  if (chance.length > 0) drop.chance = chance.join(', ')
  const when = dedupe([...inh.when, ...ec.when])
  if (when.length > 0) drop.when = when
  return drop
}

function walkEntry(ctx: Ctx, entry: unknown, inh: Inherit): void {
  if (!isObj(entry)) return
  const ec = splitConditions(condsOf(entry))
  const my: Inherit = {
    when: [...inh.when, ...ec.when],
    chance: [...inh.chance, ...ec.chance],
    fns: [...fnsOf(entry), ...inh.fns],
    notes: inh.notes,
    depth: inh.depth
  }
  const quality = typeof entry.quality === 'number' && entry.quality !== 0 ? [`luck quality ${fmtNum(entry.quality)}`] : []
  const type = kind(entry, 'type')
  switch (type) {
    case 'item':
      emit(ctx, shortId(str(entry.name) ?? '?'), my, quality)
      return
    case 'tag': {
      const note = entry.expand === true ? 'one random item of tag' : 'all items of tag'
      emit(ctx, `#${shortId(tagName(entry) ?? '?')}`, my, [note, ...quality])
      return
    }
    case 'loot_table': {
      const value = entry.value ?? entry.name
      if (typeof value === 'string') {
        const resolved = my.depth < MAX_REFERENCE_DEPTH && ctx.resolveTable ? ctx.resolveTable(value) : undefined
        if (isObj(resolved)) {
          walkTable(ctx, resolved, { ...my, notes: [`via ${shortId(value)}`, ...my.notes], depth: my.depth + 1 }, true)
        } else {
          emit(ctx, `loot table ${shortId(value)}`, my, quality)
        }
      } else if (isObj(value) && my.depth < MAX_REFERENCE_DEPTH) {
        walkTable(ctx, value, { ...my, notes: ['via inline table', ...my.notes], depth: my.depth + 1 }, true)
      } else {
        emit(ctx, 'loot table (inline)', my, quality)
      }
      return
    }
    case 'alternatives':
    case 'sequence': {
      // alternatives: first matching child wins, so later children carry the negation of earlier ones.
      // sequence: children apply in order while they match, so later children carry earlier conditions.
      const carried: string[] = []
      for (const child of asArray(entry.children)) {
        walkEntry(ctx, child, { ...my, when: [...my.when, ...carried] })
        if (!isObj(child)) continue
        const own = splitConditions(condsOf(child)).all
        if (type === 'alternatives') {
          const neg = negate(own)
          if (neg !== undefined) carried.push(neg)
        } else {
          carried.push(...own)
        }
      }
      return
    }
    case 'group':
      for (const child of asArray(entry.children)) walkEntry(ctx, child, my)
      return
    case 'dynamic': {
      const name = shortId(str(entry.name) ?? '?')
      emit(ctx, name === 'contents' ? '(block contents)' : `(dynamic ${name})`, my, quality)
      return
    }
    case 'empty':
      return
    default:
      emit(ctx, `(${type || 'unknown'} entry)`, my, quality)
  }
}

/** Summarize one loot table for a model: drops with count, chance, conditions and bonus notes. */
export function summarizeLootTable(tableId: string, table: unknown, opts?: LootSummaryOptions): LootSummary {
  if (!isObj(table)) return { table: tableId, rolls: [], drops: [] }
  const summary: LootSummary = { table: tableId, rolls: [], drops: [] }
  const type = str(table.type)
  if (type) summary.type = shortId(type)
  const ctx: Ctx = { drops: [], resolveTable: opts?.resolveTable }
  summary.rolls = walkTable(ctx, table, { when: [], chance: [], fns: [], notes: [], depth: opts?.depth ?? 0 }, false)
  const max = opts?.maxDrops !== undefined && opts.maxDrops >= 0 ? Math.floor(opts.maxDrops) : DEFAULT_MAX_DROPS
  if (ctx.drops.length > max) {
    summary.drops = ctx.drops.slice(0, max)
    summary.truncated = true
  } else {
    summary.drops = ctx.drops
  }
  return summary
}

/**
 * Every item id and '#tag' an entry of the table can produce, namespaced (e.g. "minecraft:diamond",
 * "#minecraft:logs") and deduplicated, for a reverse index. Descends into composite children and inline
 * tables; loot_table references by id are not followed.
 */
/** The tag of a tag entry: `name` (older format) or `items: "#ns:tag"` (26.x). Without the leading '#'. */
function tagName(entry: Record<string, unknown>): string | undefined {
  const v = str(entry.name) ?? str(entry.items)
  return v?.replace(/^#/, '')
}

export function lootTableItems(table: unknown): string[] {
  const out = new Set<string>()
  const visitEntry = (entry: unknown): void => {
    if (!isObj(entry)) return
    const type = kind(entry, 'type')
    const name = str(entry.name)
    if (type === 'item' && name) out.add(fullId(name))
    else if (type === 'tag' && tagName(entry)) out.add(`#${fullId(tagName(entry)!)}`)
    else if (type === 'loot_table' && isObj(entry.value)) visitTable(entry.value)
    for (const child of asArray(entry.children)) visitEntry(child)
  }
  const visitTable = (t: unknown): void => {
    if (!isObj(t)) return
    for (const pool of asArray(t.pools)) {
      if (isObj(pool)) for (const entry of asArray(pool.entries)) visitEntry(entry)
    }
  }
  visitTable(table)
  return [...out]
}
