// Gorev 15 plugin mode wiring: friend messages/game events into the queue, plugin tools, prompts,
// channel push and the event hub. Moved from mcp-server.ts (Gorev 16).
import type { PushEvent } from '../event-push.js'
import { clampWaitSec } from '../safe-quit.js'
import { isStopRequest, isResumeRequest, opensGrantWindow, describeGameEvent, describeReflex, pluginPolicyWarnings, reflexPriority, SessionStats, type QueuedEvent } from '../plugin-mode.js'
import { registerPluginTools, registerPluginPrompts, type ClassOneDelivery } from '../plugin-tools.js'
import { HubClient, ReplyEpochs } from '../plugin-hub-client.js'
import { onReflexReport } from '../reflex-reports.js'
import { noteAppend } from '../plugin-notes.js'
import { stopJobAndSkills } from './lifecycle.js'
import { grantPlaceIn, type GrantPlace } from '../grant-intent.js'
import type { McpContext } from './context.js'

export function createPluginEvents(ctx: McpContext) {
  /**
   * A verified friend's message (game chat/whisper, voice, Discord, chat channel): stop/resume first, then queue it.
   * `origin`: 'channel' = voice, Discord or a chat channel through the hub; 'game' = in-game whisper/mention.
   * `at`: when the message was written (the hub event's `at`); the grant request counts from then, not from when it
   * was read (V-FIX-YETKI: the hub client also hands over events from up to 60 s before this process started).
   */
  const pluginFriendMessage = (user: string, message: string, origin: 'game' | 'channel' = 'game', at?: number, from: { eventId?: number, epoch?: string, channel?: string } = {}): void => {
    if (!ctx.pluginGuard || !ctx.pluginQueue) return
    const names = ctx.plugin.botName ? [ctx.plugin.botName] : []
    // Gorev 26: any verified friend message opens the GUI window (unchanged).
    ctx.pluginGuard.noteFriendRequest(user)
    // Görev 33 (D01): only a channel message with an explicit permission sentence opens a grant_permission request,
    // bound to this person, the hub event (epoch, id), its channel and a place from memory it names; in-game chat (a
    // name is not proof on an offline server), small talk, a greeting, "stop" and "leave the game" never do.
    if (origin === 'channel' && opensGrantWindow(message, names)) {
      let place: GrantPlace | undefined
      try { place = grantPlaceIn(message, ctx.memory?.listLocations(undefined, 5000) ?? []) } catch { place = undefined }
      ctx.pluginGuard.noteGrantRequest(user, at, { ...from, text: message, ...(place ? { place: { name: place.name, x: place.x, y: place.y, z: place.z, dimension: place.dimension } } : {}) })
    }
    // Görev 31 M1: the voice bridge's stop rule; the bot's name (MCMATE_BOT_NAME) counts as a wake name.
    if (isStopRequest(message, names)) {
      ctx.pluginGuard.stop({ source: 'friend', by: user, reason: `${user} said stop`, permanent: false })
      // Gorev 26: a failed cancel is logged (the stop state above already refuses every new action).
      void ctx.pluginHalt(`${user} said stop`).catch((error) => { console.error(`[plugin] stop: the running action could not be cancelled (${error instanceof Error ? error.name : 'error'}); new actions are refused`) })
      ctx.pluginQueue.push({ source: 'system', kind: 'stopped', user, text: `${user} said stop. All actions were cancelled; action tools are refused until a friend says continue.`, priority: 'now', verifiedFriend: true })
    } else if (isResumeRequest(message) && ctx.pluginGuard.stopped?.source === 'friend' && ctx.pluginGuard.resume('friend').ok) {
      ctx.pluginQueue.push({ source: 'system', kind: 'resumed', user, text: `${user} said continue: actions are allowed again.`, priority: 'next', verifiedFriend: true })
    }
  }
  const pluginGameEvent = (event: Omit<PushEvent, 'source'>): void => {
    if (!ctx.pluginQueue) return
    const data = event.data ?? {}
    const verifiedFriend = data.friend === true && data.identityVerified === true
    ctx.pluginQueue.push({ source: 'game', kind: event.kind, user: event.user, text: describeGameEvent(event.kind, event.user, data), priority: event.priority, verifiedFriend, data })
    if (verifiedFriend && (event.kind === 'whisper' || event.kind === 'mentioned_in_chat')) pluginFriendMessage(event.user, String(data.message ?? ''))
  }
  return { pluginFriendMessage, pluginGameEvent }
}

export function installPluginMode(ctx: McpContext) {
  if (ctx.plugin.enabled && ctx.pluginQueue && ctx.pluginGuard) {
    const queue = ctx.pluginQueue
    const guard = ctx.pluginGuard
    // Gorev 26: a broken play-hours or time-zone value is said once at start (stderr is the MCP log), never silently.
    for (const line of pluginPolicyWarnings(process.env)) console.error(line)
    // Görev 31 M2: the foreground skill's AbortController is aborted too (stopJobAndSkills), not only the job and the
    // current primitive.
    ctx.pluginHalt = async (reason: string) => {
      await stopJobAndSkills(ctx, `plugin stop: ${reason}`)
      try { await ctx.body.cancelCurrentAction(`plugin stop: ${reason}`) } catch { /* not connected */ }
    }
    const pluginCfg = { ...ctx.plugin, friends: ctx.plugin.friends.length ? ctx.plugin.friends : ctx.serverProfile.friends }
    // Görev 18: session counters (every guarded tool call, every queued event), reflex decisions as events.
    const stats = new SessionStats()
    guard.observe((tool, action, refused, at) => stats.tool(tool, action, Boolean(refused), at))
    queue.onPush((event: QueuedEvent) => stats.event(event))
    onReflexReport((r) => {
      queue.push({ source: 'system', kind: 'reflex', user: ctx.rawBody.username() ?? 'bot', text: describeReflex(r), priority: reflexPriority(r), verifiedFriend: false, data: { reflex: r.type, ok: r.ok, code: r.code } })
    })
    /** Status body for the hub and the advisor without the position (coordinates stay out of model prompts). */
    const stateNow = (): Record<string, unknown> | null => {
      let body: Record<string, unknown> | null = null
      try { body = ctx.statusBody ? { ...ctx.statusBody() } as Record<string, unknown> : null } catch { body = null }
      if (!body) return null
      const { position: _position, ...rest } = body
      return rest
    }
    let sessionEnded: Promise<void> | undefined
    ctx.pluginSessionEnd = (reason: string): Promise<void> => {
      sessionEnded ??= (async () => {
        const snapshot = stats.snapshot()
        const hub = ctx.pluginHub
        const r = hub ? await hub.request('POST', '/session-end', { reason, stats: snapshot }, 4_000) : null
        if (r?.ok) return
        // No hub: one line in the notes so the session still leaves a trace.
        if (!ctx.plugin.notesDir) return
        const adv = snapshot.advisor as { calls: number, usd: number }
        try {
          noteAppend({ root: ctx.plugin.notesDir, maxBytes: ctx.plugin.maxNoteBytes }, 'sessions.md', `Session ended (${reason}): ${snapshot.minutes} min, ${snapshot.toolCalls} tool calls, ${snapshot.actions} actions, advisor ${adv.calls} calls ($${adv.usd}), ${snapshot.deaths} deaths, ${snapshot.reflexes} reflexes.`)
        } catch { /* best effort */ }
      })()
      return sessionEnded
    }
    // Görev 25: declared class 1 harness (MCMATE_HARNESS_CLASS=1; MCMATE_WAIT_LEGACY=1 clears it in pluginModeFromEnv).
    // Effective class 1 = a live waker on the hub (GET /wakers, cached) or the Claude Code channel push the user opted
    // into; then wait_for_events returns at once. Hub event ids are claimed before delivery (POST /claim) so the
    // harness plugin's prompts and wait_for_events never hand the model the same event twice. Fail open everywhere.
    const classOne = ctx.plugin.harnessClass === 1
    /** Hub epoch of a queued event's hub id, and the forward() still waiting for that id. */
    const hubMeta = new WeakMap<QueuedEvent, { epoch?: string, forwarding?: Promise<void> }>()
    // Gorev 26 (hub protocol v2): hub event id -> epoch of the hub start that gave it to this server, for
    // say_to_friends reply_to. The model only names the number; after a hub restart the same number belongs to
    // someone else's message (ReplyEpochs). An id this server never saw sends no epoch (the old request).
    const replyEpochs = new ReplyEpochs()
    const noteReplyEpoch = (id: unknown, epoch: string | undefined): void => replyEpochs.note(id, epoch)
    const delivery: ClassOneDelivery | undefined = classOne ? {
      waker: async () => ctx.plugin.channels ? 'channels' : ctx.pluginHub && await ctx.pluginHub.wakerActive() ? 'active' : 'offline',
      claim: async (events) => {
        const hub = ctx.pluginHub
        if (!hub || !events.length) return events
        // This server's own events get their hub id from the forward answer: wait for it briefly (loopback, ms).
        const forwarding = events.map((e) => hubMeta.get(e)?.forwarding).filter((p): p is Promise<void> => Boolean(p))
        if (forwarding.length) await Promise.race([Promise.allSettled(forwarding), new Promise<void>((resolve) => { setTimeout(resolve, 1_000).unref() })])
        const current = hub.hubEpoch
        // An id from an earlier hub start is not claimable on this one (ids start at 1 again): deliver it.
        const idOf = (e: QueuedEvent): number | undefined => claimableId(e, current)
        const ids = events.map(idOf).filter((id): id is number => id !== undefined)
        if (!ids.length) return events
        const answer = await hub.claimDetailed(ids, current)
        if (!answer) return events
        // Gorev 26: an id under the harness plugin's lease is not delivered yet. It stays queued (wait_for_events puts
        // it back) so this server can still deliver it when the plugin gives up or its lease runs out.
        const pending = events.filter((e) => { const id = idOf(e); return id !== undefined && answer.pending.has(id) })
        const deliver = events.filter((e) => { const id = idOf(e); return id === undefined || answer.claimed.has(id) })
        return pending.length ? { deliver, pending } : deliver
      }
    } : undefined
    /** Hub id of a queued event when it is claimable on the hub start this client reads now. */
    const claimableId = (e: QueuedEvent, current: string | undefined): number | undefined => {
      const id = e.data?.hubEventId
      const epoch = hubMeta.get(e)?.epoch
      return typeof id === 'number' && (!epoch || !current || epoch === current) ? id : undefined
    }
    /**
     * Görev 25: in class 1 the model no longer drains the queue, so events the harness plugin already prompted would
     * stay in it - and queuePending > 0 blocks the hub's idle nudge. Drop them (hub peek, records nothing).
     */
    const pruneDelivered = async (): Promise<void> => {
      const hub = ctx.pluginHub
      if (!hub || !queue.size) return
      const current = hub.hubEpoch
      const ids = queue.list().map((e) => claimableId(e, current)).filter((id): id is number => id !== undefined)
      if (!ids.length) return
      const gone = await hub.delivered(ids, current)
      if (gone?.size) queue.remove((e) => { const id = claimableId(e, current); return id !== undefined && gone.has(id) })
    }
    registerPluginTools(ctx.registerTool as any, {
      cfg: pluginCfg,
      strict: ctx.serverProfile.strict,
      queue,
      guard,
      stats,
      onStop: (reason) => ctx.pluginHalt(reason),
      onSessionEnd: (reason) => ctx.pluginSessionEnd(reason),
      // Gorev 20 A39(5): after resume_playing the shutdown/session-limit summary is written again.
      onResume: () => { sessionEnded = undefined },
      ...(delivery ? { delivery } : {}),
      ...(ctx.plugin.hubUrl ? { hub: { request: async (method, pathname, body, timeoutMs) => ctx.pluginHub ? ctx.pluginHub.request(method, pathname, body, timeoutMs) : { ok: false, status: 0, body: null } } } : {}),
      ...(ctx.plugin.hubUrl ? { replyEpoch: (id: number) => ctx.pluginHub?.legacy ? undefined : replyEpochs.get(id) } : {}),
      advisorContext: () => ({ state: stateNow(), events: stats.important.slice(-8).map((e) => `${e.kind}: ${e.text}`) }),
      status: () => ({
        connection: ctx.rawBody.getConnectionState() === 'connected' ? 'connected' : ctx.connectionState,
        hub: ctx.pluginHub ? { url: ctx.plugin.hubUrl, ...ctx.pluginHub.stats } : null
      })
    })
    registerPluginPrompts(ctx.server, { cfg: pluginCfg, strict: ctx.serverProfile.strict })
    if (ctx.plugin.channels) {
      // Claude Code Channels (research preview): <channel source="mcmate" kind=... event_id=...>text</channel>.
      // Claude Code drops these silently unless the session enabled the channel; the queue keeps every event.
      queue.onPush((event: QueuedEvent) => {
        if (!ctx.server.isConnected()) return
        void ctx.server.server.notification({
          method: 'notifications/claude/channel',
          params: {
            content: event.text,
            meta: { event_id: String(event.id), kind: event.kind, source_kind: event.source, user: event.user.slice(0, 40), priority: event.priority, verified_friend: String(event.verifiedFriend) }
          }
        }).catch(() => undefined)
      })
    }
    if (ctx.plugin.hubUrl) {
      ctx.pluginHub = new HubClient({
        url: ctx.plugin.hubUrl,
        keyFile: ctx.plugin.hubKeyFile,
        log: (line) => console.error(line),
        onEvent: (event) => {
          // Görev 18: hub-made system events (idle_nudge, session_summary ...) keep their kind and priority.
          // Görev 25: remember which hub start the id belongs to (claims are per hub epoch).
          // Gorev 26: the epoch of the answer that carried the event (HubEvent.epoch), kept in every harness class.
          const eventEpoch = event.epoch ?? ctx.pluginHub?.hubEpoch
          noteReplyEpoch(event.id, eventEpoch)
          const epoch = classOne ? eventEpoch : undefined
          const mark = (queued: QueuedEvent | undefined): void => { if (queued && epoch) hubMeta.set(queued, { epoch }) }
          if (event.source === 'system' && event.kind) {
            mark(queue.push({ source: 'system', kind: event.kind, user: 'system', text: event.text, priority: event.priority ?? 'next', verifiedFriend: false, data: { hubEventId: event.id, viaHub: true } }))
            return
          }
          const tag = event.source === 'voice' ? '[voice]' : event.source === 'discord' ? '[discord]' : event.source === 'chat' ? `[${event.channel ?? 'chat'}]` : '[system]'
          // hubEventId: say_to_friends({ reply_to }) answers in the same chat/voice channel.
          mark(queue.push({ source: event.source, kind: 'message', user: event.user, text: `${tag} ${event.verifiedFriend ? event.user : `guest (${event.user})`}: ${event.text}`, priority: event.source === 'voice' ? 'now' : 'next', verifiedFriend: event.verifiedFriend, data: { hubEventId: event.id, viaHub: true } }))
          // The hub client passes only voice, Discord and chat messages here (game and system events never).
          if (event.verifiedFriend) ctx.pluginFriendMessage(event.user, event.text, 'channel', event.at, { eventId: event.id, epoch: eventEpoch, channel: event.channel ? `${event.source}:${event.channel}` : event.source })
        }
      })
      // Class 1 harness plugins (OpenCode) wake their session from the hub: forward this server's own game and
      // system events there too (hub-originated messages are not sent back).
      const hub = ctx.pluginHub
      queue.onPush((event: QueuedEvent) => {
        if (event.source !== 'game' && event.source !== 'system') return
        // Events that came from the hub are not sent back (the harness plugin already has them).
        if (event.data?.viaHub === true) return
        const forward = { source: event.source, kind: event.kind, user: event.user.slice(0, 40), text: event.text.slice(0, 600), priority: event.priority, verifiedFriend: event.verifiedFriend } as const
        if (!classOne) { void hub.forward(forward); return }
        // Görev 25: keep the hub's id on the queued event (data.hubEventId, the `#id` the harness plugin's prompt shows),
        // so wait_for_events can claim it and skip it when the plugin already prompted the model with it.
        const forwarding = hub.forwardEvent(forward).then((r) => {
          if (!r.id) return
          event.data = { ...(event.data ?? {}), hubEventId: r.id }
          hubMeta.set(event, { epoch: r.epoch ?? hub.hubEpoch })
          noteReplyEpoch(r.id, r.epoch ?? hub.hubEpoch)
        }, () => undefined)
        hubMeta.set(event, { forwarding })
      })
      // Görev 18: state report (idle nudge on the hub: connected, idle, nothing queued, not stopped, within budget).
      if (ctx.plugin.stateIntervalMs > 0) {
        const report = (): void => {
          const body = stateNow() ?? { connected: false, activity: null, connectionState: ctx.connectionState }
          const g = guard.stopped
          void hub.request('POST', '/state', {
            state: { ...body, queuePending: queue.size, stopped: g ? g.source : null, actionBlock: guard.actionBlock(), lastBusyAt: stats.lastBusyAt, lastActionAt: stats.lastActionAt }
          }, 2_000)
        }
        // Görev 25: class 1 first drops what the harness plugin already delivered (queuePending = undelivered only).
        ctx.pluginStateTimer = setInterval(() => { if (classOne) void pruneDelivered().catch(() => undefined).then(report); else report() }, ctx.plugin.stateIntervalMs)
        ctx.pluginStateTimer.unref()
      }
    }
    if (ctx.plugin.sessionMaxMin > 0) {
      ctx.pluginSessionTimer = setInterval(() => {
        const left = guard.sessionLeftMs()
        if (left === null || left > 0 || guard.stopped?.source === 'session_limit') return
        guard.stop({ source: 'session_limit', reason: `session time limit (${ctx.plugin.sessionMaxMin} min) reached`, permanent: false })
        queue.push({ source: 'system', kind: 'session_limit', user: ctx.rawBody.username() ?? 'bot', text: `Session time limit (${ctx.plugin.sessionMaxMin} min) reached: logging out safely. Tell the user and end the session.`, priority: 'now', verifiedFriend: false })
        void ctx.safeQuit(clampWaitSec(60), 'plugin_session_limit').catch(() => undefined).then(() => ctx.pluginSessionEnd('session_limit')).catch(() => undefined)
      }, 15_000)
      ctx.pluginSessionTimer.unref()
    }
  }
}
