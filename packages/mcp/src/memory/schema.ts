// SQLite schema of AgentMemory: tables, indexes and one-time migrations. Moved from memory.ts (Gorev 16).
import type { DatabaseSync } from 'node:sqlite'
import type { ContainerObservation } from '../contracts.js'

/** Creates/migrates every table of the agent memory database (called once by the AgentMemory constructor). */
export function initMemorySchema(db: DatabaseSync): void {
  db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        type TEXT NOT NULL,
        dimension TEXT,
        x REAL, y REAL, z REAL,
        subject TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
      CREATE INDEX IF NOT EXISTS idx_events_type_at ON events(type, at);

      CREATE TABLE IF NOT EXISTS pois (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT,
        dimension TEXT NOT NULL,
        x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
        confidence REAL NOT NULL,
        discovered_at INTEGER NOT NULL,
        last_confirmed_at INTEGER NOT NULL,
        metadata_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pois_type ON pois(type);
      CREATE INDEX IF NOT EXISTS idx_pois_recent ON pois(last_confirmed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pois_type_recent ON pois(type, last_confirmed_at DESC);

      CREATE TABLE IF NOT EXISTS skill_runs (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        params_json TEXT NOT NULL,
        ok INTEGER NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        result_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_runs_skill_at ON skill_runs(skill_id, at);
      CREATE TABLE IF NOT EXISTS skill_stats (
        skill_id TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL,
        successes INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS trg_skill_runs_stats_insert
      AFTER INSERT ON skill_runs BEGIN
        INSERT INTO skill_stats(skill_id, attempts, successes)
        VALUES (NEW.skill_id, 1, CASE WHEN NEW.ok=1 THEN 1 ELSE 0 END)
        ON CONFLICT(skill_id) DO UPDATE SET
          attempts=attempts+1,
          successes=successes+excluded.successes;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_skill_runs_stats_update
      AFTER UPDATE OF skill_id, ok ON skill_runs BEGIN
        UPDATE skill_stats SET
          attempts=attempts-1,
          successes=successes-(CASE WHEN OLD.ok=1 THEN 1 ELSE 0 END)
        WHERE skill_id=OLD.skill_id;
        DELETE FROM skill_stats WHERE skill_id=OLD.skill_id AND attempts<=0;
        INSERT INTO skill_stats(skill_id, attempts, successes)
        VALUES (NEW.skill_id, 1, CASE WHEN NEW.ok=1 THEN 1 ELSE 0 END)
        ON CONFLICT(skill_id) DO UPDATE SET
          attempts=attempts+1,
          successes=successes+excluded.successes;
      END;

      CREATE TABLE IF NOT EXISTS learned_skills (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL,
        description TEXT NOT NULL,
        definition_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_learned_skills_kind ON learned_skills(kind, updated_at);
      CREATE INDEX IF NOT EXISTS idx_learned_skills_recent ON learned_skills(updated_at DESC);

      CREATE TABLE IF NOT EXISTS containers (
        id TEXT PRIMARY KEY,
        dimension TEXT NOT NULL,
        x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
        kind TEXT NOT NULL,
        title TEXT,
        items_json TEXT NOT NULL,
        observed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_containers_dimension ON containers(dimension, observed_at);
      CREATE INDEX IF NOT EXISTS idx_containers_observed_at ON containers(observed_at DESC);
      CREATE TABLE IF NOT EXISTS container_items (
        container_id TEXT NOT NULL,
        item_name TEXT NOT NULL,
        count INTEGER NOT NULL,
        observed_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(container_id, item_name)
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        dimension TEXT,
        x REAL, y REAL, z REAL,
        objective TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_status_updated ON projects(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_projects_recent ON projects(updated_at DESC);

      CREATE TABLE IF NOT EXISTS kv (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(namespace, key)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS semantic_docs USING fts5(
        id UNINDEXED,
        title,
        content,
        source UNINDEXED,
        tokenize='porter unicode61'
      );
      CREATE TABLE IF NOT EXISTS coordination_tasks (
        id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        assigned_to TEXT,
        lease_until INTEGER,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_coordination_claim ON coordination_tasks(status, lease_until, created_at);
      CREATE INDEX IF NOT EXISTS idx_coordination_created ON coordination_tasks(created_at);
      CREATE INDEX IF NOT EXISTS idx_coordination_status_created ON coordination_tasks(status, created_at);
    `)
  ensureSkillRunVersionSchema(db)
  db.exec('CREATE INDEX IF NOT EXISTS idx_skill_runs_skill_version_at ON skill_runs(skill_id, skill_version, at)')
  ensureContainerItemSchema(db)
  db.exec('DROP INDEX IF EXISTS idx_container_items_name_count')
  db.exec('CREATE INDEX IF NOT EXISTS idx_container_items_name_observed ON container_items(item_name, observed_at DESC, container_id)')
  ensureContainerItemIndex(db)
  ensureSkillStatsIndex(db)
  ensureSkillVersionStats(db)
  ensureSafetySchema(db)
  // Gorev 20 A29(2b): build_nether_portal wrote type 'portal'; recover_last_death looks for 'nether_portal'.
  db.exec("UPDATE pois SET type='nether_portal' WHERE type='portal' AND name='nether_portal'")
  try { db.exec('PRAGMA optimize=0x10002;') } catch { /* best effort */ }
}

/**
 * Gorev 20 A29(1b): per-(skill, version) run counts kept by triggers like skill_stats, so skillStats(id, version) is
 * one key lookup. Backfilled once from skill_runs (kv schema/skill_version_stats_v1).
 */
function ensureSkillVersionStats(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS skill_version_stats (
        skill_id TEXT NOT NULL,
        skill_version INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        successes INTEGER NOT NULL,
        PRIMARY KEY(skill_id, skill_version)
      );
      CREATE TRIGGER IF NOT EXISTS trg_skill_runs_version_stats_insert
      AFTER INSERT ON skill_runs BEGIN
        INSERT INTO skill_version_stats(skill_id, skill_version, attempts, successes)
        VALUES (NEW.skill_id, NEW.skill_version, 1, CASE WHEN NEW.ok=1 THEN 1 ELSE 0 END)
        ON CONFLICT(skill_id, skill_version) DO UPDATE SET
          attempts=attempts+1,
          successes=successes+excluded.successes;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_skill_runs_version_stats_update
      AFTER UPDATE OF skill_id, skill_version, ok ON skill_runs BEGIN
        UPDATE skill_version_stats SET
          attempts=attempts-1,
          successes=successes-(CASE WHEN OLD.ok=1 THEN 1 ELSE 0 END)
        WHERE skill_id=OLD.skill_id AND skill_version=OLD.skill_version;
        DELETE FROM skill_version_stats WHERE skill_id=OLD.skill_id AND skill_version=OLD.skill_version AND attempts<=0;
        INSERT INTO skill_version_stats(skill_id, skill_version, attempts, successes)
        VALUES (NEW.skill_id, NEW.skill_version, 1, CASE WHEN NEW.ok=1 THEN 1 ELSE 0 END)
        ON CONFLICT(skill_id, skill_version) DO UPDATE SET
          attempts=attempts+1,
          successes=successes+excluded.successes;
      END;
    `)
  const existing = db.prepare('SELECT value_json FROM kv WHERE namespace=? AND key=?').get('schema', 'skill_version_stats_v1') as any
  if (existing) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const marker = db.prepare('SELECT value_json FROM kv WHERE namespace=? AND key=?').get('schema', 'skill_version_stats_v1') as any
    if (!marker) {
      db.exec('DELETE FROM skill_version_stats')
      db.exec(`
          INSERT INTO skill_version_stats(skill_id, skill_version, attempts, successes)
          SELECT skill_id, skill_version, COUNT(*), SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END)
          FROM skill_runs GROUP BY skill_id, skill_version
        `)
      db.prepare(`
          INSERT INTO kv(namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(namespace, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
        `).run('schema', 'skill_version_stats_v1', 'true', Date.now())
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function ensureSafetySchema(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS owned_blocks (
        dimension TEXT NOT NULL,
        x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL,
        name TEXT NOT NULL,
        placed_at INTEGER NOT NULL,
        PRIMARY KEY(dimension, x, y, z)
      );
      -- Gorev 20 A29(1a): nearest owned furnace/table by name without scanning the table.
      CREATE INDEX IF NOT EXISTS idx_owned_blocks_name_dim ON owned_blocks(name, dimension);
      CREATE TABLE IF NOT EXISTS permissions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        dimension TEXT NOT NULL,
        x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL,
        radius REAL NOT NULL,
        granted_by TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        expires_at INTEGER,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS locations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        dimension TEXT NOT NULL,
        x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL,
        owner TEXT,
        note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_locations_kind ON locations(kind, name);
      CREATE VIRTUAL TABLE IF NOT EXISTS locations_fts USING fts5(
        id UNINDEXED,
        name,
        kind,
        owner,
        note,
        tokenize='unicode61 remove_diacritics 2'
      );
    `)
}

function ensureContainerItemIndex(db: DatabaseSync): void {
  // Existing installations predate the normalized item index. Backfill it
  // once under an IMMEDIATE transaction so multiple agent processes sharing
  // the same SQLite file cannot race the migration.
  const existing = db.prepare('SELECT value_json FROM kv WHERE namespace=? AND key=?').get('schema', 'container_items_v2') as any
  if (existing) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const marker = db.prepare('SELECT value_json FROM kv WHERE namespace=? AND key=?').get('schema', 'container_items_v2') as any
    if (!marker) {
      db.exec('DELETE FROM container_items')
      const rows = db.prepare('SELECT id, items_json, observed_at FROM containers').all() as any[]
      const insert = db.prepare('INSERT OR REPLACE INTO container_items(container_id, item_name, count, observed_at) VALUES (?, ?, ?, ?)')
      for (const row of rows) {
        let items: ContainerObservation['items']
        try {
          const parsed = JSON.parse(String(row.items_json))
          if (!Array.isArray(parsed)) continue
          items = parsed as ContainerObservation['items']
        } catch {
          continue
        }
        const counts = new Map<string, number>()
        for (const item of items) {
          if (!item || typeof item.name !== 'string' || Number(item.count) <= 0) continue
          counts.set(item.name, (counts.get(item.name) ?? 0) + Number(item.count))
        }
        for (const [itemName, count] of counts) insert.run(String(row.id), itemName, count, Number(row.observed_at ?? 0))
      }
      db.prepare(`
          INSERT INTO kv(namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(namespace, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
        `).run('schema', 'container_items_v2', 'true', Date.now())
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function ensureSkillStatsIndex(db: DatabaseSync): void {
  const existing = db.prepare('SELECT value_json FROM kv WHERE namespace=? AND key=?').get('schema', 'skill_stats_v1') as any
  if (existing) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const marker = db.prepare('SELECT value_json FROM kv WHERE namespace=? AND key=?').get('schema', 'skill_stats_v1') as any
    if (!marker) {
      db.exec('DELETE FROM skill_stats')
      db.exec(`
          INSERT INTO skill_stats(skill_id, attempts, successes)
          SELECT skill_id, COUNT(*), SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END)
          FROM skill_runs GROUP BY skill_id
        `)
      db.prepare(`
          INSERT INTO kv(namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(namespace, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
        `).run('schema', 'skill_stats_v1', 'true', Date.now())
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function ensureContainerItemSchema(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(container_items)').all() as any[]
  if (!columns.some((column) => String(column.name) === 'observed_at')) {
    db.exec('ALTER TABLE container_items ADD COLUMN observed_at INTEGER NOT NULL DEFAULT 0')
  }
}

function ensureSkillRunVersionSchema(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(skill_runs)').all() as any[]
  if (!columns.some((column) => String(column.name) === 'skill_version')) {
    // Historical rows predate version-aware telemetry. Treat them as v1;
    // materially rewritten skills can bump their definition version and
    // immediately receive clean current-version statistics without deleting
    // any historical run records.
    db.exec('ALTER TABLE skill_runs ADD COLUMN skill_version INTEGER NOT NULL DEFAULT 1')
  }
}
