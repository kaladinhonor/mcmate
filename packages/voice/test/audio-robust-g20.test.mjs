// Görev 20: ses/kanal dayanıklılığı (sahte Discord/prism/STT; ağ yalnız 127.0.0.1).
//  A31(2) sesli not sınırı aşılınca çözme durur; A31(4) "sesten çık" bağlanma sürerken gelirse kanala girilmez;
//  A31(5) çalma hiç bitmezse zaman aşımı + bağlantı Destroyed olunca temizlik; A41(5) STT işçisi hata/TTL, başka
//  guild'in ses durumu yok sayılır; A36(1) panel çerezi ham anahtar değil, porta özel; SSE istemci sınırı.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Transform } from 'node:stream';
import http from 'node:http';
import { transcribeOggOpus } from '../src/channels/voice-note.js';
import { SesKanali } from '../src/voice-channel.js';
import { oynaticidaCal } from '../src/speak.js';
import { isciIsleyici } from '../src/stt-worker-core.js';
import { createWebAdapter, MAX_SSE_CLIENTS } from '../src/channels/web.js';

const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const kosul = async (f, ms = 2000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('koşul zaman aşımı'); await bekle(5); } };

test('A31(2) sesli not: süre sınırı aşılınca demux/decoder durdurulur (dosya sonuna kadar çözülmez)', async () => {
  let cozulen = 0;
  class SahteDemux extends Transform {
    constructor() { super({ readableObjectMode: true }); }
    _transform(_c, _e, cb) { for (let i = 0; i < 2000; i++) this.push(Buffer.alloc(10)); cb(); }
  }
  class SahteDecoder extends Transform {
    constructor() { super({ writableObjectMode: true }); }
    _transform(_c, _e, cb) { cozulen++; setImmediate(() => cb(null, Buffer.alloc(1920))); }
  }
  const prism = { opus: { OggDemuxer: SahteDemux, Decoder: SahteDecoder } };
  let beslenen = 0;
  const stt = { akis: () => ({ besle: (f) => { beslenen += f.length; }, bitir: () => 'kısa metin', iptal() {} }) };
  const metin = await transcribeOggOpus({ ogg: new Uint8Array(4) }, { stt, prism, maxSec: 0.05 });
  assert.equal(metin, 'kısa metin');
  await bekle(50);
  assert.ok(cozulen < 100, `sınırdan sonra çözme durmalı (çözülen ${cozulen}/2000)`);
  assert.ok(beslenen <= 0.05 * 16000 + 320, 'STT\'ye sınırdan fazla beslenmedi');
});

test('A31(2) sesli not: toplam süre zaman aşımı (akış hiç bitmezse) sonuçlanır', async () => {
  class Asili extends PassThrough {}
  class AsiliDec extends Transform { _transform(_c, _e, cb) { cb(); } }
  const prism = { opus: { OggDemuxer: Asili, Decoder: AsiliDec } };
  const stt = { akis: () => ({ besle() {}, bitir: () => '', iptal() {} }) };
  // Readable.from tek parça gönderir ve biter; AsiliDec hiç 'end' vermesin diye flush'u engelle
  AsiliDec.prototype._flush = function () { /* hiç bitirme */ };
  const t0 = Date.now();
  await transcribeOggOpus({ ogg: new Uint8Array(4) }, { stt, prism, zamanAsimiMs: 100 });
  assert.ok(Date.now() - t0 < 2000);
});

const VCS = { Signalling: 'signalling', Connecting: 'connecting', Ready: 'ready', Disconnected: 'disconnected', Destroyed: 'destroyed' };
function sahteDiscord({ fetchBekle = null } = {}) {
  const baglantilar = [], oynaticilar = [];
  class B extends EventEmitter {
    constructor(cfg) { super(); this.cfg = cfg; this.state = { status: VCS.Signalling }; this.receiver = { speaking: new EventEmitter() }; this.yok = false; }
    subscribe(o) { this.abone = o; }
    destroy() { this.yok = true; this.durum(VCS.Destroyed); }
    durum(status, ek = {}) { const o = this.state; this.state = { status, ...ek }; this.emit('stateChange', o, this.state); }
  }
  const voice = {
    VoiceConnectionStatus: VCS, VoiceConnectionDisconnectReason: { WebSocketClose: 0 }, NoSubscriberBehavior: { Pause: 'pause' },
    joinVoiceChannel(cfg) { const b = new B(cfg); baglantilar.push(b); setTimeout(() => b.durum(VCS.Ready), 2); return b; },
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
  const client = { user: { id: 'BOT' }, guilds: { fetch: async () => { if (fetchBekle) await fetchBekle; return { voiceAdapterCreator: () => ({}) }; } } };
  return { voice, client, baglantilar, oynaticilar };
}
function kanalKur(d, ek = {}) {
  return new SesKanali({ voice: d.voice, istemci: () => d.client, guildId: 'G', varsayilanKanalId: 'K1', insanSayisi: () => 1, bosBeklemeMs: 60, geriCekilmeMs: [20, 40], hazirZamanAsimiMs: 50, kopmaToleransMs: 25, ...ek });
}

test('A31(4) ses kanalı: guilds.fetch beklerken cik() gelirse sonra kanala girilmez, açık bağlantı kalmaz', async () => {
  let birak;
  const d = sahteDiscord({ fetchBekle: new Promise((r) => { birak = r; }) });
  const k = kanalKur(d);
  const giris = k.gel(null, 'test');
  await bekle(5);
  k.cik('sesten çık');
  birak();
  const r = await giris;
  assert.equal(r.ok, false);
  await bekle(60);
  assert.equal(d.baglantilar.filter((b) => !b.yok).length, 0, 'açık bağlantı yok');
  assert.equal(k.bagli, false);
  assert.equal(k.hedefKanalId, null);
});

test('A31(5) ses kanalı: bağlantı _yik olmadan Destroyed olursa temizlenir ve (kanalda olmalıysa) yeniden girilir', async () => {
  const d = sahteDiscord();
  const k = kanalKur(d);
  await k.gel(null, 'test');
  const b = d.baglantilar[0];
  b.durum(VCS.Destroyed);
  assert.equal(k.baglanti, null);
  assert.equal(d.oynaticilar[0].durdu, true, 'oynatıcı durdu (bekleyen çalma çözülür)');
  await kosul(() => d.baglantilar.length === 2 && k.bagli);
  k.cik('son');
});

test('A41(5) ses kanalı: başka guild\'in VoiceStateUpdate\'i kanalId\'yi değiştirmez', async () => {
  const d = sahteDiscord();
  const k = kanalKur(d);
  await k.gel(null, 'test');
  k.sesDurumuDegisti({ id: 'BOT', channelId: 'K1', guild: { id: 'BASKA' } }, { id: 'BOT', channelId: 'X9', guild: { id: 'BASKA' } });
  assert.equal(k.kanalId, 'K1');
  k.sesDurumuDegisti({ id: 'BOT', channelId: 'K1', guild: { id: 'G' } }, { id: 'BOT', channelId: 'K2', guild: { id: 'G' } });
  assert.equal(k.kanalId, 'K2', 'aynı guild\'de taşınma izlenir');
  k.cik('son');
});

test('A31(5) çalma: oynatıcı hiç Idle olmazsa süre + pay sonunda durdurulur ve reddedilir', async () => {
  const o = new EventEmitter();
  o.durdu = false;
  o.play = () => {};
  o.stop = () => { o.durdu = true; };
  await assert.rejects(oynaticidaCal(o, {}, { idle: 'idle', sureMs: 30 }), /zaman aşımı/);
  assert.equal(o.durdu, true);
  assert.equal(o.listenerCount('stateChange'), 0, 'dinleyiciler temizlendi');
  // Normal çalma Idle ile çözülür
  const o2 = new EventEmitter();
  o2.play = () => setTimeout(() => o2.emit('stateChange', {}, { status: 'idle' }), 5);
  o2.stop = () => {};
  await oynaticidaCal(o2, {}, { idle: 'idle', sureMs: 1000 });
});

test('A41(5) STT işçisi: çözümleme hatası işçiyi çökertmez (boş metin döner); TTL\'i geçen akış temizlenir', () => {
  const posts = [];
  let t = 0;
  let n = 0;
  const stt = { akis: () => { const id = ++n; return { besle(f) { if (f[0] === 9) throw new Error('bozuk parça'); }, bitir() { if (id === 2) throw new Error('çözücü hatası'); return 'metin' + id; } }; } };
  const h = isciIsleyici({ stt, post: (m) => posts.push(m), simdi: () => t, ttlMs: 1000 });
  h.mesaj({ t: 'besle', id: 1, f: new Float32Array([0.1]) });
  h.mesaj({ t: 'bitir', id: 1 });
  assert.deepEqual(posts.at(-1), { t: 'metin', id: 1, metin: 'metin1', ms: posts.at(-1).ms });
  h.mesaj({ t: 'besle', id: 2, f: new Float32Array([0.1]) });
  h.mesaj({ t: 'bitir', id: 2 });
  assert.equal(posts.at(-1).metin, '', 'hata → boş metin, bekleyen çözülür');
  assert.doesNotThrow(() => h.mesaj({ t: 'besle', id: 3, f: new Float32Array([9]) }));
  h.mesaj({ t: 'besle', id: 4, f: new Float32Array([0.1]) });
  assert.equal(h.boyut(), 1, 'hatalı besleme o akışı düşürdü, diğeri duruyor');
  t = 5000;
  assert.equal(h.temizle(), 1, 'bitir/iptal gelmeyen akış TTL sonunda silinir');
  assert.equal(h.boyut(), 0);
});

function req(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('A36(1) web paneli: çerez ham anahtarı taşımaz ve adı porta özeldir; SSE istemci sınırı 429', async () => {
  let announced = '';
  const a = createWebAdapter({ port: 0 }, { announce: (u) => { announced = u; }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) });
  await a.start({ emit: async () => ({ yol: 'olay', ok: true }), log() {}, warn() {} });
  const acilan = [];
  try {
    const key = announced.split('#k=')[1];
    const s = await req(a.port, { method: 'POST', path: '/api/session', headers: { 'content-type': 'application/json' }, body: { key } });
    assert.equal(s.status, 204);
    const cookie = s.headers['set-cookie'][0];
    assert.ok(!cookie.includes(key), 'çerez değeri panel anahtarı değil');
    assert.match(cookie, new RegExp(`^mcmate_panel_${a.port}=`), 'çerez adı porta özel');
    const pair = cookie.split(';')[0];
    assert.equal((await req(a.port, { path: '/api/status', headers: { cookie: pair } })).status, 200, 'oturum çerezi geçerli');
    assert.equal((await req(a.port, { path: '/api/status', headers: { cookie: `mcmate_panel_${a.port}=${key}` } })).status, 401, 'ham anahtar çerez olarak kabul edilmez');
    // SSE sınırı
    for (let i = 0; i < MAX_SSE_CLIENTS; i++) {
      await new Promise((resolve) => {
        const r = http.get({ host: '127.0.0.1', port: a.port, path: '/api/events', headers: { host: `127.0.0.1:${a.port}`, authorization: `Bearer ${key}` } }, (res) => { acilan.push(r); res.once('data', () => resolve()); });
      });
    }
    const fazla = await req(a.port, { path: '/api/events', headers: { authorization: `Bearer ${key}` } });
    assert.equal(fazla.status, 429);
  } finally {
    for (const r of acilan) r.destroy();
    await a.stop();
  }
});

test('A31(1) köprü: Discord kapalıyken STT modeli/TTS olmadan açılır, /health yanıt verir (eski: MCMATE_STT_EAGER=1 çıkış 4)', async () => {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const bridgeJs = new URL('../src/bridge.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const calistir = (env) => spawn(process.execPath, [bridgeJs, '--discordsuz', '--stt', 'olmayan-model-xyz', '--api-port', String(port), '--supervisor-url', 'http://127.0.0.1:1'], { env: { ...process.env, ...env }, stdio: 'ignore' });
  const p = calistir({});
  try {
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) {
      await bekle(100);
      try { ok = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { /* henüz açılmadı */ }
    }
    assert.ok(ok, 'süreç ayakta ve /health ok');
    assert.equal(p.exitCode, null);
  } finally { p.kill(); }
  // Eski davranış bayrağı: model yoksa çıkış 4
  const e = calistir({ MCMATE_STT_EAGER: '1' });
  const kod = await new Promise((r) => { const t = setTimeout(() => { e.kill(); r('zaman'); }, 20000); e.on('exit', (c) => { clearTimeout(t); r(c); }); });
  assert.equal(kod, 4);
});
