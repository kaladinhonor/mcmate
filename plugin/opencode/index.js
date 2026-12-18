// mcmate OpenCode plugin (Gorev 15, EK 2: OpenCode is a class 1 harness - the plugin itself wakes the session).
// Generated package: dist/plugin/opencode/ (tools/plugin-build.mjs fills LAUNCH, SERVICE, KEY_FILE and COMMANDS
// and copies plugin/shared/waker-core.js next to index.js).
//
// One module, two plugin APIs, no runtime dependency:
//   - OpenCode 1.x (`opencode-ai` on npm, checked with 1.19.6): the default export's `server(input, options)`
//     returns hooks. `config` registers the mcmate MCP server, the skills folder and the /mcmate-* commands; `event`
//     tracks which session is busy; `tool.execute.before` claims the session that uses the mcmate tools.
//     Wake = client.session.promptAsync (a model turn), context = promptAsync with noReply, stop = client.session.abort.
//   - OpenCode v2 plugin API (https://opencode.ai/docs/build/plugins/server/, `Plugin.define({ id, setup })`): the
//     same object's `setup(ctx)` uses ctx.mcp/ctx.skill transforms, ctx.session.prompt / synthetic / interrupt and
//     ctx.event.subscribe. `Plugin.define` is the identity function, so the object is defined without importing it.
//
// Events come from the local mcmate event hub (`mcmate plugin service start`, long poll GET /events, key header):
// voice/Discord/chat messages from the bridges, and game/system events the MCP server forwards in plugin mode
// (whispers, mentions, danger, finished jobs, "stopped"). The shared core (plugin/shared/waker-core.js, Görev 24)
// turns them into turns: stop/"now" interrupt (client.session.abort / ctx.session.interrupt) and prompt, "later" is added
// without a turn (noReply / synthetic), the rest is a prompt when idle or queued while a turn runs.
// Which session (option `session`): "auto" (default) = the session that last used an mcmate tool or ran
// /mcmate-start; else the newest session titled "mcmate"; else a new "mcmate" session is created. "dedicated" =
// always the "mcmate" session. Any other string = that session ID. Unrelated coding sessions are never prompted.
// Each event line carries the sender's role: event.role (owner|friend|guest) when the hub sends it, otherwise
// verifiedFriend -> friend, else guest.
import { spawn } from 'node:child_process'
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
const LAUNCH = __MCMATE_LAUNCH__
const SERVICE = __MCMATE_SERVICE__
const KEY_FILE = __MCMATE_KEY_FILE__
const COMMANDS = __MCMATE_COMMANDS__
const SKILLS = ['mcmate-companion', 'mcmate-play']

// Görev 19: research uses OpenCode's own web tools (webfetch; websearch when enabled), no mcmate web code.
export const RESEARCH_HINT = researchHint('webfetch (or websearch)')
export const promptText = (events, opts = {}) => corePromptText(events, { research: RESEARCH_HINT, ...opts })

/** The shared waker (plugin/shared/waker-core.js) with OpenCode's research hint. */
export const createWaker = (opts) => coreCreateWaker({ research: RESEARCH_HINT, ...opts })

function readSkill(name) {
  const file = path.join(HERE, 'skills', name, 'SKILL.md')
  const text = fs.readFileSync(file, 'utf8')
  const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? name
  return { file, description, content: text.replace(/^---[\s\S]*?---\s*/, '') }
}

function startService() {
  try {
    const s = serviceSpawn(SERVICE)
    const child = spawn(s.command, s.args, s.options)
    child.on('error', () => {})
    child.unref()
  } catch { /* the MCP server still works without the hub */ }
}

/** Throws when an SDK answer carries an error ({ data, error, response }); other answer shapes pass. */
export function sent(r) {
  if (!r || typeof r !== 'object' || !r.error) return r
  const status = Number(r.response?.status) || undefined
  const detail = typeof r.error === 'string' ? r.error : r.error?.message ?? r.error?.name ?? r.error?.data?.message ?? 'error'
  throw Object.assign(new Error(`session prompt refused${status ? ` (HTTP ${status})` : ''}: ${String(detail).slice(0, 120)}`), status ? { status } : {})
}

const mcpEntry = (options) => ({ type: 'local', command: [LAUNCH.command, ...LAUNCH.args], environment: { ...LAUNCH.env, ...(options.mcpEnv ?? {}) }, enabled: true })
const isMcmateTool = (name) => /^mcmate[_.]/.test(String(name ?? ''))
const parseModel = (m) => { const i = String(m ?? '').indexOf('/'); return i > 0 ? { providerID: m.slice(0, i), modelID: m.slice(i + 1) } : undefined }

// ---------------------------------------------------------------- OpenCode 1.x (server hooks)
async function serverV1(input, options = {}) {
  const client = input.client
  const log = (line) => { if (options.debug) console.error(line) }
  const data = (r) => (r && typeof r === 'object' && 'data' in r ? r.data : r)
  const model = parseModel(options.model)
  const extra = { ...(options.agent ? { agent: options.agent } : {}), ...(model ? { model } : {}) }
  const api = {
    async findSession(title) {
      const list = data(await client.session.list()) ?? []
      return list.filter((s) => s.title === title && !s.parentID).sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))[0]?.id
    },
    async createSession(title) { return data(await client.session.create({ body: { title } })).id },
    // Release fix 26: the SDK client answers { data, error } instead of throwing; an error answer (session deleted,
    // server restarting) must count as a failed delivery, or the event would be confirmed without reaching the model.
    async prompt(id, text) { sent(await client.session.promptAsync({ path: { id }, body: { ...extra, parts: [{ type: 'text', text }] } })) },
    async context(id, text) { sent(await client.session.promptAsync({ path: { id }, body: { ...extra, noReply: true, parts: [{ type: 'text', text }] } })) },
    async interrupt(id) { await client.session.abort({ path: { id } }) },
  }
  // Görev 25: claims on the hub (one delivery between this plugin and the MCP's wait_for_events: at least once,
  // de-duplicated per hub start); the waker header only when delivering.
  const hub = { url: hubUrl(options), keyFile: options.keyFile ?? KEY_FILE }
  const waker = options.deliverEvents === false ? null : createWaker({ api, session: options.session ?? 'auto', log, claim: hubClaimer({ ...hub, log }) })
  if (options.startService !== false) startService()
  const stopPoll = waker ? pollHub({ ...hub, onEvent: (e) => waker.onEvent(e), log, waker: 'opencode' }) : () => {}
  return {
    async config(cfg) {
      cfg.mcp ??= {}
      cfg.mcp.mcmate ??= mcpEntry(options)
      cfg.skills = { ...(cfg.skills ?? {}), paths: [...new Set([...(cfg.skills?.paths ?? []), path.join(HERE, 'skills')])] }
      cfg.command ??= {}
      for (const c of COMMANDS) cfg.command[`mcmate-${c.name}`] ??= { description: c.description, template: c.prompt }
    },
    async event({ event }) {
      if (!waker) return
      const p = event?.properties ?? {}
      if (event.type === 'session.status' && p.sessionID) waker.setBusy(p.sessionID, p.status?.type === 'busy' || p.status?.type === 'retry')
      else if (event.type === 'session.idle' && p.sessionID) waker.setBusy(p.sessionID, false)
      else if (event.type === 'command.executed' && p.sessionID && /^mcmate-start$/.test(p.name ?? '')) waker.claim(p.sessionID, { start: true })
    },
    async 'tool.execute.before'(info) {
      if (waker && isMcmateTool(info?.tool)) waker.claim(info.sessionID)
    },
    async dispose() { stopPoll() },
  }
}

// ---------------------------------------------------------------- OpenCode v2 (Plugin.define setup)
async function setupV2(ctx) {
  const options = ctx.options ?? {}
  const log = (line) => { if (options.debug) console.error(line) }
  let waker = null
  await ctx.mcp.transform((editor) => { if (!editor.get('mcmate')) editor.set('mcmate', mcpEntry(options)) })
  await ctx.skill.transform((editor) => {
    for (const name of SKILLS) {
      if (editor.get(name)) continue
      const s = readSkill(name)
      editor.add({ id: name, name, description: s.description, path: s.file, content: s.content })
    }
  })
  await ctx.command?.transform?.((editor) => {
    for (const c of COMMANDS) editor.add({ name: `mcmate-${c.name}`, description: c.description, execute: async ({ sessionID, prompt, delivery }) => {
      if (c.name === 'start') waker?.claim(sessionID, { start: true })
      await ctx.session.prompt({ ...prompt, sessionID, text: `${c.prompt}${prompt?.text ? `\n\n${prompt.text}` : ''}`, delivery })
    } })
  })
  if (options.startService !== false) startService()
  if (options.deliverEvents === false) return
  const api = {
    async findSession(title) {
      const page = await ctx.session.list({ directory: ctx.location?.directory, limit: 50 })
      return (page.items ?? page.data ?? page.sessions ?? []).find((s) => s.title === title)?.id
    },
    async createSession(title) { return (await ctx.session.create({ title })).id },
    async prompt(sessionID, text) { await ctx.session.prompt({ sessionID, text }) },
    async context(sessionID, text) { await ctx.session.synthetic({ sessionID, text }) },
    async interrupt(sessionID) { await ctx.session.interrupt({ sessionID, resume: false }) },
  }
  const hub = { url: hubUrl(options), keyFile: options.keyFile ?? KEY_FILE }
  waker = createWaker({ api, session: options.session ?? 'auto', log, claim: hubClaimer({ ...hub, log }) })
  const controller = new AbortController()
  ;(async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      const p = event?.properties ?? {}
      if (event.type === 'session.status' && p.sessionID) waker.setBusy(p.sessionID, p.status?.type === 'busy' || p.status?.type === 'retry')
      else if (event.type === 'session.idle' && p.sessionID) waker.setBusy(p.sessionID, false)
    }
  })().catch(() => {})
  const stopPoll = pollHub({ ...hub, onEvent: (e) => waker.onEvent(e), log, waker: 'opencode' })
  return () => { controller.abort(); stopPoll() }
}

export default { id: 'mcmate', server: serverV1, setup: setupV2 }
