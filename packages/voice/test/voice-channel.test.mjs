// Ses kanalına giriş/çıkış (A07-5) ve yeniden bağlanma (A05-9). Discord istemcisi ve @discordjs/voice SAHTE: gerçek bağlantı yok.
// Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SesKanali } from '../src/voice-channel.js';
import { sesKomutu, sestenCevabiMi, SesKomutlari, BELIRSIZ_SORU } from '../src/voice-command.js';
import { uyandirmaCikar } from '../src/text.js';

const VCS = { Signalling: 'signalling', Connecting: 'connecting', Ready: 'ready', Disconnected: 'disconnected', Destroyed: 'destroyed' };
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
// Windows zamanlayıcı çözünürlüğü (~16 ms) yüzünden sabit beklemeler yerine koşul bekle
const kosul = async (f, ms = 2000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('koşul zaman aşımı'); await bekle(5); } };

function sahteDiscord({ hazir = () => true } = {}) {
  const baglantilar = [], oynaticilar = [];
  class SahteBaglanti extends EventEmitter {
    constructor(cfg) { super(); this.cfg = cfg; this.state = { status: VCS.Signalling }; this.receiver = { speaking: new EventEmitter() }; this.yok = false; }
    subscribe(o) { this.abone = o; }
    destroy() { this.yok = true; this.durum(VCS.Destroyed); }
    durum(status, ek = {}) { const o = this.state; this.state = { status, ...ek }; this.emit('stateChange', o, this.state); }
  }
  const voice = {
    VoiceConnectionStatus: VCS,
    VoiceConnectionDisconnectReason: { WebSocketClose: 0, AdapterUnavailable: 1 },
    NoSubscriberBehavior: { Pause: 'pause' },
    joinVoiceChannel(cfg) {
      const b = new SahteBaglanti(cfg); baglantilar.push(b);
      if (hazir(baglantilar.length)) setTimeout(() => b.durum(VCS.Ready), 2);
      return b;
    },
    entersState(b, status, ms) {
      return new Promise((coz, red) => {
        if (b.state.status === status) return coz(b);
        const f = (_o, y) => { if (y.status === status) { clearTimeout(t); b.off('stateChange', f); coz(b); } };
        const t = setTimeout(() => { b.off('stateChange', f); red(new Error('zaman aşımı')); }, ms);
        b.on('stateChange', f);
      });
    },
    createAudioPlayer() { const o = new EventEmitter(); o.durdu = false; o.stop = () => { o.durdu = true; }; oynaticilar.push(o); return o; },
  };
  const client = { user: { id: 'BOT' }, guilds: { fetch: async () => ({ voiceAdapterCreator: () => ({}) }) } };
  return { voice, client, baglantilar, oynaticilar };
}

function kur(ek = {}, sahteSecenek) {
  const d = sahteDiscord(sahteSecenek);
  const insan = new Map([['K1', 1], ['K2', 1]]);
  const kurulan = [], biten = [];
  const kanal = new SesKanali({
    voice: d.voice, istemci: () => d.client, guildId: 'G', varsayilanKanalId: 'K1',
    insanSayisi: (id) => insan.get(id) ?? 0,
    baglantiKur: (b) => kurulan.push(b), baglantiBitti: () => biten.push(1),
    bosBeklemeMs: 60, geriCekilmeMs: [20, 40, 80], hazirZamanAsimiMs: 50, kopmaToleransMs: 25, ...ek,
  });
  return { ...d, kanal, insan, kurulan, biten };
}

test('A07-5: yönetici kendiliğinden kanala girmez; gel() varsayılan ya da istenen kanala girer', async () => {
  const { kanal, baglantilar, kurulan, oynaticilar } = kur();
  await bekle(10);
  assert.equal(baglantilar.length, 0, 'açılışta giriş yok');
  const r = await kanal.gel(null, 'test');
  assert.deepEqual(r, { ok: true, durum: 'girildi', kanalId: 'K1' });
  assert.equal(baglantilar[0].cfg.channelId, 'K1');
  assert.equal(baglantilar[0].cfg.selfDeaf, false);
  assert.equal(kanal.bagli, true);
  assert.equal(baglantilar[0].abone, oynaticilar[0], 'oynatıcı bağlandı');
  assert.equal(kurulan.length, 1, 'alıcı dinlemesi kuruldu');
  assert.equal((await kanal.gel('K1')).durum, 'zaten');
  assert.equal(baglantilar.length, 1);
  // kanal değiştirme: eski oynatıcı durur, eski bağlantı yok edilir
  await kanal.gel('K2');
  assert.equal(baglantilar.length, 2);
  assert.equal(baglantilar[0].yok, true);
  assert.equal(oynaticilar[0].durdu, true);
  assert.equal(kanal.kanalId, 'K2');
  kanal.cik('test sonu');
});

test('A07-5: kanalda insan kalmayınca bekleme sonrası çıkar; biri gelirse sayaç iptal', async () => {
  const { kanal, baglantilar, insan } = kur({ bosBeklemeMs: 250 });
  await kanal.gel('K1');
  insan.set('K1', 0);
  kanal.sesDurumuDegisti({ id: 'U1', channelId: 'K1' }, { id: 'U1', channelId: null });
  assert.equal(kanal.durum().bosSayac, true);
  await bekle(20);
  insan.set('K1', 1);
  kanal.sesDurumuDegisti({ id: 'U1', channelId: null }, { id: 'U1', channelId: 'K1' });
  assert.equal(kanal.durum().bosSayac, false, 'biri geldi: sayaç iptal');
  await bekle(300);
  assert.equal(kanal.bagli, true, 'sayaç iptal edildiği için kanalda');
  insan.set('K1', 0);
  kanal.sesDurumuDegisti({ id: 'U1', channelId: 'K1' }, { id: 'U1', channelId: null });
  const t0 = Date.now();
  await kosul(() => !kanal.bagli);
  assert.ok(Date.now() - t0 >= 240, 'bekleme süresi doldu');
  assert.equal(kanal.hedefKanalId, null, 'kanalda kalma isteği kalktı');
  assert.equal(baglantilar[0].yok, true);
});

test('A07-5: boş kanala girilirse de bekleme sonrası çıkar', async () => {
  const { kanal, insan } = kur();
  insan.set('K1', 0);
  await kanal.gel('K1');
  assert.equal(kanal.durum().bosSayac, true);
  await kosul(() => !kanal.bagli);
  assert.equal(kanal.hedefKanalId, null);
});

test('A05-9: bağlantı koparsa geri çekilmeli yeniden girer; eski oynatıcı durdurulur', async () => {
  const { kanal, baglantilar, oynaticilar } = kur();
  await kanal.gel('K1');
  baglantilar[0].durum(VCS.Disconnected, { reason: 1 });
  await kosul(() => baglantilar.length === 2 && kanal.bagli);
  assert.equal(baglantilar.length, 2, 'yeniden girildi');
  assert.equal(oynaticilar[0].durdu, true);
  assert.equal(baglantilar[0].yok, true);
  assert.equal(kanal.bagli, true);
  assert.equal(kanal.deneme, 0, 'başarıda sayaç sıfırlandı');
  assert.equal(kanal.yenidenGiris, 1);
  kanal.cik();
});

test('A05-9: kısa kopma / taşınma toleransı içinde düzelirse yeniden girilmez', async () => {
  const { kanal, baglantilar } = kur();
  await kanal.gel('K1');
  baglantilar[0].durum(VCS.Disconnected, { reason: 1 });
  setTimeout(() => baglantilar[0].durum(VCS.Signalling), 5);
  await bekle(80);
  assert.equal(baglantilar.length, 1);
  kanal.cik();
});

test('A05-9: yeniden giriş başarısızsa artan beklemeyle dener; cik() denemeyi durdurur', async () => {
  const { kanal, baglantilar } = kur({}, { hazir: (n) => n === 1 }); // ilk giriş hazır, sonrakiler hiç hazır olmaz
  await kanal.gel('K1');
  baglantilar[0].durum(VCS.Disconnected, { reason: 1 });
  await kosul(() => kanal.deneme === 2); // tolerans + 1. bekleme (20) + hazır zaman aşımı -> 2. bekleme (40)
  assert.equal(baglantilar.length, 2);
  assert.equal(kanal.deneme, 2, 'ikinci bekleme planlandı (40 ms)');
  kanal.cik('test');
  await bekle(150);
  assert.equal(baglantilar.length, 2, 'çıkıştan sonra deneme yok');
});

test('A05-9: kanalda olmamalı durumda kopma yeniden giriş başlatmaz; biri botu atarsa (4014) yeniden girmez', async () => {
  const { kanal, baglantilar } = kur();
  await kanal.gel('K1');
  baglantilar[0].durum(VCS.Disconnected, { reason: 0, closeCode: 4014 });
  await bekle(100);
  assert.equal(baglantilar.length, 1);
  assert.equal(kanal.hedefKanalId, null);
  assert.equal(kanal.bagli, false);
});

test('A07-5: ilk giriş başarısızsa (kanalda olmalı) yeniden denenir', async () => {
  const { kanal, baglantilar } = kur({}, { hazir: (n) => n >= 2 });
  const r = await kanal.gel('K1');
  assert.equal(r.ok, false);
  await kosul(() => kanal.bagli);
  assert.equal(baglantilar.length, 2);
  assert.equal(kanal.bagli, true);
  kanal.cik();
});

// ---- Komut ayrıştırma ----
const K = ['botley', 'bötley', 'bot ley', 'bot', 'botum'];
const komut = (s, kaynak) => sesKomutu(uyandirmaCikar(s, K), kaynak);

test('A07-5 komut: sese gel / sesten çık / belirsiz çık / oyundan çık ayrımı (KARARLAR.md:51-65)', () => {
  for (const s of ['Botley sese gel', 'botley sesli kanala gel', 'botley ses kanalına gelir misin', 'botley sese gir']) {
    assert.equal(komut(s, 'yazi'), 'gel', s); assert.equal(komut(s, 'ses'), 'gel', s);
  }
  assert.equal(komut('botley gel', 'yazi'), 'gel', 'yazıda tek başına gel');
  assert.equal(komut('hadi gel botley', 'yazi'), 'gel');
  assert.equal(komut('botley gel', 'ses'), null, 'seste gel = oyunda gel');
  assert.equal(komut('botley buraya gel', 'yazi'), null, 'buraya gel oyun isteği');
  for (const s of ['Botley sesten çık', 'botley sesten çıkalım', 'hadi botley sesten çıkalım', 'botley ses kanalından çık', 'botley sesli kanaldan ayrıl'])
    assert.equal(komut(s, 'ses'), 'cik', s);
  for (const s of ['botley çık', 'botley çıkalım', 'hadi çıkalım botley', 'botley çıkar mısın'])
    assert.equal(komut(s, 'ses'), 'cik-belirsiz', s);
  for (const s of ['botley oyundan çık', 'botley sunucudan çık', 'botley çıkış yap', 'botley evden çıkalım', 'botley dışarı çıkalım', 'botley mağaradan çık', 'botley oyunu kapat', 'botley'])
    assert.equal(komut(s, 'ses'), null, s);
  assert.equal(sestenCevabiMi('sesten'), true);
  assert.equal(sestenCevabiMi('sesten cik'), true);
  assert.equal(sestenCevabiMi('oyundan'), false);
  assert.equal(sestenCevabiMi('disari'), false);
});

test('A07-5 komutlar: yalnız arkadaş; yazıyla gel kişinin kanalına; belirsiz çıkta soru ve cevap', async () => {
  const { kanal, baglantilar, insan } = kur();
  insan.set('K7', 1);
  const cevaplar = [];
  const sk = new SesKomutlari({ kanal, cevapla: async (kaynak, m, s) => { cevaplar.push([kaynak, m, !!s?.bekle]); } });
  const isle = (s, o) => sk.isle({ userId: 'U1', arkadas: true, kalan: uyandirmaCikar(s, K), hamMetin: s, kaynak: 'yazi', ...o });
  // misafir: komut işlenmez, normal yoldan modele gider
  assert.deepEqual(await isle('botley sese gel', { arkadas: false }), { islendi: false });
  assert.equal(baglantilar.length, 0);
  // arkadaş yazıyla "gel": yazanın bulunduğu ses kanalı
  assert.equal((await isle('botley gel', { kisininKanali: 'K7' })).komut, 'gel');
  assert.equal(baglantilar[0].cfg.channelId, 'K7');
  assert.deepEqual(cevaplar.at(-1), ['yazi', 'Sese geldim.', false]);
  // kişi seste değilse varsayılan kanal (ayarlar.sesKanaliId)
  kanal.cik();
  await isle('@botley sese gel', { kisininKanali: null });
  assert.equal(baglantilar[1].cfg.channelId, 'K1');
  // sesten çık: önce cevap (bekleyerek), sonra çıkış
  assert.equal((await isle('botley sesten çık', { kaynak: 'ses' })).komut, 'cik');
  assert.deepEqual(cevaplar.at(-1), ['ses', 'Tamam, sesten çıkıyorum.', true]);
  assert.equal(kanal.bagli, false);
  assert.equal(kanal.hedefKanalId, null);
  // belirsiz çık: soru; "oyundan" cevabı modele bağlamla gider, kanal değişmez
  await kanal.gel('K1');
  assert.equal((await isle('botley çıkalım', { kaynak: 'ses' })).komut, 'cik-belirsiz');
  assert.deepEqual(cevaplar.at(-1), ['ses', BELIRSIZ_SORU, false]);
  assert.equal(sk.bekliyorMu('U1'), true);
  const r = await isle('oyundan', { kaynak: 'ses' });
  assert.equal(r.islendi, false);
  assert.match(r.metin, /botley çıkalım \(soru: .* cevap: "oyundan"\)/);
  assert.equal(kanal.bagli, true, 'belirsiz ifadeyle sesten de çıkılmadı');
  // belirsiz çık + "sesten" cevabı: sesten çıkar
  await isle('botley çık', { kaynak: 'ses' });
  assert.equal((await isle('sesten', { kaynak: 'ses' })).komut, 'cik');
  assert.equal(kanal.bagli, false);
  assert.equal(sk.bekliyorMu('U1'), false);
});
