// mcmate DeepSeek Harness plugin (Görev 24, plan step 10): a class 1 harness plugin - the plugin itself wakes the
// session on mcmate events. Generated package: dist/plugin/dsh/ (tools/plugin-build.mjs fills SERVICE, KEY_FILE and
// COMMANDS, copies plugin/shared/waker-core.js next to index.js and writes cordis.patch.yml with the MCP server row).
//
// DeepSeek Harness (DSH) is a Cordis application: "everything is a plugin". This module is an ordinary Cordis plugin
// (function form: `name`, `inject`, `apply(ctx, config)`), loaded by the bundle patch (cordis.patch.yml) that
// `dsh plugin --profile <name> add <this folder>` appends to the profile (package.json `dsh.bundle.patch`).
// No runtime dependency: DSH services are reached through `ctx`, and the user message is built locally (below).
//
// Read from the installed packages, @deepseek-ai/* 0.3.0-rc.4 (npm `next` tag, 2026-12-17; MIT; each package ships
// src/ next to lib/). The API is a developer preview ("THERE WILL BE COMPATIBILITY-BREAKING CHANGES"); re-check these
// when DSH changes:
//   dsh-agent/src/runtime-types.ts:201-271 (augments `Agent`, dsh-agent/src/types.ts; lib/types/runtime-types.d.ts
//   174-237); implemented in dsh-agent-loop/src/agent.ts:177-198 as send(message, 'next-turn', wake) for followup,
//   send(message, 'next-step', wake) for steer, send(message, 'next-step', no wake) for inject:
//     readonly status: 'idle' | 'running'                     (mirrored by the `agent/status` event)
//     followup(message: UserMessage): void                    "Queue an ordinary follow-up turn and wake the driver."
//     steer(message: UserMessage): void                       "Submit steering for the nearest step. An idle driver
//                                                              starts a turn; a running driver consumes it at its
//                                                              next step boundary."
//     inject(message: UserMessage): void                      "Queue model-facing context for the next pre-step
//                                                              without waking the driver."
//     cancel(cause: AgentCancelCause, options?: { keepInbox?: boolean }): void
//                                                             "Clear queued and steering work - unless keepInbox -
//                                                              and abort the active turn"; a no-op when idle. Waking
//                                                              input sent after it runs once the turn has stopped.
//   dsh-session/src/types.ts:189 AgentCancelCause = { kind: 'user' } | { kind: 'parent' } | { kind: 'hook'; reason } |
//     { kind: 'disposed' }
//   dsh-agent/src/index.ts:648,656 AgentRegistry (`ctx.agents`): get(id: SessionId): Agent | undefined (live agents
//     only), list(): Agent[]; runtime-types.ts:300,310 events 'agent/disposed'({ agent }), 'agent/status'({ agent, status }).
//   dsh-llm/src/message.ts:246,271 createUserMessage({ content, source }) -> deep-frozen { ...input, role: 'user',
//     id: randomUUID() }; MessageSourceMap.user = { kind: 'user' }. userMessage() below builds the same shape.
//   dsh-session/src/index.ts:75 'session/event'(session, event) after every committed append; dsh-session/src/types.ts
//     :310,361 'tool/call' data { name, ... } (MCP tools are named `mcp__<serverName>__<tool>`, dsh-mcp-client README),
//     'user/message' data = UserMessage; dsh-skill/src/index.ts SkillInvocationSource { kind: 'skill-invocation',
//     name } marks a user's `/<skill>` invocation (dsh-tool-skill/src/index.ts).
//   dsh-skill/src/index.ts:460 SkillRegistry (`ctx.skills`): register({ name, description, content, source, path?,
//     resourceBase?, invocation? }) -> disposer (a Cordis effect).
//   dsh-api-session-controller/src/index.ts:203-259 SessionController (`ctx.sessionController`, Web profile only):
//     list({}, signal) -> { items: [{ sessionId, updatedAt, parentSessionId?, projections?.values.title }] },
//     create({ cwd }) -> { sessionId }, rename({ sessionId, title }), resolveAgent(sessionId) -> { agent } | { error }
//     (resumes a stored session). dsh-session-title (`ctx.sessionTitle`): get(session)?.title.
//
// Behaviour (the event -> turn rules are the shared core, plugin/shared/waker-core.js):
//   - idle session: `followup` (a turn), queued events while a turn runs go out as one followup when it ends,
//   - priority "now" while a turn runs: `steer` (the running turn sees it at its next step boundary, no abort),
//   - priority "later": `inject` (model context without a turn; it rides the next followup or step),
//   - a verified friend's "stop": `cancel({ kind: 'user' })` aborts the running turn, then a short followup tells the
//     model; the MCP server stops the bot's actions itself (minecraft-agent-mcp/src/mcp/plugin-wiring.ts, it polls the
//     same hub) and refuses action tools until a friend says continue.
// Which session (config `session`): "auto" (default) = the session that last called an mcmate MCP tool or ran
// /mcmate-start; else the newest session titled "mcmate"; else (Web profile) a new session titled "mcmate".
// "dedicated" = always the "mcmate" session. Any other string = that session ID. Unrelated sessions are never prompted.
// Busy/idle comes from `agent/status`. Research: DSH's own web_search / web_fetch tools (Görev 19).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// Görev 24 (plan step 1): the event -> turn rules live in the shared core; the build copies it next to index.js.
import {
  KEY_HEADER, SESSION_TITLE, roleOf, isStop, classify, decide, formatEvent, needsResearch, researchHint,
  promptText as corePromptText, createWaker as coreCreateWaker, pollHub, serviceSpawn, hubUrl, hubClaimer,
} from '../shared/waker-core.js'

export { KEY_HEADER, SESSION_TITLE, roleOf, isStop, classify, decide, formatEvent, needsResearch, pollHub, serviceSpawn }

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVICE = __MCMATE_SERVICE__
const KEY_FILE = __MCMATE_KEY_FILE__
const COMMANDS = __MCMATE_COMMANDS__
export const SKILLS = ['mcmate-companion', 'mcmate-play']
/** serverName of the MCP row in cordis.patch.yml; DSH names its tools mcp__mcmate__<tool>. */
export const MCP_SERVER = 'mcmate'

// Görev 19: research uses DSH's own web tools (dsh-tool-web: web_fetch; web_search needs a search provider).
export const RESEARCH_HINT = researchHint('web_search / web_fetch')
export const promptText = (events, opts = {}) => corePromptText(events, { research: RESEARCH_HINT, ...opts })

/** The shared waker (plugin/shared/waker-core.js) with DSH's research hint. */
export const createWaker = (opts) => coreCreateWaker({ research: RESEARCH_HINT, ...opts })

/** First line of the core's stop prompt: api.prompt() cancels the running turn before it (see dshApi). */
const STOP_HEAD = corePromptText([], { reason: 'stop' }).split('\n')[0]
export const isStopPrompt = (text) => String(text).startsWith(STOP_HEAD)

const deepFreeze = (v) => { if (v && typeof v === 'object') { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v) } return v }
/** Same value as dsh-llm createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }). */
export function userMessage(text) {
  return deepFreeze({ content: [{ type: 'text', text: String(text) }], source: { kind: 'user' }, role: 'user', id: randomUUID() })
}

export const isMcmateTool = (name) => String(name ?? '').startsWith(`mcp__${MCP_SERVER}__`)

function readSkill(name) {
  const file = path.join(HERE, 'skills', name, 'SKILL.md')
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? name
  return { file, dir: path.dirname(file), description, content: text.replace(/^---[\s\S]*?---\s*/, '') }
}

/** Skill registrations: the two mcmate skills (model + user) and /mcmate-start|stop|status (user only). */
export function skillRegistrations() {
  const out = SKILLS.map((name) => {
    const s = readSkill(name)
    return { name, description: s.description, content: s.content, path: s.file, source: 'runtime', resourceBase: { kind: 'directory', path: s.dir } }
  })
  for (const c of COMMANDS) {
    out.push({ name: `mcmate-${c.name}`, description: c.description, content: c.prompt, source: 'runtime', invocation: { modelInvocable: false, userInvocable: true } })
  }
  return out
}

function startService(log) {
  try {
    const s = serviceSpawn(SERVICE)
    const child = spawn(s.command, s.args, s.options)
    child.on('error', (e) => log(`[mcmate] service: ${e?.message ?? e}`))
    child.unref()
  } catch (e) { log(`[mcmate] service: ${e?.message ?? e}`) } // the MCP server still works without the hub
}

/**
 * The waker api on DSH services. ctx: { agents, get(name) } (Cordis context). options: { cwd }.
 * interrupt() only marks the session: the next prompt() steers the running turn ("now"), or, for the core's stop
 * prompt, cancels it first (core stop -> interrupt + prompt; a cancel is a no-op on an idle agent).
 */
export function dshApi(ctx, { cwd = process.cwd(), log = () => {} } = {}) {
  const interrupted = new Set()
  const controller = () => ctx.get?.('sessionController')
  const titleOf = (agent) => { try { return ctx.get?.('sessionTitle')?.get?.(agent.session)?.title } catch { return undefined } }
  const isRoot = (agent) => !agent.session?.header?.parentSession

  async function agentOf(id) {
    const live = ctx.agents.get(id)
    if (live) return live
    const c = controller()
    if (c?.resolveAgent) {
      const r = await c.resolveAgent(id)
      if (r?.agent) return r.agent
      throw new Error(`session ${id}: ${r?.error?.message ?? 'not available'}`)
    }
    throw new Error(`session ${id} has no live agent (open it, or run /mcmate-start there)`)
  }

  return {
    async findSession(title) {
      const live = ctx.agents.list().filter((a) => isRoot(a) && titleOf(a) === title)
      if (live.length) return live.at(-1).id
      const c = controller()
      if (!c?.list) return undefined
      const { items = [] } = await c.list({}, AbortSignal.timeout(15_000))
      return items.filter((s) => !s.parentSessionId && s.projections?.values?.title === title).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.sessionId
    },
    async createSession(title) {
      const c = controller()
      if (!c?.create) throw new Error('this DSH profile has no session controller (Web profile only): run /mcmate-start in a session')
      const { sessionId } = await c.create({ cwd })
      try { await c.rename({ sessionId, title }) } catch (e) { log(`[mcmate] rename: ${e?.message ?? e}`) }
      return sessionId
    },
    async prompt(id, text) {
      const agent = await agentOf(id)
      const message = userMessage(text)
      const steer = interrupted.delete(id)
      if (isStopPrompt(text)) {
        try { agent.cancel({ kind: 'user' }) } catch (e) { log(`[mcmate] cancel: ${e?.message ?? e}`) }
        agent.followup(message)
      } else if (steer && agent.status === 'running') agent.steer(message)
      else agent.followup(message)
    },
    async context(id, text) { (await agentOf(id)).inject(userMessage(text)) },
    async interrupt(id) { interrupted.add(id) },
  }
}

/** Plugin config (row `config` in cordis.patch.yml); unknown keys are ignored. */
function readOptions(config) {
  const o = config && typeof config === 'object' ? config : {}
  return {
    session: typeof o.session === 'string' && o.session ? o.session : 'auto',
    hubUrl: typeof o.hubUrl === 'string' ? o.hubUrl : undefined,
    eventPort: Number.isInteger(o.eventPort) ? o.eventPort : undefined,
    keyFile: typeof o.keyFile === 'string' && o.keyFile ? o.keyFile : KEY_FILE,
    startService: o.startService !== false,
    deliverEvents: o.deliverEvents !== false,
    cwd: typeof o.cwd === 'string' && o.cwd ? o.cwd : process.cwd(),
    debug: o.debug === true,
  }
}

export const name = 'mcmate'
export const inject = ['agents']

/** Cordis entry. Everything registered through ctx (listeners, effects, child plugins) unwinds when DSH unloads it. */
export function apply(ctx, config) {
  const options = readOptions(config)
  // stdout may be a protocol stream (dsh sdk / acp): diagnostics go to stderr, and only with `debug: true`.
  const log = (line) => { if (options.debug) process.stderr.write(`${line}\n`) }
  // Skills: a child plugin, so they register as soon as the skill registry exists (load order does not matter).
  ctx.plugin({
    name: 'mcmate-skills',
    inject: ['skills'],
    apply(c) { for (const s of skillRegistrations()) c.skills.register(s) },
  })
  if (options.startService) startService(log)
  if (!options.deliverEvents) return
  // Görev 25: claims on the hub (one delivery between this plugin and the MCP's wait_for_events: at least once,
  // de-duplicated per hub start); the waker header only when delivering.
  const hub = { url: hubUrl(options), keyFile: options.keyFile }
  const waker = createWaker({ api: dshApi(ctx, { cwd: options.cwd, log }), session: options.session, log, claim: hubClaimer({ ...hub, log }) })
  ctx.on('agent/status', ({ agent, status }) => { if (agent?.id) waker.setBusy(agent.id, status === 'running') })
  ctx.on('agent/disposed', ({ agent }) => { if (agent?.id) waker.setBusy(agent.id, false) })
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (!id || session.header?.parentSession) return
    if (event?.type === 'tool/call' && isMcmateTool(event.data?.name)) waker.claim(id)
    else if (event?.type === 'user/message' && event.data?.source?.kind === 'skill-invocation' && event.data.source.name === 'mcmate-start') waker.claim(id, { start: true })
  })
  ctx.effect(() => pollHub({ ...hub, onEvent: (e) => waker.onEvent(e), log, waker: 'dsh' }))
}
