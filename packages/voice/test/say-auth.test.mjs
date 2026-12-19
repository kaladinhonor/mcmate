// Görev 20 A14(2): köprü POST /say anahtarı (x-mcmate-event-key; Görev 31 öncesi adı x-mcai-olay) ve replyTo ile keyfi sohbete gönderim;
// A36(2): izinli grupta tanınmayan kişinin sesli notu STT'ye gitmez. Ağ yok (yalnız 127.0.0.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { apiSunucusu } from '../src/http-api.js';
import { ChannelGateway } from '../src/channels/gateway.js';

const KEY = 'k'.repeat(40);
const CAPS = { text: true, voiceNotes: true, liveVoice: false, dm: true, groups: true };

function gateway(o = {}) {
  const delivered = [];
  const sent = [];
  const transcribed = [];
  const adapter = {
    id: 'telegram', capabilities: CAPS,
    async start(ctx) { this.ctx = ctx; }, async stop() {},
    async send(to, msg) { delivered.push({ to, msg }); return { ok: true, durum: 'yazildi' }; },
    health() { return { ok: true }; },
  };
  const gw = new ChannelGateway({
    settings: () => ({ people: [{ minecraftName: 'Bob', role: 'friend', identities: { telegram: '42' } }] }),
    flow: () => ({ kelimeler: ['bot'], olayGonder: async (g) => { sent.push(g); return { ok: true, status: 202, veri: {} }; } }),
    transcribe: async (audio) => { transcribed.push(audio); return 'come home'; },
    ...o,
  });
  gw.add(adapter);
  return { gw, adapter, delivered, sent, transcribed };
}

async function sunucu(o) {
  const s = apiSunucusu(o);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, url: `http://127.0.0.1:${s.address().port}` };
}
const post = (url, body, headers = {}) => fetch(url + '/say', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('A14(2) /say: yanlış anahtar 401; anahtar zorunluyken anahtarsız 401, doğru anahtar 200', async (t) => {
  const eklenen = [];
  const kuyruk = { ekle: (x) => { eklenen.push(x); return 1; } };
  const a = await sunucu({ kuyruk, saglik: () => ({}), anahtar: () => KEY, anahtarZorunlu: () => true });
  t.after(() => a.s.close());
  assert.equal((await post(a.url, { text: 'x' })).status, 401, 'anahtarsız');
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcmate-event-key': 'y'.repeat(40) })).status, 401, 'yanlış anahtar');
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcmate-event-key': KEY })).status, 200);
  assert.equal(eklenen.length, 1);
  // Zorunlu değilken (geçiş: süpervizör/hub henüz başlık göndermiyor) yanlış anahtar yine 401, anahtarsız kuyruk yolu açık.
  const b = await sunucu({ kuyruk, saglik: () => ({}), anahtar: () => KEY, anahtarZorunlu: () => false });
  t.after(() => b.s.close());
  assert.equal((await post(b.url, { text: 'x' }, { 'x-mcmate-event-key': 'y'.repeat(40) })).status, 401);
  assert.equal((await post(b.url, { text: 'x' })).status, 200);
});

test('G31 /say: eski başlık x-mcai-olay bir sürüm kabul edilir, sunucu başına tek uyarı; yeni başlık kazanır', async (t) => {
  const eklenen = [];
  const loglar = [];
  const a = await sunucu({ kuyruk: { ekle: (x) => { eklenen.push(x); return 1; } }, saglik: () => ({}), anahtar: () => KEY, anahtarZorunlu: () => true, log: (m) => loglar.push(m) });
  t.after(() => a.s.close());
  const uyarilar = () => loglar.filter((l) => l.includes('old header'));
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcmate-event-key': KEY })).status, 200);
  assert.deepEqual(uyarilar(), [], 'yeni başlık uyarı vermez');
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcai-olay': KEY })).status, 200);
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcai-olay': KEY })).status, 200);
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcai-olay': 'y'.repeat(40) })).status, 401);
  assert.equal((await post(a.url, { text: 'x' }, { 'x-mcmate-event-key': 'y'.repeat(40), 'x-mcai-olay': KEY })).status, 401, 'yanlış yeni anahtarı eski başlık kurtarmaz');
  assert.equal(eklenen.length, 3);
  assert.deepEqual(uyarilar(), ['WARNING: a request used the old header x-mcai-olay; send x-mcmate-event-key (the old name works until the next release)']);
  assert.ok(!loglar.join('\n').includes(KEY), 'anahtar loglanmaz');
});

test('A14(2) /say replyTo: köprünün vermediği hedefe anahtarsız gönderilmez; bilinen hedef ve anahtarlı istek geçer', async (t) => {
  const g = gateway();
  await g.gw.startAll();
  const r = await g.adapter.ctx.emit({ channel: 'telegram', userRef: 'telegram:42', text: 'hi', isDirect: true, replyTo: 'telegram:42' });
  assert.equal(r.yol, 'olay');
  const a = await sunucu({ kuyruk: { ekle: () => 1 }, saglik: () => ({}), channels: g.gw, anahtar: () => KEY, anahtarZorunlu: () => false });
  t.after(() => a.s.close());
  const keyfi = await post(a.url, { text: 'spam', replyTo: 'telegram:-100999' });
  assert.equal(keyfi.status, 403);
  assert.equal(g.delivered.length, 0, 'keyfi sohbete teslim yok');
  assert.equal((await post(a.url, { text: 'cevap', replyTo: 'telegram:42' })).status, 200, 'köprünün kaydettiği hedef');
  assert.equal((await post(a.url, { text: 'cevap2', istekId: r.istekId })).status, 200, 'istekId ile');
  assert.equal((await post(a.url, { text: 'yetkili', replyTo: 'telegram:7' }, { 'x-mcmate-event-key': KEY })).status, 200, 'anahtarlı istek kendi hedefini seçebilir');
  assert.deepEqual(g.delivered.map((d) => d.to.chatId), ['42', '42', '7']);
});

test('A36(2) gateway: izinli grupta tanınmayan kişinin sesli notu STT\'ye gitmez; tanınan kişininki gider', async () => {
  const g = gateway();
  await g.gw.startAll();
  const yabanci = await g.adapter.ctx.emit({ channel: 'telegram', userRef: 'telegram:7', audio: { ogg: new Uint8Array(3) }, isDirect: false, mentioned: true, replyTo: 'telegram:-1001' });
  assert.equal(yabanci.yol, 'dropped');
  assert.equal(g.transcribed.length, 0, 'yabancının sesi çözülmedi');
  const bob = await g.adapter.ctx.emit({ channel: 'telegram', userRef: 'telegram:42', audio: { ogg: new Uint8Array(3) }, isDirect: false, mentioned: true, replyTo: 'telegram:-1001' });
  assert.equal(bob.yol, 'olay');
  assert.equal(g.transcribed.length, 1);
  // DM (izin listesindeki kullanıcı) eskisi gibi çözülür
  const dm = await g.adapter.ctx.emit({ channel: 'telegram', userRef: 'telegram:5', audio: { ogg: new Uint8Array(3) }, isDirect: true, replyTo: 'telegram:5' });
  assert.equal(dm.yol, 'olay');
});
