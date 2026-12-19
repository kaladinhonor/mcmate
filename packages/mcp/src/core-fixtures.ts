// Shared fixtures of the core-*.test.ts files (split from core.test.ts, Gorev 16). Not a test file.
import type { Observation, Body, PrimitiveAction, WorldEvent, SkillResult } from './contracts.js'
import { generatedSkillsSupport } from './generated-sandbox.js'

// Generated skills run only inside Linux user/network/pid namespaces (SANDBOX_UNSHARE_ARGS);
// on Windows the feature is disabled with GENERATED_SKILLS_UNSUPPORTED instead.
export const generatedSkip = generatedSkillsSupport().supported ? false : `needs Linux unshare sandbox: ${generatedSkillsSupport().reason}`

/**
 * Task 31 (F2): MCMATE_TEST_REQUIRE_SANDBOX=1 (test setup only, set by the Linux CI legs; same idea as
 * MCMATE_TEST_REQUIRE_BUILD) makes a missing sandbox on Linux an error instead of a skip. Returns the failure text, or
 * undefined when the sandbox works, the value is not '1' or the platform is not Linux (the tests skip as before there).
 */
export function sandboxRequiredProblem (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, support: () => { supported: boolean; reason?: string } = generatedSkillsSupport): string | undefined {
  if (platform !== 'linux' || env.MCMATE_TEST_REQUIRE_SANDBOX !== '1') return undefined
  const s = support()
  return s.supported ? undefined : `MCMATE_TEST_REQUIRE_SANDBOX=1 but the Linux sandbox does not work here, so the sandbox tests would skip: ${s.reason ?? 'unknown reason'}`
}

export const baseObservation = (): Observation => ({
  observedAt: Date.now(), dimension: 'overworld', position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
  yaw: 0, pitch: 0, onGround: true, health: 20, absorption: 0, food: 20, saturation: 5, air: 20,
  bossBars: [], scoreboards: [], onlinePlayers: [], tablist: { header: '', footer: '' }, openWindow: null, inventory: [], equipment: {}, effects: [], nearbyBlocks: [], nearbyEntities: [], activeAction: null, recentEvents: []
})

export class MockBody implements Body {
  readonly id = 'mock'
  state = baseObservation()
  actions: PrimitiveAction[] = []
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async observe(): Promise<Observation> { return structuredClone(this.state) }
  async getEvents(): Promise<WorldEvent[]> { return [] }
  async queryBlocks(): Promise<any[]> { return [] }
  async queryEntities(): Promise<any[]> { return [] }
  async inspectContainer(): Promise<any> { return { position: { x: 0, y: 0, z: 0 }, dimension: 'overworld', kind: 'chest', items: [], observedAt: Date.now() } }
  async inspectVillager(entityId: number): Promise<any> { return { entityId, trades: [], observedAt: Date.now() } }
  async executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
    this.actions.push(action)
    const at = Date.now()
    if (action.type === 'goto') this.state.position = { ...action.position }
    return { ok: true, code: 'OK', message: 'mock', startedAt: at, endedAt: at, evidence: {}, retryable: false }
  }
  async cancelCurrentAction(): Promise<void> {}
}
