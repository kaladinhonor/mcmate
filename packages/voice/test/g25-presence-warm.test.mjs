// Görev 25 B: kanalda insan varken uyandırma modelleri sıcak (src/presence-warm.js) — sahte ses durumu olayları, sahte
// model yükleyicileri (model ya da Discord gerekmez). Köprüdeki bağlantı (bridge.js) aynen kurulur: SesKanali
// baglantiKur / baglantiBitti / VoiceStateUpdate -> insanDegisti(insanSay(...)), cümle başı -> konusmaBasladi().
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { KanalIsitici, kanalIsitmaAcikMi, bosKanalBekleme, insanSay, BOS_KANAL_BOSALT_MS, birSaniyeErtele, BIR_SANIYE_ERTELEME_MS } from '../src/presence-warm.js';
import { TembelKaynak, TembelStt } from '../src/lazy.js';
import { TembelKws } from '../src/kws-client.js';
import { SesKapisi } from '../src/wake-gate.js';
import { SesKanali } from '../src/voice-channel.js';
import { voiceMemoryMode } from '../src/settings.js';

const bekle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const kosul = async (f, ms = 2000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('koşul zaman aşımı'); await bekle(2); } };

/** Elle ilerleyen saat: simdi(), setTimeout/clearTimeout (tek seferlik) ve setInterval (TembelKaynak denetimi). */
function sahteSaat() {
  const s = { t: 0, zaman: new Set(), aralik: new Set() };
  s.simdi = () => s.t;
  s.zamanlayici = { setTimeout: (f, ms) => { const z = { f, at: s.t + ms }; s.zaman.add(z); return z; }, clearTimeout: (z) => s.zaman.delete(z) };
  s.aralikZ = { setInterval: (f) => { const z = { f }; s.aralik.add(z); return z; }, clearInterval: (z) => s.aralik.delete(z) };
  s.ilerle = async (ms) => {
    s.t += ms;
    for (const z of [...s.zaman]) if (z.at <= s.t) { s.zaman.delete(z); await z.f(); }
    for (const z of [...s.aralik]) await z.f();
    await bekle(1);
  };
  return s;
}

/** Sahte yükleyicili kaynak: yükleme `yukleMs` sürer; yükleme/boşaltma sayılır. */
function kaynak(ad, s, { yukleMs = 5, bosSureMs = 600_000 } = {}) {
  const say = { yukle: 0, bosalt: 0 };
  const k = new TembelKaynak({ ad, bosSureMs, simdi: s.simdi, zamanlayici: s.aralikZ, yukle: async () => { say.yukle++; await bekle(yukleMs); return { ad }; }, bosalt: () => { say.bosalt++; } });
  return { k, say };
}

function kur({ acik = true, bosMs = BOS_KANAL_BOSALT_MS, idleMs = 600_000, ad = ['KWS', 'STT'] } = {}) {
  const s = sahteSaat();
  const ks = ad.map((a) => kaynak(a, s, { bosSureMs: idleMs }));
  const log = [];
  const isitici = new KanalIsitici({ acik, kaynaklar: () => ks.map((x) => x.k), bosKanalBosaltMs: bosMs, simdi: s.simdi, zaman: s.zamanlayici, log: (m) => log.push(m) });
  return { s, ks, isitici, log };
}

test('G25 B: insan kanala girince KWS + STT ilk sözü beklemeden arka planda ısınır', async () => {
  const { ks, isitici, log } = kur();
  assert.deepEqual(ks.map((x) => x.k.durum), ['uyku', 'uyku']);
  isitici.insanDegisti(1);
  assert.deepEqual(ks.map((x) => x.k.durum), ['yukleniyor', 'yukleniyor'], 'ses gelmeden yükleme başladı');
  await kosul(() => ks.every((x) => x.k.hazirMi));
  assert.deepEqual(ks.map((x) => x.say.yukle), [1, 1]);
  assert.match(log[0], /KWS \+ STT arka planda ısınıyor/);
  // ikinci insan: yeniden yükleme yok; mute/deafen (sayı aynı) etkisiz
  isitici.insanDegisti(2); isitici.insanDegisti(2); isitici.insanDegisti(1);
  await bekle(10);
  assert.deepEqual(ks.map((x) => x.say.yukle), [1, 1]);
  assert.equal(isitici.durum().isitma, 1);
});

test('G25 B: kanalda yalnız bot (ve başka botlar) varsa ısıtma yok; insanSay botları saymaz', async () => {
  const durumlar = [
    { id: 'BOT', channelId: 'K1', member: { user: { bot: true } } },
    { id: 'MUZIK', channelId: 'K1', member: { user: { bot: true } } },
    { id: 'U1', channelId: 'K2', member: { user: { bot: false } } }, // başka kanal
    { id: 'U2', channelId: null },
  ];
  assert.equal(insanSay(durumlar, 'K1', 'BOT'), 0);
  assert.equal(insanSay([...durumlar, { id: 'U3', channelId: 'K1' }], 'K1', 'BOT'), 1, 'üye bilgisi yoksa insan sayılır');
  assert.equal(insanSay([{ id: 'BOT', channelId: 'K1' }], 'K1', 'BOT'), 0, 'botun kendisi (üye bilgisi olmasa da) sayılmaz');
  assert.equal(insanSay(durumlar, null, 'BOT'), 0);
  const { ks, isitici } = kur();
  isitici.insanDegisti(insanSay(durumlar, 'K1', 'BOT'));
  isitici.insanDegisti(null); // bilinmiyor: yok sayılır
  await bekle(10);
  assert.deepEqual(ks.map((x) => x.k.durum), ['uyku', 'uyku']);
  assert.equal(isitici.durum().bosKanalSayac, false);
});

test('G25 B: son insan çıkınca bekleme süresi sonunda boşaltır; süre dolmadan geri gelirse (dalgalanma) boşaltmaz', async () => {
  const { s, ks, isitici, log } = kur();
  isitici.insanDegisti(1);
  await kosul(() => ks.every((x) => x.k.hazirMi));
  s.t += 5_000;
  isitici.insanDegisti(0);
  assert.equal(isitici.durum().bosKanalSayac, true);
  await s.ilerle(30_000);
  isitici.insanDegisti(1); // 30 sn içinde döndü
  assert.equal(isitici.durum().bosKanalSayac, false, 'sayaç iptal');
  await s.ilerle(120_000);
  assert.deepEqual(ks.map((x) => x.k.durum), ['hazir', 'hazir'], 'dalgalanmada boşaltma yok');
  assert.deepEqual(ks.map((x) => x.say.yukle), [1, 1], 'yeniden yükleme de yok');
  isitici.insanDegisti(0);
  await s.ilerle(BOS_KANAL_BOSALT_MS - 1_000);
  assert.deepEqual(ks.map((x) => x.k.durum), ['hazir', 'hazir'], 'bekleme dolmadan boşaltma yok');
  await s.ilerle(1_000);
  assert.deepEqual(ks.map((x) => x.k.durum), ['uyku', 'uyku'], 'kanal boş: boşaltıldı');
  assert.deepEqual(ks.map((x) => x.say.bosalt), [1, 1]);
  assert.equal(isitici.durum().bosKanalBosaltma, 1);
  assert.ok(log.some((m) => /insan yok: KWS \+ STT bellekten çıkarılıyor/.test(m)));
  // yeniden giriş: yeniden ısınır
  isitici.insanDegisti(1);
  await kosul(() => ks.every((x) => x.k.hazirMi));
  assert.deepEqual(ks.map((x) => x.say.yukle), [2, 2]);
});

test('G25 B: kanal boşalırken kullanımdaki (açık cümle) ya da başka yoldan yakın zamanda kullanılmış kaynak boşaltılmaz', async () => {
  const { s, ks, isitici } = kur();
  isitici.insanDegisti(1);
  await kosul(() => ks.every((x) => x.k.hazirMi));
  isitici.insanDegisti(0);
  const birak = ks[0].k.tut();          // KWS: açık cümle
  await s.ilerle(BOS_KANAL_BOSALT_MS - 10_000);
  ks[1].k.dokun();                      // STT: kanal boşaldıktan sonra Telegram sesli notu
  await s.ilerle(10_000);
  assert.deepEqual(ks.map((x) => x.k.durum), ['hazir', 'hazir']);
  birak();
  // olağan boşta zamanlayıcısı (idleUnloadMin) sonra boşaltır
  await s.ilerle(600_000);
  assert.deepEqual(ks.map((x) => x.k.durum), ['uyku', 'uyku']);
});

test('G25 B: insan varken idleUnloadMin boyunca kimse konuşmazsa boşalır; ilk sözde ikisi birlikte (paralel) ısınır', async () => {
  const { s, ks, isitici, log } = kur({ idleMs: 60_000 });
  isitici.insanDegisti(1);
  await kosul(() => ks.every((x) => x.k.hazirMi));
  // konuşma kullanımı tazeler: 50 sn'de bir söz -> boşalmaz
  for (let i = 0; i < 4; i++) { await s.ilerle(50_000); isitici.konusmaBasladi(); }
  assert.deepEqual(ks.map((x) => x.k.durum), ['hazir', 'hazir'], 'konuşuldukça (STT tetiksiz de olsa) sıcak');
  await s.ilerle(61_000);
  assert.deepEqual(ks.map((x) => x.k.durum), ['uyku', 'uyku'], 'sessizlikte boşta süresi doldu (insan hâlâ kanalda)');
  isitici.konusmaBasladi();
  assert.deepEqual(ks.map((x) => x.k.durum), ['yukleniyor', 'yukleniyor'], 'söz başında ikisi birden');
  assert.ok(log.some((m) => /kanalda konuşma: KWS \+ STT birlikte ısınıyor/.test(m)));
  await kosul(() => ks.every((x) => x.k.hazirMi));
  assert.equal(isitici.durum().konusmaIsitma, 1);
});

test('G25 B eski davranış: MCMATE_VOICE_WARM_ON_JOIN=0 ve eager kipte ısıtıcı kapalı; kapalıyken giriş/söz/çıkış hiçbir şey yüklemez/boşaltmaz', async () => {
  assert.equal(kanalIsitmaAcikMi({ eager: false }, {}), true, 'varsayılan açık');
  assert.equal(kanalIsitmaAcikMi({ eager: false }, { MCMATE_VOICE_WARM_ON_JOIN: '0' }), false);
  assert.equal(kanalIsitmaAcikMi({ eager: false }, { MCMATE_VOICE_WARM_ON_JOIN: '1' }), true);
  assert.equal(kanalIsitmaAcikMi(voiceMemoryMode({}, { MCMATE_VOICE_EAGER: '1' }), {}), false, 'eager: zaten hep yüklü');
  assert.equal(kanalIsitmaAcikMi(voiceMemoryMode({ voice: { idleUnloadMin: 0 } }, {}), {}), false, 'idleUnloadMin 0: hep yüklü');
  assert.equal(bosKanalBekleme(600_000), 60_000);
  assert.equal(bosKanalBekleme(30_000), 30_000, 'kısa idle: idle süresi');
  const { s, ks, isitici } = kur({ acik: false });
  isitici.insanDegisti(1);
  isitici.konusmaBasladi();
  await bekle(10);
  assert.deepEqual(ks.map((x) => x.k.durum), ['uyku', 'uyku']);
  await ks[0].k.al(); // G22 yolu: ilk sözde yükler
  isitici.insanDegisti(0);
  await s.ilerle(BOS_KANAL_BOSALT_MS * 2);
  assert.equal(ks[0].k.durum, 'hazir', 'kapalıyken kanal boşalınca erken boşaltma yok (yalnız idleUnloadMin)');
  assert.equal(isitici.durum().acik, false);
});

test('G25 B: boşta süresi 0 olan kaynak (ör. ana iş parçacığı STT) ısınır ama kanal boşalınca boşaltılmaz', async () => {
  const s = sahteSaat();
  const a = kaynak('KWS', s); const b = kaynak('STT', s, { bosSureMs: 0 });
  const isitici = new KanalIsitici({ kaynaklar: () => [a.k, null, b.k], simdi: s.simdi, zaman: s.zamanlayici });
  isitici.insanDegisti(1);
  await kosul(() => a.k.hazirMi && b.k.hazirMi);
  isitici.insanDegisti(0);
  await s.ilerle(BOS_KANAL_BOSALT_MS);
  assert.equal(a.k.durum, 'uyku');
  assert.equal(b.k.durum, 'hazir');
});

// ---- Köprü bağlantısı ve uyandırma yolu (bridge.js'teki kurulumun aynısı, sahte Discord) ----
const VCS = { Signalling: 'signalling', Connecting: 'connecting', Ready: 'ready', Disconnected: 'disconnected', Destroyed: 'destroyed' };
function sahteDiscord() {
  class B extends EventEmitter {
    constructor(cfg) { super(); this.cfg = cfg; this.state = { status: VCS.Signalling }; this.receiver = { speaking: new EventEmitter() }; }
    subscribe() {}
    destroy() { this.durum(VCS.Destroyed); }
    durum(status) { const o = this.state; this.state = { status }; this.emit('stateChange', o, this.state); }
  }
  return {
    voice: {
      VoiceConnectionStatus: VCS, VoiceConnectionDisconnectReason: { WebSocketClose: 0 }, NoSubscriberBehavior: { Pause: 'pause' },
      joinVoiceChannel(cfg) { const b = new B(cfg); setTimeout(() => b.durum(VCS.Ready), 2); return b; },
      entersState(b, status, ms) {
        return new Promise((coz, red) => {
          if (b.state.status === status) return coz(b);
          const f = (_o, y) => { if (y.status === status) { clearTimeout(t); b.off('stateChange', f); coz(b); } };
          const t = setTimeout(() => { b.off('stateChange', f); red(new Error('zaman aşımı')); }, ms);
          b.on('stateChange', f);
        });
      },
      createAudioPlayer() { const o = new EventEmitter(); o.stop = () => {}; return o; },
    },
    client: { user: { id: 'BOT' }, guilds: { fetch: async () => ({ voiceAdapterCreator: () => ({}) }) } },
  };
}

/** Köprü gibi kur: KWS (sahte işçi) + STT (sahte motor) tembel, kanal + ısıtıcı + kapı; "bir saniye" kararı köprüdeki gibi. */
function kopru({ acik = true, yukleMs = 30 } = {}) {
  const d = sahteDiscord();
  const durumlar = new Map(); // userId -> VoiceState benzeri
  const yuk = { kws: 0, stt: 0 };
  const kws = new TembelKws({
    bosSureMs: 600_000,
    olustur: () => {
      yuk.kws++;
      return {
        hazir: () => bekle(yukleMs),
        akis(onTetik) {
          let ad = false;
          return {
            besle(f) { if (!ad && Math.abs(f[0] - 0.77) < 1e-6) { ad = true; setImmediate(() => onTetik('ad:karadin', 0.5)); } },
            async son() { return ad ? ['ad:karadin'] : []; },
            iptal() {},
          };
        },
        kapat() {},
      };
    },
  });
  const stt = new TembelStt({
    bosSureMs: 600_000,
    olustur: async () => {
      yuk.stt++;
      await bekle(yukleMs);
      return { ad: 'sahte', tanim: { lisans: 't' }, akis: () => { let n = 0; return { besle(f) { n += f.length; }, async bitir() { return `karadin envanter ${n}`; }, iptal() {} }; }, kapat() {} };
    },
  });
  const isitici = new KanalIsitici({ acik, kaynaklar: () => [kws.kaynak, stt.kaynak] });
  let kanal = null;
  const botKanalindakiInsan = () => (kanal?.baglanti && kanal?.kanalId ? insanSay(durumlar.values(), kanal.kanalId, d.client.user.id) : 0);
  kanal = new SesKanali({
    voice: d.voice, istemci: () => d.client, guildId: 'G', varsayilanKanalId: 'K1',
    insanSayisi: (id) => insanSay(durumlar.values(), id, 'BOT'),
    baglantiKur: () => isitici.insanDegisti(botKanalindakiInsan()),
    baglantiBitti: () => isitici.insanDegisti(0),
    bosBeklemeMs: 60_000, hazirZamanAsimiMs: 500,
  });
  /** VoiceStateUpdate (köprüdeki işleyici). */
  const sesDurumu = (id, channelId, bot = false) => {
    const eski = durumlar.get(id) ?? { id, channelId: null, guild: { id: 'G' } };
    const yeni = { id, channelId, guild: { id: 'G' }, member: { user: { bot } } };
    durumlar.set(id, yeni);
    kanal.sesDurumuDegisti(eski, yeni);
    isitici.insanDegisti(botKanalindakiInsan());
  };
  const sonuc = { birSaniye: 0, metin: [] };
  const kapi = new SesKapisi({
    mod: 'kws', stt, kws: () => kws, pencereAcik: () => false,
    sonuc: (m) => { sonuc.metin.push(m); },
    uyandi: (t) => { if (!stt.hazirMi && t?.tur === 'ad') sonuc.birSaniye++; stt.isit(); },
  });
  /** Bir cümle (100 ms parçalar, adın işareti ortada). */
  const soyle = async () => {
    isitici.konusmaBasladi();
    kapi.baslangic();
    for (let i = 0; i < 8; i++) { const f = new Float32Array(1600).fill(0.1); if (i === 3) f[0] = 0.77; kapi.parca(f); await bekle(1); }
    await kapi.bitis({ gecerli: true });
  };
  return { kanal, isitici, kws, stt, yuk, sesDurumu, soyle, sonuc, kapat: async () => { kanal.cik('test'); isitici.kapat(); await kws.kapat(); await stt.kapat(); } };
}

test('G25 B köprü yolu: bot boş kanala girer (ısıtma yok), insan girince ses gelmeden KWS + STT yüklenir; ad söylenince metin anında, "bir saniye" yok', async () => {
  const k = kopru();
  k.sesDurumu('BOT', 'K1', true);
  k.sesDurumu('MUZIK', 'K1', true);
  await k.kanal.gel('K1', 'test');
  await bekle(20);
  assert.deepEqual(k.yuk, { kws: 0, stt: 0 }, 'yalnız botlar: ısıtma yok');
  k.sesDurumu('U1', 'K1');
  assert.equal(k.kws.kaynak.durum, 'yukleniyor');
  assert.equal(k.stt.kaynak.durum, 'yukleniyor');
  await kosul(() => k.kws.hazirMi && k.stt.hazirMi);
  await k.soyle();
  assert.equal(k.sonuc.metin.length, 1);
  assert.equal(k.sonuc.birSaniye, 0, 'sıcakken "bir saniye" çalmaz');
  assert.deepEqual(k.yuk, { kws: 1, stt: 1 });
  await k.kapat();
});

test('G25 B köprü yolu eski davranış (bayrak kapalı): girişte yükleme yok; KWS ilk sözde, STT tetikten sonra; soğuk "bir saniye" çalar', async () => {
  const k = kopru({ acik: false });
  await k.kanal.gel('K1', 'test');
  k.sesDurumu('U1', 'K1');
  await bekle(60);
  assert.deepEqual(k.yuk, { kws: 0, stt: 0 }, 'girişte yükleme yok (G22)');
  await k.soyle();
  assert.equal(k.sonuc.metin.length, 1);
  assert.equal(k.sonuc.birSaniye, 1, 'STT tetikte soğuktu');
  assert.deepEqual(k.yuk, { kws: 1, stt: 1 });
  await k.kapat();
});

test('G25 B köprü yolu: botun kanaldan çıkması (bağlantı bitti) boş kanal sayılır; başka kanaldaki insan bu kanalı ısıtmaz', async () => {
  const k = kopru();
  await k.kanal.gel('K1', 'test');
  k.sesDurumu('U9', 'K2'); // başka kanal
  await bekle(60);
  assert.deepEqual(k.yuk, { kws: 0, stt: 0 });
  k.sesDurumu('U1', 'K1');
  await kosul(() => k.kws.hazirMi && k.stt.hazirMi);
  assert.equal(k.isitici.durum().insan, 1);
  k.kanal.cik('test');
  assert.equal(k.isitici.durum().insan, 0);
  assert.equal(k.isitici.durum().bosKanalSayac, true, 'kanaldan çıkış: boşaltma sayacı kuruldu');
  await k.kapat();
});

test('G25 B "bir saniye": ısıtma STT\'yi zaten yüklüyorsa ertelenir (1 sn sonra hâlâ hazır değilse çalar); uyku ya da bayrak kapalıysa hemen (G22)', () => {
  assert.equal(BIR_SANIYE_ERTELEME_MS, 1000);
  assert.equal(birSaniyeErtele({ acik: true, sttDurum: 'yukleniyor' }), true);
  assert.equal(birSaniyeErtele({ acik: true, sttDurum: 'uyku' }), false, 'gerçekten soğuk: hemen');
  assert.equal(birSaniyeErtele({ acik: false, sttDurum: 'yukleniyor' }), false, 'eski davranış: hemen');
});
