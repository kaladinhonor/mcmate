// mcmate Command Code mod (Görev 24, plan step 4: Command Code is a class 1 harness - this mod wakes the session).
// Generated package: dist/plugin/commandcode/mod/ (tools/plugin-harness/commandcode.mjs fills SERVICE, KEY_FILE and
// COMMANDS and copies plugin/shared/waker-core.js next to index.js). The Agent Plugin next to it (plugin.json,
// mcp.json, skills/) registers the mcmate MCP server and the skills; this mod does what a plugin cannot: turns.
//
// ModApi, checked against Command Code CLI 1.99.1 (npm `command-code`; reference shipped in the package:
// dist/bundled/mod-builder/reference/api.md + hooks-and-events.md, same text as https://commandcode.ai/docs/mods):
//   - cmd.sendUserMessage(content, { deliverAs?: 'steer' | 'follow-up' }): a real user message; idle -> starts a turn
//     at once; while a run goes, 'steer' (default) queues it behind the active turn like typed input, 'follow-up'
//     holds it until the run would stop. (dist/cli.mjs: busy + follow-up -> follow-up queue, else UI submit.)
//   - cmd.isIdle(): false from run_start to run_end. cmd.on('run_start' | 'run_end' | 'session_shutdown', ...).
//   - cmd.hooks({ onSessionStart, onTurnStart, beforeToolCall }); onTurnStart returns the AgentState.
//   - ctx.session.appendCustomMessageEntry({ customType, content, display: false }) -> { message }: a context-only
//     user message; "a mod MUST fold `message` onto the AgentState it hands back from its hook" (hooks-and-events.md).
//   - cmd.addCommand({ name, description, handler }) -> handler returns { prompt } (an automated turn).
//   - cmd.addFlag / cmd.getFlag: values from `--mod-option name=value`.
//   - No interrupt/abort: the mod host's UI services are submitUserMessage, echoUserMessage, shutdown and setTitle
//     (dist/cli.mjs setUiServices); `interrupted` is an observed event only. So interrupt is a no-op here: a friend's
//     "stop" steers the running turn, and the mcmate MCP server has already refused every action tool and cancelled
//     the running job (it reads the same hub; minecraft-agent-mcp/src/mcp/plugin-wiring.ts pluginFriendMessage).
//
// Which session: Command Code runs one session per process and a mod lives in it. Events are delivered only after
// this session "claims" mcmate (it ran /mcmate-start or called an mcmate MCP tool), so a coding session with the mod
// installed is never prompted by Minecraft events. `--mod-option mcmate-wake=always` delivers from the start,
// `off` never. Each event line carries the sender's role (owner|friend|guest).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
// Görev 24 (plan step 1): the event -> turn rules live in the shared core; the build copies it next to index.js.
import {
  KEY_HEADER, roleOf, isStop, classify, decide, formatEvent, needsResearch, researchHint,
  promptText as corePromptText, createWaker as coreCreateWaker, pollHub, serviceSpawn, hubUrl, hubClaimer,
} from '../shared/waker-core.js'

export { KEY_HEADER, roleOf, isStop, classify, decide, formatEvent, needsResearch, pollHub, serviceSpawn }

const SERVICE = __MCMATE_SERVICE__
const KEY_FILE = __MCMATE_KEY_FILE__
const COMMANDS = __MCMATE_COMMANDS__

// Görev 19: research uses Command Code's own web tools (built-in web_search and web_fetch), no mcmate web code.
export const RESEARCH_HINT = researchHint('web_search / web_fetch')
export const promptText = (events, opts = {}) => corePromptText(events, { research: RESEARCH_HINT, ...opts })
export const createWaker = (opts) => coreCreateWaker({ research: RESEARCH_HINT, ...opts })

/** The Command Code session the mod lives in (the core needs an id; there is one session per process). */
export const SESSION_ID = 'commandcode'
export const CONTEXT_TYPE = 'mcmate'
export const WAKE_MODES = Object.freeze(['claimed', 'always', 'off'])
/** Agent Plugin MCP tools are named mcp__<plugin>_<server>__<tool> (dist/cli.mjs pluginServerName): mcp__mcmate_mcmate__. */
export const isMcmateTool = (name) => /^mcp__(?:[a-z0-9_.-]*_)?mcmate__/i.test(String(name ?? ''))

export const FLAGS = Object.freeze({
  'mcmate-wake': { type: 'string', default: 'claimed', description: 'claimed (after /mcmate-start or an mcmate tool call), always, or off' },
  'mcmate-service': { type: 'boolean', default: true, description: 'start the mcmate background service (event hub) when the session starts' },
  'mcmate-hub-url': { type: 'string', default: '', description: 'event hub URL (default http://127.0.0.1:<mcmate-event-port>)' },
  'mcmate-event-port': { type: 'string', default: '47811', description: 'event hub port (settings eventApi.port)' },
  'mcmate-key-file': { type: 'string', default: '', description: 'event hub key file (default: the install\'s .runtime/olay-anahtari)' },
  'mcmate-log': { type: 'string', default: '', description: 'append a JSON line per delivery to this file (debugging; no message text)' },
})

function startService(service = SERVICE) {
  try {
    const s = serviceSpawn(service)
    const child = spawn(s.command, s.args, s.options)
    child.on('error', () => {})
    child.unref()
    return true
  } catch { return false } // the MCP server still works without the hub
}

/**
 * The mod factory. Options (tests): { startService, service, hubUrl, keyFile, wake, logFile, fetchImpl, debounceMs,
 * onTrace, onReady } override the `--mod-option` flags.
 */
export function createMod(options = {}) {
  return function mcmateMod(cmd) {
    for (const [name, def] of Object.entries(FLAGS)) cmd.addFlag?.(name, def)
    // `--mod-option` values are set on the host after every factory ran (dist/cli.mjs buildHost: loadMods, then
    // setFlagValue), so flags are read lazily, on first use after the session binds, never in the factory.
    const flag = (name) => { const v = cmd.getFlag?.(name); return v === undefined || v === '' ? FLAGS[name].default : v }
    const off = (v) => v === false || /^(false|0|off|no)$/i.test(String(v))
    let conf
    const config = () => conf ??= {
      logFile: options.logFile ?? flag('mcmate-log'),
      wake: WAKE_MODES.includes(options.wake ?? flag('mcmate-wake')) ? (options.wake ?? flag('mcmate-wake')) : 'claimed',
      url: options.hubUrl ?? (flag('mcmate-hub-url') || hubUrl({ eventPort: flag('mcmate-event-port') })),
      keyFile: options.keyFile ?? (flag('mcmate-key-file') || KEY_FILE),
      service: options.startService !== undefined ? options.startService !== false : !off(flag('mcmate-service')),
    }
    const trace = (o) => {
      options.onTrace?.(o)
      const file = conf?.logFile ?? options.logFile
      if (!file) return
      try { fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`) } catch {}
    }
    const log = (line) => { trace({ a: 'log', line: String(line).slice(0, 200) }) }
    const pendingContext = [] // "later" events: folded into the next model turn without starting one
    let urgent = false // the core called interrupt() right before prompt(): steer, not follow-up
    let stopPoll = null
    let serviceStarted = false

    const api = {
      findSession: async () => SESSION_ID,
      createSession: async () => SESSION_ID,
      async prompt(_id, text) {
        const busy = cmd.isIdle ? !cmd.isIdle() : false
        const deliverAs = busy ? (urgent ? 'steer' : 'follow-up') : undefined
        urgent = false
        cmd.sendUserMessage(text, deliverAs ? { deliverAs } : {})
        trace({ a: busy ? deliverAs : 'wake', chars: text.length })
      },
      async context(_id, text) {
        pendingContext.push(text)
        trace({ a: 'context', chars: text.length })
      },
      // No interrupt in the ModApi (see the header): the next prompt steers the running turn instead.
      async interrupt() { urgent = true; trace({ a: 'interrupt-noop' }) },
    }
    // Görev 25: claims on the hub (one delivery between this mod and the MCP's wait_for_events: at least once,
    // de-duplicated per hub start); url/key read lazily (flags are late).
    const claim = hubClaimer({ url: () => config().url, keyFile: () => config().keyFile, log, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) })
    const waker = createWaker({ api, session: SESSION_ID, log, claim, ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}) })

    const arm = (why) => {
      const { wake, url, keyFile } = config()
      if (stopPoll || wake === 'off') return
      trace({ a: 'armed', why })
      // Görev 25: `mcmate-wake=off` never polls, so it never reports a waker to the hub.
      stopPoll = pollHub({ url, keyFile, log, waker: 'commandcode', onEvent: (e) => { trace({ a: 'event', id: e.id, source: e.source, kind: e.kind, class: classify(e), idle: cmd.isIdle?.() ?? true }); waker.onEvent(e) }, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) })
    }
    const disarm = () => { stopPoll?.(); stopPoll = null }

    cmd.on('run_start', () => { waker.setBusy(SESSION_ID, true); trace({ a: 'run_start' }) })
    cmd.on('run_end', () => { waker.setBusy(SESSION_ID, false); trace({ a: 'run_end' }) })
    cmd.on('session_shutdown', () => { disarm(); trace({ a: 'shutdown' }) })

    cmd.hooks({
      onSessionStart: ({ source } = {}) => {
        const c = config()
        trace({ a: 'session', source, wake: c.wake, hub: c.url })
        if (!serviceStarted && c.service) { serviceStarted = startService(options.service ?? SERVICE); trace({ a: 'service', ok: serviceStarted }) }
        if (c.wake === 'always') arm(`session ${source ?? 'start'}`)
      },
      // "later" context: a custom_message entry (display: false) folded onto the state of the next model turn.
      onTurnStart: ({ state }, ctx) => {
        if (!pendingContext.length) return state
        const texts = pendingContext.splice(0)
        const session = ctx?.session ?? cmd.session
        const messages = texts.map((content) => session?.appendCustomMessageEntry
          ? session.appendCustomMessageEntry({ customType: CONTEXT_TYPE, content, display: false }).message
          : { role: 'user', content: [{ type: 'text', text: content }] })
        trace({ a: 'context-folded', n: messages.length })
        return { ...state, messages: [...(state?.messages ?? []), ...messages] }
      },
      beforeToolCall: ({ toolName } = {}) => {
        if (isMcmateTool(toolName)) { waker.claim(SESSION_ID); arm(`tool ${toolName}`) }
        return undefined
      },
    })

    for (const c of COMMANDS) {
      cmd.addCommand({
        name: `mcmate-${c.name}`,
        description: c.description,
        handler: ({ args } = {}) => {
          if (c.name === 'start') { waker.claim(SESSION_ID, { start: true }); arm('/mcmate-start') }
          return { prompt: `${c.prompt}${args && String(args).trim() ? `\n\n${String(args).trim()}` : ''}` }
        },
      })
    }

    // The factory returns nothing (ModFactory = (cmd) => void); tests get the handle through options.onReady.
    options.onReady?.({ waker, arm, disarm, pendingContext, get armed() { return Boolean(stopPoll) } })
  }
}

export default createMod()
