export type CapabilityStatus = 'implemented' | 'partial' | 'adapter_required' | 'planned'

export interface CapabilityStatusEntry {
  id: string
  group: string
  status: CapabilityStatus
  notes: string
}

// Explicit source of truth for breadth. A successful build does not imply every
// Minecraft mechanic is implemented; each capability advances independently.
export const capabilityStatus: CapabilityStatusEntry[] = [
  { id: 'perception.blocks', group: 'perception', status: 'implemented', notes: 'Structured coordinates/properties/visibility with human-equivalent filtering.' },
  { id: 'perception.entities', group: 'perception', status: 'implemented', notes: 'Tracked entities with position, velocity, visibility and threat metadata.' },
  { id: 'perception.inventory_hud', group: 'perception', status: 'implemented', notes: 'Inventory/equipment, vitals, XP, dimension, vehicle and boss bars.' },
  { id: 'perception.events', group: 'perception', status: 'implemented', notes: 'Persistent core block/entity/health/chat/death event journal.' },
  { id: 'navigation.pathfinding', group: 'navigation', status: 'implemented', notes: 'Mineflayer Pathfinder-backed exact movement.' },
  { id: 'navigation.follow', group: 'navigation', status: 'implemented', notes: 'Player follow primitive, repeatable by runtime.' },
  { id: 'navigation.portals', group: 'navigation', status: 'implemented', notes: 'Known portal entry with dimension-change verification.' },
  { id: 'navigation.elytra', group: 'navigation', status: 'implemented', notes: 'EAFE-backed preflight/takeoff/cruise/terrain avoidance/landing adapter with status-chat suppression.' },
  { id: 'navigation.parkour', group: 'navigation', status: 'implemented', notes: 'Dedicated no-world-modification Pathfinder mode uses sprint/jump traversal while disabling digging, 1x1 towers and scaffolding.' },
  { id: 'resource.mine', group: 'resource', status: 'implemented', notes: 'Tool-assisted exact mining and visible-source collection.' },
  { id: 'resource.tree_farm', group: 'resource', status: 'implemented', notes: 'Connected-component log harvesting discovers newly exposed branches, avoids disconnected neighboring trees and replants species-appropriate sapling/propagule/fungus.' },
  { id: 'inventory.equip', group: 'inventory', status: 'implemented', notes: 'Inventory/equipment state and equip primitive.' },
  { id: 'inventory.storage', group: 'inventory', status: 'implemented', notes: 'Inspect/deposit/withdraw reachable containers.' },
  { id: 'inventory.stockpile_sort', group: 'inventory', status: 'implemented', notes: 'Persistent multi-container index plus restock-to-target and deposit-excess executors.' },
  { id: 'crafting.basic', group: 'crafting', status: 'implemented', notes: 'Recipe-based inventory/crafting-table crafting.' },
  { id: 'processing.smelting', group: 'crafting', status: 'implemented', notes: 'Furnace-like processing and output collection.' },
  { id: 'processing.brewing', group: 'crafting', status: 'implemented', notes: 'Local slot/transfer/progress adapter is live-validated on vanilla 26.1 with water bottles, blaze-powder fuel and Nether-wart brewing.' },
  { id: 'processing.enchanting', group: 'crafting', status: 'implemented', notes: 'Enchanting-table option execution.' },
  { id: 'processing.anvil', group: 'crafting', status: 'implemented', notes: 'Combine/repair/rename-with-combine support.' },
  { id: 'processing.generic_workstations', group: 'crafting', status: 'implemented', notes: 'Structured automatic-output workstations plus generic ServerboundContainerButtonClick support cover stonecutter/loom-style recipe selection without screenshots.' },
  { id: 'building.exact_place', group: 'building', status: 'implemented', notes: 'Exact coordinate placement using valid adjacent support.' },
  { id: 'building.blueprint', group: 'building', status: 'implemented', notes: 'Ordered blueprint/redstone placement with failure evidence.' },
  { id: 'building.scaffolding', group: 'building', status: 'implemented', notes: 'Pathfinder temporary towers/supports are tracked via blockPlaced and cleaned without deleting pre-existing blocks.' },
  { id: 'building.project_resume', group: 'building', status: 'implemented', notes: 'Persistent generic project checkpoints preserve objective, origin and arbitrary project state.' },
  { id: 'farming.crops', group: 'farming', status: 'implemented', notes: 'Generic harvest/replant skill.' },
  { id: 'farming.special_crops', group: 'farming', status: 'implemented', notes: 'Age-aware mature crop rules plus base-preserving cane/cactus/bamboo/kelp harvesting.' },
  { id: 'animals.feed_breed', group: 'animals', status: 'implemented', notes: 'Generic item/entity interaction and pair breeding.' },
  { id: 'animals.taming', group: 'animals', status: 'implemented', notes: 'Repeated food/mount attempts with Mineflayer entityTamed event confirmation.' },
  { id: 'animals.utility', group: 'animals', status: 'implemented', notes: 'Structured item/entity utility interaction with optional inventory-delta verification for shearing/milking-like workflows.' },
  { id: 'combat.melee_pve', group: 'combat', status: 'implemented', notes: 'Project-local physicsTick melee controller uses non-destructive GoalFollow pathing and Mineflayer-native attacks; live-validated against a moving vanilla entity.' },
  { id: 'combat.pvp', group: 'combat', status: 'implemented', notes: 'Mechanically available, policy-disabled by default.' },
  { id: 'combat.ranged', group: 'combat', status: 'implemented', notes: 'Hawkeye projectile ballistics/auto-aim for bow, crossbow and trident.' },
  { id: 'combat.dragon', group: 'combat', status: 'implemented', notes: 'Crystal-first Dragon state machine with ranged/melee phases, boss-bar verification, scaffold approach fallback and low-health preemption.' },
  { id: 'combat.wither', group: 'combat', status: 'implemented', notes: 'Boss-bar-aware ranged-to-melee phase transition with recovery and disappearance verification.' },
  { id: 'combat.warden', group: 'combat', status: 'implemented', notes: 'Stealth-first Warden avoidance state machine using sneak and distance-maximizing safe-surface routing.' },
  { id: 'survival.food_sleep', group: 'survival', status: 'implemented', notes: 'Food auto-selection and bed interaction.' },
  { id: 'survival.reflexes', group: 'survival', status: 'implemented', notes: 'Fast detection/preemption plus visible-surface retreat/hazard/surface escape with pathfinding fallback.' },
  { id: 'survival.death_recovery', group: 'survival', status: 'implemented', notes: 'Death snapshot, same-dimension sweep and persisted-POI portal routing across Overworld/Nether/End.' },
  { id: 'villager.trade', group: 'villager', status: 'implemented', notes: 'Structured offer inspection and trade execution.' },
  { id: 'villager.profession_cure', group: 'villager', status: 'implemented', notes: 'Workstation trade reroll with lock detection, villager breeding verification and weakness+golden-apple zombie-villager curing workflow.' },
  { id: 'redstone.known_blueprints', group: 'redstone', status: 'implemented', notes: 'Exact component placement/activation supports known circuit blueprints.' },
  { id: 'redstone.synthesis', group: 'redstone', status: 'partial', notes: 'Boolean expressions compile to NAND-only netlists with exhaustive truth-table verification. Multi-gate 3D physical routing, electrical-clearance checks, ground-level I/O, agent-built placement with temporary work-tower cleanup, and physical verification are live-validated on vanilla 26.1. Passive routes are intentionally limited to 14 dust steps until repeater insertion exists.' },
  { id: 'vehicles.mount_control', group: 'vehicles', status: 'implemented', notes: 'Mount/dismount and low-level vehicle controls.' },
  { id: 'vehicles.boat_route', group: 'vehicles', status: 'implemented', notes: 'Mounted controllable vehicle waypoint driver with yaw steering and per-leg timeout verification.' },
  { id: 'vehicles.rail_route', group: 'vehicles', status: 'implemented', notes: 'Visible rail blocks are graphed with slope adjacency, BFS-routed and driven as verified minecart waypoint segments.' },
  { id: 'social.chat', group: 'social', status: 'implemented', notes: 'Public/private chat with command policy gate.' },
  { id: 'social.coordination', group: 'social', status: 'implemented', notes: 'Shared SQLite task queue provides atomic claim, expiring leases, heartbeat renewal and completion so multiple agents can divide work without duplicate ownership.' },
  { id: 'memory.spatial', group: 'memory', status: 'implemented', notes: 'Persistent POIs and coordinates.' },
  { id: 'memory.episodic', group: 'memory', status: 'implemented', notes: 'Persistent event journal.' },
  { id: 'memory.procedural', group: 'memory', status: 'implemented', notes: 'Skill statistics and validated composite-skill lifecycle.' },
  { id: 'memory.semantic', group: 'memory', status: 'implemented', notes: 'SQLite FTS5 persistent documents support server rules/wiki/mod/operator knowledge ingestion and objective-time retrieval into planner context.' },
  { id: 'learning.composite', group: 'learning', status: 'implemented', notes: 'Candidate -> validate -> promote lifecycle.' },
  { id: 'learning.generated_code', group: 'learning', status: 'implemented', notes: 'Linux only: generated planning functions run in unshared user/network/pid namespaces (fresh /proc) with memory/time/output caps; file access rests on the Node permission model (not a security boundary). Only schema-valid calls to existing non-generated skills can execute after fixture validation.' },
  { id: 'modded.dynamic_registry', group: 'modded', status: 'implemented', notes: 'Runtime registry snapshot exposes modded block/item/entity names; custom payloads are journaled for protocol discovery and an explicit opt-in policy permits known custom-protocol writes.' },
  { id: 'modded.native_gui', group: 'modded', status: 'partial', notes: 'Generic structured window/slot observation and clicks exist; custom buttons/packets may still require future Fabric adapter.' },
  { id: 'ops.mcp', group: 'operations', status: 'implemented', notes: 'Structured state/query/skill surface over stdio MCP.' },
  { id: 'interaction.precise_use', group: 'interaction', status: 'implemented', notes: 'Exact block/entity use with held items covers fluid buckets, bottles, hive harvest, tools, utility blocks and targeted interactions.' },
  { id: 'interaction.archaeology', group: 'interaction', status: 'implemented', notes: 'Controlled held-use brushing against exact suspicious blocks without visual input.' },
  { id: 'interaction.text_books', group: 'interaction', status: 'implemented', notes: 'Mineflayer-native sign updates and book page writing.' },
  { id: 'interaction.entity_decor', group: 'interaction', status: 'implemented', notes: 'Entity-backed placement supports item frames/armor-stand-like objects at exact faces.' },
  { id: 'perception.scoreboards', group: 'perception', status: 'implemented', notes: 'Server scoreboard titles/items/scores are included in structured observation state.' },
  { id: 'perception.tablist', group: 'perception', status: 'implemented', notes: 'TAB-visible online player UUID/name/gamemode/ping plus tab header/footer are exposed as structured state.' },
  { id: 'ops.replay', group: 'operations', status: 'implemented', notes: 'RecordingBody captures exact Body call/result traces and ReplayBody enforces deterministic method/argument replay; JSONL save/load included.' }
]

export function capabilitySummary(): Record<CapabilityStatus, number> {
  const result: Record<CapabilityStatus, number> = { implemented: 0, partial: 0, adapter_required: 0, planned: 0 }
  for (const capability of capabilityStatus) result[capability.status]++
  return result
}

