// Task 26, wave 3 (counter-verification K5 / K4):
//   - a cloud voice request does not follow redirects: the API key header and the audio never reach the address a
//     3xx answer points to (before: fetch followed 301/302/307/308 and resent the key, with 307/308 the body too)
//   - a call cancelled AFTER its request left is charged at its estimate like a timeout (before: released, so a
//     provider that bills cancelled calls never filled the monthly cap)
// Loopback servers and fake fetch only; the key is a synthetic value built at run time.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { saglayiciKur } from '../src/voice-providers/index.js';
import { istek, yonlendirmeIzle, BulutHatasi } from '../src/voice-providers/http.js';

const KEY = ['synthetic', 'elevenlabs', 'key', '0003'].join('-');
const METIN = 'a'.repeat(100); // 0.004 $ at the default ElevenLabs price
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));

function yerel() {
  const y = { tts: 0, stt: 0 };
  y.nesne = { id: 'local', akis: () => ({ besle() {}, bitir: async () => 'yerel', iptal() {} }), stt: async () => { y.stt++; return 'yerel'; }, tts: async () => { y.tts++; return Buffer.from('yerel-wav'); }, isit() {}, hazirMi: { stt: true, tts: true }, durum: () => ({}), kapat: async () => {} };
  return y;
}

/** Loopback HTTP server that records every request (method, key header present, body bytes). */
async function dinleyici(yanit) {
  const gelen = [];
  const s = http.createServer((req, res) => {
    let boy = 0;
    req.on('data', (c) => { boy += c.length; });
    req.on('end', () => { gelen.push({ method: req.method, url: req.url, anahtar: req.headers['xi-api-key'] ?? null, boy }); yanit(req, res); });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, gelen, url: `http://127.0.0.1:${s.address().port}`, kapat: () => new Promise((r) => { s.closeAllConnections?.(); s.close(r); }) };
}

for (const kod of [301, 302, 307, 308]) {
  test(`K5 redirect: HTTP ${kod} from the cloud endpoint is refused; the second address receives 0 requests (no key, no audio)`, async (t) => {
    const b = await dinleyici((req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.alloc(480)); });
    const a = await dinleyici((req, res) => { res.writeHead(kod, { location: `${b.url}/stolen` }); res.end(); });
    t.after(() => Promise.all([a.kapat(), b.kapat()]));
    const y = yerel();
    const uyarilar = [];
    const s = saglayiciKur({
      ayar: { language: 'tr', voice: { provider: 'cloud-paid', cloud: { endpoints: { elevenlabs: a.url } } }, budgets: { voiceUsd: 1 } },
      yerel: y.nesne, env: { ELEVENLABS_API_KEY: KEY }, defterYolu: null, uyar: (m) => uyarilar.push(m),
    });
    assert.equal(String(await s.tts(METIN)), 'yerel-wav', 'the answer comes from local voice');
    assert.equal(await s.stt(new Float32Array(1600)), 'yerel');
    assert.equal(a.gelen.length, 2, 'the configured endpoint was asked (TTS and STT)');
    assert.equal(a.gelen[0].anahtar, KEY);
    assert.equal(b.gelen.length, 0, 'the redirect target was never contacted');
    const h = s.saglik();
    assert.equal(h.sonHata.kod, 'yonlendirme');
    assert.equal(h.maliyet.usd, 0, 'a refused redirect is not charged');
    assert.equal(h.maliyet.ayrilanUsd, 0, 'and its reservation is released');
    assert.ok(uyarilar.some((m) => /redirect refused/.test(m)), 'visible reason');
    assert.ok(!uyarilar.join('\n').includes(KEY) && !uyarilar.join('\n').includes('/stolen'), 'neither the key nor the Location value is echoed');
  });
}

test('K5 redirect: rollback MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS=1 reproduces the leak (key header and body reach the second address)', async (t) => {
  const b = await dinleyici((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  const a = await dinleyici((req, res) => { res.writeHead(307, { location: `${b.url}/stolen` }); res.end(); });
  t.after(() => Promise.all([a.kapat(), b.kapat()]));
  assert.equal(yonlendirmeIzle({}), false);
  assert.equal(yonlendirmeIzle({ MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS: '1' }), true);
  assert.equal(yonlendirmeIzle({ MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS: 'true' }), false, 'only the exact value 1');
  const init = () => ({ method: 'POST', headers: { 'content-type': 'application/json', 'xi-api-key': KEY }, body: JSON.stringify({ text: METIN }) });
  // default: refused, B untouched
  await assert.rejects(istek(fetch, `${a.url}/v1/x`, init(), { zamanAsimiMs: 5000, anahtarlar: [KEY], env: {} }),
    (e) => e instanceof BulutHatasi && e.kod === 'yonlendirme' && e.durum === 307);
  assert.equal(b.gelen.length, 0);
  // old behaviour: the request is replayed to B with the key and the body
  const r = await istek(fetch, `${a.url}/v1/x`, init(), { zamanAsimiMs: 5000, anahtarlar: [KEY], env: { MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS: '1' } });
  await r.text();
  assert.equal(b.gelen.length, 1, 'this is the leak the default closes');
  assert.equal(b.gelen[0].anahtar, KEY);
  assert.ok(b.gelen[0].boy > 0, '307 resends the body');
});

test('K5 redirect: an injected fetch that ignores `redirect` and hands back a 3xx is caught by the same check', async () => {
  let secenek = null;
  const fetchFn = async (url, init) => { secenek = init.redirect; return new Response(null, { status: 302, headers: { location: 'http://other.example.test/' } }); };
  await assert.rejects(istek(fetchFn, 'https://voice.example.test/v1', { method: 'POST' }, { zamanAsimiMs: 1000, env: {} }), (e) => e.kod === 'yonlendirme');
  assert.equal(secenek, 'manual');
});

test('K4 cancel: a call cancelled after its request left is charged at its estimate; a cancel before sending is not', async () => {
  let giden = 0;
  const asili = (url, init) => { giden++; return new Promise((_, red) => init.signal.addEventListener('abort', () => red(Object.assign(new Error('aborted'), { name: 'AbortError' })))); };
  const kur = (env = {}) => saglayiciKur({ ayar: { language: 'tr', voice: { provider: 'cloud-paid' }, budgets: { voiceUsd: 0.021 } }, yerel: yerel().nesne, env: { ELEVENLABS_API_KEY: KEY, ...env }, fetchFn: asili, defterYolu: null });
  const iptalEt = async (s, n) => {
    for (let i = 0; i < n; i++) {
      const ac = new AbortController();
      const p = s.tts(METIN, { signal: ac.signal }).then(() => 'yanit', (e) => e.kod);
      await bekle(5);
      ac.abort();
      assert.equal(await p, 'iptal', 'the caller still sees the cancel');
    }
  };
  const s = kur();
  await iptalEt(s, 3);
  let h = s.saglik();
  assert.equal(giden, 3);
  assert.ok(Math.abs(h.maliyet.usd - 0.012) < 1e-9, `3 cancelled-after-send calls are in the ledger (${h.maliyet.usd}); before: 0`);
  assert.equal(h.bulut.ttsBelirsiz, 3);
  assert.equal(h.maliyet.ayrilanUsd, 0, 'no reservation is left open');
  // the cap holds: 0.021 $ fits five 0.004 $ calls, so after five the cloud is closed
  await iptalEt(s, 2);
  assert.equal(giden, 5);
  assert.equal(String(await s.tts(METIN)), 'yerel-wav', 'cap reached through cancelled calls: local voice');
  assert.equal(giden, 5, 'no sixth request (before: unlimited cancelled requests, ledger 0)');
  // cancelled before anything was sent: released
  const onceden = AbortSignal.abort();
  const s2 = kur();
  const once = giden;
  assert.equal(await s2.tts(METIN, { signal: onceden }).then(() => 'yanit', (e) => e.kod), 'iptal');
  assert.equal(giden, once, 'nothing was sent');
  h = s2.saglik();
  assert.equal(h.maliyet.usd, 0); assert.equal(h.maliyet.ayrilanUsd, 0); assert.equal(h.bulut.ttsBelirsiz, 0);
  // STT keeps its contract (a cancel resolves to the empty text) and is charged the same way
  const s3 = kur();
  const ac = new AbortController();
  const p = s3.stt(new Float32Array(16000 * 36), { signal: ac.signal });
  await bekle(5); ac.abort();
  assert.equal(await p, '');
  assert.ok(s3.saglik().maliyet.usd > 0, 'the cancelled recognition is in the ledger');
  // rollback: MCMATE_VOICE_CANCEL_COUNTS=0 releases every cancel (the behaviour before)
  const eski = kur({ MCMATE_VOICE_CANCEL_COUNTS: '0' });
  await iptalEt(eski, 3);
  assert.equal(eski.saglik().maliyet.usd, 0, 'old behaviour reproduced');
});
