// STT worker istemcisi (A07-3): protokol, toplama, çökme sonrası yeniden başlatma. Sahte worker (model yüklemez). Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { SttIsci } from '../src/stt-client.js';

const SAHTE = `
const { parentPort, workerData } = require('node:worker_threads');
if (workerData.yuklemeHatasi) { parentPort.postMessage({ t: 'hata', mesaj: 'model yok' }); process.exit(1); }
const akis = new Map(); let mesaj = 0;
parentPort.on('message', (m) => {
  mesaj++;
  if (m.t === 'besle') { if (m.f[0] === 99) process.exit(7); akis.set(m.id, (akis.get(m.id) || 0) + m.f.length); }
  else if (m.t === 'bitir') { parentPort.postMessage({ t: 'metin', id: m.id, metin: 'ornek:' + (akis.get(m.id) || 0) + ':mesaj:' + mesaj }); akis.delete(m.id); }
  else if (m.t === 'iptal') akis.delete(m.id);
});
parentPort.postMessage({ t: 'hazir', ad: 'sahte', ipucu: { skor: 1.5 }, lisans: 'test' });
`;
const sahte = (ek = {}) => (wd) => new Worker(SAHTE, { eval: true, workerData: { ...wd, ...ek } });
const bekle = async (kosul, ms = 3000) => { const t = Date.now(); while (!kosul()) { if (Date.now() - t > ms) throw new Error('zaman aşımı'); await new Promise((r) => setTimeout(r, 10)); } };

test('SttIsci: akış -> worker, parçalar toplanır, bitir Promise metin döner', async () => {
  const s = new SttIsci({ motor: { model: 'seda-v0.2' }, isciOlustur: sahte(), toplaOrnek: 1600 });
  const h = await s.hazir();
  assert.equal(h.ad, 'sahte');
  assert.equal(s.ad, 'sahte');
  assert.deepEqual(s.ipucu, { skor: 1.5 });
  const a = s.akis();
  for (let i = 0; i < 10; i++) a.besle(new Float32Array(320)); // 3200 örnek -> 2 mesaj (1600'lük)
  a.besle(new Float32Array(100));                              // bitirde gönderilen artık
  assert.equal(await a.bitir(), 'ornek:3300:mesaj:4', '2 toplu + 1 artık besle + 1 bitir mesajı');
  assert.equal(await a.bitir(), '', 'ikinci bitir boş');
  // eşzamanlı iki konuşmacı karışmaz
  const b = s.akis(), c = s.akis();
  b.besle(new Float32Array(2000)); c.besle(new Float32Array(500));
  const [mb, mc] = await Promise.all([b.bitir(), c.bitir()]);
  assert.match(mb, /^ornek:2000:/); assert.match(mc, /^ornek:500:/);
  assert.equal(s.durum().calisiyor, true);
  await s.kapat();
});

test('SttIsci: worker çökerse bekleyen cümle boş çözülür, worker yeniden başlar ve çalışır', async () => {
  const uyarilar = [];
  const s = new SttIsci({ isciOlustur: sahte(), yenidenBaslatMs: [10, 20], toplaOrnek: 1, uyar: (m) => uyarilar.push(m) });
  await s.hazir();
  const a = s.akis();
  a.besle(Float32Array.of(99)); // sahte worker çöker
  assert.equal(await a.bitir(), '', 'kaybolan cümle boş');
  await bekle(() => s.yenidenBaslama === 1 && s.calisiyor);
  assert.ok(uyarilar.some((u) => /beklenmedik/.test(u)));
  const b = s.akis();
  b.besle(new Float32Array(5));
  assert.match(await b.bitir(), /^ornek:5:/, 'yeni worker çalışıyor');
  // ölü nesilden kalan akış sessizce boş döner
  assert.equal(await a.bitir(), '');
  await s.kapat();
  assert.equal(s.yenidenBaslama, 1, 'kapat sonrası yeniden başlatma yok');
});

test('SttIsci: yükleme hatası hazir() reddeder', async () => {
  const s = new SttIsci({ isciOlustur: sahte({ yuklemeHatasi: true }), yenidenBaslatMs: [60000] });
  await assert.rejects(s.hazir(), /model yok/);
  await s.kapat();
});
