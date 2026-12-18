import { z } from 'zod'
import { pluginToolOutputSchemas } from '../plugin-tools.js'

// Keep output schemas intentionally compact: they document the stable
// top-level contract without duplicating the large runtime payload schemas.
// loose() (zod 3: passthrough()) preserves forward compatibility as observations gain fields.
const recordOutput = z.record(z.string(), z.unknown())
export const toolOutputSchemas: Record<string, z.ZodTypeAny> = {
  observe_summary: z.object({ summary: recordOutput, reflex: z.unknown().optional() }).loose(),
  quick_status: z.object({
    status: recordOutput, reflex: recordOutput, reflexSupervisor: recordOutput, job: recordOutput.optional()
  }).loose(),
  query_blocks: z.object({
    sampledAt: z.number().optional(), origin: recordOutput, sessionInstanceId: z.string().optional(),
    stateRevision: z.number().optional(), stateChangedDuringQuery: z.boolean().optional(), blocks: z.array(z.unknown())
  }).loose(),
  query_entities: z.object({
    sampledAt: z.number(), origin: recordOutput, sessionInstanceId: z.string(),
    stateRevision: z.number(), stateChangedDuringQuery: z.boolean(), entities: z.array(z.unknown())
  }).loose(),
  query_inventory: z.object({
    inventory: z.array(z.unknown()), equipment: recordOutput, sampledAt: z.number(),
    sessionInstanceId: z.string(), stateRevision: z.number()
  }).loose(),
  registry_snapshot: z.object({ registry: recordOutput }).loose(),
  send_custom_payload: z.object({ result: recordOutput }).loose(),
  inspect_container: z.object({ container: recordOutput }).loose(),
  query_containers: z.object({ containers: z.array(z.unknown()) }).loose(),
  inspect_villager: z.object({ villager: recordOutput }).loose(),
  catalog_search: z.object({
    query: z.string(), hints: recordOutput.optional(), results: z.array(z.unknown())
  }).loose(),
  knowledge_obtain: z.object({
    version: z.string(), item: z.string(), count: z.number(), plan: z.unknown().optional(),
    recipes: z.array(z.unknown()), blocksDropping: z.array(z.unknown()), loot: recordOutput.optional()
  }).loose(),
  minecraft_lookup: z.object({
    version: z.string(), game: z.array(z.unknown()), sections: z.array(z.unknown()), notes: z.array(z.string()), library: recordOutput
  }).loose(),
  minecraft_library_add: z.object({ ok: z.boolean(), stored: z.string().optional(), title: z.string().optional() }).loose(),
  list_skills: z.object({ skills: z.array(z.unknown()) }).loose(),
  learning_status: z.object({
    promoted: z.array(z.unknown()), compositeCandidates: z.array(z.unknown()),
    generatedCandidates: z.array(z.unknown())
  }).loose(),
  learning_propose_composite: z.object({ candidate: recordOutput }).loose(),
  learning_validate_composite: z.object({ candidate: recordOutput }).loose(),
  learning_promote_composite: z.object({ candidate: recordOutput }).loose(),
  learning_propose_generated: z.object({ candidate: recordOutput }).loose(),
  learning_validate_generated: z.object({ candidate: recordOutput }).loose(),
  learning_promote_generated: z.object({ promoted: z.unknown().nullable().optional() }).loose(),
  learning_create_generated_skill: z.object({
    ok: z.boolean(), candidate: recordOutput, validationRuns: z.number(),
    promoted: z.unknown().optional()
  }).loose(),
  capability_status: z.object({ summary: recordOutput, capabilities: z.array(z.unknown()) }).loose(),
  query_locations: z.object({ locations: z.array(z.unknown()) }).loose(),
  last_death: z.object({ death: z.unknown().nullable().optional() }).loose(),
  save_project_checkpoint: z.object({ ok: z.boolean(), project: z.unknown().nullable().optional() }).loose(),
  list_projects: z.object({ projects: z.array(z.unknown()) }).loose(),
  run_skill: z.object({
    result: recordOutput.optional(), steps: z.array(z.unknown()).optional(),
    completed: z.number().optional(), requested: z.number().optional(), ok: z.boolean().optional(),
    budgetExhausted: z.boolean().optional(), compatibility: recordOutput.optional(),
    hardDeadlineMs: z.number().optional(), remaining: z.number().optional(),
    skillResolution: recordOutput.optional(), skillVersion: z.number().optional(),
    stats: z.unknown().optional(), postState: recordOutput.optional(),
    postStatus: recordOutput, guidance: recordOutput.optional(), job: recordOutput.optional(),
    interruptedByLifecycle: recordOutput.optional()
  }).loose(),
  recent_events: z.object({ events: z.array(z.unknown()) }).loose(),
  semantic_upsert: z.object({ ok: z.boolean(), id: z.string() }).loose(),
  semantic_search: z.object({ results: z.array(z.unknown()) }).loose(),
  redstone_synthesize: z.object({ synthesis: recordOutput }).loose(),
  coordination_create_task: z.object({ task: recordOutput }).loose(),
  coordination_claim_task: z.object({ task: z.unknown().nullable().optional() }).loose(),
  coordination_list_tasks: z.object({ tasks: z.array(z.unknown()) }).loose(),
  cancel_action: z.object({ ok: z.boolean() }).loose(),
  connection_status: z.object({ state: z.string(), profile: z.string() }).loose(),
  grant_permission: z.object({ ok: z.boolean(), permission: z.unknown().nullable().optional() }).loose(),
  revoke_permission: z.object({ ok: z.boolean() }).loose(),
  list_permissions: z.object({ permissions: z.array(z.unknown()) }).loose(),
  mark_location: z.object({ ok: z.boolean(), location: recordOutput }).loose(),
  find_location: z.object({ query: z.string(), locations: z.array(z.unknown()) }).loose(),
  export_locations_markdown: z.object({ markdown: z.string(), count: z.number() }).loose(),
  // Gorev 15: registered only in plugin mode (MCMATE_PLUGIN_MODE=1).
  ...pluginToolOutputSchemas
}
