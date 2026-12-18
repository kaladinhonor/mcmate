// navigation.parkour_to and vehicles.follow_visible_rail_network. Moved from navigation-skills.ts (Gorev 16).
import { z } from 'zod'
import { failed, ok } from '../skill-result.js'
import { k, railNames, railRoute } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createParkourRailSkills(): SkillDefinition[] {
  return [
    {
      id: 'navigation.parkour_to',
      version: 1,
      category: 'navigation',
      description: 'Use sprint/jump traversal for horizontal gaps, short step-ups and parkour-like terrain without digging or placing blocks. This is not a vertical shaft/pit escape and cannot climb upward; use navigation.escape_to_surface (no pickaxe: navigation.hand_stair_up) for that.',
      params: z.object({ x: z.number(), y: z.number(), z: z.number(), tolerance: z.number().min(0.5).max(4).default(1.25) }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'goto_parkour', position: { x: p.x, y: p.y, z: p.z }, tolerance: p.tolerance })
    },
    {
      id: 'vehicles.follow_visible_rail_network',
      version: 1,
      category: 'vehicles',
      description: 'Build a graph from currently visible rail blocks, choose a rail path toward the target and drive a mounted minecart through simplified route waypoints; replanning can extend long routes.',
      params: z.object({ x: z.number(), y: z.number(), z: z.number(), radius: z.number().min(16).max(128).default(96), waypointStride: z.number().int().min(1).max(16).default(6), timeoutPerLegMs: z.number().int().min(1000).max(60000).default(15000) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const state = await body.observe()
        if (!state.vehicle || !/minecart/i.test(state.vehicle.name)) return failed(startedAt, 'NOT_IN_MINECART', 'Rail route requires an already mounted minecart', true)
        const rails = await body.queryBlocks({ names: railNames, radius: p.radius, visibleOnly: true, limit: 2048 })
        const route = railRoute(rails, state.vehicle?.position ?? state.position, { x: p.x, y: p.y, z: p.z })
        if (!route || route.length < 2) return failed(startedAt, 'NO_VISIBLE_RAIL_ROUTE', 'No connected visible rail path to target', true, { railCount: rails.length })
        const waypoints = route.filter((_point, index) => index % p.waypointStride === 0)
        if (k(waypoints.at(-1) ?? route[0]!) !== k(route.at(-1)!)) waypoints.push(route.at(-1)!)
        let completed = 0
        for (const waypoint of waypoints.slice(1)) {
          const result = await body.executePrimitive({ type: 'drive_vehicle_to', position: waypoint, tolerance: 2.5, timeoutMs: p.timeoutPerLegMs })
          if (!result.ok) return failed(startedAt, 'RAIL_ROUTE_PARTIAL', result.message, true, { completed, waypoints: waypoints.length })
          completed++
        }
        return ok(startedAt, `Traversed ${completed} rail route segment(s)`, { railBlocks: route.length, completed })
      }
    }
  ]
}
