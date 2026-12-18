// Learned skills, capabilities, persistent memory, redstone, semantic memory and coordination (split from core.test.ts, Gorev 16).
import test from 'node:test'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { SkillRegistry, createCoreSkills, SkillRunner } from './skills.js'
import { WorldModel } from './world-model.js'
import { CompositeSkillManager } from './composite-skills.js'
import { GeneratedSkillManager, GeneratedSkillSandbox, generatedSkillsSupport } from './generated-sandbox.js'
import { compileBooleanExpression } from './redstone-synthesis.js'
import { compilePhysicalRedstoneLayout } from './redstone-layout.js'
import { AgentMemory } from './memory.js'
import { capabilityStatus, capabilitySummary } from './capabilities.js'
import { MockBody, generatedSkip } from './core-fixtures.js'

test('learned composite skill cannot be promoted before validation', () => {
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const manager = new CompositeSkillManager(registry)
  const candidate = manager.propose({
    id: 'learned.say_twice',
    description: 'Say two supplied messages.',
    steps: [
      { skillId: 'social.chat', params: { message: '$input.first' } },
      { skillId: 'social.chat', params: { message: '$input.second' } }
    ]
  })
  assert.throws(() => manager.promote(candidate.candidateId), /validated/i)
  manager.validateWithFixtures(candidate.candidateId, [{ first: 'one', second: 'two' }])
  manager.promote(candidate.candidateId)
  assert.equal(registry.get('learned.say_twice').id, 'learned.say_twice')
})

test('promoted composite and generated skills persist and restore across restart', { skip: generatedSkip }, async () => {
  const path = `${tmpdir()}/mc-agent-learned-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  try {
    const memory = new AgentMemory(path)
    const registry = new SkillRegistry()
    for (const skill of createCoreSkills()) registry.register(skill)

    const generated = new GeneratedSkillManager(registry, new GeneratedSkillSandbox({ timeoutMs: 2000 }), memory)
    generated.propose({
      id: 'generated.persisted_walk',
      description: 'Persisted generated movement fixture.',
      source: `(input) => [{ skillId: 'movement.goto', params: { x: Number(input.params.x), y: 64, z: 0, tolerance: 1 } }]`
    })
    await generated.validate('generated.persisted_walk', [{ params: { x: 3 }, observation: {}, world: {} }])
    generated.promote('generated.persisted_walk')

    const composites = new CompositeSkillManager(registry, memory)
    const candidate = composites.propose({
      id: 'learned.persisted_walk',
      description: 'Persisted composite movement fixture.',
      steps: [{ skillId: 'movement.goto', params: { x: '$input.x', y: 64, z: 0, tolerance: 1 } }]
    })
    composites.validateWithFixtures(candidate.candidateId, [{ x: 4 }])
    composites.promote(candidate.candidateId)
    assert.equal(memory.listLearnedSkills().length, 2)
    memory.close()

    const restoredMemory = new AgentMemory(path)
    try {
      const restoredRegistry = new SkillRegistry()
      for (const skill of createCoreSkills()) restoredRegistry.register(skill)
      const restoredGenerated = new GeneratedSkillManager(restoredRegistry, new GeneratedSkillSandbox({ timeoutMs: 2000 }), restoredMemory)
      const generatedReport = restoredGenerated.restorePersisted()
      const restoredComposite = new CompositeSkillManager(restoredRegistry, restoredMemory)
      const compositeReport = restoredComposite.restorePersisted()
      assert.deepEqual(generatedReport.failed, [])
      assert.deepEqual(compositeReport.failed, [])
      assert.ok(generatedReport.restored.includes('generated.persisted_walk'))
      assert.ok(compositeReport.restored.includes('learned.persisted_walk'))

      const body = new MockBody()
      const runner = new SkillRunner(restoredRegistry, { body, world: new WorldModel(), memory: restoredMemory })
      const generatedResult = await runner.run('generated.persisted_walk', { x: 6 })
      assert.equal(generatedResult.ok, true)
      assert.equal(body.state.position.x, 6)
      const compositeResult = await runner.run('learned.persisted_walk', { x: 9 })
      assert.equal(compositeResult.ok, true)
      assert.equal(body.state.position.x, 9)
    } finally {
      restoredMemory.close()
    }
  } finally {
    rmSync(path, { force: true })
    rmSync(`${path}-shm`, { force: true })
    rmSync(`${path}-wal`, { force: true })
  }
})

test('capability registry has unique ids and explicit status accounting', () => {
  const ids = capabilityStatus.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length)
  const summary = capabilitySummary()
  assert.equal(Object.values(summary).reduce((sum, count) => sum + count, 0), capabilityStatus.length)
  assert.ok(summary.implemented > 0)
})

test('persistent memory indexes containers and resumable projects', () => {
  const memory = new AgentMemory(':memory:')
  try {
    memory.upsertContainer({
      position: { x: 10, y: 64, z: -5 }, dimension: 'overworld', kind: 'chest', observedAt: 1234,
      items: [{ name: 'iron_ingot', count: 32, slot: 0 }]
    })
    const containers = memory.listContainers('iron_ingot')
    assert.equal(containers.length, 1)
    assert.equal(containers[0]?.items[0]?.count, 32)

    // Item filtering must happen before LIMIT. A remembered container holding
    // the target item may be older than newer unrelated containers.
    memory.upsertContainer({
      position: { x: 11, y: 64, z: -5 }, dimension: 'overworld', kind: 'chest', observedAt: 2000,
      items: [{ name: 'cobblestone', count: 64, slot: 0 }]
    })
    const oldTarget = memory.listContainers('iron_ingot', 1)
    assert.equal(oldTarget.length, 1)
    assert.equal(oldTarget[0]?.position.x, 10)

    // Re-observing the same chest without the item must remove its stale item
    // index row as well as update the JSON snapshot.
    memory.upsertContainer({
      position: { x: 10, y: 64, z: -5 }, dimension: 'overworld', kind: 'chest', observedAt: 3000,
      items: [{ name: 'gold_ingot', count: 4, slot: 0 }]
    })
    assert.equal(memory.listContainers('iron_ingot').length, 0)
    assert.equal(memory.listContainers('gold_ingot').length, 1)

    memory.upsertProject({
      id: 'base-1', kind: 'build', title: 'Starter base', status: 'active', dimension: 'overworld',
      origin: { x: 0, y: 64, z: 0 }, objective: 'Build starter base', state: { placed: 42 }, createdAt: 1000, updatedAt: 2000
    })
    const projects = memory.listProjects('active')
    assert.equal(projects[0]?.id, 'base-1')
    assert.equal(projects[0]?.state.placed, 42)

    const at = Date.now()
    const failed = { ok: false, code: 'FAIL', message: 'fail', startedAt: at, endedAt: at, evidence: {}, retryable: true } as const
    const succeeded = { ok: true, code: 'OK', message: 'ok', startedAt: at, endedAt: at, evidence: {}, retryable: false } as const
    memory.recordSkillRun({ id: 'replaceable-run', skillId: 'movement.goto', params: {}, result: failed, at })
    assert.deepEqual(memory.skillStats('movement.goto'), { attempts: 1, successes: 0, successRate: 0 })
    memory.recordSkillRun({ id: 'replaceable-run', skillId: 'movement.goto', params: {}, result: succeeded, at: at + 1 })
    assert.deepEqual(memory.skillStats('movement.goto'), { attempts: 1, successes: 1, successRate: 1 })

    // Current-version telemetry must not inherit failures from a materially
    // older implementation of the same stable skill id.
    memory.recordSkillRun({ id: 'version-1-fail', skillId: 'navigation.pillar_up', skillVersion: 1, params: {}, result: failed, at: at + 2 })
    memory.recordSkillRun({ id: 'version-2-ok', skillId: 'navigation.pillar_up', skillVersion: 2, params: {}, result: succeeded, at: at + 3 })
    assert.deepEqual(memory.skillStats('navigation.pillar_up'), { attempts: 2, successes: 1, successRate: 0.5 })
    assert.deepEqual(memory.skillStats('navigation.pillar_up', 1), { attempts: 1, successes: 0, successRate: 0 })
    assert.deepEqual(memory.skillStats('navigation.pillar_up', 2), { attempts: 1, successes: 1, successRate: 1 })

    const events = [
      { id: 'salmon-far', at: at + 10, type: 'entity_spawn', dimension: 'overworld', subject: 'salmon', position: { x: 60, y: 62, z: 0 }, payload: { distanceAtEvent: 60 } },
      { id: 'salmon-near', at: at + 11, type: 'entity_spawn', dimension: 'overworld', subject: 'salmon', position: { x: 4, y: 62, z: 0 }, payload: { distanceAtEvent: 4 } },
      { id: 'grass-far', at: at + 12, type: 'block_update', dimension: 'overworld', subject: 'grass_block->dirt', position: { x: 40, y: 64, z: 0 }, payload: { distanceAtEvent: 40 } },
      { id: 'zombie-far', at: at + 13, type: 'entity_spawn', dimension: 'overworld', subject: 'zombie', position: { x: 30, y: 64, z: 0 }, payload: { distanceAtEvent: 30 } },
      { id: 'death-self', at: at + 14, type: 'death', dimension: 'overworld', subject: 'self', position: { x: 1, y: 64, z: 1 }, payload: {} }
    ]
    memory.appendEventsWithLifecycle(events)
    assert.equal(memory.get<any>('survival', 'last_death')?.id, 'death-self')
    assert.deepEqual(memory.recentEventsForReasoning(10).map((event) => event.id), ['salmon-near', 'zombie-far', 'death-self'])
    assert.deepEqual(memory.recentEvents(10, 'entity_spawn').map((event) => event.id), ['salmon-far', 'salmon-near', 'zombie-far'])
  } finally {
    memory.close()
  }
})

test('persistent memory migrates legacy container and skill-run indexes', () => {
  const path = `${tmpdir()}/minecraft-agent-memory-migration-${process.pid}-${Date.now()}.sqlite`
  try {
    const legacy = new DatabaseSync(path)
    legacy.exec(`
      CREATE TABLE skill_runs (
        id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, at INTEGER NOT NULL,
        params_json TEXT NOT NULL, ok INTEGER NOT NULL, code TEXT NOT NULL,
        message TEXT NOT NULL, result_json TEXT NOT NULL
      );
      CREATE TABLE containers (
        id TEXT PRIMARY KEY, dimension TEXT NOT NULL,
        x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
        kind TEXT NOT NULL, title TEXT, items_json TEXT NOT NULL,
        observed_at INTEGER NOT NULL
      );
    `)
    const run = legacy.prepare('INSERT INTO skill_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    run.run('old-1', 'movement.goto', 1, '{}', 1, 'OK', 'ok', '{}')
    run.run('old-2', 'movement.goto', 2, '{}', 0, 'FAIL', 'fail', '{}')
    legacy.prepare('INSERT INTO containers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'overworld:1,64,1', 'overworld', 1, 64, 1, 'chest', null,
      JSON.stringify([{ name: 'diamond', count: 3, slot: 0 }]), 1234
    )
    legacy.close()

    const memory = new AgentMemory(path)
    try {
      assert.deepEqual(memory.skillStats('movement.goto'), { attempts: 2, successes: 1, successRate: 0.5 })
      assert.deepEqual(memory.skillStats('movement.goto', 1), { attempts: 2, successes: 1, successRate: 0.5 })
      const migrated = new DatabaseSync(path, { readOnly: true })
      const columns = migrated.prepare('PRAGMA table_info(skill_runs)').all() as any[]
      assert.ok(columns.some((column) => String(column.name) === 'skill_version'))
      migrated.close()
      const diamonds = memory.listContainers('diamond', 10)
      assert.equal(diamonds.length, 1)
      assert.equal(diamonds[0]?.items[0]?.count, 3)
    } finally {
      memory.close()
    }
  } finally {
    rmSync(path, { force: true })
    rmSync(`${path}-shm`, { force: true })
    rmSync(`${path}-wal`, { force: true })
  }
})

test('generated skill sandbox refuses clearly where the Linux namespace sandbox is unavailable', async () => {
  const sandbox = new GeneratedSkillSandbox({}, () => generatedSkillsSupport('win32'))
  await assert.rejects(() => sandbox.run('(input) => []', {}), /GENERATED_SKILLS_UNSUPPORTED/)
  assert.equal(generatedSkillsSupport('linux', () => false).supported, false)
  assert.equal(generatedSkillsSupport('linux', () => true, () => null).supported, true)
  // Ubuntu 24.04 / CI: unshare exists but user namespaces are restricted (EPERM) -> disabled with a reason, not a crash.
  const restricted = generatedSkillsSupport('linux', () => true, () => 'unshare: write failed /proc/self/uid_map: Operation not permitted')
  assert.equal(restricted.supported, false)
  assert.match(restricted.reason ?? '', /GENERATED_SKILLS_UNSUPPORTED.*not permitted/)
})

test('promoted composite skills persist and restore across restart (no generated sandbox needed)', async () => {
  const path = `${tmpdir()}/mc-agent-composite-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  try {
    const memory = new AgentMemory(path)
    const registry = new SkillRegistry()
    for (const skill of createCoreSkills()) registry.register(skill)
    const composites = new CompositeSkillManager(registry, memory)
    const candidate = composites.propose({
      id: 'learned.persisted_walk_only',
      description: 'Persisted composite movement fixture.',
      steps: [{ skillId: 'movement.goto', params: { x: '$input.x', y: 64, z: 0, tolerance: 1 } }]
    })
    composites.validateWithFixtures(candidate.candidateId, [{ x: 4 }])
    composites.promote(candidate.candidateId)
    memory.close()
    const restoredMemory = new AgentMemory(path)
    try {
      const restoredRegistry = new SkillRegistry()
      for (const skill of createCoreSkills()) restoredRegistry.register(skill)
      const report = new CompositeSkillManager(restoredRegistry, restoredMemory).restorePersisted()
      assert.deepEqual(report.failed, [])
      assert.ok(report.restored.includes('learned.persisted_walk_only'))
      const body = new MockBody()
      const runner = new SkillRunner(restoredRegistry, { body, world: new WorldModel(), memory: restoredMemory })
      const result = await runner.run('learned.persisted_walk_only', { x: 9 })
      assert.equal(result.ok, true)
      assert.equal(body.state.position.x, 9)
    } finally {
      restoredMemory.close()
    }
  } finally {
    rmSync(path, { force: true })
    rmSync(`${path}-shm`, { force: true })
    rmSync(`${path}-wal`, { force: true })
  }
})

test('generated skill is sandboxed, fixture-validated, promoted and can execute only registered child skills', { skip: generatedSkip }, async () => {
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const manager = new GeneratedSkillManager(registry, new GeneratedSkillSandbox({ timeoutMs: 2000 }))
  manager.propose({
    id: 'generated.walk_x',
    description: 'Move to requested X coordinate.',
    source: `(input) => [{ skillId: 'movement.goto', params: { x: Number(input.params.x), y: 64, z: 0, tolerance: 1 } }]`
  })
  await manager.validate('generated.walk_x', [{ params: { x: 3 }, observation: {}, world: {} }])
  manager.promote('generated.walk_x')
  const body = new MockBody()
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('generated.walk_x', { x: 7 })
  assert.equal(result.ok, true)
  assert.equal(body.state.position.x, 7)
})

test('redstone boolean synthesis exhaustively matches expression truth table', () => {
  const synthesis = compileBooleanExpression('!(A & B) | (C ^ A)')
  assert.deepEqual(synthesis.variables, ['A', 'B', 'C'])
  assert.equal(synthesis.truthTable.length, 8)
  for (const row of synthesis.truthTable) {
    const { A, B, C } = row.inputs
    assert.equal(row.output, !(A && B) || (C !== A))
  }
})

test('physical redstone layout routes a multi-gate XOR without passive signal loss', () => {
  const synthesis = compileBooleanExpression('A^B')
  const layout = compilePhysicalRedstoneLayout(synthesis, { x: 0, y: 64, z: 0 })
  assert.equal(synthesis.nodes.filter((node) => node.type === 'nand').length, 4)
  assert.equal(layout.inputs.length, 2)
  assert.equal(layout.output.y, 64)
  assert.ok(layout.routes.length >= 6)
  assert.ok(layout.routes.every((route) => route.maxDistance <= layout.maxPassiveWireDistance))
  assert.ok(layout.routes.some((route) => route.targets.length > 1), 'fan-out should be represented by a shared routed net')
  const positions = layout.placements.map((placement) => `${placement.position.x},${placement.position.y},${placement.position.z}`)
  assert.equal(new Set(positions).size, positions.length)
  assert.ok(layout.placements.some((placement) => placement.role === 'output' && placement.block === 'redstone_wire'))
})

test('semantic memory indexes and retrieves operator knowledge', () => {
  const path = `${tmpdir()}/mc-agent-semantic-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  const memory = new AgentMemory(path)
  try {
    memory.upsertSemanticDocument({ id: 'server-rule-1', title: 'Nether rule', content: 'Always carry fire resistance when entering the Nether fortress.', source: 'operator' })
    memory.upsertSemanticDocument({ id: 'farm-note', title: 'Farm note', content: 'Wheat field is east of the base.', source: 'operator' })
    const results = memory.searchSemantic('Nether fortress fire resistance', 4)
    assert.equal(results[0]?.id, 'server-rule-1')
    assert.equal(memory.searchSemantic('Nether fortress fire resistance', 4)[0]?.id, 'server-rule-1')
    memory.upsertSemanticDocument({ id: 'server-rule-1', title: 'End rule', content: 'Carry slow falling when fighting the Ender Dragon.', source: 'operator' })
    assert.equal(memory.searchSemantic('Nether fortress fire resistance', 4).some((result) => result.id === 'server-rule-1'), false)
  } finally {
    memory.close()
  }
})

test('coordination tasks use exclusive renewable leases and owner-only completion', () => {
  const path = `${tmpdir()}/mc-agent-coordination-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  const memory = new AgentMemory(path)
  try {
    memory.createCoordinationTask({ id: 'task-a', objective: 'Mine iron' })
    memory.createCoordinationTask({ id: 'task-b', objective: 'Gather food' })
    const first = memory.claimCoordinationTask('agent-1', 60_000)
    const second = memory.claimCoordinationTask('agent-2', 60_000)
    assert.equal(first?.id, 'task-a')
    assert.equal(first?.assignedTo, 'agent-1')
    assert.equal(second?.id, 'task-b')
    assert.equal(second?.assignedTo, 'agent-2')
    assert.equal(memory.claimCoordinationTask('agent-3', 60_000), undefined)
    assert.equal(memory.finishCoordinationTask('task-a', 'agent-2', 'completed'), false)
    assert.equal(memory.renewCoordinationTask('task-a', 'agent-1', 90_000), true)
    assert.equal(memory.finishCoordinationTask('task-a', 'agent-1', 'completed', { iron: 32 }), true)
    const completed = memory.listCoordinationTasks('completed')
    assert.equal(completed[0]?.payload.iron, 32)
  } finally {
    memory.close()
  }
})


