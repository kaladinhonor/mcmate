// Görev 22 A: gerektiğinde yükle, boşta kapat — TembelKaynak, TembelStt (tampon, kayıp yok), TtsYonetici (süreç
// yönetimi, dış TTS'e dokunmama), yerel sağlayıcı arayüzü, bellek kipi ayarı. Model/süreç gerekmez (sahte).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TembelKaynak, TembelStt } from '../src/lazy.js';
import { TtsYonetici, venvPython } from '../src/tts-manager.js';
import { yerelSaglayici, akisTampondan } from '../src/voice-providers/local.js';
import { voiceMemoryMode, idleUnloadMin } from '../src/settings.js';

const bekle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** Elle ilerleyen saat + elle tetiklenen aralık zamanlayıcısı. */
function sahteSaat() {
  const s = { t: 0, araliklar: new Set() };
  s.simdi = () => s.t;
  s.zamanlayici = { setInterval: (f) => { const z = { f }; s.araliklar.add(z); return z; }, clearInterval: (z) => s.araliklar.delete(z) };
  s.tikla = async () => { for (const z of [...s.araliklar]) await z.f(); };
  return s;
}

test('G22 A TembelKaynak: ilk al() yükler, eşzamanlı çağrılar aynı yüklemeyi paylaşır; durum uyku -> yukleniyor -> hazir', async () => {
  let yuklendi = 0;
  const k = new TembelKaynak({ ad: 'x', yukle: async () => { yuklendi++; await bekle(5); return { id: yuklendi }; }, bosalt: () => {}, bosSureMs: 1000 });
  assert.equal(k.durum, 'uyku');
  const [a, b] = [k.al(), k.al()];
  assert.equal(k.durum, 'yukleniyor');
  assert.equal(await a, await b);
  assert.equal(yuklendi, 1);
  assert.equal(k.durum, 'hazir');
  await k.bosalt();
});

test('G22 A TembelKaynak: boşta süresi dolunca boşaltır; meşgulken boşaltmaz; bosSureMs 0 hiç boşaltmaz', async () => {
  const s = sahteSaat();
  let bosaltilan = 0;
  const k = new TembelKaynak({ ad: 'x', yukle: async () => ({}), bosalt: () => { bosaltilan++; }, bosSureMs: 600_000, simdi: s.simdi, zamanlayici: s.zamanlayici });
  await k.al();
  assert.equal(s.araliklar.size, 1, 'yüklenince denetim zamanlayıcısı kurulur');
  s.t = 599_000; await s.tikla();
  assert.equal(k.durum, 'hazir');
  const birak = k.tut();
  s.t = 700_000; await s.tikla();
  assert.equal(k.durum, 'hazir', 'meşgulken boşaltılmaz');
  birak(); // kullanım bitti: süre baştan
  s.t = 1_200_000; await s.tikla();
  assert.equal(k.durum, 'hazir');
  s.t = 1_300_001; await s.tikla();
  assert.equal(k.durum, 'uyku');
  assert.equal(bosaltilan, 1);
  assert.equal(s.araliklar.size, 0, 'boşaltınca zamanlayıcı kalkar');
  await k.al();
  assert.equal(k.sayac.yukleme, 2, 'sonraki ihtiyaçta yeniden yüklenir');
  const e = new TembelKaynak({ ad: 'e', yukle: async () => ({}), bosalt: () => { bosaltilan++; }, bosSureMs: 0, simdi: s.simdi, zamanlayici: s.zamanlayici });
  await e.al();
  s.t = 1e12;
  assert.equal(await e.denetle(), false);
  assert.equal(e.durum, 'hazir');
});

test('G22 A TembelKaynak: yükleme hatası reddeder, sonraki al() yeniden dener; dustu() uykuya alır', async () => {
  let n = 0;
  const k = new TembelKaynak({ ad: 'x', yukle: async () => { if (++n === 1) throw new Error('model yok'); return { n }; }, bosalt: () => {}, bosSureMs: 1000 });
  await assert.rejects(k.al(), /model yok/);
  assert.equal(k.durum, 'uyku');
  const x = await k.al();
  assert.equal(x.n, 2);
  k.dustu({}); // başka nesne: etkisiz
  assert.equal(k.durum, 'hazir');
  k.dustu(x);
  assert.equal(k.durum, 'uyku');
});

/** Sahte STT işçisi: beslenen her parçanın ilk örneğini sırayla kaydeder; bitir "n:<örnek>|<ilk örnekler>" döner. */
function sahteSttMotoru(kayit) {
  return {
    ad: 'sahte', ipucu: null, tanim: { lisans: 'test' },
    akis() {
      const ilk = []; let n = 0;
      return { besle(f) { ilk.push(f[0]); n += f.length; }, async bitir() { return `n:${n}|${ilk.join(',')}`; }, iptal() {} };
    },
    async kapat() { kayit.kapatildi++; },
    durum: () => ({ isci: true, calisiyor: true }),
  };
}

test('G22 A TembelStt: model yokken açılan akışa beslenen parçalar tamponlanır, yükleme bitince sırayla aktarılır (kayıp yok)', async () => {
  const kayit = { kapatildi: 0, olusturuldu: 0 };
  let coz;
  const stt = new TembelStt({ olustur: () => { kayit.olusturuldu++; return new Promise((r) => { coz = () => r(sahteSttMotoru(kayit)); }); }, bosSureMs: 600_000 });
  assert.equal(stt.hazirMi, false);
  const a = stt.akis();
  for (let i = 1; i <= 5; i++) a.besle(new Float32Array(1600).fill(i));
  assert.equal(a.tamponda, 5);
  const metinSoz = a.bitir(); // yükleme bitmeden bitir: bekler
  await bekle(5);
  coz();
  assert.equal(await metinSoz, 'n:8000|1,2,3,4,5');
  // Yüklendikten sonra akış doğrudan gider
  const b = stt.akis();
  b.besle(new Float32Array(10).fill(7));
  assert.equal(b.tamponda, 0);
  assert.equal(await b.bitir(), 'n:10|7');
  assert.equal(kayit.olusturuldu, 1);
  assert.equal(stt.ad, 'sahte');
  await stt.kapat();
  assert.equal(kayit.kapatildi, 1);
});

test('G22 A TembelStt: yükleme sırasında beslenip sonra yüklenince gelen parçalar da sırayı korur; iptal tamponu atar', async () => {
  const kayit = { kapatildi: 0 };
  let coz;
  const stt = new TembelStt({ olustur: () => new Promise((r) => { coz = () => r(sahteSttMotoru(kayit)); }), bosSureMs: 600_000 });
  const a = stt.akis();
  a.besle(new Float32Array(4).fill(1));
  a.besle(new Float32Array(4).fill(2));
  await bekle(1); // yükleme bir mikro görev sonra başlar
  coz(); await bekle(1);
  a.besle(new Float32Array(4).fill(3));
  assert.equal(await a.bitir(), 'n:12|1,2,3');
  const b = stt.akis();
  b.besle(new Float32Array(4).fill(9));
  b.iptal();
  assert.equal(await b.bitir(), '');
  await stt.kapat();
});

test('G22 A TembelStt: boşta kapanma zamanlayıcısı işçiyi kapatır, sonraki cümle yeniden yükler; açık akış varken kapanmaz', async () => {
  const s = sahteSaat();
  const kayit = { kapatildi: 0 };
  let olusan = 0;
  const stt = new TembelStt({ olustur: async () => { olusan++; return sahteSttMotoru(kayit); }, bosSureMs: 600_000, simdi: s.simdi, zamanlayici: s.zamanlayici });
  await stt.hazir();
  const acik = stt.akis();
  s.t = 700_000; await s.tikla();
  assert.equal(kayit.kapatildi, 0, 'cümle sürerken kapanmaz');
  acik.besle(new Float32Array(3));
  await acik.bitir();
  s.t = 1_300_001; await s.tikla();
  assert.equal(kayit.kapatildi, 1);
  assert.equal(stt.durum().tembel.durum, 'uyku');
  const b = stt.akis();
  b.besle(new Float32Array(2).fill(5));
  assert.equal(await b.bitir(), 'n:2|5');
  assert.equal(olusan, 2);
  await stt.kapat();
});

test('G22 A TembelStt: yükleme başarısızsa bitir "" döner, sonraki akış yeniden dener', async () => {
  let n = 0;
  const stt = new TembelStt({ olustur: async () => { if (++n === 1) throw new Error('yok'); return sahteSttMotoru({ kapatildi: 0 }); }, bosSureMs: 1000 });
  const a = stt.akis();
  a.besle(new Float32Array(3));
  assert.equal(await a.bitir(), '');
  const b = stt.akis();
  b.besle(new Float32Array(3).fill(4));
  assert.equal(await b.bitir(), 'n:3|4');
  await stt.kapat();
});

// ---------- TTS yöneticisi ----------

/** Sahte TTS: süreç (EventEmitter) + /health ve /tts fetch'i. Süreç açılınca `hazirSonra` yoklamadan sonra hazır. */
function sahteTts({ disCalisiyor = false, hazirSonra = 2 } = {}) {
  const d = { spawn: 0, kill: 0, yoklama: 0, dis: disCalisiyor, canli: null };
  d.spawnFn = (cmd, args, opt) => {
    d.spawn++;
    const c = new EventEmitter();
    c.pid = 1000 + d.spawn;
        c.kill = () => { d.kill++; d.canli = null; setImmediate(() => c.emit('exit', 1)); };
    d.canli = { c, yoklama: 0 };
    d.son = { cmd, args, opt };
    return c;
  };
  d.fetchFn = async (url) => {
    if (url.endsWith('/health')) {
      d.yoklama++;
      if (d.dis) return { ok: true, json: async () => ({ ok: true, engine: 'ema' }) };
      if (d.canli && ++d.canli.yoklama > hazirSonra) return { ok: true, json: async () => ({ ok: true, engine: 'ema' }) };
      throw new Error('ECONNREFUSED');
    }
    throw new Error('beklenmeyen');
  };
  d.ttsFn = async () => { if (!d.dis && !d.canli) throw new Error('TTS kapalı'); return Buffer.from('RIFF'); };
  return d;
}
const yonetici = (d, ek = {}) => new TtsYonetici({ url: 'http://127.0.0.1:47813', python: process.execPath, argumanlar: ['-I', 'sunucu.py', '--ebeveyn-pid', '123'], spawnFn: d.spawnFn, fetchFn: d.fetchFn, ttsFn: d.ttsFn, agacOldurFn: (c) => c.kill(), yoklamaMs: 1, ...ek });

test('G22 A TTS: dış TTS zaten çalışıyorsa süreç açılmaz, kullanılır ve boşta KAPATILMAZ', async () => {
  const d = sahteTts({ disCalisiyor: true });
  const t = yonetici(d);
  assert.equal(t.motorMetni, 'uyku');
  await t.iste('merhaba');
  assert.equal(d.spawn, 0);
  assert.equal(t.durum().sahip, 'dis');
  assert.equal(t.motorMetni, 'ema');
  await t.kapat();
  assert.equal(d.kill, 0, 'dış TTS öldürülmez');
});

test('G22 A TTS: TTS yoksa köprü süreci açar (--ebeveyn-pid), /health bekler; boşta kapatır; sonraki istekte yeniden açar', async () => {
  const s = sahteSaat();
  const d = sahteTts({ hazirSonra: 3 });
  let hazirOldu = 0;
  const t = yonetici(d, { bosSureMs: 600_000, simdi: s.simdi, zamanlayici: s.zamanlayici, hazirOlunca: () => hazirOldu++ });
  t.hazirla();
  assert.equal(t.durum().durum, 'yukleniyor');
  await t.bekle();
  assert.equal(d.spawn, 1);
  assert.equal(d.son.opt.stdio[0], 'ignore', 'stdin borusu yok (Windows kilitlenmesi)');
  assert.ok(d.son.args.includes('--ebeveyn-pid'));
  assert.equal(t.durum().sahip, 'kopru');
  assert.equal(t.durum().pid, 1001);
  await bekle(1);
  assert.equal(hazirOldu, 1, 'hazır olunca önbellekli sesler üretilebilir');
  assert.ok(Buffer.isBuffer(await t.iste('selam')));
  s.t = 600_001; await s.tikla();
  assert.equal(d.kill, 1, 'boşta süre dolunca süreç kapatıldı');
  assert.equal(t.durum().durum, 'uyku');
  await t.iste('tekrar');
  assert.equal(d.spawn, 2);
  t.kapatSenkron();
  assert.equal(d.kill, 2, 'köprü çıkarken kendi süreci öldürülür');
});

test('G22 A TTS: süreç beklenmedik kapanırsa uykuya geçer, sonraki istek yeniden açar; yonet=false iken açılmaz', async () => {
  const d = sahteTts({ hazirSonra: 0 });
  const t = yonetici(d);
  await t.bekle();
  d.canli.c.emit('exit', 9); d.canli = null;
  await bekle(1);
  assert.equal(t.durum().durum, 'uyku');
  await t.iste('x');
  assert.equal(d.spawn, 2);
  await t.kapat();
  const e = sahteTts();
  const y = yonetici(e, { yonet: false });
  await assert.rejects(y.iste('x'), /yönetmiyor/);
  assert.equal(e.spawn, 0);
});

test('G22 A TTS: venv python yolu (Windows / diğerleri)', () => {
  assert.match(venvPython('C:/v', 'win32'), /Scripts[\\/]python\.exe$/);
  assert.match(venvPython('/v', 'linux'), /bin[\\/]python$/);
});

// ---------- sağlayıcı arayüzü (Görev C buna eklenir) ----------

test('G22 sağlayıcı: yerel stt(f32) parçalı besler ve metin döner; tts(text) WAV; hazirMi/isit; akisTampondan', async () => {
  const kayit = { kapatildi: 0 };
  const stt = new TembelStt({ olustur: async () => sahteSttMotoru(kayit), bosSureMs: 0 });
  const d = sahteTts({ disCalisiyor: true });
  const p = yerelSaglayici({ stt, tts: yonetici(d), parcaOrnek: 1600 });
  assert.equal(p.id, 'local');
  assert.deepEqual(p.hazirMi, { stt: false, tts: false });
  const f = new Float32Array(4000).fill(0.25);
  assert.equal(await p.stt(f), 'n:4000|0.25,0.25,0.25');
  assert.ok(Buffer.isBuffer(await p.tts('selam')));
  assert.deepEqual(p.hazirMi, { stt: true, tts: true });
  const ac = new AbortController(); ac.abort();
  assert.equal(await p.stt(f, { signal: ac.signal }), '');
  await p.kapat();
  let gelen = null;
  const a = akisTampondan(async (x) => { gelen = x.length; return 'tamam'; });
  a.besle(new Float32Array(10)); a.besle(new Float32Array(6));
  assert.equal(await a.bitir(), 'tamam');
  assert.equal(gelen, 16);
});

test('G22 A bellek kipi: voice.idleUnloadMin (vars. 10), 0 ya da MCMATE_VOICE_EAGER=1 -> eager (eski davranış)', () => {
  assert.equal(idleUnloadMin({}), 10);
  assert.equal(idleUnloadMin({ voice: { idleUnloadMin: 2.5 } }), 2.5);
  assert.equal(idleUnloadMin({ voice: { idleUnloadMin: -1 } }), 10);
  assert.deepEqual(voiceMemoryMode({}, {}), { eager: false, idleMs: 600_000 });
  assert.deepEqual(voiceMemoryMode({ voice: { idleUnloadMin: 0 } }, {}), { eager: true, idleMs: 0 });
  assert.deepEqual(voiceMemoryMode({ voice: { idleUnloadMin: 3 } }, { MCMATE_VOICE_EAGER: '1' }), { eager: true, idleMs: 0 });
});
