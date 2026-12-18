// Release fix 26: player session resume.
//  - B1 layer 2: the transcript is looked up in the Claude config folder the player child really uses.
//  - Y14: a stored session is resumed only in the context it was created under (record v2 + context digest).
//  - Record faults (unreadable, corrupt, not writable, not deletable) are reported instead of being swallowed.
// Fake player query only: no SDK / CLI process, no model, no network. Every path lives under os.tmpdir().
import './fixtures/settings-fixture.js'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, setInstallSettings, type Ayarlar } from '../config.js'
import { Supervisor, buildOptions, buildSystemPrompt } from '../supervisor.js'
import type { SupervisorConfig } from '../supervisor/setup.js'
import { Gate } from '../gate.js'
import { parseSettings } from '../settings/schema.js'
import { TEST_SETTINGS, TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import {
  devamKarari,
  oturumKaydiDurumu,
  oturumKaydiOku,
  oturumKaydiSil,
  oturumKaydiYaz,
  sessionContextCheckEnabled,
  sessionContextDigest,
  transkriptBoyutu,
  urlHost,
  type SessionContext,
  type SessionContextDigest,
} from '../player-session.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const AYAR = loadAyarlar()
const MODEL = 'claude-haiku-5-5'
const ID1 = '11111111-2222-3333-4444-555555555555'
const ID2 = '66666666-7777-8888-9999-000000000000'
/** A key-shaped value that is no real key (assembled at run time). */
const FAKE_KEY = ['sk', 'ant', 'fake', 'x'.repeat(24)].join('-')

/** A bot folder for one test: the supervisor reads <botDir>/CLAUDE.md for the system prompt. */
function botDir(text = 'Test bot {{BOT_ADI}}.\n'): string {
  const d = path.join(tmp('g26-bot-'), 'bot')
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'CLAUDE.md'), text)
  return d
}
/** Transcript in the OS profile's own Claude folder (subscription login). */
function profilTranskript(profil: string, id: string, bayt = 1000): void {
  const d = path.join(profil, '.claude', 'projects', 'test-bot-project')
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, `${id}.jsonl`), 'x'.repeat(bayt))
}
/** Transcript in an isolated Claude config folder (key / gateway login). */
function configTranskript(configDir: string, id: string, bayt = 1000): void {
  const d = path.join(configDir, 'projects', 'test-bot-project')
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, `${id}.jsonl`), 'x'.repeat(bayt))
}

const ayar = (ek: Partial<Ayarlar> = {}): Ayarlar =>
  ({ ...AYAR, model: MODEL, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] }, ...ek }) as Ayarlar

type Kos = { s: Supervisor; opts: any[]; satirlar: Record<string, unknown>[]; cfg: SupervisorConfig }
/** A supervisor with a fake player query; its log lines are also collected in `satirlar`. */
function sup(o: { file?: string; profil: string; bot: string; ayar?: Partial<Ayarlar>; cfg?: Partial<SupervisorConfig>; adim?: (n: number, opts: any) => AsyncGenerator<any> }): Kos {
  const opts: any[] = []
  const cfg: SupervisorConfig = {
    ayarlar: ayar(o.ayar),
    mcp: null,
    logDir: tmp('g26-log-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: 0,
    ...(o.file ? { oturumDosyasi: o.file } : {}),
    oturumProfilDir: o.profil,
    botDir: o.bot,
    oyuncuSorgusu: (p) => {
      opts.push(p.options)
      const adim = o.adim ?? (async function* () {})
      return Object.assign(adim(opts.length, p.options), { interrupt: async () => {}, close() {} }) as any
    },
    ...(o.cfg ?? {}),
  }
  const s = new Supervisor(cfg)
  ;(s as any).gate = new Gate(1, 5)
  const satirlar: Record<string, unknown>[] = []
  const yaz = s.write.bind(s)
  s.write = (x: Record<string, unknown>) => {
    satirlar.push(x)
    yaz(x)
  }
  return { s, opts, satirlar, cfg }
}
/**
 * Starts the query loop. Every started supervisor is stopped when the file ends, also after a failed assertion:
 * a loop left running would keep the test process alive.
 */
const kosan: Supervisor[] = []
after(async () => {
  for (const s of kosan) await s.stop()
})
function baslat(k: Kos): Promise<void> {
  kosan.push(k.s)
  return k.s.run()
}
/** Closes the log of a supervisor that never ran (run() was not called, so stop() is not needed). */
async function kapat(k: Kos): Promise<void> {
  const s = k.s as any
  s.logKapandi = true
  if (s.log) await new Promise<void>((r) => s.log.end(() => r()))
}
const baglam = (k: Kos): SessionContextDigest => (k.s as any).sessionContextNow()
/** Start-up decision without the query loop: the `oturum_devam` line it wrote. */
function hazirla(k: Kos): Record<string, any> {
  const once = k.satirlar.length
  ;(k.s as any).oturumDevamHazirla()
  return (k.satirlar.slice(once).find((x) => x.t === 'oturum_devam') ?? {}) as Record<string, any>
}
const degisen = (a: SessionContextDigest, b: SessionContextDigest) => Object.keys(a.fields).filter((f) => a.fields[f] !== b.fields[f]).sort()
const INIT = (id: string) => ({ type: 'system', subtype: 'init', session_id: id, model: MODEL, tools: [], mcp_servers: [] })
const RESULT = (usd: number, id: string) => ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: usd, usage: {}, session_id: id, modelUsage: { [MODEL]: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: usd } } })
async function bekle(f: () => boolean, ms = 5000) {
  for (let t = 0; t < ms && !f(); t += 20) await sleep(20)
}
async function ortamla<T>(degerler: Record<string, string | undefined>, f: () => T | Promise<T>): Promise<T> {
  const eski: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(degerler)) {
    eski[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await f()
  } finally {
    for (const [k, v] of Object.entries(eski)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const CTX: SessionContext = {
  profile: 'yerel',
  serverHost: '127.0.0.1',
  serverPort: '25565',
  botName: 'Botley',
  ownerName: 'OwnerMc',
  provider: 'anthropic',
  adapter: 'claude-agent',
  auth: 'api-key',
  baseUrlHost: '',
  configDir: '',
  promptDigest: sha256('prompt'),
}

// ---------------------------------------------------------------------------------------------
// player-session.ts
// ---------------------------------------------------------------------------------------------

test('G26 B1 layer 2: the transcript is looked up in <configDir>/projects when a config folder is given, else in the profile', () => {
  const profil = tmp('g26-prof-')
  const izole = tmp('g26-cfg-')
  const file = path.join(tmp('g26-rec-'), '.runtime', 'player-session.json')
  const cwd = botDir()
  assert.equal(oturumKaydiYaz(file, { sessionId: ID1, cwd, model: MODEL }), true)
  const o = { cwd, model: MODEL, profilDir: profil, enCokBayt: 5000 }

  // Isolated login: a transcript that exists only in the OS profile is not the child's transcript.
  profilTranskript(profil, ID1, 700)
  assert.equal(transkriptBoyutu(ID1, profil), 700, 'subscription login: the profile folder, as before')
  assert.equal(transkriptBoyutu(ID1, profil, izole), null)
  assert.equal(devamKarari(file, { ...o, configDir: izole }).neden, 'transkript_yok')
  assert.equal(devamKarari(file, o).neden, 'tamam', 'no config folder: old lookup')

  // The transcript the child wrote into the isolated folder is found, with its own size.
  configTranskript(izole, ID1, 1200)
  assert.equal(transkriptBoyutu(ID1, profil, izole), 1200)
  assert.deepEqual({ neden: devamKarari(file, { ...o, configDir: izole }).neden, bayt: devamKarari(file, { ...o, configDir: izole }).bayt }, { neden: 'tamam', bayt: 1200 })
  assert.equal(devamKarari(file, { ...o, configDir: izole, enCokBayt: 1000 }).neden, 'transkript_buyuk')
  assert.equal(transkriptBoyutu('../x', profil, izole), null, 'no path injection through the id')
})

test('G26 Y14: context digest is canonical, changes with every field and never carries a URL secret', () => {
  const a = sessionContextDigest(CTX)
  assert.match(a.digest, /^[0-9a-f]{64}$/)
  // Key order does not matter.
  const ters = Object.fromEntries(Object.entries(CTX).reverse()) as unknown as SessionContext
  assert.deepEqual(sessionContextDigest(ters), a)
  for (const f of Object.keys(CTX) as (keyof SessionContext)[]) {
    const b = sessionContextDigest({ ...CTX, [f]: `${CTX[f]}x` })
    assert.notEqual(b.digest, a.digest, f)
    assert.deepEqual(degisen(a, b), [f], `only ${f} is reported as changed`)
  }
  // Endpoint host only: user info, path and query (where a token could sit) are dropped; unparsable text is a fixed marker.
  assert.equal(urlHost(undefined), '')
  assert.equal(urlHost('  '), '')
  assert.equal(urlHost(`https://user:${FAKE_KEY}@GW.Example.test:8443/v1?api_key=${FAKE_KEY}`), 'gw.example.test:8443')
  assert.equal(urlHost('http://127.0.0.1:40001', { port: false }), '127.0.0.1')
  assert.equal(urlHost(`not a url ${FAKE_KEY}`), 'invalid-url')
  assert.equal(sessionContextCheckEnabled({}), true)
  assert.equal(sessionContextCheckEnabled({ MCMATE_SESSION_CONTEXT_CHECK: '0' }), false)
  assert.equal(sessionContextCheckEnabled({ MCMATE_SESSION_CONTEXT_CHECK: '1' }), true)
})

test('G26 Y14: devamKarari resumes only in the recorded context; a v1 record and a record without digest start a new session', () => {
  const profil = tmp('g26-prof-')
  const file = path.join(tmp('g26-rec-'), 'player-session.json')
  const cwd = botDir()
  const simdi = sessionContextDigest(CTX)
  const o = { cwd, model: MODEL, profilDir: profil, enCokBayt: 0 }
  profilTranskript(profil, ID1)
  oturumKaydiYaz(file, { sessionId: ID1, cwd, model: MODEL, totalCostUsd: 0.3, baglam: simdi.digest, baglamAlanlari: simdi.fields })
  assert.equal(oturumKaydiOku(file)?.v, 2)
  assert.equal(oturumKaydiOku(file)?.baglam, simdi.digest)

  assert.equal(devamKarari(file, { ...o, baglam: simdi }).neden, 'tamam')
  for (const f of ['serverHost', 'serverPort', 'profile', 'botName', 'ownerName', 'provider', 'adapter', 'auth', 'baseUrlHost', 'configDir', 'promptDigest'] as (keyof SessionContext)[]) {
    const k = devamKarari(file, { ...o, baglam: sessionContextDigest({ ...CTX, [f]: 'changed' }) })
    assert.deepEqual({ neden: k.neden, degisen: k.degisen, kayit: k.kayit }, { neden: 'baglam_farkli', degisen: [f], kayit: undefined }, f)
  }
  // The check is on but the context is unknown: nothing is resumed (fail closed).
  assert.deepEqual(devamKarari(file, { ...o, baglam: null }), { neden: 'baglam_farkli', degisen: ['context-unknown'] })
  // Folder and model are still checked first.
  assert.equal(devamKarari(file, { ...o, model: 'claude-sonnet-5-5', baglam: simdi }).neden, 'model_farkli')

  // A record from before the fix (v1): refused once by the check, accepted without it.
  fs.writeFileSync(file, JSON.stringify({ v: 1, sessionId: ID1, cwd, model: MODEL, savedAt: new Date(0).toISOString(), totalCostUsd: 0.3 }))
  assert.deepEqual(devamKarari(file, { ...o, baglam: simdi }), { neden: 'baglam_farkli', degisen: ['record-v1'] })
  assert.equal(devamKarari(file, o).neden, 'tamam', 'no context given (check off): behaviour from before the fix')
  // A v1 record cannot smuggle a digest in, and a malformed digest counts as none.
  fs.writeFileSync(file, JSON.stringify({ v: 1, sessionId: ID1, cwd, model: MODEL, baglam: simdi.digest }))
  assert.equal(devamKarari(file, { ...o, baglam: simdi }).neden, 'baglam_farkli')
  fs.writeFileSync(file, JSON.stringify({ v: 2, sessionId: ID1, cwd, model: MODEL, baglam: 'abc' }))
  assert.deepEqual(devamKarari(file, { ...o, baglam: simdi }), { neden: 'baglam_farkli', degisen: ['record-without-context'] })
  oturumKaydiYaz(file, { sessionId: ID1, cwd, model: MODEL, baglam: 'not-a-digest', baglamAlanlari: { a: 'b' } })
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['cwd', 'model', 'savedAt', 'sessionId', 'v'], 'a malformed digest is not written')
})

test('G26: record faults are told apart from "no record"; write refuses a bad id; delete reports a leftover', () => {
  const dir = tmp('g26-rec-')
  const file = path.join(dir, 'player-session.json')
  assert.deepEqual(oturumKaydiDurumu(file), { kayit: null }, 'missing file: no fault')
  fs.writeFileSync(file, '{broken')
  assert.deepEqual(oturumKaydiDurumu(file), { kayit: null, sorun: 'corrupt' })
  fs.writeFileSync(file, JSON.stringify({ v: 3, sessionId: ID1, cwd: dir, model: MODEL }))
  assert.deepEqual(oturumKaydiDurumu(file), { kayit: null, sorun: 'invalid-shape' }, 'a version this build does not know')
  fs.writeFileSync(file, JSON.stringify({ v: 2, sessionId: '../../x', cwd: dir, model: MODEL }))
  assert.deepEqual(oturumKaydiDurumu(file), { kayit: null, sorun: 'invalid-shape' })
  fs.writeFileSync(file, 'null')
  assert.deepEqual(oturumKaydiDurumu(file), { kayit: null, sorun: 'invalid-shape' })
  // A folder where the file should be: it exists but cannot be read.
  const klasor = path.join(dir, 'as-folder.json')
  fs.mkdirSync(klasor)
  fs.writeFileSync(path.join(klasor, 'keep'), 'x')
  assert.deepEqual(oturumKaydiDurumu(klasor), { kayit: null, sorun: 'unreadable' })
  assert.deepEqual(devamKarari(klasor, { cwd: dir, model: MODEL, profilDir: dir, enCokBayt: 0 }), { neden: 'kayit_yok', kayitSorunu: 'unreadable' })

  assert.equal(oturumKaydiYaz(file, { sessionId: '../x', cwd: dir, model: MODEL }), false)
  assert.equal(oturumKaydiSil(file), null)
  assert.equal(fs.existsSync(file), false)
  assert.equal(oturumKaydiSil(file), null, 'already gone: fine')
  assert.equal(typeof oturumKaydiSil(klasor), 'string', 'a record that could not be deleted is reported')
  assert.equal(fs.existsSync(klasor), true)
})

// ---------------------------------------------------------------------------------------------
// supervisor/base.ts
// ---------------------------------------------------------------------------------------------

test('G26 Y14: the supervisor derives the context from its config; it matches the prompt buildOptions() sends and holds no secret or date', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const a = sup({ profil, bot })
  try {
    const c = baglam(a)
    const istem = (buildOptions(a.cfg, { botServer: {} as any, hooks: {} }).systemPrompt as { prompt: string[] }).prompt
    assert.match(istem[0]!, /Test bot Botley\./)
    assert.deepEqual(
      c,
      sessionContextDigest({ profile: 'yok', serverHost: '', serverPort: '', botName: 'Botley', ownerName: 'OwnerMc', provider: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', baseUrlHost: '', configDir: '', promptDigest: sha256(istem[0]!) }),
      'static prompt part, subscription login, no MCP',
    )
    // The session start time is in the dynamic part only.
    const p1 = buildSystemPrompt(bot, new Date(0), 'Botley', [])
    const p2 = buildSystemPrompt(bot, new Date(86_400_000 * 400), 'Botley', [])
    assert.equal(p1[0], p2[0])
    assert.notEqual(p1.at(-1), p2.at(-1))
    assert.deepEqual(baglam(a), c, 'stable from call to call')

    // Keys in the environment or in the child's extra env, and a token inside an endpoint URL, do not move the digest.
    const gizli = sup({ profil, bot, cfg: { extraEnv: { ANTHROPIC_AUTH_TOKEN: FAKE_KEY, ANTHROPIC_BASE_URL: 'http://127.0.0.1:40001' } } })
    const gizli2 = sup({ profil, bot, cfg: { extraEnv: { ANTHROPIC_AUTH_TOKEN: `${FAKE_KEY}2`, ANTHROPIC_BASE_URL: `http://user:${FAKE_KEY}@127.0.0.1:40002/x?token=${FAKE_KEY}` } } })
    const g1 = baglam(gizli)
    assert.deepEqual(baglam(gizli2), g1, 'another key and another loopback gateway port: same context')
    assert.deepEqual(degisen(c, g1), ['baseUrlHost'])
    assert.deepEqual(await ortamla({ ANTHROPIC_API_KEY: FAKE_KEY }, () => baglam(a)), c)
    await kapat(gizli)
    await kapat(gizli2)
  } finally {
    await kapat(a)
  }
})

test('G26 Y14: a changed server, profile, bot, owner, provider, login, endpoint, config folder or prompt starts a new session with a zero cost base', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const dir = tmp('g26-rec-')
  const file = path.join(dir, 'player-session.json')
  const yerel = (env: Record<string, string> = {}, ad = 'yerel') => ({ profil: { ad, komut: 'node', argumanlar: [], env: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', ...env } } })
  const acik: Kos[] = []
  const yeni = (o: Partial<Parameters<typeof sup>[0]> = {}) => {
    const k = sup({ file, profil, bot, cfg: { mcp: yerel() }, ...o })
    acik.push(k)
    return k
  }
  try {
    // The record of a session created in the base context, with 0.30 USD spent so far.
    const taban = yeni()
    const c0 = baglam(taban)
    oturumKaydiYaz(file, { sessionId: ID1, cwd: bot, model: MODEL, totalCostUsd: 0.3, baglam: c0.digest, baglamAlanlari: c0.fields })
    profilTranskript(profil, ID1)

    // Same context: resumed, and the cost counter continues from the recorded total.
    const d0 = hazirla(taban)
    assert.deepEqual({ neden: d0.neden, resume: d0.resume }, { neden: 'tamam', resume: ID1 })
    assert.equal(taban.s.sessionId, ID1)
    assert.equal(Number((taban.s as any).maliyet.fark(0.35).toFixed(6)), 0.05)

    const p = AYAR.providers!.anthropic!
    const durumlar: [string, () => Kos | Promise<Kos>, string[]][] = [
      ['server port', () => yeni({ cfg: { mcp: yerel({ MINECRAFT_PORT: '25566' }) } }), ['serverPort']],
      ['server host', () => yeni({ cfg: { mcp: yerel({ MINECRAFT_HOST: 'play.example.test' }) } }), ['serverHost']],
      ['profile name', () => yeni({ cfg: { mcp: yerel({}, 'uzak') } }), ['profile']],
      ['no MCP at all', () => yeni({ cfg: { mcp: null } }), ['profile', 'serverHost', 'serverPort']],
      ['bot name', () => yeni({ cfg: { mcp: yerel(), botAdi: 'Botley2' } }), ['botName', 'promptDigest']],
      ['provider id', () => yeni({ ayar: { roles: { ...AYAR.roles, player: { ...AYAR.roles!.player!, provider: 'other' } }, providers: { ...AYAR.providers, other: p } } as Partial<Ayarlar> }), ['provider']],
      ['login mode', () => ortamla({ MCMATE_CLAUDE_CONFIG_DIR: 'home' }, () => yeni({ ayar: { providers: { ...AYAR.providers, anthropic: { ...p, auth: 'api-key' } } } as Partial<Ayarlar> })), ['auth']],
      ['endpoint', () => ortamla({ MCMATE_CLAUDE_CONFIG_DIR: 'home' }, () => yeni({ ayar: { providers: { ...AYAR.providers, anthropic: { ...p, baseUrl: 'https://gw.example.test/v1' } } } as Partial<Ayarlar> })), ['baseUrlHost']],
      ['config folder', () => yeni({ cfg: { mcp: yerel(), extraEnv: { CLAUDE_CONFIG_DIR: tmp('g26-cfg-') } } }), ['configDir']],
      ['autonomy goals in the prompt', () => yeni({ ayar: { otonom: { acik: true, boslukSn: 20, hedefler: ['new goal'] } } as Partial<Ayarlar> }), ['promptDigest']],
    ]
    for (const [ad, kur, beklenen] of durumlar) {
      const k = await kur()
      // The login / endpoint cases need the same flag while the decision is taken (it selects the config folder).
      const d = await ortamla(ad === 'login mode' || ad === 'endpoint' ? { MCMATE_CLAUDE_CONFIG_DIR: 'home' } : {}, () => hazirla(k))
      assert.deepEqual({ neden: d.neden, degisen: d.degisen, resume: d.resume }, { neden: 'baglam_farkli', degisen: beklenen, resume: undefined }, ad)
      assert.equal(k.s.sessionId, undefined, `${ad}: new session`)
      assert.equal((k.s as any).maliyet.fark(0.35), 0.35, `${ad}: the cost counter does not start from the old session's total`)
    }

    // Isolating the login (key mode without the 'home' flag) changes the config folder as well.
    const izole = tmp('g26-cfg-')
    await ortamla({ MCMATE_CLAUDE_CONFIG_DIR: izole }, async () => {
      const k = yeni({ ayar: { providers: { ...AYAR.providers, anthropic: { ...p, auth: 'api-key' } } } as Partial<Ayarlar> })
      assert.deepEqual(hazirla(k).degisen, ['auth', 'configDir'])
    })

    // Owner (install settings).
    setInstallSettings(parseSettings({ ...TEST_SETTINGS_INPUT, owner: { ...TEST_SETTINGS_INPUT.owner, minecraftName: 'OtherOwner', forbiddenAccounts: ['OtherOwner'] } }, 'test settings'))
    try {
      assert.deepEqual(hazirla(yeni()).degisen, ['ownerName'])
    } finally {
      setInstallSettings(TEST_SETTINGS)
    }

    // The bot instructions file (static system prompt).
    fs.writeFileSync(path.join(bot, 'CLAUDE.md'), 'Test bot {{BOT_ADI}}. New rule.\n')
    const istem = yeni()
    assert.deepEqual(hazirla(istem).degisen, ['promptDigest'])
    // Rollback flag: the old decision (folder + model + transcript) resumes the session in the changed context.
    await ortamla({ MCMATE_SESSION_CONTEXT_CHECK: '0' }, () => {
      const k = yeni()
      const d = hazirla(k)
      assert.deepEqual({ neden: d.neden, resume: d.resume, degisen: d.degisen }, { neden: 'tamam', resume: ID1, degisen: undefined })
      assert.equal(k.s.sessionId, ID1)
    })
  } finally {
    for (const k of acik) await kapat(k)
    // Leave the module-level profile state as a supervisor without MCP sets it.
    await kapat(sup({ profil, bot }))
  }
})

test('G26 B1 layer 2: a key player resumes from the isolated config folder (settings path), not from the profile; subscription keeps the profile', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const izole = tmp('g26-cfg-')
  const file = path.join(tmp('g26-rec-'), 'player-session.json')
  const p = AYAR.providers!.anthropic!
  const anahtarli = { providers: { ...AYAR.providers, anthropic: { ...p, auth: 'api-key' } } } as Partial<Ayarlar>
  const acik: Kos[] = []
  try {
    await ortamla({ MCMATE_CLAUDE_CONFIG_DIR: izole }, () => {
      const a = sup({ file, profil, bot, ayar: anahtarli })
      acik.push(a)
      const c = baglam(a)
      oturumKaydiYaz(file, { sessionId: ID1, cwd: bot, model: MODEL, baglam: c.digest, baglamAlanlari: c.fields })
      // The transcript exists only in the OS profile: that is the subscription's, not this child's.
      profilTranskript(profil, ID1)
      assert.equal(hazirla(a).neden, 'transkript_yok')
      assert.equal(a.s.sessionId, undefined)
      // The child's own transcript in the isolated folder: resumed.
      configTranskript(izole, ID1)
      const b = sup({ file, profil, bot, ayar: anahtarli })
      acik.push(b)
      const d = hazirla(b)
      assert.deepEqual({ neden: d.neden, resume: d.resume }, { neden: 'tamam', resume: ID1 })
    })
    // Subscription login (fixture default): the profile's own folder, as before the fix.
    const file2 = path.join(tmp('g26-rec-'), 'player-session.json')
    const izole2 = tmp('g26-cfg-')
    const abone = sup({ file: file2, profil, bot })
    acik.push(abone)
    const c2 = baglam(abone)
    assert.equal(degisen(c2, sessionContextDigest({ ...CTX })).includes('configDir'), false, "subscription: config folder is the profile's own ('')")
    oturumKaydiYaz(file2, { sessionId: ID2, cwd: bot, model: MODEL, baglam: c2.digest, baglamAlanlari: c2.fields })
    configTranskript(izole2, ID2)
    await ortamla({ MCMATE_CLAUDE_CONFIG_DIR: izole2 }, () => assert.equal(hazirla(abone).neden, 'transkript_yok', 'the override folder is not used for a subscription login'))
    profilTranskript(profil, ID2)
    const abone2 = sup({ file: file2, profil, bot })
    acik.push(abone2)
    assert.deepEqual({ neden: hazirla(abone2).neden, id: abone2.s.sessionId }, { neden: 'tamam', id: ID2 })
  } finally {
    for (const k of acik) await kapat(k)
  }
})

test('G26 B1 layer 2 + Y14 (query loop): isolated folder resume keeps the cost base; a changed prompt opens a new session counted from zero', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const izole = tmp('g26-cfg-')
  const file = path.join(tmp('g26-rec-'), '.runtime', 'player-session.json')
  const cfg = { extraEnv: { CLAUDE_CONFIG_DIR: izole } }
  const sonuc = (k: Kos) => k.satirlar.find((x) => x.t === 'sonuc') as Record<string, any> | undefined

  // 1st process: new session; the record is v2 and carries the context digest.
  const a = sup({ file, profil, bot, cfg, adim: async function* () { yield INIT(ID1); yield RESULT(0.3, ID1); await sleep(10_000) } })
  const d1 = baslat(a)
  await bekle(() => oturumKaydiOku(file)?.totalCostUsd === 0.3)
  assert.equal(a.opts[0].resume, undefined)
  assert.equal(a.opts[0].env.CLAUDE_CONFIG_DIR, izole, 'the child runs with the isolated folder')
  assert.deepEqual({ v: oturumKaydiOku(file)?.v, baglam: oturumKaydiOku(file)?.baglam }, { v: 2, baglam: baglam(a).digest })
  await a.s.stop()
  await Promise.race([d1, sleep(3000)])

  // 2nd process: the transcript is where the child wrote it (and only there) → resume, 0.35 cumulative → 0.05 for this turn.
  configTranskript(izole, ID1)
  const b = sup({ file, profil, bot, cfg, adim: async function* () { yield INIT(ID1); yield RESULT(0.35, ID1); await sleep(10_000) } })
  const d2 = baslat(b)
  await bekle(() => !!sonuc(b))
  assert.equal(b.opts[0].resume, ID1)
  assert.equal(sonuc(b)?.usdFark, 0.05)
  await b.s.stop()
  await Promise.race([d2, sleep(3000)])

  // 3rd process: the bot instructions changed → not resumed; the new session's first result counts in full.
  fs.writeFileSync(path.join(bot, 'CLAUDE.md'), 'Test bot {{BOT_ADI}}. Different instructions.\n')
  const c = sup({ file, profil, bot, cfg, adim: async function* () { yield INIT(ID2); yield RESULT(0.07, ID2); await sleep(10_000) } })
  const d3 = baslat(c)
  await bekle(() => !!sonuc(c))
  assert.equal(c.opts[0].resume, undefined)
  const dv = c.satirlar.find((x) => x.t === 'oturum_devam') as Record<string, any>
  assert.deepEqual({ neden: dv.neden, degisen: dv.degisen }, { neden: 'baglam_farkli', degisen: ['promptDigest'] })
  assert.equal(sonuc(c)?.usdFark, 0.07, 'cost base is zero for the new session')
  assert.deepEqual({ id: oturumKaydiOku(file)?.sessionId, baglam: oturumKaydiOku(file)?.baglam }, { id: ID2, baglam: baglam(c).digest })
  // The record never holds the context values themselves, only digests.
  const metin = fs.readFileSync(file, 'utf8')
  for (const deger of ['OwnerMc', 'Botley', izole]) assert.equal(metin.includes(deger), false, `record does not contain ${deger}`)
  await c.s.stop()
  await Promise.race([d3, sleep(3000)])
})

test('G26 Y14: a context that changes while the session is being created leaves the record without digest (next start: new session)', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const file = path.join(tmp('g26-rec-'), 'player-session.json')
  // The instructions file is rewritten after start-up and before the session reports its id.
  const a = sup({
    file,
    profil,
    bot,
    adim: async function* () {
      fs.writeFileSync(path.join(bot, 'CLAUDE.md'), 'Test bot {{BOT_ADI}}. Edited during start.\n')
      yield INIT(ID1)
      yield RESULT(0.01, ID1)
      await sleep(10_000)
    },
  })
  const d = baslat(a)
  await bekle(() => oturumKaydiOku(file)?.totalCostUsd === 0.01)
  assert.equal(oturumKaydiOku(file)?.sessionId, ID1)
  assert.equal(oturumKaydiOku(file)?.baglam, undefined, 'which prompt the session got is not known: no digest')
  assert.equal(a.satirlar.filter((x) => x.t === 'oturum_baglam').length, 1)
  await a.s.stop()
  await Promise.race([d, sleep(3000)])
  profilTranskript(profil, ID1)
  const b = sup({ file, profil, bot })
  assert.deepEqual(hazirla(b).degisen, ['record-without-context'])
  assert.equal(b.s.sessionId, undefined)
  await kapat(b)
})

test('G26 Y14 rollback: MCMATE_SESSION_CONTEXT_CHECK=0 resumes a v1 record and writes no digest; switching the check back on starts one new session', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const file = path.join(tmp('g26-rec-'), 'player-session.json')
  const acik: Kos[] = []
  const yeni = () => {
    const k = sup({ file, profil, bot })
    acik.push(k)
    return k
  }
  try {
    fs.writeFileSync(file, JSON.stringify({ v: 1, sessionId: ID1, cwd: bot, model: MODEL, savedAt: new Date(0).toISOString(), totalCostUsd: 0.3 }))
    profilTranskript(profil, ID1)
    profilTranskript(profil, ID2)

    // Default: the v1 record is refused (once).
    assert.deepEqual(hazirla(yeni()).degisen, ['record-v1'])

    await ortamla({ MCMATE_SESSION_CONTEXT_CHECK: '0' }, () => {
      const k = yeni()
      assert.equal(hazirla(k).neden, 'tamam')
      assert.equal(Number((k.s as any).maliyet.fark(0.4).toFixed(6)), 0.1, 'old behaviour: cost base from the record')
      ;(k.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.4 })
      const r = oturumKaydiOku(file)
      assert.deepEqual({ v: r?.v, id: r?.sessionId, usd: r?.totalCostUsd, baglam: r?.baglam }, { v: 2, id: ID1, usd: 0.4, baglam: undefined })
    })

    // Check back on: the record written without it is not trusted.
    const k = yeni()
    assert.deepEqual(hazirla(k).degisen, ['record-without-context'])
    // The new session's record carries the digest, and the following start resumes it.
    k.s.sessionId = ID2
    ;(k.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.02 })
    assert.equal(oturumKaydiOku(file)?.baglam, baglam(k).digest)
    const sonraki = yeni()
    assert.deepEqual({ neden: hazirla(sonraki).neden, id: sonraki.s.sessionId }, { neden: 'tamam', id: ID2 })
  } finally {
    for (const k of acik) await kapat(k)
  }
})

test('G26: an unusable record means a new session and a log line; a record that cannot be written or deleted is reported once', async () => {
  const profil = tmp('g26-prof-')
  const bot = botDir()
  const dir = tmp('g26-rec-')
  const acik: Kos[] = []
  const uyarilar: string[] = []
  const eskiUyari = console.warn
  console.warn = (...a: unknown[]) => void uyarilar.push(a.join(' '))
  try {
    // Corrupt record.
    const bozuk = path.join(dir, 'corrupt.json')
    fs.writeFileSync(bozuk, '{broken')
    const a = sup({ file: bozuk, profil, bot })
    acik.push(a)
    const d = hazirla(a)
    assert.deepEqual({ neden: d.neden, kayitSorunu: d.kayitSorunu }, { neden: 'kayit_yok', kayitSorunu: 'corrupt' })
    assert.deepEqual(a.satirlar.filter((x) => x.t === 'oturum_kayit_hata').map((x) => ({ asama: x.asama, msg: x.msg })), [{ asama: 'read', msg: 'corrupt' }])
    assert.equal(a.s.sessionId, undefined)
    // The next session replaces the corrupt file.
    a.s.sessionId = ID1
    ;(a.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.01 })
    assert.equal(oturumKaydiOku(bozuk)?.sessionId, ID1)

    // A missing record is not a fault.
    const yok = sup({ file: path.join(dir, 'none.json'), profil, bot })
    acik.push(yok)
    assert.deepEqual(hazirla(yok), { t: 'oturum_devam', neden: 'kayit_yok' })
    assert.equal(yok.satirlar.some((x) => x.t === 'oturum_kayit_hata'), false)

    // Not writable: the parent "folder" is a file. One line and one console warning for the streak, not one per turn.
    const engel = path.join(dir, 'blocker')
    fs.writeFileSync(engel, 'x')
    const iyi = path.join(dir, 'good.json')
    const w = sup({ file: path.join(engel, 'sub', 'player-session.json'), profil, bot })
    acik.push(w)
    hazirla(w)
    w.s.sessionId = ID1
    ;(w.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.01 })
    ;(w.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.02 })
    const yazma = () => w.satirlar.filter((x) => x.t === 'oturum_kayit_hata' && x.asama === 'write')
    assert.equal(yazma().length, 1)
    assert.equal(uyarilar.filter((u) => /session record could not be written/.test(u)).length, 1)
    // After a write that worked, a new failure is reported again (log line; the console warning stays single).
    const bozukYol = w.cfg.oturumDosyasi
    w.cfg.oturumDosyasi = iyi
    ;(w.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.03 })
    assert.equal(oturumKaydiOku(iyi)?.totalCostUsd, 0.03)
    w.cfg.oturumDosyasi = bozukYol
    ;(w.s as any).oturumKaydiGuncelle({ total_cost_usd: 0.04 })
    assert.equal(yazma().length, 2)
    assert.equal(uyarilar.length, 1)

    // A session id of an unexpected shape is not recorded, and that is said.
    const kimlik = sup({ file: path.join(dir, 'id.json'), profil, bot })
    acik.push(kimlik)
    kimlik.s.sessionId = '../x'
    ;(kimlik.s as any).oturumKaydiGuncelle()
    assert.deepEqual(kimlik.satirlar.filter((x) => x.t === 'oturum_kayit_hata').map((x) => ({ asama: x.asama, msg: x.msg })), [{ asama: 'write', msg: 'invalid-session-id' }])
    assert.equal(fs.existsSync(path.join(dir, 'id.json')), false)

    // Not deletable (transcripts are not kept → the record must go): the leftover is reported.
    const klasor = path.join(dir, 'as-folder.json')
    fs.mkdirSync(klasor)
    fs.writeFileSync(path.join(klasor, 'keep'), 'x')
    const sil = sup({ file: klasor, profil, bot, ayar: { transkriptSakla: false } })
    acik.push(sil)
    hazirla(sil)
    assert.equal(sil.satirlar.filter((x) => x.t === 'oturum_kayit_hata' && x.asama === 'delete').length, 1)
    assert.equal(uyarilar.filter((u) => /session record could not be deleted/.test(u)).length, 1)
  } finally {
    console.warn = eskiUyari
    for (const k of acik) await kapat(k)
  }
})
