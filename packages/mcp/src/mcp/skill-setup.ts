// Skill registry (all packs, profile-disabled skills, learned skills) and the runner. Moved from mcp-server.ts (Gorev 16).
import { SkillRegistry, createCoreSkills, SkillRunner } from '../skills.js'
import { createGameplaySkillPack } from '../skill-packs.js'
import { createAdvancedSkillPack } from '../advanced-skills.js'
import { createBossSkillPack } from '../boss-skills.js'
import { createVillagerSkillPack } from '../villager-skills.js'
import { createTreeSkillPack } from '../tree-skills.js'
import { createNavigationSkillPack } from '../navigation-skills.js'
import { createRedstoneSkillPack } from '../redstone-synthesis.js'
import { createCoordinationSkillPack } from '../coordination-skills.js'
import { createInteractionSkillPack } from '../interaction-skills.js'
import { CompositeSkillManager } from '../composite-skills.js'
import { GeneratedSkillManager, GeneratedSkillSandbox } from '../generated-sandbox.js'
import { disabledSkillIds } from '../server-profile.js'
import { GUI_LOCKED_SKILL_TAILS } from '../plugin-mode.js'
import type { McpContext } from './context.js'

export function createSkillSetup(ctx: McpContext) {
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  for (const skill of createGameplaySkillPack()) registry.register(skill)
  for (const skill of createAdvancedSkillPack()) registry.register(skill)
  for (const skill of createBossSkillPack()) registry.register(skill)
  for (const skill of createVillagerSkillPack()) registry.register(skill)
  for (const skill of createTreeSkillPack()) registry.register(skill)
  for (const skill of createNavigationSkillPack()) registry.register(skill)
  for (const skill of createRedstoneSkillPack()) registry.register(skill)
  for (const skill of createCoordinationSkillPack()) registry.register(skill)
  for (const skill of createInteractionSkillPack()) registry.register(skill)
  // Profile-disabled skills stay discoverable but refuse with a clear code.
  for (const id of disabledSkillIds(ctx.serverProfile)) {
    if (!registry.has(id)) continue
    const original = registry.get(id)
    registry.unregister(id)
    registry.register({
      ...original,
      description: `[DISABLED on ${ctx.serverProfile.name}] ${original.description}`,
      execute: async () => {
        const at = Date.now()
        return { ok: false, code: 'STRICT_PROFILE_DENIED', message: `${id} is disabled on the ${ctx.serverProfile.name} server profile (anti-cheat risk); use normal walking, stairs or melee instead`, startedAt: at, endedAt: at, evidence: {}, retryable: false }
      }
    })
  }
  // Gorev 26: plugin-mode GUI lock at the skill itself. The tool guard already refuses a run_skill call that names a
  // locked GUI skill; this also covers a learned composite skill whose steps reach one (the caller only names the
  // composite id). The skill keeps its description and schema; it refuses while no verified friend asked recently.
  const guiGuard = ctx.pluginGuard
  if (guiGuard?.guiLockActive) {
    for (const { id } of registry.list()) {
      if (!GUI_LOCKED_SKILL_TAILS.has(id.split('.').pop() ?? '')) continue
      const original = registry.get(id)
      registry.unregister(id)
      registry.register({
        ...original,
        execute: async (...args: Parameters<typeof original.execute>) => {
          const message = guiGuard.guiSkillDenial(id)
          if (!message) return original.execute(...args)
          const at = Date.now()
          return { ok: false, code: 'PLUGIN_GUI_LOCKED', message, startedAt: at, endedAt: at, evidence: {}, retryable: false }
        }
      })
    }
  }
  const generatedSkills = new GeneratedSkillManager(registry, new GeneratedSkillSandbox(), ctx.memory)
  const generatedRestore = generatedSkills.restorePersisted()
  const compositeSkills = new CompositeSkillManager(registry, ctx.memory)
  const compositeRestore = compositeSkills.restorePersisted()
  for (const failure of [...generatedRestore.failed, ...compositeRestore.failed]) {
    console.error(`Learned skill restore skipped ${failure.id}: ${failure.error}`)
  }
  const runner = new SkillRunner(registry, { body: ctx.body, world: ctx.world, memory: ctx.memory })
  // Escaping is the only time the strict profile sprints.
  const runSkillRaw = runner.run.bind(runner)
  runner.run = ((skillId: string, ...rest: unknown[]) => {
    if (skillId === 'survival.escape_danger') ctx.rawBody.openSprintWindow(20_000)
    return (runSkillRaw as (...args: unknown[]) => ReturnType<typeof runner.run>)(skillId, ...rest)
  }) as typeof runner.run
  return { compositeSkills, generatedSkills, registry, runner }
}
