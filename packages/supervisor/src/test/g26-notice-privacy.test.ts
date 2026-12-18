// Release fix 26 (Y05 + C10, Y10): transcript privacy is an allow list; the limit notice has an owner text (amounts,
// private message) and a public text (no amounts). Loopback only: the voice bridge is a local fake HTTP server.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor } from '../supervisor.js'
import { SpendLedger } from '../spend-ledger.js'
import {
  LOG_CODE_FIELDS,
  LOG_SAFE_FIELDS,
  RuntimePolicy,
  attachRuntimePolicy,
  budgetLimitNotice,
  ownerDiscordId,
  privateLogLine,
  type PolicyNoticeDetail,
} from '../runtime-policy.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-notice-'))
const AYAR = loadAyarlar()
const MARK = 'ZXQ marker text'
const WORD = 'ZXQword'
function fakeSup() {
  const lines: Record<string, unknown>[] = []
  return { lines, write: (o: Record<string, unknown>) => void lines.push(o), gate: { blockFor: () => {} } }
}
const policy = (persistTranscripts: boolean, env: NodeJS.ProcessEnv = {}) => new RuntimePolicy({ onLimit: 'pause', persistTranscripts, logLevel: 'normal' }, env)

// ---------------------------------------------------------------- Y05 + C10

/** supervisor/src next to dist/ (both layouts: <root>/supervisor and <root>/packages/supervisor). */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
function sourceLineTypes(): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'test' && e.name !== 'node_modules') walk(p)
      } else if (e.name.endsWith('.ts')) {
        for (const m of fs.readFileSync(p, 'utf8').matchAll(/\{\s*t:\s*'([A-Za-z_0-9]+)'/g)) out.set(m[1]!, path.relative(SRC, p))
      }
    }
  }
  walk(SRC)
  return out
}

test('Y05 contract: every jsonl line type written in supervisor/src is listed in LOG_SAFE_FIELDS', { skip: fs.existsSync(SRC) ? false : 'source tree not shipped next to dist' }, () => {
  const types = sourceLineTypes()
  assert.ok(types.size > 80, `scan found only ${types.size} line types`)
  const missing = [...types].filter(([t]) => !Object.prototype.hasOwnProperty.call(LOG_SAFE_FIELDS, t)).map(([t, f]) => `${t} (${f})`)
  assert.deepEqual(missing, [], 'add the new line type to LOG_SAFE_FIELDS (runtime-policy.ts): an unlisted type keeps only numbers')
})

/** The free-text fields the V8 simulation found in the log with persistModelTranscripts=false. */
const TEXT_SAMPLES: Record<string, Record<string, unknown>> = {
  metin: { text: MARK },
  arac: { id: 'toolu_1', name: 'mcp__minecraft__run_skill', girdi: MARK },
  arac_sonuc: { id: 'toolu_1', name: 'x', ok: true, ozet: MARK },
  say: { channel: 'voice', text: MARK, uyari: MARK },
  danisma: { tetik: 'haiku_istegi', ok: false, hata: MARK, dosyalar: [MARK], indirilen: [MARK], ozet: MARK, cikti: MARK, usd: 0.01 },
  danisma_atla: { tetik: 'x', neden: 'butce', gerekce: MARK },
  danisma_sira: { tetik: 'x', gerekce: MARK, sira: 2 },
  danisma_plan: { tetik: 'x', plan: MARK, uzunluk: 3 },
  danisma_plana_bagli: { tetik: 'x', planTetik: 'y', hedef: MARK, dosyalar: [MARK], metin: MARK },
  danisma_temizlik: { tetik: 'x', silinen: [MARK], sayi: 1 },
  bildirim_say: { channel: 'both', text: MARK },
  stderr: { s: MARK },
  query_hata: { msg: MARK },
  izin_red: { tool: 'x', msg: MARK, neden: MARK },
  ses_hata: { msg: MARK },
  sema_iptal: { dosya: MARK, neden: MARK },
  indirme: { ok: true, url: MARK, dosya: MARK, boyut: 10 },
  yapilandirma: { hatalar: [MARK], uyarilar: [MARK] },
  api_retry: { attempt: 1, error: MARK },
  assistant_error: { error: MARK },
  oturum_devam: { neden: MARK, msg: MARK },
  mcp_bekci: { olay: 'hata', msg: MARK },
}

test('Y05: persistModelTranscripts=false keeps ids, codes, numbers and lengths; free text is gone for every known and every unknown line type', () => {
  const s = fakeSup()
  attachRuntimePolicy(s, policy(false), { onStop: () => {}, env: {} })
  for (const [t, f] of Object.entries(TEXT_SAMPLES)) s.write({ t, ...f })
  // Every listed type: text (with spaces) in every code field and in unlisted fields; a bare word in unlisted fields.
  for (const t of Object.keys(LOG_SAFE_FIELDS)) {
    const line: Record<string, unknown> = { t, n: 3, flag: true, text: MARK, msg: WORD, yeniAlan: WORD, nesne: { a: WORD }, dizi: [WORD] }
    for (const k of LOG_CODE_FIELDS) line[k] = MARK
    for (const k of LOG_SAFE_FIELDS[t]!) if (k.startsWith('~')) line[k.slice(1)] = MARK
    s.write(line)
  }
  // A line type nobody listed: even code-shaped strings are dropped.
  s.write({ t: 'yepyeni_tur', id: WORD, kaynak: WORD, text: MARK, usage: { input: 1 }, sayi: 4, acik: false })
  const all = JSON.stringify(s.lines)
  assert.equal(all.includes('ZXQ'), false, `free text survived: ${all.slice(Math.max(0, all.indexOf('ZXQ') - 120), all.indexOf('ZXQ') + 60)}`)
  assert.deepEqual(s.lines.at(-1), { t: 'yepyeni_tur', idLen: 7, kaynakLen: 7, textLen: MARK.length, usageLen: 11, sayi: 4, acik: false })
  // What stays (same shape as before for the old text lines).
  assert.deepEqual(s.lines[0], { t: 'metin', textLen: MARK.length })
  assert.deepEqual(s.lines[1], { t: 'arac', id: 'toolu_1', name: 'mcp__minecraft__run_skill', girdiLen: MARK.length })
  assert.deepEqual(s.lines[2], { t: 'arac_sonuc', id: 'toolu_1', name: 'x', ok: true, ozetLen: MARK.length })
  assert.deepEqual(s.lines[4], { t: 'danisma', tetik: 'haiku_istegi', ok: false, hataLen: MARK.length, dosyalarLen: 1, indirilenLen: 1, ozetLen: MARK.length, ciktiLen: MARK.length, usd: 0.01 })
  // Measurement tools still get their fields (tools/olcum-cekirdek reads these from is_sonuc).
  assert.deepEqual(privateLogLine({ t: 'is_sonuc', ok: true, skill: 'crafting.craft', code: 'OK', sureSn: 4, jobId: 'job-7', kaynak: 'olay' }), { t: 'is_sonuc', ok: true, skill: 'crafting.craft', code: 'OK', sureSn: 4, jobId: 'job-7', kaynak: 'olay' })
  assert.deepEqual(privateLogLine({ t: 'sonuc', subtype: 'success', usdFark: 0.01, usage: { input: 1, output: 2 }, modelUsage: { 'claude-x': { input: 1 } } }), { t: 'sonuc', subtype: 'success', usdFark: 0.01, usage: { input: 1, output: 2 }, modelUsage: { 'claude-x': { input: 1 } } })
  assert.deepEqual(privateLogLine({ t: 'sonuc', usage: { input: 'text in a numeric object' } }), { t: 'sonuc', usageLen: 36 })
})

test('Y05: the budget still reads spend from filtered lines; transcripts on = unchanged lines; MCMATE_LOG_FILTER_LEGACY=1 = old deny list', () => {
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', env: {} })
  const s = fakeSup()
  attachRuntimePolicy(s, new RuntimePolicy({ dailyUsd: 100, onLimit: 'pause', persistTranscripts: false, logLevel: 'normal', ledger, tz: 'UTC' }, {}), { onStop: () => {}, tickMs: 3600_000, env: {} })()
  s.write({ t: 'danisma', tetik: 'x', usd: 0.5, ozet: MARK })
  assert.equal(ledger.today(), 0.5)
  const on = fakeSup()
  attachRuntimePolicy(on, policy(true), { onStop: () => {}, env: {} })
  const line = { t: 'query_hata', msg: MARK }
  on.write(line)
  assert.equal(on.lines[0], line)
  const legacy = fakeSup()
  attachRuntimePolicy(legacy, policy(false, { MCMATE_LOG_FILTER_LEGACY: '1' }), { onStop: () => {}, env: {} })
  legacy.write({ t: 'query_hata', msg: MARK })
  legacy.write({ t: 'metin', text: MARK })
  assert.deepEqual(legacy.lines, [{ t: 'query_hata', msg: MARK }, { t: 'metin', textLen: MARK.length }])
})

// ---------------------------------------------------------------- Y10

const OWNER_ID = '4'.repeat(18)

test('Y10: the public limit text has no amount, the owner text has it; ownerDiscordId reads people[] role owner', () => {
  const o = { dailyUsd: 5, monthlyUsd: 123 }
  for (const stop of [false, true]) {
    for (const kind of ['dailyUsd', 'monthlyUsd'] as const) {
      const pub = budgetLimitNotice({ kind, stop }, o)
      const own = budgetLimitNotice({ kind, stop }, o, 'owner')
      assert.doesNotMatch(pub, /\d|\$/, pub)
      assert.match(own, kind === 'dailyUsd' ? /\(5 \$\)/ : /\(123 \$\)/)
      assert.match(pub, /harcama sınırı doldu/)
    }
  }
  assert.equal(ownerDiscordId({ people: [{ role: 'friend', discordId: '5'.repeat(18) }, { role: 'owner' }, { role: 'owner', discordId: OWNER_ID }] }), OWNER_ID)
  assert.equal(ownerDiscordId({ people: [{ role: 'owner', discordId: 'not-an-id' }] }), undefined)
  assert.equal(ownerDiscordId({}), undefined)
})

test('Y10: notify gets the public text first and the owner text as detail; MCMATE_BUDGET_NOTICE_LEGACY=1 sends the amount like before', () => {
  const run = (env: NodeJS.ProcessEnv) => {
    const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', env: {} })
    const s = fakeSup()
    const got: Array<[string, PolicyNoticeDetail]> = []
    attachRuntimePolicy(s, new RuntimePolicy({ dailyUsd: 7, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC' }, env), { onStop: () => {}, notify: (t, d) => void got.push([t, d]), tickMs: 3600_000, env })()
    s.write({ t: 'sonuc', usdFark: 8 })
    return got
  }
  const run2 = () => {
    const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', env: {} })
    const s = fakeSup() as ReturnType<typeof fakeSup> & { politikaDurumu?: () => Record<string, unknown> | null }
    attachRuntimePolicy(s, new RuntimePolicy({ dailyUsd: 7, onLimit: 'pause', persistTranscripts: false, logLevel: 'normal', ledger, tz: 'UTC' }, {}), { onStop: () => {}, tickMs: 3600_000, env: {} })()
    s.write({ t: 'sonuc', usdFark: 8 })
    return { line: s.lines.find((l) => l.t === 'calisma_siniri'), health: s.politikaDurumu?.() }
  }
  const yeni = run({})
  assert.equal(yeni.length, 1)
  assert.doesNotMatch(yeni[0]![0], /7|\$/)
  assert.match(yeni[0]![1].owner, /\(7 \$\)/)
  assert.equal(yeni[0]![1].kind, 'dailyUsd')
  // The amount stays in the local log line and in the /health detail.
  const yerel = run2()
  assert.deepEqual({ sinirUsd: yerel.line?.sinirUsd, harcananUsd: yerel.line?.harcananUsd }, { sinirUsd: 7, harcananUsd: 8 })
  assert.deepEqual(yerel.health, { neden: 'dailyUsd', davranis: 'pause', sinirUsd: 7, harcananUsd: 8 })
  const eski = run({ MCMATE_BUDGET_NOTICE_LEGACY: '1' })
  assert.match(eski[0]![0], /\(7 \$\)/)
})

interface BridgeCall {
  text: string
  channel: string
  dmUserId?: string
}
/** What GET /health of the fake bridge answers: a `caps` list, no `caps` field (a bridge from before it), or an error. */
type FakeHealth = { caps: unknown } | 'no-caps-field' | 'http-500' | 'not-json'
interface FakeBridge {
  url: string
  /** Bodies of the POST /say requests, in order. */
  calls: BridgeCall[]
  /** Every request line the bridge saw (`GET /health`, `POST /say`), in order. */
  requests: string[]
  /** Everything any request carried (url + body), to prove a text never left the process. */
  wire: string[]
  close: () => Promise<void>
}
/**
 * A current bridge by default: /health lists the 'say-dm' capability. An OLD bridge is modelled faithfully: it has no
 * `caps` and does not know `dmUserId`, so it treats such a /say like any other and posts the text to the channel.
 */
async function fakeBridge(dmDurum: string, health: FakeHealth = { caps: ['say-dm'] }): Promise<FakeBridge> {
  const calls: BridgeCall[] = []
  const requests: string[] = []
  const wire: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`)
      wire.push(`${req.url}\n${body}`)
      if (req.method === 'GET' && req.url === '/health') {
        if (health === 'http-500') return void res.writeHead(500).end()
        res.writeHead(200, { 'content-type': 'application/json' })
        if (health === 'not-json') return void res.end('<html>')
        return void res.end(JSON.stringify({ pid: 1, voiceConnected: false, ...(health === 'no-caps-field' ? {} : { caps: health.caps }) }))
      }
      const j = JSON.parse(body) as BridgeCall
      calls.push(j)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, durum: j.dmUserId ? dmDurum : 'kuyrukta' }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}`, calls, requests, wire, close: () => new Promise((r) => server.close(() => r())) }
}
function sup(url: string, logDir: string) {
  const ayarlar = { ...AYAR, sesKoprusu: { url, zamanAsimiMs: 2000 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  return new Supervisor({ ayarlar, mcp: null, logDir, syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0 })
}
const logLines = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>))

test('Y10: with an owner Discord id the amount goes only to the owner (private message); the shared channel gets the short text', async () => {
  const pub = budgetLimitNotice({ kind: 'dailyUsd', stop: false }, { dailyUsd: 5 })
  const own = budgetLimitNotice({ kind: 'dailyUsd', stop: false }, { dailyUsd: 5 }, 'owner')
  const b = await fakeBridge('ozel')
  const dir = tmp()
  const s = sup(b.url, dir)
  try {
    await s.notifyOwner(pub, own, OWNER_ID)
    assert.equal(b.calls.length, 2)
    assert.deepEqual(b.calls[0], { text: own, channel: 'text', dmUserId: OWNER_ID })
    assert.deepEqual(b.calls[1], { text: pub, channel: 'both' })
    // No owner id configured: only the short text, nothing with the amount leaves the process.
    b.calls.length = 0
    await s.notifyOwner(pub, own, undefined)
    assert.deepEqual(b.calls, [{ text: pub, channel: 'both' }])
  } finally {
    await s.stop()
    await b.close()
  }
  assert.ok(logLines(dir).some((l) => l.t === 'bildirim_ozel' && l.durum === 'ozel'))
})

test("Y10: a failed private message ('ozel_basarisiz') is logged and the amount never falls back to the shared channel", async () => {
  const pub = budgetLimitNotice({ kind: 'monthlyUsd', stop: false }, { monthlyUsd: 40 })
  const own = budgetLimitNotice({ kind: 'monthlyUsd', stop: false }, { monthlyUsd: 40 }, 'owner')
  const b = await fakeBridge('ozel_basarisiz')
  const dir = tmp()
  const s = sup(b.url, dir)
  try {
    await s.notifyOwner(pub, own, OWNER_ID)
  } finally {
    await s.stop()
    await b.close()
  }
  const shared = b.calls.filter((c) => !c.dmUserId)
  assert.equal(shared.length, 1)
  assert.doesNotMatch(shared[0]!.text, /40|\$/)
  assert.equal(b.calls.filter((c) => c.dmUserId).length, 1, 'one private attempt, no retry on the channel')
  const l = logLines(dir)
  assert.ok(l.some((x) => x.t === 'ses_hata' && x.durum === 'ozel_basarisiz'))
  assert.equal(l.some((x) => x.t === 'bildirim_ozel'), false)
})

test("Y10 / K5: a bridge that does not report the 'say-dm' capability never receives the owner text (no dmUserId, public text only)", async () => {
  const pub = budgetLimitNotice({ kind: 'dailyUsd', stop: false }, { dailyUsd: 5 })
  const own = budgetLimitNotice({ kind: 'dailyUsd', stop: false }, { dailyUsd: 5 }, 'owner')
  assert.notEqual(pub, own)
  // An old bridge (no caps field), a bridge with other capabilities, malformed caps, and a /health that gives no usable answer.
  const cases: [string, FakeHealth, 'kopru_eski' | 'kopru_yok'][] = [
    ['old bridge: no caps field', 'no-caps-field', 'kopru_eski'],
    ['caps without say-dm', { caps: ['say', 'health'] }, 'kopru_eski'],
    ['caps is not a list', { caps: 'say-dm' }, 'kopru_eski'],
    ['caps holds no strings', { caps: [{ name: 'say-dm' }, 1] }, 'kopru_eski'],
    ['health answers HTTP 500', 'http-500', 'kopru_yok'],
    ['health is not JSON', 'not-json', 'kopru_yok'],
  ]
  for (const [name, health, durum] of cases) {
    const b = await fakeBridge('kuyrukta', health)
    const dir = tmp()
    const s = sup(b.url, dir)
    try {
      await s.notifyOwner(pub, own, OWNER_ID)
    } finally {
      await s.stop()
      await b.close()
    }
    assert.deepEqual(b.requests, ['GET /health', 'POST /say'], name)
    assert.deepEqual(b.calls, [{ text: pub, channel: 'both' }], `${name}: only the public text, no dmUserId`)
    const all = b.wire.join('\n')
    assert.equal(all.includes(own), false, `${name}: the owner text is in no request`)
    assert.equal(all.includes(OWNER_ID), false, `${name}: the owner id is in no request`)
    assert.doesNotMatch(b.calls[0]!.text, /5|\$/, name)
    const l = logLines(dir)
    const satir = l.find((x) => x.t === 'bildirim_ozel_yok')
    assert.ok(satir, `${name}: bildirim_ozel_yok is logged`)
    assert.deepEqual({ durum: satir.durum, saglik: satir.saglik, uzunluk: satir.uzunluk }, { durum, saglik: durum === 'kopru_eski', uzunluk: own.length }, name)
    assert.equal(l.some((x) => x.t === 'bildirim_ozel'), false, name)
    assert.equal(JSON.stringify(l.filter((x) => x.t === 'bildirim_ozel_yok')).includes(own), false, 'the log line does not carry the owner text')
  }
})

test('Y10 / K5: the capability answer is asked once and reused; a failed /health is asked again; MCMATE_OWNER_DM_CAPS_CHECK=0 is the old behaviour', async () => {
  const pub = budgetLimitNotice({ kind: 'monthlyUsd', stop: true }, { monthlyUsd: 40 })
  const own = budgetLimitNotice({ kind: 'monthlyUsd', stop: true }, { monthlyUsd: 40 }, 'owner')
  // A current bridge: one /health for several notices, the owner text goes out as a private message each time.
  const yeni = await fakeBridge('ozel')
  const s = sup(yeni.url, tmp())
  try {
    await s.notifyOwner(pub, own, OWNER_ID)
    await s.notifyOwner(pub, own, OWNER_ID)
    assert.deepEqual(yeni.requests, ['GET /health', 'POST /say', 'POST /say', 'POST /say', 'POST /say'])
    assert.deepEqual(yeni.calls.filter((c) => c.dmUserId).map((c) => c.text), [own, own])
    // No owner id: the bridge is not asked at all.
    yeni.requests.length = 0
    await s.notifyOwner(pub, own, undefined)
    assert.deepEqual(yeni.requests, ['POST /say'])
  } finally {
    await s.stop()
    await yeni.close()
  }
  // No usable answer is not remembered: the next notice asks again (the bridge may have come up meanwhile).
  const bozuk = await fakeBridge('ozel', 'http-500')
  const s2 = sup(bozuk.url, tmp())
  try {
    await s2.notifyOwner(pub, own, OWNER_ID)
    await s2.notifyOwner(pub, own, OWNER_ID)
    assert.deepEqual(bozuk.requests, ['GET /health', 'POST /say', 'GET /health', 'POST /say'])
    assert.equal(bozuk.calls.some((c) => c.dmUserId), false)
  } finally {
    await s2.stop()
    await bozuk.close()
  }
  // The flag skips the check: against an old bridge the owner text is sent with dmUserId again (what the check prevents).
  const eski = await fakeBridge('kuyrukta', 'no-caps-field')
  const s3 = sup(eski.url, tmp())
  const onceki = process.env.MCMATE_OWNER_DM_CAPS_CHECK
  process.env.MCMATE_OWNER_DM_CAPS_CHECK = '0'
  try {
    await s3.notifyOwner(pub, own, OWNER_ID)
    assert.deepEqual(eski.requests, ['POST /say', 'POST /say'])
    assert.deepEqual(eski.calls[0], { text: own, channel: 'text', dmUserId: OWNER_ID })
  } finally {
    if (onceki === undefined) delete process.env.MCMATE_OWNER_DM_CAPS_CHECK
    else process.env.MCMATE_OWNER_DM_CAPS_CHECK = onceki
    await s3.stop()
    await eski.close()
  }
})
