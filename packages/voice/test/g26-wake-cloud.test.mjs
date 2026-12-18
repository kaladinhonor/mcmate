// Task 26 (Y06): with wake mode `kws` and a CLOUD speech-to-text provider, a missing or failing keyword spotter must
// never turn the cloud recogniser into a continuous listener. No network: the provider gets a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SesKapisi, KwsDevre, kwsYedekKipi, recogniserWithoutSpotter } from '../src/wake-gate.js';
import { saglayiciKur } from '../src/voice-providers/index.js';

const SYNTHETIC_KEY = 'synthetic-elevenlabs-key-0001';
const ses1sn = () => new Float32Array(16000).fill(0.01);

function sahteYerel() {
  const y = { akis: 0, stt: 0 };
  const akis = () => { y.akis++; return { besle() {}, bitir: async () => 'yerel metin', iptal() {} }; };
  return Object.assign(y, { nesne: { id: 'local', akis, stt: async () => { y.stt++; return 'yerel metin'; }, tts: async () => Buffer.alloc(44), isit() {}, hazirMi: { stt: true, tts: true }, durum: () => ({}), kapat: async () => {} } });
}

/** Cloud-paid provider whose only network path is the counting fake fetch. */
function bulut() {
  const istekler = [];
  const fetchFn = async (url) => { istekler.push(String(url)); return new Response(JSON.stringify({ text: 'bulut metin' }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  const yerel = sahteYerel();
  const s = saglayiciKur({ ayar: { language: 'tr', voice: { provider: 'cloud-paid' } }, yerel: yerel.nesne, env: { ELEVENLABS_API_KEY: SYNTHETIC_KEY }, fetchFn, defterYolu: null });
  return { s, istekler, yerel };
}

/** One sentence through the gate, exactly as bridge.js feeds it (baslangic / parca / bitis). */
async function cumle(kapi) {
  kapi.baslangic();
  const f = ses1sn();
  for (let i = 0; i < f.length; i += 1600) kapi.parca(f.subarray(i, i + 1600));
  await kapi.bitis({ gecerli: true });
}

/**
 * The wiring of bridge.js kapiOlustur / kwsYokStt. The choice is the SAME exported function the bridge calls
 * (wake-gate.js recogniserWithoutSpotter), not a copy of it; the last test checks that bridge.js really uses it.
 */
function kapi({ s, kws = () => null, pencereAcik = () => false, yerelSttVar = true, yedek = 'safe', sonuclar = [] }) {
  const kwsYokStt = () => recogniserWithoutSpotter({ provider: s, fallback: yedek, localSttAvailable: yerelSttVar });
  return new SesKapisi({ mod: 'kws', stt: s, kws, kwsYokStt, pencereAcik, sonuc: (m) => { sonuclar.push(m); } });
}

test('Y06: kws mode + cloud STT + no spotter + window closed -> 0 cloud requests; the local recogniser hears it instead', async () => {
  const b = bulut();
  assert.equal(b.s.bulutStt, true);
  const sonuclar = [];
  const k = kapi({ s: b.s, sonuclar });
  await cumle(k); await cumle(k); await cumle(k);
  assert.equal(b.istekler.length, 0, 'no sentence reached the cloud provider');
  assert.equal(b.yerel.akis, 3, 'the local recogniser was used for wake-word detection');
  assert.deepEqual(sonuclar, ['yerel metin', 'yerel metin', 'yerel metin']);
  assert.equal(k.sayac.kwsYokYerel, 3);
});

test('Y06: no spotter and no local model -> the sentence is dropped (voice input closed), still 0 cloud requests', async () => {
  const b = bulut();
  const sonuclar = [];
  const k = kapi({ s: b.s, yerelSttVar: false, sonuclar });
  await cumle(k); await cumle(k);
  assert.equal(b.istekler.length, 0);
  assert.equal(b.yerel.akis, 0);
  assert.deepEqual(sonuclar, []);
  assert.equal(k.sayac.kwsYokAtlanan, 2);
});

test('Y06: an open conversation window still uses the selected (cloud) provider; rollback flag restores the old behaviour', async () => {
  const b = bulut();
  const k = kapi({ s: b.s, pencereAcik: () => true });
  await cumle(k);
  assert.equal(b.istekler.length, 1, 'the user is talking to the bot: selected provider');
  // MCMATE_VOICE_KWS_FALLBACK=text: behaviour before Task 26 (every sentence to the cloud provider)
  assert.equal(kwsYedekKipi({ MCMATE_VOICE_KWS_FALLBACK: 'text' }), 'text');
  assert.equal(kwsYedekKipi({}), 'safe');
  assert.equal(kwsYedekKipi({ MCMATE_VOICE_KWS_FALLBACK: 'TEXT ' }), 'text');
  const b2 = bulut();
  const k2 = kapi({ s: b2.s, yedek: 'text' });
  await cumle(k2);
  assert.equal(b2.istekler.length, 1, 'old behaviour reproduced: this is the leak the default now closes');
  // /health counters: a sentence that went to the CLOUD is not reported as "heard locally"
  assert.equal(k2.sayac.kwsYokBulut, 1);
  assert.equal(k2.sayac.kwsYokYerel, 0, 'before: this sentence was counted as kwsYokYerel');
});

test('Y06: the gate without kwsYokStt keeps the pre-26 contract (text wake through `stt`) for local-only callers', async () => {
  const b = bulut();
  const sonuclar = [];
  const k = new SesKapisi({ mod: 'kws', stt: b.s, kws: () => null, sonuc: (m) => { sonuclar.push(m); } });
  await cumle(k);
  assert.equal(b.istekler.length, 1, 'documents why bridge.js must always pass kwsYokStt');
});

test('Y06: a spotter that fails to load at run time never sends the sentence to the cloud, then backs off and is retried', async () => {
  let t = 0;
  const devre = new KwsDevre({ merdivenMs: [1000, 5000], enCok: 3, simdi: () => t });
  // Spotter present but its load fails: the gate buffers, son() resolves [] and the sentence is dropped.
  const bozukKws = { akis: () => ({ besle() {}, son: async () => { devre.hata('load failed'); return []; }, iptal() {} }) };
  const b = bulut();
  const k = kapi({ s: b.s, kws: () => (devre.kullanilabilir ? bozukKws : null) });
  await cumle(k);
  assert.equal(b.istekler.length, 0, 'first sentence with the failing spotter');
  assert.equal(devre.kullanilabilir, false, 'backing off');
  await cumle(k); await cumle(k);
  assert.equal(b.istekler.length, 0, 'while backing off the cloud stays closed (old code: every sentence went out here)');
  assert.equal(b.yerel.akis, 2, 'local recogniser covers the back-off period');
  // a failure reported during the back-off does not burn a retry
  assert.equal(devre.hata('again'), 1000);
  assert.equal(devre.hataSayisi, 1);
  t = 1000;
  assert.equal(devre.kullanilabilir, true, 'retry allowed after the back-off');
  assert.equal(devre.hata('x'), 5000);
  t = 6000;
  assert.equal(devre.hata('y'), null, 'third failure: retries exhausted');
  assert.equal(devre.tukendi, true);
  assert.equal(devre.kullanilabilir, false);
  devre.basari();
  assert.equal(devre.kullanilabilir, true, 'a successful load resets the breaker');
  assert.deepEqual(devre.durum(), { kullanilabilir: true, hata: 0, tukendi: false, sonHata: null, yenidenDenemeMs: 0 });
});

test('Y06: with a working spotter nothing changes (no trigger -> no STT at all; trigger -> selected provider)', async () => {
  const b = bulut();
  let tetikle = false;
  const kws = { akis: (onTetik) => ({ besle() { if (tetikle) { tetikle = false; onTetik('ad:bot'); } }, son: async () => [], iptal() {} }) };
  const k = kapi({ s: b.s, kws: () => kws });
  await cumle(k);
  assert.equal(b.istekler.length, 0); assert.equal(b.yerel.akis, 0);
  tetikle = true;
  await cumle(k);
  assert.equal(b.istekler.length, 1, 'the sentence with the bot name goes to the selected provider');
});

test('Y06: recogniserWithoutSpotter (the function bridge.js calls) never returns a cloud recogniser unless the rollback flag asks for it', () => {
  const bulutS = { bulutStt: true, akis: () => 'cloud-stream', yerelAkis: () => 'local-stream' };
  const yerelS = { bulutStt: false, akis: () => 'local-provider-stream', yerelAkis: () => 'local-stream' };
  // cloud provider, default: the local stream, or nothing
  const yedek = recogniserWithoutSpotter({ provider: bulutS, fallback: 'safe', localSttAvailable: true });
  assert.notEqual(yedek, bulutS);
  assert.equal(yedek.akis(), 'local-stream');
  assert.equal(yedek.bulutStt, undefined, 'the gate counts it as local');
  assert.equal(recogniserWithoutSpotter({ provider: bulutS, fallback: 'safe', localSttAvailable: false }), null);
  assert.equal(recogniserWithoutSpotter({ provider: bulutS }), null, 'defaults are the closed side');
  assert.equal(recogniserWithoutSpotter({ provider: bulutS, fallback: 'anything-else', localSttAvailable: false }), null, 'only the exact value text opens the cloud');
  // rollback flag: the selected provider, cloud included
  assert.equal(recogniserWithoutSpotter({ provider: bulutS, fallback: 'text', localSttAvailable: true }), bulutS);
  // local provider: unchanged in both modes
  assert.equal(recogniserWithoutSpotter({ provider: yerelS, fallback: 'safe', localSttAvailable: false }), yerelS);
  assert.equal(recogniserWithoutSpotter({ provider: yerelS, fallback: 'text', localSttAvailable: false }), yerelS);
});

test('Y06 wiring: bridge.js passes recogniserWithoutSpotter to every gate it builds (no private copy of the rule)', () => {
  // A Windows checkout has CRLF line ends (text=auto); the patterns below are written for LF.
  const kaynak = fs.readFileSync(fileURLToPath(new URL('../src/bridge.js', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  assert.match(kaynak, /import \{[^}]*\brecogniserWithoutSpotter\b[^}]*\} from '\.\/wake-gate\.js'/, 'imported from wake-gate.js');
  const govde = /function kwsYokStt\(\) \{([\s\S]*?)\n\}/.exec(kaynak);
  assert.ok(govde, 'kwsYokStt exists');
  assert.match(govde[1], /return recogniserWithoutSpotter\(\{ provider: saglayici, fallback: KWS_YEDEK, localSttAvailable: sttDosyalariVar\(\) \}\);/);
  assert.ok(!/yerelAkis|bulutStt/.test(govde[1]), 'the rule itself is not re-implemented in the bridge');
  assert.match(kaynak, /const KWS_YEDEK = kwsYedekKipi\(\);/, 'the flag is read through kwsYedekKipi');
  const kapilar = kaynak.match(/new SesKapisi\(\{[\s\S]*?\}\);/g) ?? [];
  assert.ok(kapilar.length >= 1);
  for (const k of kapilar) assert.match(k, /\n\s*kwsYokStt,\n/, 'each SesKapisi gets kwsYokStt');
  // the counter added for the flag case is summed into /health
  assert.match(kaynak, /const kapiKapanan = \{[^}]*kwsYokBulut: 0[^}]*\}/);
});
