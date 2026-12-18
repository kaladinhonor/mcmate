// Navigation skill pack: the skills live in src/navigation/*.ts (Gorev 16); the order below is the registration order.
import type { SkillDefinition } from './skills.js'
import { createExplorationSkillPack } from './exploration-skills.js'
import { blockInCell } from './skill-result.js'
import { createHandStairSkill } from './navigation/hand-stair.js'
import { createTravelSkills } from './navigation/travel.js'
import { createPillarUpSkills } from './navigation/pillar-up.js'
import { createEscapeToSurfaceSkills } from './navigation/escape-to-surface.js'
import { createParkourRailSkills } from './navigation/parkour-rails.js'

export { blockInCell }
export { escapeStepSupportLegacy, handDigMs, handStairCells, outUnderSky } from './navigation/shared.js'

export function createNavigationSkillPack(): SkillDefinition[] {
  const skills: SkillDefinition[] = [
    ...createTravelSkills(),
    ...createPillarUpSkills(),
    ...createEscapeToSurfaceSkills(() => skills),
    ...createParkourRailSkills(),
    createHandStairSkill(),
    ...createExplorationSkillPack()
  ]
  return skills
}
