import { z } from 'zod'
import type { SkillDefinition } from './skills.js'

export function createInteractionSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'interaction.use_item_on_block', version: 1, category: 'interaction',
      description: 'Precisely right-click a loaded block while optionally holding an item; covers buckets, bottles, shears on hives, bone meal, hoes, flint-and-steel and utility-block interactions.',
      params: z.object({ item: z.string().optional(), x: z.number(), y: z.number(), z: z.number(), faceX: z.number().int().min(-1).max(1).optional(), faceY: z.number().int().min(-1).max(1).optional(), faceZ: z.number().int().min(-1).max(1).optional() }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'use_item_on_block', item: p.item, position: { x: p.x, y: p.y, z: p.z }, face: p.faceX == null ? undefined : { x: p.faceX, y: p.faceY ?? 0, z: p.faceZ ?? 0 } })
    },
    {
      id: 'interaction.brush_block', version: 1, category: 'interaction',
      description: 'Hold-use a brush against an exact suspicious block for a controlled duration; repeat/replan until block state or loot changes.',
      params: z.object({ x: z.number(), y: z.number(), z: z.number(), durationMs: z.number().int().min(250).max(10_000).default(1200) }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'hold_use_at_block', item: 'brush', position: { x: p.x, y: p.y, z: p.z }, durationMs: p.durationMs })
    },
    {
      id: 'interaction.place_entity', version: 1, category: 'interaction',
      description: 'Place an entity-backed decoration/utility item such as an item frame or armor stand against an exact block face.',
      params: z.object({ item: z.string(), x: z.number(), y: z.number(), z: z.number(), faceX: z.number().int().min(-1).max(1), faceY: z.number().int().min(-1).max(1), faceZ: z.number().int().min(-1).max(1) }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'place_entity', item: p.item, reference: { x: p.x, y: p.y, z: p.z }, face: { x: p.faceX, y: p.faceY, z: p.faceZ } })
    },
    {
      id: 'interaction.write_sign', version: 1, category: 'interaction',
      description: 'Write structured text to an exact sign block, front or back side.',
      params: z.object({ x: z.number(), y: z.number(), z: z.number(), text: z.string().max(4096), back: z.boolean().default(false) }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'update_sign', position: { x: p.x, y: p.y, z: p.z }, text: p.text, back: p.back })
    },
    {
      id: 'interaction.write_book', version: 1, category: 'interaction',
      description: 'Write pages into a writable_book or compatible book item in inventory.',
      params: z.object({ item: z.string().default('writable_book'), pages: z.array(z.string().max(8192)).min(1).max(100) }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'write_book', item: p.item, pages: p.pages })
    }
  ]
}
