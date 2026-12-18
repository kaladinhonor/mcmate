// Görev 22 C: bulut ses sağlayıcıları — sahte HTTP sunucularıyla istek biçimi, zaman aşımı → yerel yedek, bütçe sınırı,
// anahtar yok → açık hata, anahtar sızıntısı yok, maliyet defteri (ay geçişi, Chirp ücretsiz kota).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saglayiciKur, saglayiciPlani, UCRETSIZ_KATMAN_UYARISI } from '../src/voice-providers/index.js';
import { defterAc, maliyet, VARSAYILAN_FIYAT } from '../src/voice-providers/cost.js';
import { wavAyristir, wavYaz } from '../src/audio-pcm.js';
import { voiceProvider, voiceBudgetUsd } from '../src/settings.js';

const GEMINI_KEY = 'gem-ANAHTAR-SIZINTI-TESTI-1';
const GTTS_KEY = 'gtts-ANAHTAR-SIZINTI-TESTI-2';
const EL_KEY = 'el-ANAHTAR-SIZINTI-TESTI-3';
const KEYLER = [GEMINI_KEY, GTTS_KEY, EL_KEY];

/** Sahte sunucu: işleyici (req, body, res). Kapat: srv.close(). */
async function sunucu(isleyici) {
  const istekler = [];
  const srv = http.createServer((req, res) => {
    const parcalar = [];
    req.on('data', (c) => parcalar.push(c));
    req.on('end', () => {
      const govde = Buffer.concat(parcalar);
      const kayit = { yontem: req.method, url: req.url, basliklar: req.headers, govde };
      istekler.push(kayit);
      isleyici(kayit, res);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, istekler, kapat: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}
const json = (res, obj, kod = 200) => { res.writeHead(kod, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

function sahteYerel() {
  const sayac = { stt: 0, tts: 0, akis: 0, isit: [] };
  return {
    sayac,
    id: 'local',
    stt: async () => { sayac.stt++; return 'yerel metin'; },
    akis: () => { sayac.akis++; return { besle() {}, bitir: async () => 'yerel akis', iptal() {} }; },
    tts: async () => { sayac.tts++; return wavYaz(new Float32Array(480), 48000); },
    isit(o) { sayac.isit.push(o); },
    hazirMi: { stt: false, tts: false },
    durum: () => ({ stt: 'uyku', tts: 'uyku' }),
    kapat: async () => {},
  };
}
const ses1sn = () => Float32Array.from({ length: 16000 }, (_, i) => Math.sin(i / 20) * 0.3);
const gecici = () => fs.mkdtempSync(path.join(os.tmpdir(), 'g22c-'));
function kur({ ayar, env, fetchFn, saat, yerel = sahteYerel(), defterYolu = null, uyarilar = [] }) {
  const s = saglayiciKur({ ayar, yerel, env, fetchFn, saat, defterYolu, uyar: (m) => uyarilar.push(m), log: () => {} });
  return { s, yerel, uyarilar };
}
// Task 26 (B9a): cloud language defaults follow `language`; the Turkish expectations below set it explicitly.
const sesli = (cloud, ek = {}) => ({ language: 'tr', voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: true, ...cloud }, ...ek } });

test('G22 C ayar okuyucuları: voice.provider varsayılan local; bilinmeyen değer local; budgets.voiceUsd yalnız pozitif', () => {
  assert.equal(voiceProvider({}), 'local');
  assert.equal(voiceProvider({ voice: { provider: 'CLOUD-PAID' } }), 'cloud-paid');
  assert.equal(voiceProvider({ voice: { provider: 'x' } }), 'local');
  assert.equal(voiceBudgetUsd({ budgets: { voiceUsd: 2 } }), 2);
  assert.equal(voiceBudgetUsd({ budgets: { voiceUsd: 0 } }), null);
  assert.equal(voiceBudgetUsd({}), null);
});

test('G22 C local (varsayılan): bugünkü davranış, bulut çağrısı yok, hata yok', async () => {
  let cagri = 0;
  const { s, yerel } = kur({ ayar: {}, env: {}, fetchFn: async () => { cagri++; throw new Error('çağrılmamalı'); } });
  assert.equal(s.id, 'local');
  assert.equal(await s.stt(ses1sn()), 'yerel metin');
  assert.ok((await s.tts('merhaba')).length > 44);
  assert.equal(s.saglik().error, null);
  assert.equal(s.saglik().kip, 'local');
  assert.equal(cagri, 0);
  s.isit({ stt: true, tts: true });
  assert.deepEqual(yerel.sayac.isit, [{ stt: true, tts: true }]);
  assert.equal(s.akis().bitir.constructor.name, 'AsyncFunction');
});

test('G22 C Gemini STT: istek biçimi (model, başlık, inline_data WAV 16k), yanıt metni, maliyet (token)', async () => {
  const srv = await sunucu((k, res) => json(res, { candidates: [{ content: { parts: [{ text: ' merhaba dünya \n' }] } }], usageMetadata: { promptTokenCount: 40 } }));
  try {
    const { s } = kur({ ayar: sesli({ endpoints: { gemini: srv.url }, sttModel: 'gemini-ozel' }), env: { GEMINI_API_KEY: GEMINI_KEY }, fetchFn: fetch });
    assert.equal(await s.stt(ses1sn()), 'merhaba dünya');
    const k = srv.istekler[0];
    assert.equal(k.yontem, 'POST');
    assert.equal(k.url, '/v1beta/models/gemini-ozel:generateContent');
    assert.equal(k.basliklar['x-goog-api-key'], GEMINI_KEY);
    assert.ok(!k.url.includes(GEMINI_KEY), 'anahtar URL\'de değil');
    const g = JSON.parse(k.govde.toString());
    const parca = g.contents[0].parts;
    assert.match(parca[0].text, /Türkçe/);
    assert.equal(parca[1].inline_data.mime_type, 'audio/wav');
    const wav = wavAyristir(Buffer.from(parca[1].inline_data.data, 'base64'));
    assert.equal(wav.sampleRate, 16000); assert.equal(wav.channels, 1); assert.equal(wav.pcm.length, 32000);
    const m = s.saglik().maliyet;
    assert.equal(m.kalemler['gemini-stt'].tokenSayisi, 40);
    assert.ok(Math.abs(m.usd - (40 / 1e6) * 0.30) < 1e-9);
  } finally { await srv.kapat(); }
});

test('G22 C Google TTS: istek biçimi (Chirp 3 HD sesi, LINEAR16 48000), 48 kHz mono WAV; 24 kHz gelirse yeniden örneklenir; karakter sayacı', async () => {
  const wav24 = wavYaz(new Float32Array(2400).fill(0.1), 24000);
  let don = null;
  const srv = await sunucu((k, res) => json(res, { audioContent: (don ?? wavYaz(new Float32Array(4800).fill(0.1), 48000)).toString('base64') }));
  try {
    const { s } = kur({ ayar: sesli({ endpoints: { googleTts: srv.url }, ttsVoice: 'Kore' }), env: { GOOGLE_TTS_API_KEY: GTTS_KEY, GEMINI_API_KEY: GEMINI_KEY }, fetchFn: fetch });
    const wav = await s.tts('Merhaba dünya');
    const k = srv.istekler[0];
    assert.equal(k.url, '/v1/text:synthesize');
    assert.equal(k.basliklar['x-goog-api-key'], GTTS_KEY);
    const g = JSON.parse(k.govde.toString());
    assert.deepEqual(g.input, { text: 'Merhaba dünya' });
    assert.deepEqual(g.voice, { languageCode: 'tr-TR', name: 'tr-TR-Chirp3-HD-Kore' });
    assert.deepEqual(g.audioConfig, { audioEncoding: 'LINEAR16', sampleRateHertz: 48000 });
    const w = wavAyristir(wav);
    assert.equal(w.sampleRate, 48000); assert.equal(w.channels, 1);
    assert.equal(s.saglik().maliyet.kalemler['google-tts'].karakter, 13);
    assert.equal(s.saglik().maliyet.usd, 0, '1M karakter ücretsiz kota içinde');
    don = wav24;
    const w2 = wavAyristir(await s.tts('x'));
    assert.equal(w2.sampleRate, 48000);
    assert.ok(w2.pcm.length > 2 * 4000 && w2.pcm.length < 2 * 6000);
  } finally { await srv.kapat(); }
});

test('G22 C ElevenLabs: STT multipart (model_id, language_code, file) + xi-api-key; TTS pcm_48000 → WAV, model/dil gövdede', async () => {
  const pcm = Buffer.alloc(9600);
  const srv = await sunucu((k, res) => {
    if (k.url.startsWith('/v1/speech-to-text')) return json(res, { text: 'merhaba' });
    res.writeHead(200, { 'content-type': 'audio/pcm' }); res.end(pcm);
  });
  try {
    const { s } = kur({ ayar: { language: 'tr', voice: { provider: 'cloud-paid', cloud: { endpoints: { elevenlabs: srv.url }, elevenlabsVoiceId: 'SES_X' } } }, env: { ELEVENLABS_API_KEY: EL_KEY }, fetchFn: fetch });
    assert.equal(await s.stt(ses1sn()), 'merhaba');
    const a = srv.istekler[0];
    assert.equal(a.basliklar['xi-api-key'], EL_KEY);
    assert.match(a.basliklar['content-type'], /^multipart\/form-data/);
    const gv = a.govde.toString('latin1');
    assert.match(gv, /name="model_id"\r\n\r\nscribe_v2/);
    assert.match(gv, /name="language_code"\r\n\r\ntr/);
    assert.match(gv, /name="file"; filename="[^"]+"\r\nContent-Type: audio\/wav/);
    const wav = await s.tts('Selam');
    const b = srv.istekler[1];
    assert.equal(b.url, '/v1/text-to-speech/SES_X?output_format=pcm_48000');
    assert.equal(b.basliklar['xi-api-key'], EL_KEY);
    assert.deepEqual(JSON.parse(b.govde.toString()), { text: 'Selam', model_id: 'eleven_flash_v2_5', language_code: 'tr' });
    const w = wavAyristir(wav);
    assert.equal(w.sampleRate, 48000); assert.equal(w.pcm.length, 9600);
    const k = s.saglik().maliyet.kalemler;
    assert.ok(Math.abs(k['elevenlabs-stt'].usd - (1 / 3600) * 0.20) < 1e-9);
    assert.ok(Math.abs(k['elevenlabs-tts'].usd - 5 / 1000 * 0.04) < 1e-9);
  } finally { await srv.kapat(); }
});

test('G22 C zaman aşımı → yerel yedek (tek uyarı, sayaç); sonraki başarı uyarıyı sıfırlar; STT akis() tamponlayıp tek istek atar', async () => {
  let yavas = true;
  const srv = await sunucu((k, res) => { if (yavas) return; json(res, { candidates: [{ content: { parts: [{ text: 'bulut' }] } }] }); });
  try {
    const { s, yerel, uyarilar } = kur({ ayar: sesli({ endpoints: { gemini: srv.url }, timeouts: { sttMs: 500 } }), env: { GEMINI_API_KEY: GEMINI_KEY, GOOGLE_TTS_API_KEY: GTTS_KEY }, fetchFn: fetch });
    assert.equal(await s.stt(ses1sn()), 'yerel metin');
    assert.equal(await s.stt(ses1sn()), 'yerel metin');
    assert.equal(uyarilar.filter((m) => /Gemini STT/.test(m)).length, 1, 'tek uyarı satırı');
    assert.match(uyarilar.join('\n'), /yerel yedeğe düşüldü/);
    let h = s.saglik();
    assert.equal(h.yedek.stt, 2); assert.equal(h.bulut.sttHata, 2);
    assert.equal(h.sonHata.kod, 'zaman-asimi');
    assert.equal(yerel.sayac.stt, 2);
    yavas = false;
    const a = s.akis();
    for (let i = 0; i < 10; i++) a.besle(new Float32Array(1600));
    assert.equal(srv.istekler.length, 2, 'bitir() öncesi istek yok');
    assert.equal(await a.bitir(), 'bulut');
    assert.equal(srv.istekler.length, 3, 'tek istek');
    assert.equal(yerel.sayac.akis, 0, 'bulut STT seçiliyken yerel akış açılmadı');
    h = s.saglik();
    assert.equal(h.bulut.stt, 1);
  } finally { await srv.kapat(); }
});

test('G22 C HTTP hatası → yerel yedek (TTS); iptal edilen STT boş döner', async () => {
  const srv = await sunucu((k, res) => json(res, { error: { message: 'kota' } }, 429));
  try {
    const { s, yerel } = kur({ ayar: sesli({ endpoints: { googleTts: srv.url, gemini: srv.url } }), env: { GEMINI_API_KEY: GEMINI_KEY, GOOGLE_TTS_API_KEY: GTTS_KEY }, fetchFn: fetch });
    const wav = await s.tts('merhaba');
    assert.equal(yerel.sayac.tts, 1);
    assert.equal(wavAyristir(wav).sampleRate, 48000);
    assert.equal(s.saglik().sonHata.kod, 'http');
    assert.match(s.saglik().sonHata.mesaj, /HTTP 429/);
    const ac = new AbortController(); ac.abort();
    assert.equal(await s.stt(ses1sn(), { signal: ac.signal }), '');
  } finally { await srv.kapat(); }
});

test('G22 C bütçe sınırı: dolunca bulut çağrılmaz, yerel yedek + tek not; ay değişince bulut yeniden açılır', async () => {
  const srv = await sunucu((k, res) => json(res, { text: 'bulut' }));
  try {
    let simdi = Date.parse('2026-12-30T10:00:00Z');
    const dir = gecici();
    const ayar = { voice: { provider: 'cloud-paid', cloud: { endpoints: { elevenlabs: srv.url }, pricing: { elevenlabsSttUsdPerHour: 3600 } } }, budgets: { voiceUsd: 2 } }; // Task 26 (Y09): the call that would cross the cap is refused, so the cap equals two calls
    const { s, yerel, uyarilar } = kur({ ayar, env: { ELEVENLABS_API_KEY: EL_KEY }, fetchFn: fetch, saat: () => simdi, defterYolu: path.join(dir, 'voice-cost.json') });
    assert.equal(await s.stt(ses1sn()), 'bulut');            // 1 sn = 1 $
    assert.equal(await s.stt(ses1sn()), 'bulut');            // toplam 2 $ = sınır
    assert.equal(srv.istekler.length, 2);
    assert.equal(await s.stt(ses1sn()), 'yerel metin');
    assert.equal(await s.stt(ses1sn()), 'yerel metin');
    assert.equal(srv.istekler.length, 2, 'bütçe doluyken istek yok');
    assert.equal(uyarilar.filter((m) => /bütçesi doldu/.test(m)).length, 1);
    const h = s.saglik();
    assert.equal(h.maliyet.doldu, true); assert.equal(h.yedek.butce, 2); assert.equal(h.maliyet.ay, '2026-12');
    assert.equal(yerel.sayac.stt, 2);
    // defter diskte ve ay anahtarlı
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'voice-cost.json'), 'utf8'));
    assert.ok(Math.abs(d.aylar['2026-12'].usd - 2) < 1e-6);
    // ay geçişi: yeni ay sıfırdan başlar, bulut yeniden çalışır
    simdi = Date.parse('2027-01-01T00:00:10Z');
    assert.equal(s.saglik().maliyet.usd, 0);
    assert.equal(s.saglik().maliyet.doldu, false);
    assert.equal(await s.stt(ses1sn()), 'bulut');
    // yeniden açılışta defter okunur
    const { s: s2 } = kur({ ayar, env: { ELEVENLABS_API_KEY: EL_KEY }, fetchFn: fetch, saat: () => simdi, defterYolu: path.join(dir, 'voice-cost.json') });
    assert.ok(Math.abs(s2.saglik().maliyet.usd - 1) < 1e-6);
    simdi = Date.parse('2026-12-31T00:00:00Z');
    assert.ok(Math.abs(s2.saglik().maliyet.usd - 2) < 1e-6, 'eski ay defterde duruyor');
  } finally { await srv.kapat(); }
});

test('G22 C anahtar yok → açık hata (sessiz düşüş yok): cloud-paid, cloud-free anahtarsız, cloud-free onaysız', async () => {
  let cagri = 0;
  const fetchFn = async () => { cagri++; throw new Error('çağrılmamalı'); };
  // cloud-paid, anahtar yok
  let { s, yerel, uyarilar } = kur({ ayar: { voice: { provider: 'cloud-paid' } }, env: {}, fetchFn });
  assert.match(s.saglik().error, /ELEVENLABS_API_KEY yok/);
  assert.match(uyarilar[0], /ELEVENLABS_API_KEY/);
  assert.equal(s.id, 'local');
  assert.equal(await s.stt(ses1sn()), 'yerel metin');
  assert.equal(s.saglik().anahtarVar.ELEVENLABS_API_KEY, false);
  // cloud-free onaysız: anahtarlar olsa da kapalı, uyarı metni
  ({ s, uyarilar } = kur({ ayar: { voice: { provider: 'cloud-free', cloud: {} } }, env: { GEMINI_API_KEY: GEMINI_KEY, GOOGLE_TTS_API_KEY: GTTS_KEY }, fetchFn }));
  assert.equal(s.saglik().error, UCRETSIZ_KATMAN_UYARISI);
  assert.match(UCRETSIZ_KATMAN_UYARISI, /ürün geliştirmede/); assert.match(UCRETSIZ_KATMAN_UYARISI, /arkadaşlar/);
  assert.equal(s.id, 'local');
  assert.equal(s.hazirMi.stt, false);
  ({ s } = kur({ ayar: { voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: false } } }, env: { GEMINI_API_KEY: GEMINI_KEY }, fetchFn }));
  assert.equal(s.saglik().stt, 'yerel');
  // cloud-free onaylı ama yalnız Gemini anahtarı: STT bulut, TTS yerel, açık hata metni
  ({ s } = kur({ ayar: sesli({}), env: { GEMINI_API_KEY: GEMINI_KEY }, fetchFn }));
  assert.equal(s.saglik().stt, 'bulut'); assert.equal(s.saglik().tts, 'yerel');
  assert.match(s.saglik().error, /GOOGLE_TTS_API_KEY \(TTS\)/);
  assert.equal(cagri, 0);
  // saglayiciPlani değer döndürmez
  const p = saglayiciPlani({ ayar: sesli({}), env: { GEMINI_API_KEY: GEMINI_KEY } });
  assert.ok(!JSON.stringify(p).includes(GEMINI_KEY));
  // boş/boşluk anahtar = yok
  assert.equal(saglayiciPlani({ ayar: { voice: { provider: 'cloud-paid' } }, env: { ELEVENLABS_API_KEY: '  ' } }).bulutStt, false);
});

test('G22 C anahtar sızıntısı yok: sunucu anahtarı yanıtta yankılasa bile hata metni, uyarı, /health ve defter anahtar içermez', async () => {
  const srv = await sunucu((k, res) => {
    const yankı = `bad key ${k.basliklar['x-goog-api-key'] ?? ''}${k.basliklar['xi-api-key'] ?? ''}`;
    json(res, { error: { message: yankı } }, 401);
  });
  try {
    const dir = gecici();
    const yolDefter = path.join(dir, 'voice-cost.json');
    for (const [ayar, env] of [
      [sesli({ endpoints: { gemini: srv.url, googleTts: srv.url } }), { GEMINI_API_KEY: GEMINI_KEY, GOOGLE_TTS_API_KEY: GTTS_KEY }],
      [{ voice: { provider: 'cloud-paid', cloud: { endpoints: { elevenlabs: srv.url } } } }, { ELEVENLABS_API_KEY: EL_KEY }],
    ]) {
      const { s, uyarilar } = kur({ ayar, env, fetchFn: fetch, defterYolu: yolDefter });
      await s.stt(ses1sn()); await s.tts('merhaba');
      const hepsi = JSON.stringify(s.saglik()) + uyarilar.join('\n');
      for (const k of KEYLER) assert.ok(!hepsi.includes(k), `anahtar sızdı: ${k.slice(0, 6)}…`);
      assert.match(hepsi, /\*\*\*/, 'yankılanan değer maskelendi');
    }
    if (fs.existsSync(yolDefter)) for (const k of KEYLER) assert.ok(!fs.readFileSync(yolDefter, 'utf8').includes(k));
    // ağ hatası metni (bağlantı reddi)
    const { s, uyarilar } = kur({ ayar: sesli({ endpoints: { gemini: 'http://127.0.0.1:1' } }), env: { GEMINI_API_KEY: GEMINI_KEY }, fetchFn: fetch });
    assert.equal(await s.stt(ses1sn()), 'yerel metin');
    for (const k of KEYLER) assert.ok(!(JSON.stringify(s.saglik()) + uyarilar.join('\n')).includes(k));
  } finally { await srv.kapat(); }
});

test('G22 C maliyet defteri: Chirp 1M karakter ücretsiz sonra 30 $/1M; Gemini ses 32 token/sn tahmini; fiyat ayarla geçersiz kılınır; bozuk defter boş sayılır', () => {
  const f = VARSAYILAN_FIYAT;
  const d = defterAc({ yol: null, saat: () => Date.parse('2026-12-01T00:00:00Z') });
  assert.equal(d.kaydet('google-tts', { karakter: 900_000 }), 0);
  assert.ok(Math.abs(d.kaydet('google-tts', { karakter: 200_000 }) - (100_000 / 1e6) * 30) < 1e-9, 'yalnız eşiği aşan kısım ücretli');
  assert.ok(Math.abs(d.kaydet('google-tts', { karakter: 100_000 }) - 3) < 1e-9);
  assert.ok(Math.abs(maliyet('gemini-stt', { saniye: 10 }, {}, f) - (320 / 1e6) * 0.30) < 1e-12);
  assert.ok(Math.abs(maliyet('elevenlabs-stt', { saniye: 1800 }, {}, f) - 0.10) < 1e-12);
  const dir = gecici();
  fs.writeFileSync(path.join(dir, 'd.json'), '{bozuk');
  // Task 26 (Y07): a broken ledger is a fault by default (g26-voice-budget.test.mjs); the old "counts as empty and is
  // overwritten" behaviour is what MCMATE_LEDGER_FAIL_OPEN=1 restores.
  assert.ok(defterAc({ yol: path.join(dir, 'd.json'), env: {} }).hata());
  const d2 = defterAc({ yol: path.join(dir, 'd.json'), env: { MCMATE_LEDGER_FAIL_OPEN: '1' } });
  assert.equal(d2.usd(), 0);
  d2.kaydet('elevenlabs-tts', { karakter: 1000 });
  assert.ok(Math.abs(JSON.parse(fs.readFileSync(path.join(dir, 'd.json'), 'utf8')).aylar[d2.ay()].usd - 0.04) < 1e-9);
});

test('G22 C isit/hazirMi: bulut kolu yerel modeli ısıtmaz; yedek için yerel tembel kalır', () => {
  const { s, yerel } = kur({ ayar: sesli({}), env: { GEMINI_API_KEY: GEMINI_KEY, GOOGLE_TTS_API_KEY: GTTS_KEY }, fetchFn: fetch });
  s.isit({ stt: true, tts: true });
  assert.deepEqual(yerel.sayac.isit, [{ stt: false, tts: false }]);
  assert.deepEqual(s.hazirMi, { stt: true, tts: true });
  const k2 = kur({ ayar: sesli({}), env: { GEMINI_API_KEY: GEMINI_KEY }, fetchFn: fetch });
  k2.s.isit({ stt: true, tts: true });
  assert.deepEqual(k2.yerel.sayac.isit, [{ stt: false, tts: true }], 'anahtarı olmayan kol yerelde ısınır');
});
