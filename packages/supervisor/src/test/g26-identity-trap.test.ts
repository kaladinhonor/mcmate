// Release fix 26 (B1 layer 3, runtime trap): a player configured for an API key / base URL / translation gateway
// whose SDK answers carry a subscription signature stops paying. Fake SDK messages only; no network, no real key.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor } from '../supervisor.js'
import { playerIdentityMode, subscriptionSignature } from '../supervisor/setup.js'
import { IDENTITY_MISMATCH_REASON, POLICY_GATE_NOTICE, RuntimePolicy, attachRuntimePolicy, type PolicyNoticeDetail } from '../runtime-policy.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-trap-'))
const AYAR = loadAyarlar()
/** Built at run time: not a real key and not a key-shaped constant in the source. */
const FAKE_KEY = ['sk', 'ant', 'fake', 'g26'].join('-')
const lines = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>))
function sup(logDir: string, extraEnv?: Record<string, string>) {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  const s = new Supervisor({ ayarlar, mcp: null, logDir, syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0, ...(extraEnv ? { extraEnv } : {}) })
  const said: string[] = []
  ;(s as any).notifyVoice = async (t: string) => void said.push(t)
  return { s, said }
}
const RATE = (info: Record<string, unknown>) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', ...info } }) as any
const KEY_ENV = () => ({ ANTHROPIC_API_KEY: FAKE_KEY })
const GATEWAY_ENV = () => ({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: FAKE_KEY })
async function withEnv<T>(name: string, value: string, fn: () => Promise<T>): Promise<T> {
  const old = process.env[name]
  process.env[name] = value
  try {
    return await fn()
  } finally {
    if (old === undefined) delete process.env[name]
    else process.env[name] = old
  }
}

test('B1 layer 3: subscription signature and configured identity mode', () => {
  // Calibration from the verification run: wrong identity = subscription_type set + rate limits available;
  // a real API key = no subscription_type, rate_limits_available false.
  assert.equal(subscriptionSignature('kota', { subscription_type: 'team', rate_limits_available: true }), 'subscription_type')
  assert.equal(subscriptionSignature('kota', { subscription_type: 'max' }), 'subscription_type')
  assert.equal(subscriptionSignature('kota', { rate_limits_available: false }), null)
  assert.equal(subscriptionSignature('kota', { subscription_type: 'team', rate_limits_available: false }), null)
  assert.equal(subscriptionSignature('kota', null), null)
  for (const t of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_overage_included', 'overage']) assert.equal(subscriptionSignature('rate_limit', { rateLimitType: t }), `rate_limit_type:${t}`)
  assert.equal(subscriptionSignature('rate_limit', { status: 'allowed', isUsingOverage: false }), 'overage')
  assert.equal(subscriptionSignature('rate_limit', { status: 'allowed', resetsAt: 1 }), null)
  assert.equal(playerIdentityMode({ ayarlar: AYAR }), 'subscription')
  assert.equal(playerIdentityMode({ ayarlar: AYAR, extraEnv: KEY_ENV() }), 'api-key')
  assert.equal(playerIdentityMode({ ayarlar: AYAR, extraEnv: GATEWAY_ENV() }), 'base-url')
  const roller = { roles: { player: { provider: 'p', model: 'claude-haiku-4-5' } } }
  assert.equal(playerIdentityMode({ ayarlar: { ...AYAR, ...roller, providers: { p: { adapter: 'claude-agent', auth: 'api-key' } } } as unknown as Ayarlar }), 'api-key')
  assert.equal(playerIdentityMode({ ayarlar: { ...AYAR, ...roller, providers: { p: { adapter: 'claude-agent', auth: 'claude-login' } } } as unknown as Ayarlar }), 'subscription')
  assert.equal(playerIdentityMode({ ayarlar: { ...AYAR, ...roller, providers: { p: { adapter: 'claude-agent', baseUrl: 'http://127.0.0.1:9' } } } as unknown as Ayarlar }, {}), 'base-url')
})

test('K1 N2: base URL + subscription login + isolation switched off is a subscription player (no false trap); every other mix stays base-url', async () => {
  const roller = { roles: { player: { provider: 'p', model: 'claude-haiku-4-5' } } }
  const ayar = (p: Record<string, unknown>) => ({ ...AYAR, ...roller, providers: { p: { adapter: 'claude-agent', baseUrl: 'http://127.0.0.1:9', ...p } } }) as unknown as Ayarlar
  const HOME = { MCMATE_CLAUDE_CONFIG_DIR: 'home' }
  // Isolated (default): that child cannot see the login, so a subscription signature is a real mismatch.
  assert.equal(playerIdentityMode({ ayarlar: ayar({}) }, {}), 'base-url')
  assert.equal(playerIdentityMode({ ayarlar: ayar({ auth: 'claude-login' }) }, {}), 'base-url')
  // Isolation off on purpose and no key or token anywhere: the child uses the profile's own login.
  assert.equal(playerIdentityMode({ ayarlar: ayar({}) }, HOME), 'subscription')
  assert.equal(playerIdentityMode({ ayarlar: ayar({ auth: 'claude-login' }) }, HOME), 'subscription')
  // Any key or token keeps the strict mode.
  assert.equal(playerIdentityMode({ ayarlar: ayar({ apiKeyEnv: 'MY_GATEWAY_TOKEN' }) }, { ...HOME, MY_GATEWAY_TOKEN: FAKE_KEY }), 'base-url')
  assert.equal(playerIdentityMode({ ayarlar: ayar({ apiKeyEnv: 'MY_GATEWAY_TOKEN' }) }, HOME), 'subscription', 'a named but empty token variable sends nothing')
  assert.equal(playerIdentityMode({ ayarlar: ayar({ auth: 'api-key' }) }, HOME), 'base-url')
  assert.equal(playerIdentityMode({ ayarlar: AYAR, extraEnv: GATEWAY_ENV() }, HOME), 'base-url')
  assert.equal(playerIdentityMode({ ayarlar: ayar({}), extraEnv: KEY_ENV() }, HOME), 'base-url')
  assert.equal(playerIdentityMode({ ayarlar: AYAR, extraEnv: KEY_ENV() }, HOME), 'api-key')
  assert.equal(playerIdentityMode({ ayarlar: ayar({}) }, { ...HOME, MCMATE_IDENTITY_MODE_LEGACY: '1' }), 'base-url', 'flag: the old rule')

  // The trap itself: the subscription window of that player is expected and trips nothing.
  const run = async (legacy: boolean) => {
    const dir = tmp()
    const ayarlar = { ...ayar({}), sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
    const s = new Supervisor({ ayarlar, mcp: null, logDir: dir, syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0 })
    ;(s as any).notifyVoice = async () => {}
    await withEnv('MCMATE_CLAUDE_CONFIG_DIR', 'home', async () => {
      if (legacy) await withEnv('MCMATE_IDENTITY_MODE_LEGACY', '1', async () => void (s as any).handle(RATE({ rateLimitType: 'five_hour' })))
      else (s as any).handle(RATE({ rateLimitType: 'five_hour' }))
    })
    const tripped = s.kimlikUyusmazligi
    await s.stop()
    return { tripped, line: lines(dir).some((x) => x.t === 'kimlik_uyusmazligi') }
  }
  assert.deepEqual(await run(false), { tripped: false, line: false })
  assert.deepEqual(await run(true), { tripped: true, line: true }, 'the old rule tripped here (the false positive)')
})

test('B1 layer 3: an API-key player that reports a subscription window is stopped once (line, gate, running turn cut, no quota chatter)', async () => {
  const dir = tmp()
  const { s, said } = sup(dir, KEY_ENV())
  let interrupts = 0
  ;(s as any).q = { interrupt: async () => void interrupts++ }
  ;(s as any).state = 'busy'
  ;(s as any).handle(RATE({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 600 }))
  assert.equal(s.kimlikUyusmazligi, true)
  assert.deepEqual({ blocked: s.gate.state().blocked, reason: s.gate.state().reason }, { blocked: true, reason: IDENTITY_MISMATCH_REASON })
  assert.ok(s.gate.state().remainingMs > 3600_000, 'not the 10 minute quota wait: closed until the restart')
  assert.equal(interrupts, 1)
  assert.deepEqual(said, [], 'no "quota is full" message for a wrong identity')
  ;(s as any).handle(RATE({ rateLimitType: 'seven_day' }))
  assert.equal(interrupts, 1)
  assert.ok(POLICY_GATE_NOTICE[IDENTITY_MISMATCH_REASON], 'a waiting friend gets a model-free answer')
  await s.stop()
  const l = lines(dir).filter((x) => x.t === 'kimlik_uyusmazligi')
  assert.deepEqual(l.map((x) => ({ kaynak: x.kaynak, kip: x.kip, imza: x.imza })), [{ kaynak: 'rate_limit', kip: 'api-key', imza: 'rate_limit_type:five_hour' }])
  assert.equal(JSON.stringify(lines(dir)).includes(FAKE_KEY), false)
})

test('B1 layer 3: the usage answer (kota) trips the trap for a gateway player; a real key answer does not', async () => {
  const dir = tmp()
  const { s } = sup(dir, GATEWAY_ENV())
  const usage = (r: unknown) => ({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => r, interrupt: async () => {} })
  ;(s as any).q = usage({ rate_limits_available: false })
  await s.kotaOku(Date.now())
  assert.equal(s.kimlikUyusmazligi, false)
  ;(s as any).q = usage({ subscription_type: 'team', rate_limits_available: true, rate_limits: { five_hour: { utilization: 12 } } })
  await s.kotaOku(Date.now() + 2 * 3600_000)
  assert.equal(s.kimlikUyusmazligi, true)
  assert.equal(s.gate.state().reason, IDENTITY_MISMATCH_REASON)
  await s.stop()
  const l = lines(dir)
  assert.deepEqual(l.filter((x) => x.t === 'kimlik_uyusmazligi').map((x) => ({ kaynak: x.kaynak, kip: x.kip, imza: x.imza })), [{ kaynak: 'kota', kip: 'base-url', imza: 'subscription_type' }])
  assert.equal(l.filter((x) => x.t === 'kota').length, 2)
})

test('B1 layer 3: never fires for a subscription player; MCMATE_IDENTITY_TRAP=0 turns it off', async () => {
  const dir = tmp()
  const { s, said } = sup(dir)
  ;(s as any).handle(RATE({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 600 }))
  assert.equal(s.kimlikUyusmazligi, false)
  assert.match(s.gate.state().reason, /^kota/)
  assert.equal(said.length, 1, 'the normal quota notice')
  await s.stop()
  assert.equal(lines(dir).some((x) => x.t === 'kimlik_uyusmazligi'), false)
  const dir2 = tmp()
  await withEnv('MCMATE_IDENTITY_TRAP', '0', async () => {
    const k = sup(dir2, KEY_ENV())
    ;(k.s as any).handle(RATE({ rateLimitType: 'five_hour' }))
    assert.equal(k.s.kimlikUyusmazligi, false)
    assert.equal(k.s.gate.state().blocked, false)
    await k.s.stop()
  })
  assert.equal(lines(dir2).some((x) => x.t === 'kimlik_uyusmazligi'), false)
})

test('B1 layer 3: the runtime policy treats the line like a budget limit (owner notice once; onLimit=stop stops)', async () => {
  for (const onLimit of ['pause', 'stop'] as const) {
    const out: Record<string, unknown>[] = []
    const blocks: [number, string][] = []
    const host = { write: (o: Record<string, unknown>) => void out.push(o), gate: { blockFor: (ms: number, r: string) => void blocks.push([ms, r]) } }
    const p = new RuntimePolicy({ onLimit, persistTranscripts: true, logLevel: 'normal' }, {})
    assert.equal(p.gating, false, 'nothing configured: no gate rule before the trap')
    const notes: Array<[string, PolicyNoticeDetail]> = []
    const stops: string[] = []
    const detach = attachRuntimePolicy(host, p, { onStop: (r) => void stops.push(r), notify: (t, d) => void notes.push([t, d]), tickMs: 5, env: {} })
    host.write({ t: 'kimlik_uyusmazligi', kaynak: 'kota', kip: 'api-key', imza: 'subscription_type' })
    host.write({ t: 'kimlik_uyusmazligi', kaynak: 'kota', kip: 'api-key', imza: 'subscription_type' })
    await new Promise((r) => setTimeout(r, 40))
    detach()
    assert.equal(p.block()?.kind, 'identityMismatch')
    assert.equal(notes.length, 1)
    assert.equal(notes[0]![1].kind, 'identityMismatch')
    assert.match(notes[0]![1].owner, /abonelik/)
    assert.doesNotMatch(notes[0]![0], /abonelik|API/)
    assert.ok(blocks.length >= 1 && blocks.every(([, r]) => r === IDENTITY_MISMATCH_REASON))
    assert.ok(out.some((l) => l.t === 'calisma_siniri' && l.neden === 'identityMismatch'))
    if (onLimit === 'stop') assert.equal(stops.length, 1)
    else {
      assert.equal(stops.length, 0)
      assert.ok(blocks.length >= 2, 'the slice timer started late and keeps the gate closed')
    }
  }
  // Flag: the policy ignores the line.
  const off = new RuntimePolicy({ onLimit: 'pause', persistTranscripts: true, logLevel: 'normal' }, { MCMATE_IDENTITY_TRAP: '0' })
  off.observe({ t: 'kimlik_uyusmazligi' })
  assert.equal(off.block(), null)
})
