import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PointOfInterest } from './world-model.js'
import type { ContainerObservation, WorldEvent } from './contracts.js'
import type { OwnedBlock, Permission, ProtectionStore } from './block-protection.js'
import { initMemorySchema } from './memory/schema.js'
import { kindAliases, kindTitles, markChatEvent } from './memory/helpers.js'
import { foldSearchText, type CoordinationTask, type LearnedSkillRecord, type LocationKind, type MarkedLocation, type ProjectCheckpoint, type SemanticDocument, type SkillRunRecord } from './memory/types.js'

export { foldSearchText, markChatEvent }
export type { CoordinationTask, LearnedSkillRecord, LocationKind, MarkedLocation, ProjectCheckpoint, SemanticDocument, SkillRunRecord }

export class AgentMemory implements ProtectionStore {
  private readonly db: DatabaseSync
  private readonly statementCache = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  private readonly semanticSearchCache = new Map<string, SemanticDocument[]>()

  constructor(path = './data/agent.sqlite') {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path, { timeout: 5_000 })
    initMemorySchema(this.db)
  }

  close(): void {
    try { this.db.exec('PRAGMA optimize;') } catch { /* best effort */ }
    this.statementCache.clear()
    this.semanticSearchCache.clear()
    this.db.close()
  }

  appendEvents(events: WorldEvent[]): void {
    const insert = this.statement(`
      INSERT OR IGNORE INTO events(id, at, type, dimension, x, y, z, subject, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.db.exec('BEGIN')
    try {
      for (const e of events) {
        insert.run(
          e.id, e.at, e.type, e.dimension ?? null,
          e.position?.x ?? null, e.position?.y ?? null, e.position?.z ?? null,
          e.subject ?? null, JSON.stringify(e.payload)
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  appendEventsWithLifecycle(events: WorldEvent[]): void {
    this.appendEvents(events)
    for (const event of events) {
      if (event.type === 'death' && event.subject === 'self') this.set('survival', 'last_death', event)
    }
  }

  recentEvents(limit = 100, type?: string): WorldEvent[] {
    const rows = type
      ? this.statement('SELECT * FROM events WHERE type = ? ORDER BY at DESC LIMIT ?').all(type, limit)
      : this.statement('SELECT * FROM events ORDER BY at DESC LIMIT ?').all(limit)
    return (rows as any[]).reverse().map((r) => ({
      id: String(r.id),
      at: Number(r.at),
      type: String(r.type),
      dimension: r.dimension == null ? undefined : String(r.dimension),
      position: r.x == null ? undefined : { x: Number(r.x), y: Number(r.y), z: Number(r.z) },
      subject: r.subject == null ? undefined : String(r.subject),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>
    }))
  }

  /**
   * Events for the model. A06-6: chat/whisper text is player-controlled, so it
   * is cut to 200 characters and always marked `untrusted:true`; `friend` is
   * true only for a friend whose sender identity was verified (A06-7).
   */
  recentEventsForReasoning(limit = 100, type?: string, options: { friends?: string[] } = {}): WorldEvent[] {
    const friends = new Set((options.friends ?? []).map((name) => name.toLowerCase()))
    const mark = (events: WorldEvent[]): WorldEvent[] => events.map((event) => markChatEvent(event, friends))
    if (type) return mark(this.recentEvents(limit, type))
    const passiveLifecycleSubjects = new Set([
      'salmon', 'cod', 'pufferfish', 'tropical_fish', 'squid', 'glow_squid',
      'cow', 'pig', 'sheep', 'chicken', 'rabbit', 'bat', 'horse', 'donkey',
      'mule', 'llama', 'camel', 'goat', 'frog', 'tadpole', 'turtle', 'dolphin',
      'axolotl', 'fox'
    ])
    const candidates = this.recentEvents(Math.min(500, Math.max(limit * 5, limit)))
    return candidates.filter((event) => {
      const distanceAtEvent = Number(event.payload?.distanceAtEvent)
      if ((event.type === 'entity_spawn' || event.type === 'entity_gone') && event.subject && passiveLifecycleSubjects.has(event.subject)) {
        return Number.isFinite(distanceAtEvent) ? distanceAtEvent <= 10 : false
      }
      if (event.type === 'block_update' && (event.subject === 'grass_block->dirt' || event.subject === 'dirt->grass_block')) {
        return Number.isFinite(distanceAtEvent) ? distanceAtEvent <= 16 : false
      }
      return true
    }).slice(-limit).map((event) => markChatEvent(event, friends))
  }

  upsertPoi(poi: PointOfInterest): void {
    this.statement(`
      INSERT INTO pois(id, type, name, dimension, x, y, z, confidence, discovered_at, last_confirmed_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        type=excluded.type, name=excluded.name, dimension=excluded.dimension,
        x=excluded.x, y=excluded.y, z=excluded.z, confidence=excluded.confidence,
        last_confirmed_at=excluded.last_confirmed_at, metadata_json=excluded.metadata_json
    `).run(
      poi.id, poi.type, poi.name ?? null, poi.dimension,
      poi.position.x, poi.position.y, poi.position.z,
      poi.confidence, poi.discoveredAt, poi.lastConfirmedAt, JSON.stringify(poi.metadata)
    )
  }

  listPois(type?: string, limit = 200): PointOfInterest[] {
    const rows = type
      ? this.statement('SELECT * FROM pois WHERE type = ? ORDER BY last_confirmed_at DESC LIMIT ?').all(type, limit)
      : this.statement('SELECT * FROM pois ORDER BY last_confirmed_at DESC LIMIT ?').all(limit)
    return (rows as any[]).map((r) => ({
      id: String(r.id), type: String(r.type), name: r.name == null ? undefined : String(r.name),
      dimension: String(r.dimension), position: { x: Number(r.x), y: Number(r.y), z: Number(r.z) },
      confidence: Number(r.confidence), discoveredAt: Number(r.discovered_at), lastConfirmedAt: Number(r.last_confirmed_at),
      metadata: JSON.parse(String(r.metadata_json)) as Record<string, unknown>
    }))
  }

  upsertContainer(container: ContainerObservation): void {
    const id = `${container.dimension}:${Math.floor(container.position.x)},${Math.floor(container.position.y)},${Math.floor(container.position.z)}`
    const itemCounts = new Map<string, number>()
    for (const item of container.items) {
      if (item.count <= 0) continue
      itemCounts.set(item.name, (itemCounts.get(item.name) ?? 0) + item.count)
    }
    this.db.exec('BEGIN')
    try {
      this.statement(`
        INSERT INTO containers(id, dimension, x, y, z, kind, title, items_json, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind=excluded.kind, title=excluded.title, items_json=excluded.items_json, observed_at=excluded.observed_at
      `).run(
        id, container.dimension, container.position.x, container.position.y, container.position.z,
        container.kind, container.title ?? null, JSON.stringify(container.items), container.observedAt
      )
      this.statement('DELETE FROM container_items WHERE container_id=?').run(id)
      const insertItem = this.statement('INSERT INTO container_items(container_id, item_name, count, observed_at) VALUES (?, ?, ?, ?)')
      for (const [itemName, count] of itemCounts) insertItem.run(id, itemName, count, container.observedAt)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  listContainers(item?: string, limit = 200): Array<ContainerObservation & { id: string }> {
    const rows = (item
      ? this.statement(`
          SELECT c.* FROM containers c
          JOIN container_items ci ON ci.container_id = c.id
          WHERE ci.item_name = ?
          ORDER BY ci.observed_at DESC LIMIT ?
        `).all(item, limit)
      : this.statement('SELECT * FROM containers ORDER BY observed_at DESC LIMIT ?').all(limit)) as any[]
    return rows
      .map((r) => ({
        id: String(r.id),
        dimension: String(r.dimension),
        position: { x: Number(r.x), y: Number(r.y), z: Number(r.z) },
        kind: String(r.kind),
        title: r.title == null ? undefined : String(r.title),
        items: JSON.parse(String(r.items_json)) as ContainerObservation['items'],
        observedAt: Number(r.observed_at)
      }))
  }

  upsertProject(project: ProjectCheckpoint): void {
    this.statement(`
      INSERT INTO projects(id, kind, title, status, dimension, x, y, z, objective, state_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind, title=excluded.title, status=excluded.status, dimension=excluded.dimension,
        x=excluded.x, y=excluded.y, z=excluded.z, objective=excluded.objective,
        state_json=excluded.state_json, updated_at=excluded.updated_at
    `).run(
      project.id, project.kind, project.title, project.status, project.dimension ?? null,
      project.origin?.x ?? null, project.origin?.y ?? null, project.origin?.z ?? null,
      project.objective, JSON.stringify(project.state), project.createdAt, project.updatedAt
    )
  }

  listProjects(status?: ProjectCheckpoint['status'], limit = 100): ProjectCheckpoint[] {
    const rows = status
      ? this.statement('SELECT * FROM projects WHERE status=? ORDER BY updated_at DESC LIMIT ?').all(status, limit)
      : this.statement('SELECT * FROM projects ORDER BY updated_at DESC LIMIT ?').all(limit)
    return (rows as any[]).map((r) => ({
      id: String(r.id), kind: String(r.kind), title: String(r.title), status: String(r.status) as ProjectCheckpoint['status'],
      dimension: r.dimension == null ? undefined : String(r.dimension),
      origin: r.x == null ? undefined : { x: Number(r.x), y: Number(r.y), z: Number(r.z) },
      objective: String(r.objective), state: JSON.parse(String(r.state_json)) as Record<string, unknown>,
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at)
    }))
  }

  upsertSemanticDocument(document: SemanticDocument): void {
    this.statement('DELETE FROM semantic_docs WHERE id=?').run(document.id)
    this.statement('INSERT INTO semantic_docs(id, title, content, source) VALUES (?, ?, ?, ?)').run(document.id, document.title, document.content, document.source ?? null)
    this.semanticSearchCache.clear()
  }

  searchSemantic(query: string, limit = 8): SemanticDocument[] {
    const cacheKey = `${limit}\u0000${query}`
    const cached = this.semanticSearchCache.get(cacheKey)
    if (cached) {
      this.semanticSearchCache.delete(cacheKey)
      this.semanticSearchCache.set(cacheKey, cached)
      return cached.map((document) => ({ ...document }))
    }
    const terms = (query.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((term) => term.length >= 2).slice(0, 24)
    if (terms.length === 0) return []
    const match = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ')
    const rows = this.statement(`
      SELECT id, title, content, source, bm25(semantic_docs) AS score
      FROM semantic_docs
      WHERE semantic_docs MATCH ?
      ORDER BY score
      LIMIT ?
    `).all(match, limit) as any[]
    const results = rows.map((row) => ({
      id: String(row.id), title: String(row.title), content: String(row.content),
      source: row.source == null ? undefined : String(row.source), score: Number(row.score)
    }))
    this.semanticSearchCache.set(cacheKey, results)
    while (this.semanticSearchCache.size > 64) {
      const oldest = this.semanticSearchCache.keys().next().value as string | undefined
      if (oldest == null) break
      this.semanticSearchCache.delete(oldest)
    }
    return results.map((document) => ({ ...document }))
  }

  createCoordinationTask(input: { id: string; objective: string; payload?: Record<string, unknown> }): CoordinationTask {
    const now = Date.now()
    this.statement(`
      INSERT INTO coordination_tasks(id, objective, status, assigned_to, lease_until, payload_json, created_at, updated_at)
      VALUES (?, ?, 'pending', NULL, NULL, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET objective=excluded.objective, payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `).run(input.id, input.objective, JSON.stringify(input.payload ?? {}), now, now)
    return this.getCoordinationTask(input.id)!
  }

  claimCoordinationTask(agentId: string, leaseMs = 60_000): CoordinationTask | undefined {
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.statement(`
        SELECT id FROM coordination_tasks
        WHERE status='pending' OR (status='leased' AND lease_until IS NOT NULL AND lease_until < ?)
        ORDER BY created_at ASC LIMIT 1
      `).get(now) as any
      if (!row) { this.db.exec('COMMIT'); return undefined }
      const id = String(row.id)
      this.statement(`UPDATE coordination_tasks SET status='leased', assigned_to=?, lease_until=?, updated_at=? WHERE id=?`).run(agentId, now + leaseMs, now, id)
      this.db.exec('COMMIT')
      return this.getCoordinationTask(id)
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  renewCoordinationTask(id: string, agentId: string, leaseMs = 60_000): boolean {
    const now = Date.now()
    const result = this.statement(`
      UPDATE coordination_tasks SET lease_until=?, updated_at=?
      WHERE id=? AND status='leased' AND assigned_to=?
    `).run(now + leaseMs, now, id, agentId)
    return Number(result.changes) > 0
  }

  finishCoordinationTask(id: string, agentId: string, status: 'completed' | 'failed', payloadPatch: Record<string, unknown> = {}): boolean {
    const existing = this.getCoordinationTask(id)
    if (!existing || existing.assignedTo !== agentId || existing.status !== 'leased') return false
    const payload = { ...existing.payload, ...payloadPatch }
    const result = this.statement(`
      UPDATE coordination_tasks SET status=?, lease_until=NULL, payload_json=?, updated_at=?
      WHERE id=? AND assigned_to=? AND status='leased'
    `).run(status, JSON.stringify(payload), Date.now(), id, agentId)
    return Number(result.changes) > 0
  }

  listCoordinationTasks(status?: CoordinationTask['status'], limit = 100): CoordinationTask[] {
    const rows = status
      ? this.statement('SELECT * FROM coordination_tasks WHERE status=? ORDER BY created_at LIMIT ?').all(status, limit)
      : this.statement('SELECT * FROM coordination_tasks ORDER BY created_at LIMIT ?').all(limit)
    return (rows as any[]).map((row) => this.coordinationRow(row))
  }

  private getCoordinationTask(id: string): CoordinationTask | undefined {
    const row = this.statement('SELECT * FROM coordination_tasks WHERE id=?').get(id) as any
    return row ? this.coordinationRow(row) : undefined
  }

  private coordinationRow(row: any): CoordinationTask {
    return {
      id: String(row.id), objective: String(row.objective), status: String(row.status) as CoordinationTask['status'],
      assignedTo: row.assigned_to == null ? undefined : String(row.assigned_to),
      leaseUntil: row.lease_until == null ? undefined : Number(row.lease_until),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
    }
  }

  recordSkillRun(record: SkillRunRecord): void {
    this.statement(`
      INSERT INTO skill_runs(id, skill_id, skill_version, at, params_json, ok, code, message, result_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        skill_id=excluded.skill_id,
        skill_version=excluded.skill_version,
        at=excluded.at,
        params_json=excluded.params_json,
        ok=excluded.ok,
        code=excluded.code,
        message=excluded.message,
        result_json=excluded.result_json
    `).run(
      record.id, record.skillId, record.skillVersion ?? 1, record.at, JSON.stringify(record.params), record.result.ok ? 1 : 0,
      record.result.code, record.result.message, JSON.stringify(record.result)
    )
  }

  upsertLearnedSkill(input: {
    id: string
    kind: LearnedSkillRecord['kind']
    version: number
    description: string
    definition: Record<string, unknown>
  }): LearnedSkillRecord {
    const now = Date.now()
    this.statement(`
      INSERT INTO learned_skills(id, kind, version, description, definition_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind,
        version=excluded.version,
        description=excluded.description,
        definition_json=excluded.definition_json,
        updated_at=excluded.updated_at
    `).run(input.id, input.kind, input.version, input.description, JSON.stringify(input.definition), now, now)
    return this.getLearnedSkill(input.id)!
  }

  getLearnedSkill(id: string): LearnedSkillRecord | undefined {
    const row = this.statement('SELECT * FROM learned_skills WHERE id=?').get(id) as any
    return row ? this.learnedSkillRow(row) : undefined
  }

  listLearnedSkills(kind?: LearnedSkillRecord['kind'], limit = 500): LearnedSkillRecord[] {
    const rows = kind
      ? this.statement('SELECT * FROM learned_skills WHERE kind=? ORDER BY updated_at DESC LIMIT ?').all(kind, limit)
      : this.statement('SELECT * FROM learned_skills ORDER BY updated_at DESC LIMIT ?').all(limit)
    return (rows as any[]).map((row) => this.learnedSkillRow(row))
  }

  deleteLearnedSkill(id: string): boolean {
    return Number(this.statement('DELETE FROM learned_skills WHERE id=?').run(id).changes) > 0
  }

  skillStats(skillId: string, skillVersion?: number): { attempts: number; successes: number; successRate: number } {
    // Gorev 20 A29(1b): per-version counts come from the trigger-maintained summary (was a COUNT over every run of
    // the skill, 1-3 times per run_skill, growing without bound).
    const row = skillVersion == null
      ? this.statement('SELECT attempts, successes FROM skill_stats WHERE skill_id=?').get(skillId) as any
      : this.statement('SELECT attempts, successes FROM skill_version_stats WHERE skill_id=? AND skill_version=?').get(skillId, skillVersion) as any
    const attempts = Number(row?.attempts ?? 0)
    const successes = Number(row?.successes ?? 0)
    return { attempts, successes, successRate: attempts === 0 ? 0 : successes / attempts }
  }

  set(namespace: string, key: string, value: unknown): void {
    this.statement(`
      INSERT INTO kv(namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
    `).run(namespace, key, JSON.stringify(value), Date.now())
  }

  get<T>(namespace: string, key: string): T | undefined {
    const row = this.statement('SELECT value_json FROM kv WHERE namespace=? AND key=?').get(namespace, key) as any
    return row ? JSON.parse(String(row.value_json)) as T : undefined
  }

  // ---- Blocks the bot placed itself (ownership for the protection policy) ----

  listOwnedBlocks(): OwnedBlock[] {
    return (this.statement('SELECT dimension, x, y, z, name, placed_at FROM owned_blocks ORDER BY placed_at DESC LIMIT 200000').all() as any[])
      .map((row) => ({ dimension: String(row.dimension), x: Number(row.x), y: Number(row.y), z: Number(row.z), name: String(row.name), placedAt: Number(row.placed_at) }))
  }

  /** Gorev 20 A29(1a): is this cell owned (optionally: by a block of this name)? Primary-key lookup, both dimension spellings. */
  isOwnedBlock(dimension: string, x: number, y: number, z: number, name?: string): boolean {
    const bare = String(dimension ?? '').replace(/^minecraft:/, '')
    const rows = this.statement('SELECT name FROM owned_blocks WHERE dimension IN (?, ?) AND x=? AND y=? AND z=?').all(bare, `minecraft:${bare}`, x, y, z) as any[]
    return rows.some((row) => name == null || String(row.name) === name)
  }

  /** Gorev 20 A29(1a): owned blocks of one name in one dimension (name/dimension index), newest first. */
  ownedBlocksNamed(name: string, dimension: string, limit = 5_000): OwnedBlock[] {
    const bare = String(dimension ?? '').replace(/^minecraft:/, '')
    return (this.statement('SELECT dimension, x, y, z, name, placed_at FROM owned_blocks WHERE name=? AND dimension IN (?, ?) ORDER BY placed_at DESC LIMIT ?').all(name, bare, `minecraft:${bare}`, limit) as any[])
      .map((row) => ({ dimension: String(row.dimension), x: Number(row.x), y: Number(row.y), z: Number(row.z), name: String(row.name), placedAt: Number(row.placed_at) }))
  }

  recordOwnedBlock(block: OwnedBlock): void {
    this.statement(`
      INSERT INTO owned_blocks(dimension, x, y, z, name, placed_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(dimension, x, y, z) DO UPDATE SET name=excluded.name, placed_at=excluded.placed_at
    `).run(block.dimension, block.x, block.y, block.z, block.name, block.placedAt)
  }

  forgetOwnedBlock(dimension: string, x: number, y: number, z: number): void {
    this.statement('DELETE FROM owned_blocks WHERE dimension=? AND x=? AND y=? AND z=?').run(dimension, x, y, z)
  }

  // ---- Explicit permissions granted by friends ----

  listPermissions(now = Date.now()): Permission[] {
    return (this.statement('SELECT * FROM permissions WHERE expires_at IS NULL OR expires_at > ? ORDER BY granted_at DESC LIMIT 1000').all(now) as any[])
      .map((row) => ({
        id: String(row.id), kind: String(row.kind) as Permission['kind'], dimension: String(row.dimension),
        x: Number(row.x), y: Number(row.y), z: Number(row.z), radius: Number(row.radius),
        grantedBy: String(row.granted_by), grantedAt: Number(row.granted_at),
        expiresAt: row.expires_at == null ? undefined : Number(row.expires_at),
        note: row.note == null ? undefined : String(row.note)
      }))
  }

  addPermission(permission: Permission): void {
    this.statement(`
      INSERT INTO permissions(id, kind, dimension, x, y, z, radius, granted_by, granted_at, expires_at, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, dimension=excluded.dimension, x=excluded.x, y=excluded.y, z=excluded.z,
        radius=excluded.radius, granted_by=excluded.granted_by, granted_at=excluded.granted_at, expires_at=excluded.expires_at, note=excluded.note
    `).run(permission.id, permission.kind, permission.dimension, permission.x, permission.y, permission.z, permission.radius,
      permission.grantedBy, permission.grantedAt, permission.expiresAt ?? null, permission.note ?? null)
  }

  removePermission(id: string): boolean {
    return Number(this.statement('DELETE FROM permissions WHERE id=?').run(id).changes) > 0
  }

  // ---- Named locations (bases, chests, farms, portals) with Turkish-aware search ----

  markLocation(input: { name: string; kind: LocationKind; x: number; y: number; z: number; dimension?: string; owner?: string; note?: string }): MarkedLocation {
    const name = input.name.trim()
    if (!name) throw new Error('Location name is required')
    const dimension = String(input.dimension ?? 'overworld').replace(/^minecraft:/, '')
    const id = `${dimension}:${foldSearchText(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'yer'}`
    const at = Date.now()
    const existing = this.statement('SELECT created_at FROM locations WHERE id=?').get(id) as any
    const createdAt = existing ? Number(existing.created_at) : at
    const x = Math.round(input.x), y = Math.round(input.y), z = Math.round(input.z)
    this.statement(`
      INSERT INTO locations(id, name, kind, dimension, x, y, z, owner, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, x=excluded.x, y=excluded.y, z=excluded.z,
        owner=excluded.owner, note=excluded.note, updated_at=excluded.updated_at
    `).run(id, name, input.kind, dimension, x, y, z, input.owner ?? null, input.note ?? null, createdAt, at)
    this.statement('DELETE FROM locations_fts WHERE id=?').run(id)
    this.statement('INSERT INTO locations_fts(id, name, kind, owner, note) VALUES (?, ?, ?, ?, ?)')
      .run(id, foldSearchText(name), foldSearchText(`${input.kind} ${kindAliases[input.kind] ?? ''}`), foldSearchText(input.owner ?? ''), foldSearchText(input.note ?? ''))
    return { id, name, kind: input.kind, dimension, x, y, z, owner: input.owner, note: input.note, createdAt, updatedAt: at }
  }

  deleteLocation(id: string): boolean {
    this.statement('DELETE FROM locations_fts WHERE id=?').run(id)
    return Number(this.statement('DELETE FROM locations WHERE id=?').run(id).changes) > 0
  }

  listLocations(kind?: LocationKind, limit = 500): MarkedLocation[] {
    const rows = kind
      ? this.statement('SELECT * FROM locations WHERE kind=? ORDER BY kind, name LIMIT ?').all(kind, limit) as any[]
      : this.statement('SELECT * FROM locations ORDER BY kind, name LIMIT ?').all(limit) as any[]
    return rows.map((row) => this.locationRow(row))
  }

  findLocations(query: string, limit = 10): MarkedLocation[] {
    const terms = (foldSearchText(query).match(/[\p{L}\p{N}_]+/gu) ?? []).filter((term) => term.length >= 1).slice(0, 12)
    if (terms.length === 0) return this.listLocations(undefined, limit)
    const search = (joiner: string): MarkedLocation[] => {
      const match = terms.map((term) => `"${term.replace(/"/g, '""')}"*`).join(joiner)
      const rows = this.statement(`
        SELECT l.*, bm25(locations_fts) AS score FROM locations_fts
        JOIN locations l ON l.id = locations_fts.id
        WHERE locations_fts MATCH ? ORDER BY score LIMIT ?
      `).all(match, limit) as any[]
      return rows.map((row) => ({ ...this.locationRow(row), score: Number(row.score) }))
    }
    const strict = search(' AND ')
    return strict.length ? strict : search(' OR ')
  }

  exportLocationsMarkdown(title = 'Yerler'): string {
    const locations = this.listLocations(undefined, 5000)
    const lines = [`# ${title}`, '', `_MCP hafızasından üretildi: ${new Date().toISOString()} · ${locations.length} kayıt. Koordinatlar SQLite'tan gelir; bu dosyayı elle düzenleme, mark_location kullan._`, '']
    const kinds: LocationKind[] = ['base', 'chest', 'farm', 'portal', 'poi']
    for (const kind of kinds) {
      const group = locations.filter((location) => location.kind === kind)
      if (group.length === 0) continue
      lines.push(`## ${kindTitles[kind]}`, '', '| Ad | Boyut | X | Y | Z | Sahibi | Not |', '|---|---|---|---|---|---|---|')
      for (const location of group) {
        const cell = (value: unknown): string => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
        lines.push(`| ${cell(location.name)} | ${cell(location.dimension)} | ${location.x} | ${location.y} | ${location.z} | ${cell(location.owner)} | ${cell(location.note)} |`)
      }
      lines.push('')
    }
    if (locations.length === 0) lines.push('_Henüz kayıtlı yer yok._', '')
    return lines.join('\n')
  }

  private locationRow(row: any): MarkedLocation {
    return {
      id: String(row.id), name: String(row.name), kind: String(row.kind) as LocationKind, dimension: String(row.dimension),
      x: Number(row.x), y: Number(row.y), z: Number(row.z),
      owner: row.owner == null ? undefined : String(row.owner), note: row.note == null ? undefined : String(row.note),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
    }
  }

  private learnedSkillRow(row: any): LearnedSkillRecord {
    return {
      id: String(row.id),
      kind: String(row.kind) as LearnedSkillRecord['kind'],
      version: Number(row.version),
      description: String(row.description),
      definition: JSON.parse(String(row.definition_json)) as Record<string, unknown>,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  private statement(sql: string): ReturnType<DatabaseSync['prepare']> {
    let statement = this.statementCache.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statementCache.set(sql, statement)
    }
    return statement
  }
}
