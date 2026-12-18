// Gameplay skill pack: the skills live in src/skill-packs/*.ts by area (Gorev 16); the order below is the
// registration order of the pack.
import type { SkillDefinition } from './skills.js'
import { createHouseSkillPack } from './house-skill.js'
import { createStorageSkills } from './skill-packs/storage.js'
import { createSurvivalSkills } from './skill-packs/survival.js'
import { createShelterSkills } from './skill-packs/shelter.js'
import { createHomeBaseSkills } from './skill-packs/home-base.js'
import { createResourceSkills } from './skill-packs/resources.js'
import { createWorkstationFarmingSkills } from './skill-packs/workstations-farming.js'
import { createMovementCombatSkills } from './skill-packs/movement-combat.js'
import { createConstructionSkills } from './skill-packs/construction.js'

export { extinguishFire, fireWaterTargets, type FireOutResult } from './skill-packs/fire.js'

export function createGameplaySkillPack(): SkillDefinition[] {
  return [
    ...createStorageSkills(),
    ...createSurvivalSkills(),
    ...createShelterSkills(),
    ...createHomeBaseSkills(),
    ...createResourceSkills(),
    ...createWorkstationFarmingSkills(),
    ...createMovementCombatSkills(),
    ...createConstructionSkills(),
    ...createHouseSkillPack()
  ]
}

