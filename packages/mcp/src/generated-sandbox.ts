import { execFile, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { SkillResult } from './contracts.js'
import type { SkillContext, SkillDefinition, SkillRegistry } from './skills.js'
import type { AgentMemory } from './memory.js'
import { compositeLockPolicyFromEnv, lockedCompositeStep, type CompositeLockPolicy } from './composite-skills.js'


export const GeneratedPlanStepSchema = z.object({
  skillId: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()).default({}),
  stopAfter: z.boolean().optional()
})
export const GeneratedPlanSchema = z.array(GeneratedPlanStepSchema).max(64)
export type GeneratedPlanStep = z.infer<typeof GeneratedPlanStepSchema>

export interface GeneratedSandboxOptions {
  timeoutMs?: number
  maxSourceBytes?: number
  maxOutputBytes?: number
  memoryMb?: number
}

const UNSHARE = '/usr/bin/unshare'

/**
 * Gorev 31 F2-10: the one set of unshare options, used by both the probe and the real run (a probe with other
 * options could say "supported" and the run then fail). New user, network, pid and mount namespaces
 * (`unshare -Urnp --fork --mount-proc`): no network, no host pid can be signalled (process.kill and
 * process._debugProcess get ESRCH), a fresh /proc that lists only the sandbox. `--kill-child=SIGKILL`: with
 * --fork the timeout kills unshare, and the kernel then kills the sandboxed Node too.
 * Files are still guarded only by Node's permission model, which is not a security boundary.
 */
export const SANDBOX_UNSHARE_ARGS: readonly string[] = Object.freeze(['--user', '--map-root-user', '--net', '--pid', '--fork', '--kill-child=SIGKILL', '--mount-proc', '--'])

/**
 * Generated planning code only runs inside Linux user/network/pid/mount namespaces
 * (SANDBOX_UNSHARE_ARGS). Windows/macOS have no equivalent here, so the feature is
 * switched off there with a clear error instead of crashing on spawn.
 */
export function generatedSkillsSupport(
  platform: NodeJS.Platform = process.platform,
  unshareExists: () => boolean = () => existsSync(UNSHARE),
  namespacesWork: () => string | null = probeUserNamespaces
): { supported: boolean; reason?: string } {
  if (platform !== 'linux') return { supported: false, reason: `GENERATED_SKILLS_UNSUPPORTED: generated skills need a Linux namespace sandbox (${UNSHARE}); not available on ${platform}. Use composite skills instead.` }
  if (!unshareExists()) return { supported: false, reason: `GENERATED_SKILLS_UNSUPPORTED: ${UNSHARE} is missing; install util-linux or use composite skills.` }
  const problem = namespacesWork()
  if (problem) return { supported: false, reason: `GENERATED_SKILLS_UNSUPPORTED: ${UNSHARE} ${SANDBOX_UNSHARE_ARGS.slice(0, -1).join(' ')} is not permitted here (${problem}); unprivileged user namespaces are disabled (e.g. Ubuntu 24.04 AppArmor: kernel.apparmor_restrict_unprivileged_userns=1, or a container without CAP_SYS_ADMIN), /proc cannot be mounted, or util-linux is older than 2.32. Use composite skills instead.` }
  return { supported: true }
}

/**
 * Gorev 31 F2-12: one line for the existing capability output (capability_status, catalog search) saying
 * whether generated skills run on this machine and, if not, why. Until now the reason went only to stderr.
 */
export function annotateGeneratedSkillsCapability<T extends { id: string }>(entries: T[], support: { supported: boolean; reason?: string }): void {
  const entry = entries.find((item) => item.id === 'learning.generated_code')
  if (entry) Object.assign(entry, { availability: support.supported ? 'enabled on this machine' : `disabled on this machine: ${(support.reason ?? 'GENERATED_SKILLS_UNSUPPORTED').replace(/\s+/g, ' ')}` })
}

let probeCache: string | null | undefined

/** The probe's view of spawnSync (a fake in tests). */
export type ProbeSpawn = (file: string, args: string[], options: { timeout: number; killSignal: NodeJS.Signals; encoding: 'utf8'; env: NodeJS.ProcessEnv }) => { error?: Error; status: number | null; stderr: string }

/**
 * `/usr/bin/unshare` existing is not enough: Ubuntu 24.04 (GitHub Actions ubuntu-latest included) ships it but
 * restricts unprivileged user namespaces through AppArmor, so unshare fails with EPERM. Run the real sandbox
 * command once and report the failure instead of failing later inside the sandbox.
 * Returns null when it works, else a short reason.
 */
export function probeUserNamespacesWith(spawn: ProbeSpawn): string | null {
  try {
    const r = spawn(UNSHARE, [...SANDBOX_UNSHARE_ARGS, process.execPath, '-e', '0'], { timeout: 5000, killSignal: 'SIGKILL', encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } })
    if (r.error) return r.error.message
    if (r.status !== 0) return ((r.stderr || `exit ${r.status}`).trim().split('\n')[0] ?? '').slice(0, 200)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** probeUserNamespacesWith(spawnSync), cached for the process. */
export function probeUserNamespaces(): string | null {
  if (probeCache === undefined) probeCache = probeUserNamespacesWith((file, args, options) => spawnSync(file, args, options))
  return probeCache
}

/** Runs the sandbox command; `input` is written to the child's stdin (Gorev 20 A46(2)). */
export type SandboxExec = (file: string, args: string[], options: { timeout: number; killSignal: NodeJS.Signals; maxBuffer: number; env: NodeJS.ProcessEnv; cwd: string; input: string }) => Promise<{ stdout: string; stderr: string }>

const defaultExec: SandboxExec = (file, args, options) => new Promise((resolve, reject) => {
  const { input, ...rest } = options
  const child = execFile(file, args, { ...rest, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }))
    else resolve({ stdout: String(stdout), stderr: String(stderr) })
  })
  child.stdin?.on('error', () => undefined)
  child.stdin?.end(input, 'utf8')
})

/**
 * Gorev 20 A46(2): the runner reads its input as JSON from stdin. A single base64 argv entry hit the
 * Linux per-argument limit (128 KiB, E2BIG) with a full observation and was visible in the process list.
 */
export function generatedRunnerSource(source: string): string {
  return `
'use strict';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
const generated = (${source});
if (typeof generated !== 'function') throw new Error('Generated source must evaluate to a function');
const result = await generated(Object.freeze(input));
process.stdout.write(JSON.stringify(result));
`
}

export class GeneratedSkillSandbox {
  constructor(private readonly options: GeneratedSandboxOptions = {}, private readonly support = generatedSkillsSupport, private readonly exec: SandboxExec = defaultExec) {}

  async run(source: string, input: unknown): Promise<GeneratedPlanStep[]> {
    const support = this.support()
    if (!support.supported) throw new Error(support.reason)
    const maxSourceBytes = this.options.maxSourceBytes ?? 64 * 1024
    if (Buffer.byteLength(source, 'utf8') > maxSourceBytes) throw new Error(`Generated source exceeds ${maxSourceBytes} bytes`)
    // The real path: with --permission Node resolves the entry file and may not read a symlinked parent (macOS /var).
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'mc-agent-skill-')))
    const file = join(dir, 'runner.mjs')
    const wrapped = generatedRunnerSource(source)
    try {
      await writeFile(file, wrapped, { encoding: 'utf8', mode: 0o400 })
      const timeout = this.options.timeoutMs ?? 1500
      const maxBuffer = this.options.maxOutputBytes ?? 1024 * 1024
      const memoryMb = this.options.memoryMb ?? 64
      const { stdout, stderr } = await this.exec(UNSHARE, [
        ...SANDBOX_UNSHARE_ARGS, process.execPath,
        `--max-old-space-size=${memoryMb}`,
        '--permission', `--allow-fs-read=${file}`,
        file
      ], {
        timeout,
        // F2-10: SIGTERM could be swallowed by a handler in the generated code; SIGKILL to unshare plus --kill-child cannot.
        killSignal: 'SIGKILL',
        maxBuffer,
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
        cwd: dir,
        input: JSON.stringify(input ?? null)
      })
      if (stderr?.trim()) throw new Error(`Generated skill stderr: ${stderr.trim().slice(0, 1000)}`)
      let parsed: unknown
      try { parsed = JSON.parse(stdout) } catch { throw new Error('Generated skill did not return valid JSON') }
      return GeneratedPlanSchema.parse(parsed)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

export interface GeneratedSkillCandidate {
  id: string
  description: string
  source: string
  validated: boolean
  validationRuns: number
}

export class GeneratedSkillManager {
  private readonly candidates = new Map<string, GeneratedSkillCandidate>()

  constructor(
    private readonly registry: SkillRegistry,
    private readonly sandbox = new GeneratedSkillSandbox(),
    private readonly memory?: AgentMemory,
    private readonly lockPolicy: CompositeLockPolicy = compositeLockPolicyFromEnv()
  ) {}

  propose(input: { id: string; description: string; source: string }): GeneratedSkillCandidate {
    if (!input.id.startsWith('generated.')) throw new Error('Generated skill id must start with generated.')
    if (this.candidates.has(input.id)) throw new Error(`Generated candidate already exists: ${input.id}`)
    const candidate: GeneratedSkillCandidate = { ...input, validated: false, validationRuns: 0 }
    this.candidates.set(input.id, candidate)
    return { ...candidate }
  }

  async validate(id: string, fixtures: unknown[]): Promise<GeneratedSkillCandidate> {
    const candidate = this.require(id)
    if (fixtures.length === 0) throw new Error('At least one validation fixture is required')
    for (const fixture of fixtures) {
      const plan = await this.sandbox.run(candidate.source, fixture)
      this.validatePlan(candidate.id, plan)
      candidate.validationRuns++
    }
    candidate.validated = true
    return { ...candidate }
  }

  promote(id: string): void {
    const candidate = this.require(id)
    if (!candidate.validated) throw new Error(`Generated skill ${id} has not passed sandbox validation`)
    if (this.registry.has(candidate.id)) throw new Error(`Skill already registered: ${candidate.id}`)
    this.registry.register(this.asSkillDefinition(candidate))
    try {
      this.memory?.upsertLearnedSkill({
        id: candidate.id,
        kind: 'generated',
        version: 1,
        description: candidate.description,
        definition: { source: candidate.source, validationRuns: candidate.validationRuns }
      })
    } catch (error) {
      this.registry.unregister(candidate.id)
      throw error
    }
  }

  list(): GeneratedSkillCandidate[] {
    return [...this.candidates.values()].map((candidate) => ({ ...candidate }))
  }

  restorePersisted(): { restored: string[]; failed: Array<{ id: string; error: string }> } {
    const restored: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    if (!this.memory) return { restored, failed }
    for (const record of this.memory.listLearnedSkills('generated')) {
      try {
        if (!record.id.startsWith('generated.')) throw new Error('Persisted generated skill id must start with generated.')
        const source = record.definition.source
        if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > 64 * 1024) throw new Error('Persisted generated skill source is missing or too large')
        const candidate: GeneratedSkillCandidate = {
          id: record.id,
          description: record.description,
          source,
          validated: true,
          validationRuns: Math.max(1, Number(record.definition.validationRuns ?? 1))
        }
        this.candidates.set(candidate.id, candidate)
        if (this.registry.has(candidate.id)) continue
        this.registry.register(this.asSkillDefinition(candidate))
        restored.push(candidate.id)
      } catch (error) {
        failed.push({ id: record.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { restored, failed }
  }

  private asSkillDefinition(candidate: GeneratedSkillCandidate): SkillDefinition {
    return {
      id: candidate.id,
      version: 1,
      category: 'generated',
      description: candidate.description,
      params: z.record(z.string(), z.unknown()).default({}),
      execute: async (ctx, params) => {
        const startedAt = Date.now()
        const observation = await ctx.body.observe()
        let plan: GeneratedPlanStep[]
        try {
          plan = await this.sandbox.run(candidate.source, { params, observation, world: ctx.world.summary() })
          this.validatePlan(candidate.id, plan)
        } catch (error) {
          return fail(startedAt, 'GENERATED_PLAN_REJECTED', error instanceof Error ? error.message : String(error), false)
        }
        const history: Array<{ skillId: string; result: SkillResult }> = []
        for (const step of plan) {
          const result = await this.executeChild(ctx, candidate.id, step)
          history.push({ skillId: step.skillId, result })
          if (!result.ok || step.stopAfter) return result.ok
            ? success(startedAt, `Generated skill stopped after ${step.skillId}`, { history })
            : { ...result, evidence: { ...result.evidence, generatedHistory: history } }
        }
        return success(startedAt, `Generated skill executed ${history.length} validated child step(s)`, { history })
      }
    }
  }

  private validatePlan(selfId: string, plan: GeneratedPlanStep[]): void {
    for (const step of plan) {
      if (step.skillId === selfId) throw new Error('Generated skill cannot recursively call itself')
      const child = this.registry.get(step.skillId)
      if (child.category === 'generated') throw new Error('Generated-to-generated calls are disabled')
      child.params.parse(step.params)
    }
    // Release fix 26 (second review): the plan a generated skill returns hides its steps behind the `generated.*` id,
    // like a composite skill does. Under the supervisor the GUI lock and the friend-request lock are decided on the
    // run_skill call that names the skill, so a plan step that is a locked skill would run with no lock at all. The
    // same policy as for composite skills applies (plugin mode keeps its skill-level lock; rollback:
    // MCMATE_COMPOSITE_LOCKED_STEPS=1).
    const locked = lockedCompositeStep({ steps: plan }, this.lockPolicy)
    if (locked) throw new Error(`Generated skill ${selfId} returned the locked step ${locked}: a generated skill cannot wrap a GUI or give/force-discard skill; call ${locked} directly with run_skill`)
  }

  private async executeChild(ctx: SkillContext, selfId: string, step: GeneratedPlanStep): Promise<SkillResult> {
    if (step.skillId === selfId) return fail(Date.now(), 'GENERATED_RECURSION', 'Generated skill attempted recursion', false)
    const child = this.registry.get(step.skillId)
    const input = child.params.parse(step.params)
    const before = await ctx.body.observe()
    const precondition = child.precondition?.(before, input)
    if (precondition) return fail(Date.now(), 'PRECONDITION_FAILED', precondition, true)
    const result = await child.execute(ctx, input)
    if (result.ok && child.verify) {
      const after = await ctx.body.observe()
      if (!await child.verify(before, after, input, result)) return { ...result, ok: false, code: 'VERIFICATION_FAILED', message: `Generated child ${child.id} failed post-state verification`, retryable: true }
    }
    return result
  }

  private require(id: string): GeneratedSkillCandidate {
    const candidate = this.candidates.get(id)
    if (!candidate) throw new Error(`Unknown generated candidate: ${id}`)
    return candidate
  }
}

const success = (startedAt: number, message: string, evidence: Record<string, unknown> = {}): SkillResult => ({ ok: true, code: 'OK', message, startedAt, endedAt: Date.now(), evidence, retryable: false })
const fail = (startedAt: number, code: string, message: string, retryable: boolean): SkillResult => ({ ok: false, code, message, startedAt, endedAt: Date.now(), evidence: {}, retryable })

