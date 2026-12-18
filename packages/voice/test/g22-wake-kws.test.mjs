// Görev 22 B: yerel uyandırma (KWS) — kapı (wake-gate.js), karar (event.js sozKarari), istek yolu (request-flow.js),
// anahtar dosyası üretimi (kws.js), KWS işçi protokolü (kws-worker-core.js, kws-client.js). Model gerekmez (sahte KWS/STT).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { SesKapisi, wakeModu, VARSAYILAN_WAKE_MODU } from '../src/wake-gate.js';
import { KonusmaPenceresi, sozKarari } from '../src/event.js';
import { istekIsle } from '../src/request-flow.js';
import { uyandirmaCikar } from '../src/text.js';
import { niyetBul } from '../src/quick-reply.js';
import { anahtarIfadeleri, anahtarSatirlari, ifadeBirimleri, bpeKodla, turkceFonemler, etiketCoz, ingilizceYazimlar, kwsAdlari } from '../src/kws.js';
import { kwsIsleyici } from '../src/kws-worker-core.js';
import { KwsIsci, TembelKws } from '../src/kws-client.js';
import { wakeSettings } from '../src/settings.js';

const AD = ['karadin', 'kara din'];
const IK = ['bot', 'botum'];
const TUM = [...AD, ...IK];
const ARKADAS = { arkadas: true, user: 'BobMc' };
const MISAFIR = { arkadas: false, user: 'misafir' };
const bekle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// Sahte ses: her cümle 100 ms'lik parçalar; parça değeri = cümle kodu. Ad işareti: parçanın ilk örneği 0.77 (cümle
// sürerken algılanır) ya da 0.66 (yalnız cümle sonunda algılanır); "bot dur" işareti 0.55.
const es = (a, b) => Math.abs(a - b) < 1e-6;
const parca = (kod, isaret = null) => { const f = new Float32Array(1600).fill(kod); if (isaret !== null) f[0] = isaret; return f; };

function sahteStt(metinler) {
  const s = { akisSayisi: 0, ornekler: [] };
  s.akis = () => {
    s.akisSayisi++;
    let n = 0, kod = null;
    return {
      besle(f) { n += f.length; kod ??= Math.round(f[1] * 100) / 100; },
      async bitir() { s.ornekler.push(n); await bekle(1); return metinler.get(kod) ?? ''; },
      iptal() {},
    };
  };
  return s;
}

function sahteKws() {
  const k = { akisSayisi: 0 };
  k.akis = (onTetik) => {
    k.akisSayisi++;
    const tetik = [];
    let sonda = [];
    return {
      besle(f) {
        if (es(f[0], 0.77)) { tetik.push('ad:karadin'); setImmediate(() => onTetik('ad:karadin', 0.5)); }
        if (es(f[0], 0.55)) { tetik.push('dur:bot_dur'); setImmediate(() => onTetik('dur:bot_dur', 0.5)); }
        if (es(f[0], 0.66)) sonda.push('ad:karadin');
      },
      async son() { await bekle(1); return [...new Set([...tetik, ...sonda])]; },
      iptal() {},
    };
  };
  return k;
}

/** Köprüdeki bileşimin aynısı (bridge.js kapiOlustur + transkriptIsle + istekIsle), sahte bağımlılıklarla. */
function kopru({ mod, metinler, kws = sahteKws(), kim = ARKADAS, hizliCevap = false, simdi = () => 0 }) {
  const pencere = new KonusmaPenceresi({ sureSn: 20, simdi });
  const stt = sahteStt(metinler);
  const sonuc = { yol: [], olay: [], onay: 0, uyandi: [] };
  const d = {
    kelimeler: TUM, komutlar: null, uyandirmaCikar,
    hizliNiyet: (m) => !!niyetBul(m, TUM),
    hizliCevapla: async () => hizliCevap,
    onayCal: () => { sonuc.onay++; return true; },
    olayGonder: async (g) => { sonuc.olay.push(g.text); return { ok: true, status: 202, veri: { ok: true } }; },
    log: () => {}, uyar: () => {},
  };
  const kapi = new SesKapisi({
    mod, stt, kws: typeof kws === 'function' ? kws : () => kws,
    pencereAcik: () => pencere.icinde('u1'),
    uyandi: (t) => sonuc.uyandi.push(t.tur),
    sonuc: async (metin, ek) => {
      const { k, yol } = sozKarari(metin, { userId: 'u1', kelimeler: AD, tumKelimeler: TUM, pencere, ikincil: IK, kws: ek.kws });
      if (yol === 'yok') { sonuc.yol.push('yok'); return; }
      if (yol === 'yalnizAd') { sonuc.yol.push('yalnizAd'); d.onayCal('u1'); return; }
      const r = await istekIsle({ kaynak: 'ses', metin, userId: '111111111111111111', kim, neden: k.neden }, d);
      sonuc.yol.push(`${r.yol}:${k.neden}${k.kwsZorla ? '+kws' : ''}`);
    },
  });
  const cumle = async (parcalar, { gecerli = true } = {}) => {
    kapi.baslangic();
    for (const p of parcalar) { kapi.parca(p); await bekle(0); }
    await kapi.bitis({ gecerli });
  };
  return { kapi, stt, sonuc, cumle, pencere };
}

test('G22 B kws: ad yoksa (pencere kapalı) cümle STT\'ye HİÇ gitmez', async () => {
  const b = kopru({ mod: 'kws', metinler: new Map([[0.1, 'bugün hava güzel']]) });
  await b.cumle([parca(0.1), parca(0.1), parca(0.1)]);
  assert.equal(b.stt.akisSayisi, 0);
  assert.deepEqual(b.sonuc.yol, []);
  assert.equal(b.kapi.sayac.kwsAtlanan, 1);
});

test('G22 B kws: ad cümle ortasında duyulunca adın ÖNCESİ dahil tüm ses STT\'ye gider; karar uyandırma, pencere açılır', async () => {
  const b = kopru({ mod: 'kws', metinler: new Map([[0.2, 'hey karadin bana odun getir']]) });
  await b.cumle([parca(0.2), parca(0.2), parca(0.2, 0.77), parca(0.2), parca(0.2)]);
  assert.equal(b.stt.akisSayisi, 1);
  assert.deepEqual(b.stt.ornekler, [5 * 1600], 'kayıp yok: 5 parça');
  assert.deepEqual(b.sonuc.yol, ['olay:uyandirma']);
  assert.deepEqual(b.sonuc.olay, ['hey karadin bana odun getir']);
  assert.equal(b.sonuc.onay, 1);
  assert.deepEqual(b.sonuc.uyandi, ['ad'], 'ön ısıtma tetiklendi');
  assert.equal(b.pencere.icinde('u1'), true);
});

test('G22 B kws: ad yalnız cümle sonunda algılansa da (geç tetik) tüm cümle STT\'ye gider', async () => {
  const b = kopru({ mod: 'kws', metinler: new Map([[0.3, 'odun getir karadin']]) });
  await b.cumle([parca(0.3), parca(0.3), parca(0.3, 0.66)]);
  assert.deepEqual(b.stt.ornekler, [3 * 1600]);
  assert.deepEqual(b.sonuc.yol, ['olay:uyandirma']);
});

test('G22 B kws: STT adı yanlış yazsa da KWS adı duyduysa uyandırmadır; yanlış yazılmış "yalnız ad" onay sesi (modele gitmez)', async () => {
  const b = kopru({ mod: 'kws', metinler: new Map([[0.4, 'kalanın buraya gel'], [0.5, 'kalanın'], [0.6, 'Karadin.']]) });
  await b.cumle([parca(0.4, 0.77), parca(0.4)]);
  assert.deepEqual(b.sonuc.yol, ['olay:uyandirma+kws']);
  await b.cumle([parca(0.5, 0.77)]);
  await b.cumle([parca(0.6, 0.77)]);
  assert.deepEqual(b.sonuc.yol.slice(1), ['yalnizAd', 'yalnizAd']);
  assert.equal(b.sonuc.olay.length, 1, 'yalnız ad modele gitmedi');
  assert.equal(b.sonuc.onay, 3);
});

test('G22 B kws: açık konuşma penceresinde adsız cümle doğrudan STT\'ye gider (pencere); süre dolunca gitmez', async () => {
  let t = 0;
  const b = kopru({ mod: 'kws', metinler: new Map([[0.2, 'karadin gel'], [0.3, 'bir de odun getir'], [0.4, 'tamam sağol']]), simdi: () => t });
  await b.cumle([parca(0.2, 0.77)]);
  t = 10_000;
  await b.cumle([parca(0.3), parca(0.3)]);
  assert.deepEqual(b.sonuc.yol, ['olay:uyandirma', 'olay:pencere']);
  t = 25_000; // pencere uzamaz (A07-6): uyandırmadan 25 sn sonra kapalı
  await b.cumle([parca(0.4)]);
  assert.equal(b.stt.akisSayisi, 2, 'kapalı pencerede STT çalışmadı');
  assert.deepEqual(b.sonuc.yol, ['olay:uyandirma', 'olay:pencere']);
});

test('G22 B kws: "bot dur" KWS tetiği -> modelsiz dur yolu (arkadaş); misafirde normal istek; "bot durumu ne" değil', async () => {
  const b = kopru({ mod: 'kws', metinler: new Map([[0.7, 'bot dur']]) });
  await b.cumle([parca(0.7, 0.55)]);
  assert.deepEqual(b.sonuc.yol, ['dur:uyandirma']);
  assert.deepEqual(b.sonuc.olay, ['dur']);
  assert.equal(b.sonuc.onay, 0, 'dur onay sesi çalmaz');
  assert.equal(b.pencere.icinde('u1'), false, '"bot dur" pencere açmaz');
  const m = kopru({ mod: 'kws', metinler: new Map([[0.7, 'bot dur']]), kim: MISAFIR });
  await m.cumle([parca(0.7, 0.55)]);
  assert.deepEqual(m.sonuc.yol, ['olay:uyandirma'], 'misafirin dur\'u iptal etmez');
  const y = kopru({ mod: 'kws', metinler: new Map([[0.8, 'bot durumu ne']]) });
  await y.cumle([parca(0.8, 0.55)]);
  assert.deepEqual(y.sonuc.yol, ['yok'], 'dur tetiği zorlamaz, metin karar verir');
});

test('G22 B kws: hızlı cevap (modelsiz) yolu korunur; misafire hızlı cevap yok', async () => {
  const b = kopru({ mod: 'kws', metinler: new Map([[0.2, 'karadin neredesin']]), hizliCevap: true });
  await b.cumle([parca(0.2, 0.77)]);
  assert.deepEqual(b.sonuc.yol, ['hizli:uyandirma']);
  assert.equal(b.sonuc.olay.length, 0);
  const m = kopru({ mod: 'kws', metinler: new Map([[0.2, 'karadin neredesin']]), hizliCevap: true, kim: MISAFIR });
  await m.cumle([parca(0.2, 0.77)]);
  assert.deepEqual(m.sonuc.yol, ['olay:uyandirma']);
});

test('G22 B text: her cümle STT\'ye gider, KWS kullanılmaz (G21 davranışı)', async () => {
  const kws = sahteKws();
  const b = kopru({ mod: 'text', kws, metinler: new Map([[0.1, 'bugün hava güzel'], [0.2, 'karadin gel']]) });
  await b.cumle([parca(0.1)]);
  await b.cumle([parca(0.2, 0.77)]);
  assert.equal(b.stt.akisSayisi, 2);
  assert.equal(kws.akisSayisi, 0);
  assert.deepEqual(b.sonuc.yol, ['yok', 'olay:uyandirma']);
});

test('G22 B both: STT her cümlede; KWS tetiği STT adı kaçırsa da uyandırır', async () => {
  const b = kopru({ mod: 'both', metinler: new Map([[0.1, 'bugün hava güzel'], [0.4, 'kalanın buraya gel']]) });
  await b.cumle([parca(0.1)]);
  await b.cumle([parca(0.4, 0.77)]);
  assert.equal(b.stt.akisSayisi, 2);
  assert.deepEqual(b.sonuc.yol, ['yok', 'olay:uyandirma+kws']);
});

test('G22 B: KWS yüklenemezse (kws() null) metin uyandırmasına düşülür; geçersiz (kısa) cümle atılır', async () => {
  const b = kopru({ mod: 'kws', kws: () => null, metinler: new Map([[0.2, 'karadin gel']]) });
  await b.cumle([parca(0.2)]);
  assert.deepEqual(b.sonuc.yol, ['olay:uyandirma']);
  await b.cumle([parca(0.2, 0.77)], { gecerli: false });
  assert.equal(b.sonuc.yol.length, 1);
});

test('G22 B: wake modu ayarı (voice.wake.mode, MCMATE_WAKE_MODE öncelikli, geçersiz -> varsayılan) ve ham ayarlar', () => {
  assert.equal(wakeModu({}, {}), VARSAYILAN_WAKE_MODU);
  assert.equal(wakeModu({ voice: { wake: { mode: 'kws' } } }, {}), 'kws');
  assert.equal(wakeModu({ voice: { wake: { mode: 'BOTH' } } }, {}), 'both');
  assert.equal(wakeModu({ voice: { wake: { mode: 'x' } } }, {}), VARSAYILAN_WAKE_MODU);
  assert.equal(wakeModu({ voice: { wake: { mode: 'kws' } } }, { MCMATE_WAKE_MODE: 'text' }), 'text');
  assert.deepEqual(wakeSettings({ voice: { wake: { mode: 'kws', model: 'zh-en-3M', threshold: 0.3, score: 2 } } }), { mode: 'kws', model: 'zh-en-3M', threshold: 0.3, score: 2 });
  assert.deepEqual(wakeSettings({ voice: { wake: { threshold: 5, score: 'x' } } }), { mode: null, model: null, threshold: null, score: null });
});

// ---------- anahtar dosyası ----------

test('G22 B anahtarlar: botun adı (>=4 harf) "ad", ikincil + dur "dur"; kısa/rakamlı ad atlanır; etiket çözümü', () => {
  const ifs = anahtarIfadeleri({ adlar: ['Karadin', 'karadin', 'kara din', 'bot', 'x1y2', 'abc'], ikinciller: ['bot', 'botum'] });
  assert.deepEqual(ifs, [
    { ifade: 'karadin', etiket: 'ad' }, { ifade: 'kara din', etiket: 'ad' },
    { ifade: 'bot dur', etiket: 'dur' }, { ifade: 'botum dur', etiket: 'dur' },
  ]);
  assert.deepEqual(etiketCoz('ad:kara_din'), { tur: 'ad', ifade: 'kara din' });
  assert.deepEqual(etiketCoz('dur:bot_dur'), { tur: 'dur', ifade: 'bot dur' });
});

test('G22 B anahtarlar: KWS adları = botun adı + addan belirgin farklı takma adlar (STT yazım varyantları atlanır)', () => {
  const ayar = ['karadin', 'karadın', 'karadinim', 'kara din', 'garadin', 'karadi', 'mcmate'];
  assert.deepEqual(kwsAdlari(['karadin'], ayar), ['karadin', 'mcmate']);
  assert.deepEqual(kwsAdlari([], ['karadin', 'karadi']), ['karadin', 'karadi'], 'ad bilinmiyorsa hepsi');
});

test('G22 B anahtarlar: Türkçe BPE (seda) satırları, skor/eşik/etiket biçimi; tokenlanamayan ifade atlanır', () => {
  const vocab = new Set(['▁kar', '▁ka', 'ra', 'a', 'di', 'n', '▁bo', 't', '▁dur', '▁']);
  const r = anahtarSatirlari({ ifadeler: [{ ifade: 'karadin', etiket: 'ad' }, { ifade: 'bot dur', etiket: 'dur' }, { ifade: 'xyz', etiket: 'ad' }], model: { birim: 'bpe-tr', vocab }, skor: 1.5, esik: 0.3, durEsik: 0.4 });
  assert.deepEqual(r.satirlar, ['▁kar a di n :1.5 #0.3 @ad:karadin', '▁ka ra di n :1.5 #0.3 @ad:karadin', '▁bo t ▁dur :1.5 #0.4 @dur:bot_dur']);
  assert.deepEqual(r.atlanan, ['xyz']);
});

test('G22 B anahtarlar: sentencepiece unigram (Viterbi) kodlaması ve İngilizce yazım varyantları', () => {
  const p = new Map([['▁K', -5], ['AR', -4], ['AD', -4], ['IN', -3], ['▁', -2], ['K', -3], ['A', -3], ['R', -3], ['D', -3], ['I', -3], ['N', -3], ['▁KA', -9]]);
  assert.deepEqual(bpeKodla('KARADIN', p), ['▁K', 'AR', 'AD', 'IN']);
  assert.equal(bpeKodla('KARAQ', p), null, 'parçalanamayan harf');
  assert.ok(ingilizceYazimlar('karadin').includes('KARADIN'));
  assert.ok(ingilizceYazimlar('karadin').includes('CARADIN'));
  const r = ifadeBirimleri('karadin', { birim: 'bpe-en', vocab: new Set(p.keys()), bpe: p });
  assert.ok(r.includes('▁K AR AD IN'));
});

test('G22 B anahtarlar: Türkçe harf -> CMU fonem varyantları (zh-en modeli)', () => {
  const f = turkceFonemler('karadin');
  assert.ok(f.includes('K AA1 R AA0 D IY0 N'));
  assert.ok(f.includes('K AA0 R AA1 D IY0 N'));
  assert.ok(f.every((x) => /^K AA[01]|^K AH0/.test(x)));
  assert.deepEqual(turkceFonemler('dur'), ['D UW1 R']);
  const vocab = new Set(['K', 'AA0', 'AA1', 'AH0', 'R', 'D', 'IY0', 'IH0', 'N']);
  assert.ok(ifadeBirimleri('karadin', { birim: 'fonem', vocab, sozluk: new Map() }).length >= 2);
});

// ---------- KWS işçi protokolü ----------

test('G22 B kws-worker-core: besle tetik yayar, son kalan tetikleri + öncekileri döndürür, hata işçiyi çökertmez', () => {
  const giden = [];
  const kws = { akis: () => ({ besle: (f) => (f[0] === 1 ? [{ etiket: 'ad:karadin', sn: 0.4 }] : f[0] === 9 ? (() => { throw new Error('boom'); })() : []), son: () => [{ etiket: 'dur:bot_dur', sn: 1 }] }) };
  const h = kwsIsleyici({ kws, post: (m) => giden.push(m), uyar: () => {} });
  h.mesaj({ t: 'besle', id: 1, f: new Float32Array([0]) });
  h.mesaj({ t: 'besle', id: 1, f: new Float32Array([1]) });
  h.mesaj({ t: 'son', id: 1 });
  assert.deepEqual(giden.map((m) => [m.t, m.etiket ?? m.tetik]), [['tetik', 'ad:karadin'], ['son', ['ad:karadin', 'dur:bot_dur']]]);
  h.mesaj({ t: 'besle', id: 2, f: new Float32Array([9]) });
  h.mesaj({ t: 'son', id: 2 });
  assert.deepEqual(giden.at(-1).tetik, []);
  assert.equal(h.boyut(), 0);
});

const SAHTE_KWS_ISCI = `
const { parentPort, workerData } = require('node:worker_threads');
if (workerData.yuklemeHatasi) { parentPort.postMessage({ t: 'hata', mesaj: 'model yok' }); process.exit(1); }
const n = new Map();
parentPort.on('message', (m) => {
  if (m.t === 'besle') { n.set(m.id, (n.get(m.id) || 0) + m.f.length); if (Math.abs(m.f[0] - 0.77) < 1e-6) parentPort.postMessage({ t: 'tetik', id: m.id, etiket: 'ad:karadin', sn: 0.1 }); if (m.f[0] === 99) process.exit(3); }
  else if (m.t === 'son') { parentPort.postMessage({ t: 'son', id: m.id, tetik: (n.get(m.id) || 0) >= 3200 ? ['ad:karadin'] : [] }); n.delete(m.id); }
});
parentPort.postMessage({ t: 'hazir', ad: 'sahte-kws', lisans: 'test' });
`;
const sahteIsci = (ek = {}) => (wd) => new Worker(SAHTE_KWS_ISCI, { eval: true, workerData: { ...wd, ...ek } });

test('G22 B KwsIsci: tetik geri çağrısı, son() tetik listesi, işçi çökünce bekleyen son [] ve onCikis', async () => {
  let cikti = 0;
  const k = new KwsIsci({ motor: { model: 'x' }, isciOlustur: sahteIsci(), onCikis: () => cikti++ });
  assert.equal((await k.hazir()).ad, 'sahte-kws');
  const tetikler = [];
  const a = k.akis((e) => tetikler.push(e));
  a.besle(parca(0.1, 0.77)); a.besle(parca(0.1));
  assert.deepEqual(await a.son(), ['ad:karadin']);
  assert.deepEqual(tetikler, ['ad:karadin']);
  const b = k.akis();
  b.besle(parca(0.1));
  assert.deepEqual(await b.son(), [], 'kısa cümle tetiklemez');
  const c = k.akis();
  c.besle(new Float32Array(1600).fill(99));
  const sonuc = await c.son();
  assert.deepEqual(sonuc, []);
  assert.equal(cikti, 1);
  await k.kapat();
});

test('G22 B TembelKws: yükleme sürerken beslenen parçalar kaybolmaz; yükleme hatası son() [] döner', async () => {
  const t = new TembelKws({ olustur: (onCikis) => new KwsIsci({ motor: {}, isciOlustur: sahteIsci(), onCikis }), bosSureMs: 0 });
  const a = t.akis();
  a.besle(parca(0.1)); a.besle(parca(0.1)); // 3200 örnek (işçi hazır olmadan)
  assert.deepEqual(await a.son(), ['ad:karadin']);
  assert.equal(t.hazirMi, true);
  await t.kapat();
  const h = new TembelKws({ olustur: (onCikis) => new KwsIsci({ motor: {}, isciOlustur: sahteIsci({ yuklemeHatasi: true }), onCikis }), bosSureMs: 0 });
  const b = h.akis();
  b.besle(parca(0.1));
  assert.deepEqual(await b.son(), []);
});
