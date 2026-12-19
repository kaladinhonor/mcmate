// Skill list, learning, capability, location and project tools. Moved from mcp-server.ts (Gorev 16).
import { z } from 'zod'
import { capabilitySummary, capabilityStatus } from '../capabilities.js'
import { CompositeSkillSpecSchema } from '../composite-skills.js'
import { jsonResult } from './util.js'
import type { McpContext } from './context.js'

export function registerLearningTools(ctx: McpContext) {
  ctx.registerTool('list_skills', {
    description: 'List deterministic skills available to the agent.',
    inputSchema: z.object({})
  }, async () => jsonResult({ skills: ctx.registry.list() }, ctx.mirrorMode))

  ctx.registerTool('learning_status', {
    description: 'List promoted persistent learned skills plus in-process composite/generated candidates.',
    inputSchema: z.object({})
  }, async () => jsonResult({
    promoted: ctx.memory.listLearnedSkills(undefined, 500),
    compositeCandidates: ctx.compositeSkills.list(),
    // Gorev 20 C41: per learned composite skill, runs / ok / failed / successCheckFailed in this process.
    compositeRunStats: ctx.compositeSkills.allStats(),
    generatedCandidates: ctx.generatedSkills.list()
  }, ctx.mirrorMode))

  ctx.registerTool('learning_propose_composite', {
    description: 'Propose a declarative composite skill made only from existing registered skills. It is not executable until fixture validation and promotion. Fixture validation only checks parameters, not the game result: add successCheck.inventoryGain (item -> minimum gained, e.g. {"oak_log":4}) so every run is verified in game (COMPOSITE_SUCCESS_CHECK_FAILED otherwise); learning_status shows run/failure counts per skill.',
    inputSchema: CompositeSkillSpecSchema
  }, async (spec) => jsonResult({ candidate: ctx.compositeSkills.propose(spec) }, ctx.mirrorMode))

  ctx.registerTool('learning_validate_composite', {
    description: 'Validate a composite candidate against parameter fixtures. Every resolved child call must satisfy the child skill schema before promotion is allowed.',
    inputSchema: z.object({ candidateId: z.guid(), fixtures: z.array(z.record(z.string(), z.unknown())).min(1).max(32) })
  }, async ({ candidateId, fixtures }) => jsonResult({ candidate: ctx.compositeSkills.validateWithFixtures(candidateId, fixtures) }, ctx.mirrorMode))

  ctx.registerTool('learning_promote_composite', {
    description: 'Promote an already fixture-validated composite candidate into the live registry and persistent procedural memory.',
    inputSchema: z.object({ candidateId: z.guid() })
  }, async ({ candidateId }) => jsonResult({ candidate: ctx.compositeSkills.promote(candidateId) }, ctx.mirrorMode))

  ctx.registerTool('learning_propose_generated', {
    description: 'Propose a generated planning function. Source is not trusted or executable in-process; validation runs it only in the isolated sandbox.',
    inputSchema: z.object({
      id: z.string().regex(/^generated\.[a-z0-9_.-]+$/i).max(128),
      description: z.string().min(1).max(2000),
      source: z.string().min(1).max(64 * 1024)
    })
  }, async (input) => jsonResult({ candidate: ctx.generatedSkills.propose(input) }, ctx.mirrorMode))

  ctx.registerTool('learning_validate_generated', {
    description: 'Run a generated candidate against isolated sandbox fixtures and validate every emitted child skill id/parameter set.',
    inputSchema: z.object({ id: z.string().min(1).max(128), fixtures: z.array(z.unknown()).min(1).max(32) })
  }, async ({ id, fixtures }) => jsonResult({ candidate: await ctx.generatedSkills.validate(id, fixtures) }, ctx.mirrorMode))

  ctx.registerTool('learning_promote_generated', {
    description: 'Promote an already sandbox-validated generated candidate into the live registry and persistent procedural memory.',
    inputSchema: z.object({ id: z.string().min(1).max(128) })
  }, async ({ id }) => {
    ctx.generatedSkills.promote(id)
    return jsonResult({ promoted: ctx.memory.getLearnedSkill(id) }, ctx.mirrorMode)
  })

  ctx.registerTool('learning_create_generated_skill', {
    description: 'Create, sandbox-validate and promote one reusable generated Minecraft planning skill in a single safe operation. Source must evaluate to a pure sync/async JS function receiving {params, observation, world} and returning [{skillId, params, stopAfter?}]. Linux only (off on Windows/macOS): it runs in user/network/pid namespaces with no network and tight time/memory limits; file access rests on the Node permission model, which is not a security boundary. Every emitted child call must match an already registered Minecraft skill schema. Use this for genuinely reusable behavior patterns, not simple one-off actions.',
    inputSchema: z.object({
      id: z.string().regex(/^generated\.[a-z0-9_.-]+$/i).max(128),
      description: z.string().min(1).max(2000),
      source: z.string().min(1).max(64 * 1024),
      sampleParams: z.record(z.string(), z.unknown()).default({})
    })
  }, async ({ id, description, source, sampleParams }) => {
    const observation = await ctx.body.observe()
    const candidate = ctx.generatedSkills.propose({ id, description, source })
    const validated = await ctx.generatedSkills.validate(id, [{ params: sampleParams, observation, world: ctx.world.summary() }])
    ctx.generatedSkills.promote(id)
    return jsonResult({
      ok: true,
      candidate: { id: candidate.id, description: candidate.description },
      validationRuns: validated.validationRuns,
      promoted: ctx.memory.getLearnedSkill(id) ?? { id, kind: 'generated', description }
    }, ctx.mirrorMode)
  })

  ctx.registerTool('capability_status', {
    description: 'Return explicit implementation status of Minecraft capability groups. Use it instead of assuming every mechanic is available.',
    inputSchema: z.object({ group: z.string().optional() })
  }, async ({ group }) => jsonResult({
    summary: capabilitySummary(),
    capabilities: group ? capabilityStatus.filter((x) => x.group === group) : capabilityStatus
  }, ctx.mirrorMode))

  ctx.registerTool('query_locations', {
    description: 'Return remembered POIs such as storage/beds/furnaces/portals/villagers; may be stale. Re-observe or inspect before relying on them.',
    inputSchema: z.object({ type: z.string().optional(), limit: z.number().int().min(1).max(500).default(100) })
  }, async ({ type, limit }) => jsonResult({ locations: ctx.memory.listPois(type, limit) }, ctx.mirrorMode))

  ctx.registerTool('last_death', {
    description: 'Return the last recorded self-death event including death coordinates and inventory snapshot when available.',
    inputSchema: z.object({})
  }, async () => jsonResult({ death: ctx.memory.get('survival', 'last_death') ?? null }, ctx.mirrorMode))

  ctx.registerTool('save_project_checkpoint', {
    description: 'Create or update a persistent long-horizon project checkpoint so work can resume after interruption/restart.',
    inputSchema: z.object({
      id: z.string().min(1), kind: z.string().min(1), title: z.string().min(1),
      status: z.enum(['active', 'paused', 'completed', 'failed']), objective: z.string().min(1),
      dimension: z.string().optional(),
      origin: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      state: z.record(z.string(), z.unknown()).default({}), createdAt: z.number().int().optional()
    })
  }, async (input) => {
    const now = Date.now()
    ctx.memory.upsertProject({ ...input, createdAt: input.createdAt ?? now, updatedAt: now })
    return jsonResult({ ok: true, project: ctx.memory.listProjects().find((x) => x.id === input.id) ?? null }, ctx.mirrorMode)
  })

  ctx.registerTool('list_projects', {
    description: 'List persistent long-horizon project checkpoints.',
    inputSchema: z.object({ status: z.enum(['active', 'paused', 'completed', 'failed']).optional(), limit: z.number().int().min(1).max(200).default(100) })
  }, async ({ status, limit }) => jsonResult({ projects: ctx.memory.listProjects(status, limit) }, ctx.mirrorMode))
}
