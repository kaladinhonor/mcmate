// Release fix 26, C13: after a verified "stop" the model turn that was open at that moment may not start a new
// action. The stop gate (src/stop-gate.ts) closes on the stop, refuses action tools in the PreToolUse hook (the
// chain the SDK, gateway and harness players all run) and opens when that turn has ended or a new request arrives.
// No network beyond loopback, no game, no real settings: fake people from the settings fixture, logs under os.tmpdir().
import { ALICE_DISCORD, BOB_DISCORD, TEST_SETTINGS, TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, setInstallSettings, type Ayarlar } from '../config.js'
import { parseSettings } from '../settings/schema.js'
import { Supervisor, type SupervisorConfig } from '../supervisor.js'
import { parseEvent } from '../event-queue.js'
import { allowedToolList, canUseTool, clearHumanRequests, isToolAllowed } from '../permissions.js'
import { sdkToolGuard } from '../provider/harness/query-adapter.js'
import { STOP_GATE_FREE_TOOLS, StopGate, stopGateEnabled } from '../stop-gate.js'
import { istekDegilMi } from '../supervisor/events.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const RUN = 'mcp__minecraft__run_skill'
const MINE = { skillId: 'resource.mine_block', params: { block: 'stone' } }

function sup(o: { statusPort?: number } = {}): Supervisor {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  const cfg: SupervisorConfig = {
    ayarlar,
    mcp: o.statusPort ? { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: String(o.statusPort) } } } : null,
    logDir: tmp('mcmate-g26-stop-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: 0,
    indirmeKoku: tmp('mcmate-g26-stop-dl-'),
  }
  return new Supervisor(cfg)
}

const lines = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

const hookInput = (tool_name: string, tool_input: unknown) =>
  ({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: '' }) as any
const signal = { signal: new AbortController().signal }
async function hook(s: Supervisor, tool: string, input: unknown = {}): Promise<{ karar: 'allow' | 'deny'; neden: string }> {
  const r: any = await s.semaGenisletKancasi(hookInput(tool, input), 't1', signal)
  const o = r?.hookSpecificOutput
  return { karar: o?.permissionDecision === 'deny' ? 'deny' : 'allow', neden: String(o?.permissionDecisionReason ?? '') }
}
const RESULT = { type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {} } as any

/** A friend's request is handed to the model: a turn is open. */
function openTurn(s: Supervisor, now: number): void {
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: ALICE_DISCORD, text: 'Botley bana taş kaz' }, now))
  s.modeleVerildi(s.queue.shift((e) => e.shouldQuery)!)
  assert.equal(s.state, 'busy')
}
/** A verified friend says stop (handled without a model turn). */
async function stop(s: Supervisor, now: number): Promise<void> {
  const r = s.pushEvent(parseEvent({ source: 'discord_text', discordId: ALICE_DISCORD, text: 'dur' }, now))
  assert.equal(r.modelsizDur, true)
  await s.sonModelsizDur
}

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T> | T): Promise<T> {
  const eski: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    eski[k] = process.env[k]
    process.env[k] = vars[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(vars)) {
      if (eski[k] === undefined) delete process.env[k]
      else process.env[k] = eski[k]
    }
  }
}

function fakeMcp(): Promise<{ srv: http.Server; port: number; cancels: number[] }> {
  const cancels: number[] = []
  const srv = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/cancel') cancels.push(Date.now())
      res.setHeader('content-type', 'application/json')
      res.end('{"ok":true}')
    })
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: (srv.address() as { port: number }).port, cancels })))
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Log lines are written through a stream: wait until the wanted line is on disk. */
async function waitLine(dir: string, pred: (x: any) => boolean, what: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (lines(dir).some(pred)) return
    await sleep(50)
  }
  assert.fail(`log line not written: ${what}`)
}

test('C13 gate rules: closed by a stop; opened by the end of the turn, a new turn, or a new verified request', () => {
  const g = new StopGate(() => ({}))
  const STOP = { at: 1000, eventId: 'stop-1', by: 'Alice', source: 'discord_text' }
  assert.equal(g.refusal(RUN), null, 'open gate refuses nothing')
  assert.equal(g.close(STOP), true)
  assert.deepEqual(g.closedBy, STOP)

  // Action tools, and anything unknown, are refused; observation, chat, notes and stopping tools are not.
  for (const t of [RUN, 'mcp__minecraft__mark_location', 'mcp__minecraft__grant_permission', 'mcp__minecraft__inspect_container', 'mcp__minecraft__inspect_villager', 'mcp__bot__schematic_build', 'mcp__bot__ask_advisor', 'Agent', 'mcp__minecraft__some_new_tool'])
    assert.match(g.refusal(t) ?? '', /Alice said stop/, t)
  for (const t of ['mcp__minecraft__quick_status', 'mcp__minecraft__query_inventory', 'mcp__minecraft__cancel_action', 'mcp__minecraft__revoke_permission', 'mcp__bot__say', 'mcp__bot__notes_edit', 'mcp__bot__schematic_cancel', 'mcp__discord__send_message'])
    assert.equal(g.refusal(t), null, t)
  // Every free tool is one the supervisor offers at all (no stale names in the list).
  for (const t of STOP_GATE_FREE_TOOLS) assert.ok(isToolAllowed(t, {}), `free tool is a known tool: ${t}`)

  const ev = { id: 'e2', receivedAt: 2000, opensTurn: true, turnOpen: true, verifiedCommand: false }
  assert.equal(g.eventGiven({ ...ev }), undefined, 'an event delivered into the open turn does not open the gate')
  assert.equal(g.eventGiven({ ...ev, turnOpen: false, opensTurn: false }), undefined, 'a context-only note does not open it')
  assert.equal(g.eventGiven({ ...ev, id: 'stop-1', turnOpen: false, verifiedCommand: true }), undefined, 'the stop event itself never opens it')
  assert.equal(g.eventGiven({ ...ev, verifiedCommand: true, receivedAt: 900 }), undefined, 'a request older than the stop does not open it mid-turn')
  assert.equal(g.eventGiven({ ...ev, verifiedCommand: true, receivedAt: 1000 }), undefined, 'same instant counts as not after')
  assert.ok(g.closedBy)
  assert.equal(g.eventGiven({ ...ev, verifiedCommand: true }), 'new_request')
  assert.equal(g.closedBy, undefined)

  g.close(STOP)
  assert.equal(g.eventGiven({ ...ev, turnOpen: false }), 'new_turn')
  g.close(STOP)
  assert.equal(g.turnEnded(), 'turn_ended')
  assert.equal(g.turnEnded(), undefined, 'nothing to open')
  assert.equal(g.refusal(RUN), null)

  // Görev 31: MCMATE_STOP_GATE=0 was removed; set or not, the gate works.
  assert.equal(stopGateEnabled({}), true)
  assert.equal(stopGateEnabled({ MCMATE_STOP_GATE: '0' }), true)
  const kapali = new StopGate(() => ({ MCMATE_STOP_GATE: '0' }))
  assert.equal(kapali.close(STOP), true)
  assert.match(kapali.refusal(RUN) ?? '', /Alice said stop/)

  // The "an action just passed" memory used for the second cancel.
  assert.equal(g.actionAllowedWithin(2000, 5000), false)
  g.noteActionAllowed(4000)
  assert.equal(g.actionAllowedWithin(2000, 5000), true)
  assert.equal(g.actionAllowedWithin(2000, 7000), false)
})

test('C13: verified stop while a turn is open -> action tools refused in that turn, free again after the turn ends', async () => {
  const s = sup()
  try {
    openTurn(s, 1000)
    assert.equal((await hook(s, RUN, MINE)).karar, 'allow', 'before the stop the turn may act')
    await stop(s, 2000)
    assert.equal(s.stopGate.closedBy?.by, 'Alice')

    // The open turn retries the cancelled job, in every input shape: refused by tool name.
    for (const input of [MINE, { steps: [MINE] }, { params: { skillId: 'resource.mine_block', params: {} } }, { skillId: 'batch', params: { steps: [MINE] } }, {}]) {
      const r = await hook(s, RUN, input)
      assert.equal(r.karar, 'deny', JSON.stringify(input))
      assert.match(r.neden, /Alice said stop/)
    }
    for (const t of ['mcp__minecraft__mark_location', 'mcp__minecraft__grant_permission', 'mcp__bot__schematic_build', 'mcp__bot__ask_advisor'])
      assert.match((await hook(s, t, {})).neden, /said stop/, t)
    // Observation, chat and stopping stay available.
    for (const t of ['mcp__minecraft__quick_status', 'mcp__minecraft__cancel_action', 'mcp__minecraft__revoke_permission', 'mcp__minecraft__query_inventory'])
      assert.equal((await hook(s, t, {})).karar, 'allow', t)
    assert.equal((await hook(s, 'mcp__bot__say', { text: 'tamam' })).karar, 'allow')

    // The context note about the stop is handed over (no turn): the gate stays closed.
    const not = s.queue.shift()!
    assert.equal(not.shouldQuery, false)
    s.modeleVerildi(not)
    assert.equal((await hook(s, RUN, MINE)).karar, 'deny')

    // The stopped turn ends: the next turn is free.
    ;(s as any).handle(RESULT)
    assert.equal(s.stopGate.closedBy, undefined)
    assert.equal((await hook(s, RUN, MINE)).karar, 'allow')
  } finally {
    await s.stop()
    clearHumanRequests()
  }
  await waitLine(s.logDir, (x) => x.t === 'stop_gate' && x.state === 'closed' && x.turnOpen === true, 'stop_gate closed')
  await waitLine(s.logDir, (x) => x.t === 'izin_red' && x.neden === 'stop_gate' && x.tool === RUN, 'izin_red stop_gate')
  await waitLine(s.logDir, (x) => x.t === 'stop_gate' && x.state === 'open' && x.reason === 'turn_ended', 'stop_gate open')
})

test('C13: the gate opens for a new verified request inside the still open turn, and for a new turn after a stop while idle', async () => {
  const s = sup()
  try {
    openTurn(s, 1000)
    await stop(s, 2000)
    // An event that is not a verified request, delivered into the open turn, does not open the gate.
    s.modeleVerildi(parseEvent({ source: 'system', priority: 'next', text: 'iş bitti' }, 2500, { internal: true }))
    assert.equal((await hook(s, RUN, MINE)).karar, 'deny')
    // A guest speaking after the stop does not open it either.
    s.pushEvent(parseEvent({ source: 'discord_text', discordId: '999999999999999999', text: 'devam et' }, 2600))
    s.modeleVerildi(s.queue.shift((e) => e.shouldQuery)!)
    assert.match((await hook(s, RUN, MINE)).neden, /said stop/)
    // The friend asks again: actions are back in this very turn.
    s.pushEvent(parseEvent({ source: 'discord_text', discordId: ALICE_DISCORD, text: 'Botley tamam şimdi odun topla' }, 3000))
    s.modeleVerildi(s.queue.shift((e) => e.shouldQuery)!)
    assert.equal(s.stopGate.closedBy, undefined)
    ;(s as any).handle(RESULT)

    // Stop while idle: the gate closes, the next turn-opening event opens it (autonomous play goes on as before).
    assert.equal(s.state, 'idle')
    await stop(s, 4000)
    assert.ok(s.stopGate.closedBy)
    assert.equal((await hook(s, RUN, MINE)).karar, 'deny', 'a turn that was about to start cannot act either')
    s.modeleVerildi(parseEvent({ source: 'system', priority: 'next', text: 'Boştasın' }, 5000, { internal: true }))
    assert.equal(s.stopGate.closedBy, undefined)
    assert.equal((await hook(s, RUN, MINE)).karar, 'allow')

    // A turn that died without a result closes through turKapat and opens the gate too.
    openTurn(s, 6000)
    await stop(s, 7000)
    s.turKapat('query bitti')
    assert.equal(s.stopGate.closedBy, undefined)
  } finally {
    await s.stop()
    clearHumanRequests()
  }
})

test('C13: a guest saying stop does not close the gate (the stop permission rule is unchanged)', async () => {
  const s = sup()
  try {
    openTurn(s, 1000)
    const misafir = s.pushEvent(parseEvent({ source: 'discord_text', discordId: '999999999999999999', text: 'dur' }, 2000))
    assert.notEqual(misafir.modelsizDur, true)
    const oyun = s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Alice', text: 'dur', data: { message: 'dur', identityVerified: false } }, 2100))
    assert.notEqual((oyun as { modelsizDur?: boolean }).modelsizDur, true)
    assert.equal(s.stopGate.closedBy, undefined)
    assert.equal((await hook(s, RUN, MINE)).karar, 'allow')
  } finally {
    await s.stop()
    clearHumanRequests()
  }
  await waitLine(s.logDir, (x) => x.t === 'olay', 'events were logged')
  assert.equal(lines(s.logDir).some((x) => x.t === 'stop_gate'), false)
})

test('C13 (Görev 31): a set MCMATE_STOP_GATE=0 is ignored (the open turn still may not act after a stop)', async () => {
  await withEnv({ MCMATE_STOP_GATE: '0' }, async () => {
    const s = sup()
    try {
      openTurn(s, 1000)
      await stop(s, 2000)
      assert.ok(s.stopGate.closedBy)
      assert.match((await hook(s, RUN, MINE)).neden, /said stop/)
    } finally {
      await s.stop()
      clearHumanRequests()
    }
  })
})

test('C13: harness and gateway players run the same chain (sdkToolGuard over the supervisor hooks)', async () => {
  const s = sup()
  try {
    const guard = sdkToolGuard({ hooks: s.hooks(), allowedTools: allowedToolList({}), canUseTool } as any, { sessionId: () => 's', cwd: '', signal: signal.signal })
    openTurn(s, 1000)
    assert.equal((await guard.before(RUN, MINE, 'c1')).allow, true)
    await stop(s, 2000)
    const r = await guard.before(RUN, MINE, 'c2')
    assert.equal(r.allow, false)
    assert.match(String((r as { reason?: string }).reason), /Alice said stop/)
    assert.equal((await guard.before('mcp__minecraft__grant_permission', { kind: 'container', grantedBy: 'Alice' }, 'c3')).allow, false, 'canUseTool-only tool is stopped by the hook first')
    assert.equal((await guard.before('mcp__minecraft__quick_status', {}, 'c4')).allow, true)
    ;(s as any).handle(RESULT)
    assert.equal((await guard.before(RUN, MINE, 'c5')).allow, true)
  } finally {
    await s.stop()
    clearHumanRequests()
  }
})

test('C13: "leave the game" closes the gate as well; a set MCMATE_STOP_TO_MODEL=1 is ignored (Görev 31)', async () => {
  const s = sup()
  try {
    s.acilCikisKancasi = () => {}
    openTurn(s, 1000)
    const r = s.pushEvent(parseEvent({ source: 'discord_text', discordId: ALICE_DISCORD, text: 'Botley oyundan çık' }, 2000))
    assert.equal(r.modelsizDur, true)
    assert.match((await hook(s, RUN, MINE)).neden, /said stop/)
    await sleep(700) // the emergency exit announces over the (closed) loopback bridge and then calls the hook above
  } finally {
    await s.stop()
    clearHumanRequests()
  }
  await withEnv({ MCMATE_STOP_TO_MODEL: '1' }, async () => {
    const s2 = sup()
    try {
      // The removed stop-to-model path handed the stop to the model for an acknowledgement turn. Now, flag or not, the
      // stop is model-free: the gate closes and the model gets a context-only note (no turn).
      const r = s2.pushEvent(parseEvent({ source: 'discord_text', discordId: ALICE_DISCORD, text: 'dur' }, 3000))
      assert.equal(r.modelsizDur, true)
      await s2.sonModelsizDur
      assert.ok(s2.stopGate.closedBy)
      const note = s2.queue.shift()!
      assert.equal(note.shouldQuery, false)
      s2.modeleVerildi(note)
      assert.equal(s2.state, 'idle', 'no model turn for the stop')
      assert.match((await hook(s2, RUN, MINE)).neden, /said stop/)
      assert.equal((await hook(s2, 'mcp__bot__say', { text: 'durdum' })).karar, 'allow')
    } finally {
      await s2.stop()
      clearHumanRequests()
    }
  })
})

test('C13: an action that passed the chain just before the stop gets a second cancel; an idle stop sends one', async () => {
  const mcp = await fakeMcp()
  try {
    const s = sup({ statusPort: mcp.port })
    try {
      // Idle stop, no action on its way: exactly one cancel.
      await stop(s, 1000)
      await sleep(700)
      assert.equal(mcp.cancels.length, 1)
      ;(s as any).handle(RESULT)

      // An action call passes the chain, then the stop arrives: the cancel is sent again shortly after.
      openTurn(s, 2000)
      assert.equal((await hook(s, RUN, MINE)).karar, 'allow')
      await stop(s, 3000)
      await sleep(900)
      assert.equal(mcp.cancels.length, 3, 'first cancel + one repeat')
      assert.ok(mcp.cancels[2]! - mcp.cancels[1]! >= 300, `repeat is delayed (${mcp.cancels[2]! - mcp.cancels[1]!} ms)`)
    } finally {
      await s.stop()
      clearHumanRequests()
    }
  } finally {
    await new Promise((r) => mcp.srv.close(r))
  }
})

/** Bob (verified friend) writes on Discord and the event is handed into whatever turn is open. */
function bobSays(s: Supervisor, text: string, now: number): void {
  const r = s.pushEvent(parseEvent({ source: 'discord_text', discordId: BOB_DISCORD, text }, now))
  assert.notEqual(r.modelsizDur, true, `"${text}" is not handled as a model-free stop here`)
  const e = s.queue.shift((x) => x.shouldQuery && x.user === 'Bob')
  assert.ok(e, `"${text}" reached the queue as a turn-opening event`)
  s.modeleVerildi(e)
}

test('K3: after a stop, a greeting from another verified friend does not re-open the gate inside the open turn; a real request does', async () => {
  const s = sup()
  try {
    openTurn(s, 1000)
    await stop(s, 2000)
    // Greetings and thanks are not requests (same rule as the permission window): the stopped turn stays stopped.
    let t = 2100
    for (const text of ['selam Botley', 'Botley merhaba', 'teşekkürler', 'hey Botley naber']) {
      bobSays(s, text, (t += 100))
      assert.equal(s.stopGate.closedBy?.by, 'Alice', `gate still closed after "${text}"`)
      assert.match((await hook(s, RUN, MINE)).neden, /Alice said stop/, text)
    }
    // Second review: an acknowledgement, the bot's name alone and a stop phrase the stop matcher does not know
    // are not requests either. (Görev 31 M7: "please stop" and "stop it" became model-free stops of their own, so the
    // unknown stop phrases here are longer ones; V-FIX-UYUM: "just stop now" and "stop it now" became model-free stops
    // too, so these keep a word the stop matcher does not take as filler, "there".)
    for (const text of ['stop right there', 'just stop right there', 'Botley stop it right there', 'tamam', 'evet', 'ok', 'yes', 'haha', 'Botley']) {
      bobSays(s, text, (t += 100))
      assert.equal(s.stopGate.closedBy?.by, 'Alice', `gate still closed after "${text}"`)
    }
    // Chat and observation keep working, so the model can still answer the greeting.
    assert.equal((await hook(s, 'mcp__bot__say', { text: 'selam' })).karar, 'allow')
    assert.equal((await hook(s, 'mcp__minecraft__quick_status', {})).karar, 'allow')
    // A real request from that friend opens it, as before.
    bobSays(s, 'Botley bana odun topla', (t += 100))
    assert.equal(s.stopGate.closedBy, undefined)
    assert.equal((await hook(s, RUN, MINE)).karar, 'allow')
  } finally {
    await s.stop()
    clearHumanRequests()
  }
  await waitLine(s.logDir, (x) => x.t === 'stop_gate' && x.state === 'open' && x.reason === 'new_request', 'stop_gate open new_request')
  assert.equal(lines(s.logDir).filter((x) => x.t === 'stop_gate' && x.state === 'open').length, 1, 'opened once, by the request')
})

test('K3: another stop (or "leave the game") from someone who may command but not stop does not re-open the gate', async () => {
  const s = sup()
  try {
    openTurn(s, 1000)
    await stop(s, 2000)
    // From here on the friend role may command but not stop or quit: such a "stop" is not handled model-free, it
    // reaches the open turn as an ordinary message of a verified person who may command.
    setInstallSettings(parseSettings({ ...TEST_SETTINGS_INPUT, permissions: { roles: { friend: ['command'] } } }, 'test settings'))
    let t = 2100
    for (const text of ['dur', 'Botley dur artık', 'stop', 'Botley oyundan çık']) {
      bobSays(s, text, (t += 100))
      assert.equal(s.stopGate.closedBy?.by, 'Alice', `gate still closed after "${text}"`)
      assert.equal((await hook(s, RUN, MINE)).karar, 'deny', text)
    }
    bobSays(s, 'Botley taş kaz', (t += 100))
    assert.equal(s.stopGate.closedBy, undefined, 'a request from the same person still opens it')
  } finally {
    setInstallSettings(TEST_SETTINGS)
    await s.stop()
    clearHumanRequests()
  }
})

test('K3: a greeting still opens a NEW turn after an idle stop (unchanged); a set MCMATE_STOP_GATE_ANY_MESSAGE_OPENS=1 is ignored (Görev 31)', async () => {
  const s = sup()
  try {
    // Idle stop: the gate holds "until that turn has ended"; with no turn open the next turn-opening event starts fresh.
    await stop(s, 1000)
    assert.ok(s.stopGate.closedBy)
    bobSays(s, 'selam Botley', 2000)
    assert.equal(s.stopGate.closedBy, undefined)
    ;(s as any).handle(RESULT)
  } finally {
    await s.stop()
    clearHumanRequests()
  }
  await waitLine(s.logDir, (x) => x.t === 'stop_gate' && x.state === 'open' && x.reason === 'new_turn', 'stop_gate open new_turn')
  await withEnv({ MCMATE_STOP_GATE_ANY_MESSAGE_OPENS: '1' }, async () => {
    const s2 = sup()
    try {
      openTurn(s2, 1000)
      await stop(s2, 2000)
      bobSays(s2, 'selam Botley', 3000)
      assert.ok(s2.stopGate.closedBy, 'a greeting inside the stopped turn does not open the gate, flag or not')
      assert.match((await hook(s2, RUN, MINE)).neden, /said stop/)
    } finally {
      await s2.stop()
      clearHumanRequests()
    }
  })
})

test('second review: istekDegilMi names what asks for nothing new, and leaves every real request alone', () => {
  const adlar = ['Botley']
  for (const text of ['', 'Botley', 'botley!', 'tamam', 'Tamam.', 'ok', 'evet', 'yes', 'haha', 'ok tamam', 'please stop', 'stop it', 'Botley stop it now', 'tamam dur', 'lütfen dur artık', 'wait'])
    assert.equal(istekDegilMi(text, adlar), true, `"${text}"`)
  for (const text of ['devam et', 'tamam devam et', 'ok continue', 'yes go on', 'odun topla', 'Botley bana gel', 'ne yapıyorsun', 'what are you doing', 'stop mining and come here', 'dur ve yanıma gel', 'evet topla', 'tamam tamam tamam tamam'])
    assert.equal(istekDegilMi(text, adlar), false, `"${text}"`)
})
