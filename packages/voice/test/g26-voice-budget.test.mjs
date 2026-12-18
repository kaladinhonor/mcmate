// Task 26: voice cost ledger — Y09 (reserve the known cost before the call; uncertain endings are charged),
// Y07 (a ledger that cannot be read or written stops cloud calls while a cap is set), B13 (atomic write with retry),
// B9b (cloud endpoints must be https unless loopback), B9a (language in the provider requests).
// No network: fake fetch only; files in a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defterAc, defterKusuru } from '../src/voice-providers/cost.js';
import { saglayiciKur } from '../src/voice-providers/index.js';
import { tabanKusuru, BulutHatasi } from '../src/voice-providers/http.js';
import { geminiIstemi } from '../src/voice-providers/gemini-stt.js';
import { atomicWriteFileSync } from '../src/atomic-write.js';

const KEY = 'synthetic-elevenlabs-key-0001';
const gecici = () => fs.mkdtempSync(path.join(os.tmpdir(), 'g26-budget-'));
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const pcm = () => new Response(new Uint8Array(480), { status: 200 });

function yerel() {
  const y = { tts: 0, stt: 0 };
  y.nesne = { id: 'local', akis: () => ({ besle() {}, bitir: async () => 'yerel', iptal() {} }), stt: async () => { y.stt++; return 'yerel'; }, tts: async () => { y.tts++; return Buffer.from('yerel-wav'); }, isit() {}, hazirMi: { stt: true, tts: true }, durum: () => ({}), kapat: async () => {} };
  return y;
}
// 100 characters cost 0.004 $ at the default ElevenLabs price (0.04 $ / 1000 characters)
const METIN = 'a'.repeat(100);
const ayar = (butce, ek = {}) => ({ language: 'tr', voice: { provider: 'cloud-paid', ...ek }, budgets: { voiceUsd: butce } });

test('Y09: three parallel TTS calls under a 0.005 $ cap -> one cloud call, the rest local (before: all three, 2.4x the cap)', async () => {
  let cagri = 0;
  const fetchFn = async () => { cagri++; await bekle(30); return pcm(); };
  const y = yerel();
  const s = saglayiciKur({ ayar: ayar(0.005), yerel: y.nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn, defterYolu: null });
  await Promise.all([s.tts(METIN), s.tts(METIN), s.tts(METIN)]);
  assert.equal(cagri, 1, 'only the call that fits the cap went to the provider');
  assert.equal(y.tts, 2);
  const h = s.saglik();
  assert.ok(h.maliyet.usd <= 0.005 + 1e-9, `ledger ${h.maliyet.usd} stays under the cap`);
  assert.equal(h.maliyet.ayrilanUsd, 0, 'reservations are settled');
  assert.equal(h.yedek.butce, 2);
  // rollback: the old check (past total only) lets all three through
  let eski = 0;
  const s2 = saglayiciKur({ ayar: ayar(0.005), yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY, MCMATE_VOICE_BUDGET_RESERVE: '0' }, fetchFn: async () => { eski++; await bekle(30); return pcm(); }, defterYolu: null });
  await Promise.all([s2.tts(METIN), s2.tts(METIN), s2.tts(METIN)]);
  assert.equal(eski, 3, 'MCMATE_VOICE_BUDGET_RESERVE=0 reproduces the overshoot');
  assert.ok(s2.saglik().maliyet.usd > 0.005);
});

test('Y09: a timed-out call is charged at its estimate; a refused (4xx) or never-connected call is not', async () => {
  const kur = (fetchFn, butce = 1) => saglayiciKur({ ayar: ayar(butce, { cloud: { timeouts: { ttsMs: 40 } } }), yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn, defterYolu: null });
  // timeout: the request went out, the provider may have processed it
  let giden = 0;
  const asili = kur((url, init) => { giden++; return new Promise((_, red) => init.signal.addEventListener('abort', () => red(Object.assign(new Error('aborted'), { name: 'TimeoutError' })))); });
  for (let i = 0; i < 3; i++) assert.equal(String(await asili.tts(METIN)), 'yerel-wav');
  let h = asili.saglik();
  assert.equal(giden, 3);
  assert.ok(Math.abs(h.maliyet.usd - 0.012) < 1e-9, `3 uncertain calls are in the ledger (${h.maliyet.usd}); before Task 26 it stayed 0`);
  assert.equal(h.bulut.ttsBelirsiz, 3);
  assert.equal(h.maliyet.kalemler['elevenlabs-tts'].belirsiz, 3);
  // ... so repeated timeouts do reach the cap and stop the calls
  let giden2 = 0;
  const dar = kur((url, init) => { giden2++; return new Promise((_, red) => init.signal.addEventListener('abort', () => red(Object.assign(new Error('aborted'), { name: 'TimeoutError' })))); }, 0.009);
  for (let i = 0; i < 5; i++) await dar.tts(METIN);
  assert.equal(giden2, 2, 'cap 0.009 $: two uncertain calls (0.008 $), the third would cross it');
  // 4xx: refused, not billed
  const reddeden = kur(async () => new Response('bad key', { status: 401 }));
  await reddeden.tts(METIN);
  assert.equal(reddeden.saglik().maliyet.usd, 0);
  assert.equal(reddeden.saglik().maliyet.ayrilanUsd, 0, 'reservation released');
  // connection refused: never reached the provider
  const kapali = kur(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
  await kapali.tts(METIN);
  assert.equal(kapali.saglik().maliyet.usd, 0);
  // 5xx: may have been processed
  const bozuk = kur(async () => new Response('oops', { status: 503 }));
  await bozuk.tts(METIN);
  assert.ok(bozuk.saglik().maliyet.usd > 0);
  assert.ok(new BulutHatasi('ag', 'x', { agKodu: 'ENOTFOUND' }).agKodu === 'ENOTFOUND');
});

test('Y07: a corrupt or untrustworthy ledger stops cloud calls while a cap is set, and the file is left untouched', async () => {
  const bozuklar = {
    'invalid JSON': '{',
    'total is a string': JSON.stringify({ aylar: { '2026-12': { usd: 'cok', kalemler: {} } } }),
    'negative total': JSON.stringify({ aylar: { '2026-12': { usd: -1000, kalemler: {} } } }),
    'total missing': JSON.stringify({ aylar: { '2026-12': { kalemler: {} } } }),
    'month table is null': JSON.stringify({ aylar: null }),
    'item field is a string': JSON.stringify({ aylar: { '2026-12': { usd: 1, kalemler: { 'elevenlabs-tts': { usd: '9' } } } } }),
  };
  for (const [ad, icerik] of Object.entries(bozuklar)) {
    const dir = gecici();
    const yol = path.join(dir, 'voice-cost.json');
    fs.writeFileSync(yol, icerik);
    let cagri = 0;
    const uyarilar = [];
    const y = yerel();
    const s = saglayiciKur({ ayar: ayar(5), yerel: y.nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => { cagri++; return pcm(); }, defterYolu: yol, uyar: (m) => uyarilar.push(m) });
    await s.tts(METIN); await s.tts(METIN);
    assert.equal(cagri, 0, `${ad}: no cloud call with an unusable ledger`);
    assert.equal(y.tts, 2, `${ad}: local voice answered`);
    assert.ok(s.saglik().maliyet.defterHatasi, `${ad}: fault is visible in /health`);
    assert.equal(s.saglik().yedek.defter, 2);
    assert.equal(uyarilar.filter((m) => /voice cost ledger/.test(m)).length, 1, `${ad}: one visible warning with the path`);
    assert.ok(uyarilar.some((m) => m.includes(yol)));
    assert.equal(fs.readFileSync(yol, 'utf8'), icerik, `${ad}: the file was not overwritten (a restart must not start from zero)`);
  }
  // no cap configured: nothing to enforce, cloud keeps working (and the untrusted file is still not overwritten)
  const dir = gecici(); const yol = path.join(dir, 'voice-cost.json'); fs.writeFileSync(yol, '{');
  let cagri = 0;
  const sinirsiz = saglayiciKur({ ayar: { language: 'tr', voice: { provider: 'cloud-paid' } }, yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => { cagri++; return pcm(); }, defterYolu: yol });
  await sinirsiz.tts(METIN);
  assert.equal(cagri, 1);
  assert.equal(fs.readFileSync(yol, 'utf8'), '{');
  // missing file is a normal first start
  const ilk = defterAc({ yol: path.join(gecici(), 'yok', 'voice-cost.json') });
  assert.equal(ilk.hata(), null); assert.equal(ilk.usd(), 0);
  // rollback: the old "broken ledger counts as empty" behaviour
  const eski = defterAc({ yol, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } });
  assert.equal(eski.hata(), null); assert.equal(eski.usd(), 0);
  assert.equal(defterKusuru({ aylar: { '2026-12': { usd: 1.5, kalemler: { x: { usd: 1.5, cagri: 2 } } } } }), null);
});

test('Y07: a ledger that cannot be written stops cloud calls (cap set) until a write succeeds again', async () => {
  const dir = gecici();
  const yol = path.join(dir, 'voice-cost.json');
  let yazilamaz = true, simdi = Date.parse('2026-12-10T10:00:00Z'), cagri = 0;
  const uyarilar = [];
  // env is given explicitly: MCMATE_LEDGER_FAIL_OPEN=1 in the developer's shell must not change this test
  const d = defterAc({ yol, env: {}, saat: () => simdi, uyar: (m) => uyarilar.push(m), yazFn: (f, veri) => { if (yazilamaz) throw Object.assign(new Error('denied'), { code: 'EACCES' }); fs.writeFileSync(f, veri); } });
  assert.equal(d.hata(), null);
  d.kaydet('elevenlabs-tts', { karakter: 100 });
  assert.match(d.hata(), /cannot write \(EACCES\)/);
  assert.equal(uyarilar.length, 1);
  assert.ok(Math.abs(d.usd() - 0.004) < 1e-12, 'the in-memory total is kept');
  // provider level (V4 simulation "unwritable path"): the ledger path lies under a regular file, so it can never be
  // written. Before Task 26 the call went out and the total was silently lost; now the cloud call is not made.
  fs.writeFileSync(path.join(dir, 'engel'), 'x');
  const y = yerel();
  const s = saglayiciKur({ ayar: ayar(5), yerel: y.nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => { cagri++; return pcm(); }, defterYolu: path.join(dir, 'engel', 'voice-cost.json') });
  assert.ok(s.saglik().maliyet.defterHatasi, 'the start-up write probe found the fault before any call');
  await s.tts(METIN); await s.tts(METIN);
  assert.equal(cagri, 0, 'not even the first call goes out (before the probe: one call per bridge start, total lost)');
  assert.equal(y.tts, 2, 'local voice answered');
  await s.tts(METIN);
  assert.equal(cagri, 0, 'no cloud call while the ledger cannot be written');
  // rollback: without the probe the first call goes out and only its write reveals the fault
  let eskiCagri = 0;
  const eski = saglayiciKur({ ayar: ayar(5), yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY, MCMATE_VOICE_LEDGER_PROBE: '0' }, fetchFn: async () => { eskiCagri++; return pcm(); }, defterYolu: path.join(dir, 'engel', 'voice-cost.json') });
  // Reading a path under a regular file: Windows answers ENOENT (looks like a missing ledger, so only the write
  // reveals the fault), Linux/macOS answer ENOTDIR (already a read fault, the call is held back before it goes out).
  const okumaKusuru = eski.saglik().maliyet.defterHatasi;
  if (okumaKusuru !== null) assert.match(okumaKusuru, /cannot read \(ENOTDIR\)/);
  await eski.tts(METIN); await eski.tts(METIN);
  assert.equal(eskiCagri, okumaKusuru === null ? 1 : 0, 'MCMATE_VOICE_LEDGER_PROBE=0: one leaked call where the read looks like a missing file (Windows), none where the read already fails (ENOTDIR)');
  // the probe writes only for a capped cloud provider, and leaves a healthy ledger's content as it was
  const saglam = path.join(gecici(), 'voice-cost.json');
  const icerik = JSON.stringify({ aylar: { '2026-11': { usd: 1.5, kalemler: {} } } }, null, 2);
  fs.writeFileSync(saglam, icerik);
  saglayiciKur({ ayar: ayar(5), yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => pcm(), defterYolu: saglam });
  assert.equal(fs.readFileSync(saglam, 'utf8'), icerik, 'probe rewrote the same content');
  const dokunulmaz = path.join(gecici(), 'alt', 'voice-cost.json');
  saglayiciKur({ ayar: { language: 'tr', voice: { provider: 'cloud-paid' } }, yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => pcm(), defterYolu: dokunulmaz });
  saglayiciKur({ ayar: ayar(5), yerel: yerel().nesne, env: {}, fetchFn: async () => pcm(), defterYolu: dokunulmaz });
  assert.equal(fs.existsSync(dokunulmaz), false, 'no cap, or no cloud arm: the file is not created at start');
  // recovery: after 30 s the write is retried and the fault clears
  yazilamaz = false; simdi += 31_000;
  assert.equal(d.hata(), null);
  assert.ok(Math.abs(JSON.parse(fs.readFileSync(yol, 'utf8')).aylar['2026-12'].usd - 0.004) < 1e-12);
});

test('B13: atomic write retries a transient rename failure (EPERM x2) and cleans up on a permanent one', () => {
  const dir = gecici();
  const hedef = path.join(dir, 'alt', 'd.json');
  let deneme = 0;
  atomicWriteFileSync(hedef, '{"a":1}', { delayMs: 1, renameSync: (a, b) => { if (++deneme <= 2) throw Object.assign(new Error('locked'), { code: 'EPERM' }); fs.renameSync(a, b); } });
  assert.equal(deneme, 3);
  assert.equal(fs.readFileSync(hedef, 'utf8'), '{"a":1}');
  assert.throws(() => atomicWriteFileSync(hedef, 'yeni', { delayMs: 1, retries: 2, renameSync: () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); } }), /locked/);
  assert.equal(fs.readFileSync(hedef, 'utf8'), '{"a":1}', 'the old content survives a failed write');
  assert.deepEqual(fs.readdirSync(path.dirname(hedef)), ['d.json'], 'no temporary file is left behind');
  // the ledger uses it: a ledger write that hits two EPERMs still lands on disk
  const yol = path.join(dir, 'voice-cost.json');
  let n = 0;
  const d = defterAc({ yol, yazFn: (f, veri) => atomicWriteFileSync(f, veri, { delayMs: 1, renameSync: (a, b) => { if (++n <= 2) throw Object.assign(new Error('locked'), { code: 'EPERM' }); fs.renameSync(a, b); } }) });
  d.kaydet('elevenlabs-tts', { karakter: 1000 });
  assert.equal(d.hata(), null);
  assert.ok(Math.abs(JSON.parse(fs.readFileSync(yol, 'utf8')).aylar[d.ay()].usd - 0.04) < 1e-9);
});

test('B9b: a non-loopback cloud endpoint must be https; with plain http the arm stays local and no request (no key) leaves', async () => {
  assert.equal(tabanKusuru('https://api.example.invalid', {}), null);
  assert.equal(tabanKusuru('http://127.0.0.1:8080', {}), null);
  assert.equal(tabanKusuru('http://localhost:8080', {}), null);
  assert.equal(tabanKusuru('http://[::1]:8080', {}), null);
  assert.match(tabanKusuru('http://api.example.invalid', {}), /https/);
  assert.match(tabanKusuru('http://127.0.0.1.example.invalid', {}), /https/, 'a look-alike host is not loopback');
  assert.match(tabanKusuru('https://user:pw@api.example.invalid', {}), /credentials/);
  assert.match(tabanKusuru('ftp://x.invalid', {}), /scheme/);
  assert.equal(tabanKusuru('http://api.example.invalid', { MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' }), null, 'rollback switch');
  let cagri = 0;
  const uyarilar = [];
  const y = yerel();
  const s = saglayiciKur({ ayar: { language: 'tr', voice: { provider: 'cloud-paid', cloud: { endpoints: { elevenlabs: 'http://api.example.invalid' } } } }, yerel: y.nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => { cagri++; return pcm(); }, defterYolu: null, uyar: (m) => uyarilar.push(m) });
  await s.tts(METIN); await s.stt(new Float32Array(1600));
  assert.equal(cagri, 0, 'nothing was sent over plain http');
  assert.equal(y.tts, 1); assert.equal(y.stt, 1);
  assert.equal(s.bulutStt, false);
  assert.match(s.saglik().error, /voice\.cloud\.endpoints\.elevenlabs/);
  assert.ok(!uyarilar.join(' ').includes(KEY));
});

test('B9a: provider requests use the configured language (en -> en / en-US / English prompt; tr unchanged)', async () => {
  const govdeler = [];
  const fetchFn = async (url, init) => {
    govdeler.push({ url: String(url), body: init.body });
    if (String(url).includes('generateContent')) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] }), { status: 200 });
    if (String(url).includes('text:synthesize')) return new Response(JSON.stringify({ audioContent: Buffer.alloc(100).toString('base64') }), { status: 200 });
    if (String(url).includes('speech-to-text')) return new Response(JSON.stringify({ text: 'hello' }), { status: 200 });
    return pcm();
  };
  const ucretsiz = (language) => saglayiciKur({ ayar: { language, voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: true } } }, yerel: yerel().nesne, env: { GEMINI_API_KEY: 'synthetic-gemini-key-01', GOOGLE_TTS_API_KEY: 'synthetic-google-key-01' }, fetchFn, defterYolu: null });
  const en = ucretsiz('en');
  await en.stt(new Float32Array(1600)); await en.tts('hi');
  const istem = JSON.parse(govdeler[0].body).contents[0].parts[0].text;
  assert.match(istem, /in English/); assert.doesNotMatch(istem, /Türkçe/);
  assert.equal(JSON.parse(govdeler[1].body).voice.languageCode, 'en-US');
  govdeler.length = 0;
  const tr = ucretsiz('tr');
  await tr.stt(new Float32Array(1600)); await tr.tts('selam');
  assert.match(JSON.parse(govdeler[0].body).contents[0].parts[0].text, /Türkçe olarak yazıya çevir/);
  assert.equal(JSON.parse(govdeler[1].body).voice.languageCode, 'tr-TR');
  govdeler.length = 0;
  const ucretli = saglayiciKur({ ayar: { language: 'en', voice: { provider: 'cloud-paid' } }, yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn, defterYolu: null });
  await ucretli.tts('hi');
  assert.equal(JSON.parse(govdeler[0].body).language_code, 'en');
  // explicit cloud.languageCode still wins
  govdeler.length = 0;
  const acik = saglayiciKur({ ayar: { language: 'en', voice: { provider: 'cloud-paid', cloud: { languageCode: 'de' } } }, yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn, defterYolu: null });
  await acik.tts('hi');
  assert.equal(JSON.parse(govdeler[0].body).language_code, 'de');
  assert.match(geminiIstemi('English', ['Bob']), /Possible proper names: Bob\./);
});
