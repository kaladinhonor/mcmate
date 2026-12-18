// Shared state of one runMcpServer() call, passed to the src/mcp/* modules (Gorev 16).
// Getters/setters on the object built in mcp-server.ts read and write the live locals there.
import type { ProtectionGuard } from '../block-protection.js'
import type { EventPusher } from '../event-push.js'
import type { GameEventNotifier } from '../game-events.js'
import type { AgentMemory } from '../memory.js'
import type { MinecraftKnowledge } from '../minecraft-knowledge.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import type { PatchStatus } from '../patch-integrity.js'
import type { HubClient } from '../plugin-hub-client.js'
import type { EventQueue, PluginGuard, PluginModeConfig } from '../plugin-mode.js'
import type { PolicyBody } from '../policy.js'
import type { ReflexDecision } from '../reflexes.js'
import type { SafeQuitResult } from '../safe-quit.js'
import type { SelfDefenseTracker } from '../self-defense.js'
import type { ServerProfile } from '../server-profile.js'
import type { StatusDelta } from '../tool-output.js'
import type { WorldModel } from '../world-model.js'
import type { createConnection } from './connection.js'
import type { BackgroundJob } from './job-types.js'
import type { createBackgroundJobs } from './jobs.js'
import type { createSafeQuitAndStatus } from './lifecycle.js'
import type { createPluginEvents } from './plugin-wiring.js'
import type { createReflexHelpers, createReflexSupervisor } from './reflex-supervisor.js'
import type { createRuntimeHelpers } from './runtime-helpers.js'
import type { createSetbackGuard } from './setback-guard.js'
import type { createSkillExecutor } from './skill-exec.js'
import type { createSkillSetup } from './skill-setup.js'
import type { createToolRegistrar } from './tool-registrar.js'
import type { McpTextMirrorMode } from './util.js'
import type { createStatusViews } from './views.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

export interface McpContext {
  readonly fastMode: boolean
  readonly compactStatus: boolean
  readonly compactWithStore: ReturnType<typeof createStatusViews>['compactWithStore']
  readonly resultView: ReturnType<typeof createStatusViews>['resultView']
  readonly statusView: ReturnType<typeof createStatusViews>['statusView']
  readonly slimOutput: boolean
  readonly statusDelta: StatusDelta
  readonly mirrorMode: McpTextMirrorMode
  readonly metricsEnabled: boolean
  readonly serverProfile: ServerProfile
  readonly protectedCenters: { center: { x: number; y: number; z: number; }; radius: number; dimension?: string; }[]
  readonly memory: AgentMemory
  readonly protection: ProtectionGuard
  readonly selfDefense: SelfDefenseTracker
  onBotCreatedHook: ((bot: unknown) => void) | undefined
  readonly rawBody: MineflayerBody
  readonly eventPusher: EventPusher
  readonly plugin: PluginModeConfig
  readonly pluginQueue: EventQueue | undefined
  readonly pluginGuard: PluginGuard | undefined
  pluginHalt: (reason: string) => Promise<void>
  readonly pluginFriendMessage: ReturnType<typeof createPluginEvents>['pluginFriendMessage']
  readonly notifier: GameEventNotifier
  readonly body: PolicyBody
  runtimeVersion: string
  knowledge: MinecraftKnowledge
  readonly world: WorldModel
  lastEventAt: number
  lastEventIdsAt: Set<string>
  refreshInFlight: Promise<Awaited<ReturnType<PolicyBody['observe']>>> | undefined
  readonly compositeSkills: ReturnType<typeof createSkillSetup>['compositeSkills']
  readonly generatedSkills: ReturnType<typeof createSkillSetup>['generatedSkills']
  readonly registry: ReturnType<typeof createSkillSetup>['registry']
  readonly runner: ReturnType<typeof createSkillSetup>['runner']
  readonly activeMcpControllers: Set<AbortController>
  readonly reflexSupervisorEnabled: boolean
  readonly reflexSupervisorPollMs: number
  reflexSupervisorRunning: boolean
  reflexSupervisorTimer: NodeJS.Timeout | undefined
  stopping: boolean
  reconnectTimer: NodeJS.Timeout | undefined
  reconnecting: boolean
  connectPromise: Promise<void> | undefined
  patchStatus: PatchStatus | undefined
  connectionState: string
  nextReconnectAt: number | undefined
  lastConnectionIssue: { category: string; text: string; at: number; reconnect: boolean; } | undefined
  readonly enforceStateFile: ReturnType<typeof createConnection>['enforceStateFile']
  readonly loginsPerHour: ReturnType<typeof createConnection>['loginsPerHour']
  readonly reconnectPolicy: ReturnType<typeof createConnection>['reconnectPolicy']
  readonly stateFile: ReturnType<typeof createConnection>['stateFile']
  readonly stateStore: ReturnType<typeof createConnection>['stateStore']
  readonly stopReconnecting: ReturnType<typeof createConnection>['stopReconnecting']
  lastReflexActionAt: number
  lastNightShelterAt: number
  lastClientActivityAt: number
  reflexSupervisorState: { lastDecision?: ReflexDecision; lastActionAt?: number; lastResult?: { ok: boolean; code: string; message: string; }; backoffUntil?: number; respawnShelter?: { deathSequence: number; threat: string; code: string; fallback?: string; at: number; }; }
  respawnShelterHandledSequence: number | undefined
  readonly defendSkip: ReturnType<typeof createReflexHelpers>['defendSkip']
  readonly defendSkipIds: ReturnType<typeof createReflexHelpers>['defendSkipIds']
  readonly defendSuppressedBy: ReturnType<typeof createReflexHelpers>['defendSuppressedBy']
  readonly housekeeping: ReturnType<typeof createReflexHelpers>['housekeeping']
  readonly nightShelterIntervalMs: ReturnType<typeof createReflexHelpers>['nightShelterIntervalMs']
  readonly recordReflexOutcome: ReturnType<typeof createReflexHelpers>['recordReflexOutcome']
  readonly reflexBackoff: ReturnType<typeof createReflexHelpers>['reflexBackoff']
  readonly retreatLog: ReturnType<typeof createReflexHelpers>['retreatLog']
  readonly retreatSkip: ReturnType<typeof createReflexHelpers>['retreatSkip']
  readonly retreatSkipIds: ReturnType<typeof createReflexHelpers>['retreatSkipIds']
  readonly retreatSkipMs: ReturnType<typeof createReflexHelpers>['retreatSkipMs']
  readonly retreatStalemateCount: ReturnType<typeof createReflexHelpers>['retreatStalemateCount']
  readonly retreatStalemateWindowMs: ReturnType<typeof createReflexHelpers>['retreatStalemateWindowMs']
  readonly runDefend: ReturnType<typeof createReflexHelpers>['runDefend']
  readonly runningSkillIds: ReturnType<typeof createReflexHelpers>['runningSkillIds']
  readonly failureKey: ReturnType<typeof createRuntimeHelpers>['failureKey']
  readonly failureLedger: ReturnType<typeof createRuntimeHelpers>['failureLedger']
  readonly refresh: ReturnType<typeof createRuntimeHelpers>['refresh']
  readonly skillParamSchema: ReturnType<typeof createRuntimeHelpers>['skillParamSchema']
  readonly reflexSupervisorView: ReturnType<typeof createReflexSupervisor>['reflexSupervisorView']
  readonly server: McpServer
  readonly registerTool: ReturnType<typeof createToolRegistrar>['registerTool']
  backgroundJob: BackgroundJob | undefined
  readonly climbSkills: ReturnType<typeof createBackgroundJobs>['climbSkills']
  readonly fastBatchBudgetMs: ReturnType<typeof createBackgroundJobs>['fastBatchBudgetMs']
  readonly jobView: ReturnType<typeof createBackgroundJobs>['jobView']
  readonly maxBatchSteps: ReturnType<typeof createBackgroundJobs>['maxBatchSteps']
  readonly runSkillInputSchema: ReturnType<typeof createBackgroundJobs>['runSkillInputSchema']
  readonly settleLeftoverPrimitive: ReturnType<typeof createBackgroundJobs>['settleLeftoverPrimitive']
  readonly skillCallSchema: ReturnType<typeof createBackgroundJobs>['skillCallSchema']
  readonly skillDeadlineMs: ReturnType<typeof createBackgroundJobs>['skillDeadlineMs']
  readonly startBackgroundJob: ReturnType<typeof createBackgroundJobs>['startBackgroundJob']
  readonly stopBackgroundJob: ReturnType<typeof createBackgroundJobs>['stopBackgroundJob']
  detachSetbackGuard: () => void
  readonly setbackAttachTimer: ReturnType<typeof createSetbackGuard>['setbackAttachTimer']
  readonly setbackHoldWait: ReturnType<typeof createSetbackGuard>['setbackHoldWait']
  readonly executeSkill: ReturnType<typeof createSkillExecutor>['executeSkill']
  readonly recoveryGuidance: ReturnType<typeof createSkillExecutor>['recoveryGuidance']
  readonly runSkillView: ReturnType<typeof createSkillExecutor>['runSkillView']
  pluginHub: HubClient | undefined
  pluginSessionTimer: NodeJS.Timeout | undefined
  /** Görev 18: plugin mode state report to the hub (idle nudge) and the session summary at the end. */
  pluginStateTimer: NodeJS.Timeout | undefined
  pluginSessionEnd: (reason: string) => Promise<void>
  readonly notifierTimer: NodeJS.Timeout | undefined
  safeQuitResult: SafeQuitResult | undefined
  readonly safeQuit: ReturnType<typeof createSafeQuitAndStatus>['safeQuit']
  readonly statusServer: ReturnType<typeof createSafeQuitAndStatus>['statusServer']
  readonly statusBody: ReturnType<typeof createSafeQuitAndStatus>['statusBody'] | undefined
  readonly stopLoopMonitor: (() => void) | undefined
}
