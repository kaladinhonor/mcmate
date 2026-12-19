// Görev 7 Ö3 / §10-4 / Ö11: köprüde istek yolu (Discord'a bağlanmaz; tüm bağımlılıklar sahte).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { durIstegiMi } from '../src/stop.js';
import { istekIsle, zamanSatiri } from '../src/request-flow.js';
import { uyandirmaCikar } from '../src/text.js';
import { niyetBul } from '../src/quick-reply.js';

const DERLEM = JSON.parse(readFileSync(new URL('./stop-corpus.json', import.meta.url), 'utf8'));
const K = ['botley', 'bötley', 'botleyim', 'bot ley', 'botlay', 'botle', 'bot', 'botum'];

test('Ö3: dur derlemi (süpervizörle ortak): her söyleyiş dur, uzun cümle/soru/durum değil', () => {
  for (const s of DERLEM.dur) assert.equal(durIstegiMi(s, K), true, `dur olmalı: ${s}`);
  for (const s of DERLEM.degil) assert.equal(durIstegiMi(s, K), false, `dur DEĞİL: ${s}`);
});

function sahte({ hizliCevap = false, hizliMs = 0, olayMs = 0 } = {}) {
  const sira = [];
  const zamanlar = [];
  const t0 = Date.now();
  const d = {
    kelimeler: K, komutlar: null, uyandirmaCikar,
    hizliNiyet: (m) => !!niyetBul(m, K),
    hizliCevapla: async () => { sira.push('hizli_dene'); await new Promise((r) => setTimeout(r, hizliMs)); return hizliCevap; },
    onayCal: () => { sira.push(['onay', Date.now() - t0]); return true; },
    olayGonder: async (g) => { sira.push(['olay', g.text, g.istekId]); await new Promise((r) => setTimeout(r, olayMs)); return { ok: true, status: 202, veri: { ok: true, modelsizDur: /dur/.test(g.text) || undefined } }; },
    log: () => {}, uyar: () => {},
    zaman: (id, adim, ek) => zamanlar.push({ id, adim, ...ek }),
  };
  return { d, sira, zamanlar };
}
const ARKADAS = { arkadas: true, user: 'BobMc' };

test('Ö3: arkadaşın dur sözü onay sesi ÇALMADAN ve hızlı cevap denenmeden hemen /event; köprü kendi sesini çalmaz', async () => {
  const { d, sira, zamanlar } = sahte();
  const r = await istekIsle({ kaynak: 'ses', metin: 'botleyim dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma', istekId: 'abc' }, d);
  assert.equal(r.yol, 'dur');
  assert.deepEqual(sira, [['olay', 'dur', 'abc']]); // Görev 20 A31(3): kanonik "dur" metni
  assert.deepEqual(zamanlar.map((z) => z.adim), ['event_post', 'event_cevap']);
  assert.equal(zamanlar[1].modelsizDur, true);
  // Yazı da aynı yol
  const y = sahte();
  assert.equal((await istekIsle({ kaynak: 'yazi', metin: 'DUR!', userId: '111111111111111111', kim: ARKADAS, neden: 'mention' }, y.d)).yol, 'dur');
  assert.deepEqual(y.sira.map((x) => x[0]), ['olay']);
  // Misafirin "dur"u hızlı yoldan gitmez (iptal yetkisi yok): normal istek, onay sesiyle
  const m = sahte();
  assert.equal((await istekIsle({ kaynak: 'ses', metin: 'botley dur', userId: '222222222222222222', kim: { arkadas: false, user: 'misafir' }, neden: 'uyandirma' }, m.d)).yol, 'olay');
  assert.equal(m.sira[0][0], 'onay');
});

test('§10-4: hızlı cevap kalıbına uymayan istekte onay sesi /status beklemeden (ilk iş) çalar', async () => {
  const { d, sira } = sahte({ hizliMs: 700 });
  const t0 = Date.now();
  const r = await istekIsle({ kaynak: 'ses', metin: 'botley bana odun getir', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d);
  assert.equal(r.yol, 'olay');
  assert.equal(sira[0][0], 'onay', 'önce onay');
  assert.ok(sira[0][1] < 50, `onay ${sira[0][1]} ms`);
  assert.ok(!sira.includes('hizli_dene'), 'kalıba uymayan istekte hızlı cevap denenmez');
  assert.ok(Date.now() - t0 < 300);
  // Kalıba uyan soru: hızlı cevap denenir; başarılıysa onay ve olay yok
  const h = sahte({ hizliCevap: true });
  assert.equal((await istekIsle({ kaynak: 'ses', metin: 'botley canın kaç', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, h.d)).yol, 'hizli');
  assert.deepEqual(h.sira, ['hizli_dene']);
  // Hızlı cevap başarısız (uç kapalı): onay + olay
  const f = sahte({ hizliCevap: false });
  assert.equal((await istekIsle({ kaynak: 'ses', metin: 'botley canın kaç', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, f.d)).yol, 'olay');
  assert.deepEqual(f.sira.map((x) => (Array.isArray(x) ? x[0] : x)), ['hizli_dene', 'onay', 'olay']);
});

test('Görev 31: MCMATE_BRIDGE_LEGACY_ORDER=1 tanımlı olsa da yok sayılır (dur hızlı yoldan, onay sesi ve hızlı cevap yok)', async () => {
  process.env.MCMATE_BRIDGE_LEGACY_ORDER = '1';
  try {
    const { d, sira } = sahte();
    const r = await istekIsle({ kaynak: 'ses', metin: 'botley dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d);
    assert.equal(r.yol, 'dur');
    assert.deepEqual(sira.map((x) => (Array.isArray(x) ? x[0] : x)), ['olay']);
    // Kalıba uymayan istek: hızlı cevap denenmez, önce onay (eski sıra hızlı cevabı hep önce denerdi).
    const k = sahte();
    assert.equal((await istekIsle({ kaynak: 'ses', metin: 'botley bana odun getir', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, k.d)).yol, 'olay');
    assert.deepEqual(k.sira.map((x) => (Array.isArray(x) ? x[0] : x)), ['onay', 'olay']);
  } finally {
    delete process.env.MCMATE_BRIDGE_LEGACY_ORDER;
  }
});

test('Ö11: zaman satırı biçimi (metin yok; kimlik, adım, epoch ms)', () => {
  const s = zamanSatiri('abc', 'onay_basla', {}, 1000);
  assert.equal(s, 'ZAMAN {"id":"abc","adim":"onay_basla","t":1000}');
});

test('Ö10: olayGonder anahtar başlığını koyar (dosya önce, sonra MCMATE_EVENT_KEY); anahtarsızsa başlık yok', async () => {
  const { olayGonder, olayAnahtari, OLAY_BASLIK, ESKI_OLAY_BASLIK } = await import('../src/event.js');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const d = mkdtempSync(path.join(tmpdir(), 'ses-anahtar-'));
  const dosya = path.join(d, 'olay-anahtari');
  assert.equal(olayAnahtari({ env: {}, dosya }), null);
  assert.equal(olayAnahtari({ env: { MCMATE_EVENT_KEY: 'e'.repeat(30) }, dosya }), 'e'.repeat(30));
  assert.equal(olayAnahtari({ env: { MCAI_OLAY_ANAHTARI: 'e'.repeat(30) }, dosya }), 'e'.repeat(30), 'G31: eski ad hâlâ okunur');
  assert.equal(olayAnahtari({ env: { MCAI_OLAY_ANAHTARI: 'h'.repeat(30), MCMATE_EVENT_KEY: 'e'.repeat(30) }, dosya }), 'e'.repeat(30), 'G31: yeni ad kazanır');
  writeFileSync(dosya, 'f'.repeat(48) + '\n');
  assert.equal(olayAnahtari({ env: { MCMATE_EVENT_KEY: 'e'.repeat(30) }, dosya }), 'f'.repeat(48), 'dosya (güncel süpervizör) önce');
  let basliklar;
  const fetchFn = async (_u, o) => { basliklar = o.headers; return { status: 202, ok: true, json: async () => ({ ok: true }) }; };
  await olayGonder('http://x', { a: 1 }, { fetchFn, anahtar: 'g'.repeat(40) });
  assert.equal(OLAY_BASLIK, 'x-mcmate-event-key');
  assert.equal(basliklar[OLAY_BASLIK], 'g'.repeat(40));
  assert.equal(basliklar[ESKI_OLAY_BASLIK], 'g'.repeat(40), 'G31: eski başlık da gider (bir sürüm)');
  await olayGonder('http://x', { a: 1 }, { fetchFn, anahtar: null });
  assert.equal(basliklar[OLAY_BASLIK], undefined);
  assert.equal(basliklar[ESKI_OLAY_BASLIK], undefined);
});

test('§10-5: /say sonucu (caliyor/yaziya_dustu/hata), kuyruk taşması raporlanır; /say?bekle=1 HTTP; Ö11 say_alindi/cal_basla', async () => {
  const { SoylemeKuyrugu } = await import('../src/speak.js');
  const { wavYaz } = await import('../src/audio-pcm.js');
  const { apiSunucusu } = await import('../src/http-api.js');
  let ttsHata = false, yaziHata = false, bagli = true;
  const olaylar = [];
  const k = new SoylemeKuyrugu({
    ttsAl: async () => { if (ttsHata) throw new Error('tts kapalı'); return wavYaz(new Float32Array(480), 48000); },
    sesCal: async () => { await new Promise((r) => setTimeout(r, 30)); },
    yaziGonder: async () => { if (yaziHata) throw new Error('discord yok'); },
    sesBagli: () => bagli, maxKuyruk: 2,
    olay: (adim, is) => olaylar.push([adim, is.istekId]),
  });
  assert.deepEqual(await k.ekleSonuclu({ text: 'a', channel: 'voice', istekId: 'id1' }).sonuc, { durum: 'caliyor' });
  assert.deepEqual(olaylar[0], ['cal_basla', 'id1']);
  ttsHata = true;
  const r2 = await k.ekleSonuclu({ text: 'b', channel: 'voice' }).sonuc;
  assert.equal(r2.durum, 'yaziya_dustu');
  assert.match(r2.hata, /TTS: tts kapalı/);
  yaziHata = true;
  assert.equal((await k.ekleSonuclu({ text: 'c', channel: 'voice' }).sonuc).durum, 'hata');
  assert.equal((await k.ekleSonuclu({ text: 'd', channel: 'text' }).sonuc).durum, 'hata');
  ttsHata = false; yaziHata = false;
  assert.equal((await k.ekleSonuclu({ text: 'e', channel: 'text' }).sonuc).durum, 'yazildi');
  // Taşma: en eski atılır ama sahibine 'atildi' ve sayaç
  const s1 = k.ekleSonuclu({ text: '1', channel: 'voice' });
  const s2 = k.ekleSonuclu({ text: '2', channel: 'voice' });
  const s3 = k.ekleSonuclu({ text: '3', channel: 'voice' });
  const s4 = k.ekleSonuclu({ text: '4', channel: 'voice' });
  assert.equal(s4.atilan, 1);
  const atilanlar = (await Promise.all([s1.sonuc, s2.sonuc, s3.sonuc, s4.sonuc])).filter((x) => x.durum === 'atildi');
  assert.ok(atilanlar.length >= 1);
  assert.ok(k.sayac.atilan >= 1);
  assert.ok(k.sayac.sesHatasi >= 2 && k.sayac.yaziHatasi >= 2);
  // HTTP: /say?bekle=1
  const zamanlar = [];
  const srv = apiSunucusu({ kuyruk: k, saglik: () => ({}), zaman: (id, adim) => zamanlar.push([id, adim]), anahtarZorunlu: () => false });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const say = (yol, g) => fetch(`http://127.0.0.1:${port}${yol}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(g) }).then(async (r) => [r.status, await r.json()]);
  const [st, j] = await say('/say?bekle=1', { text: 'merhaba', channel: 'voice', istekId: 'abcd1234' });
  assert.equal(st, 200);
  assert.equal(j.durum, 'caliyor');
  assert.deepEqual(zamanlar, [['abcd1234', 'say_alindi']]);
  assert.ok(olaylar.some((o) => o[0] === 'cal_basla' && o[1] === 'abcd1234'));
  ttsHata = true; yaziHata = true;
  const [st2, j2] = await say('/say?bekle=1', { text: 'x', channel: 'voice' });
  assert.equal(st2, 502);
  assert.equal(j2.durum, 'hata');
  ttsHata = false; yaziHata = false;
  const [st3, j3] = await say('/say', { text: 'eski', channel: 'voice' });
  assert.equal(st3, 200);
  assert.equal(j3.ok, true, 'bekle yoksa eski sözleşme');
  await k.bosalinca();
  srv.close();
});
