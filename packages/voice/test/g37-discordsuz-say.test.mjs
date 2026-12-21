// Görev 37 B2 (G36 duman testi): Discord kapalı, yalnız yerel web paneli açıkken istek kimliği olmayan (ya da sohbet
// isteğinden gelmeyen) her /say "Discord yok" diye düşüyordu: modelsiz "Durdum.", atılma/bağlantı bildirimleri ve
// modelin say(channel: "text") mesajları (G36'da 24 mesaj). Beklenen: açık bir yazı kanalına gitsin.
//   - Discord açıksa eski yol (Discord kuyruğu).
//   - Discord kapalı, web paneli açıksa panele (sahibin gördüğü bot mesajı olarak).
//   - Hiç yazı kanalı yoksa eskisi gibi düşer ve günlüğe yazılır.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWebAdapter } from '../src/channels/web.js';
import { ChannelGateway } from '../src/channels/gateway.js';
import { apiSunucusu } from '../src/http-api.js';
import { SoylemeKuyrugu } from '../src/speak.js';

function istek(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, json: b ? JSON.parse(b) : null }));
    });
    r.on('error', reject); r.end(data ?? undefined);
  });
}

const CAPS = { text: true, voiceNotes: true, liveVoice: false, dm: true, groups: true };

async function kur({ discord = false, web = false, telegram = false } = {}) {
  const logs = [];
  const log = (...a) => logs.push(a.join(' '));
  const discordYazi = [];
  // Köprüdeki gerçek kuyruk: Discord kapalıyken yaziGonder "Discord yok" atar (bridge.js yaziGonder), ses bağlı değil.
  const kuyruk = new SoylemeKuyrugu({
    ttsAl: async () => { throw new Error('TTS yok'); },
    sesCal: async () => {},
    yaziGonder: async (t) => { if (!discord) throw new Error('Discord yok'); discordYazi.push(t); },
    sesBagli: () => false,
    log,
  });
  let gw = null, webAd = null, key = null;
  if (web || telegram) {
    gw = new ChannelGateway({
      settings: () => ({ people: [{ minecraftName: 'OwnerMc', role: 'owner', identities: { web: 'panel' } }] }),
      flow: () => ({ kelimeler: ['bot'], olayGonder: async () => ({ ok: true, status: 202, veri: {} }) }),
      log, warn: log,
    });
    if (web) {
      let duyuru = null;
      webAd = createWebAdapter({ port: 0 }, { announce: (u) => { duyuru = u; }, status: () => ({}) });
      gw.add(webAd);
      await gw.startAll();
      key = /#k=(.+)$/.exec(duyuru)[1];
    }
    if (telegram) {
      // a running chat channel with no owner target of its own (like Telegram: answers go only to a request's chat)
      gw.add({ id: 'telegram', capabilities: CAPS, async start() {}, async stop() {}, async send() { return { ok: true }; }, health() { return { ok: true }; } });
      await gw.startAll();
    }
  }
  const srv = apiSunucusu({ kuyruk, saglik: () => ({}), channels: gw, anahtarZorunlu: () => false, log, discordAcik: () => discord });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  return {
    logs, discordYazi, gw,
    say: (body, bekle = true) => istek(port, { method: 'POST', path: bekle ? '/say?bekle=1&ms=1500' : '/say', body }),
    panel: async () => (await istek(webAd.port, { path: '/api/messages', headers: { authorization: `Bearer ${key}` } })).json.messages,
    async kapat() { await new Promise((r) => srv.close(r)); if (gw) await gw.stopAll(); },
  };
}

test('G37 B2: Discord off, web panel on: modelless "Durdum.", a notice and say(channel: "text") reach the panel', async () => {
  const s = await kur({ web: true });
  try {
    const a = await s.say({ text: 'Durdum.', channel: 'text' }); // supervisor modelsiz dur (istek kimliği yok)
    const b = await s.say({ text: 'Sunucudan atıldım: anti-cheat.', channel: 'voice' }); // bildirim (varsayılan voice)
    const c = await s.say({ text: 'Odun topladım, 12 kütük.', channel: 'text', istekId: 'oyun-0001' }); // model, oyun olayı turu
    const d = await s.say({ text: 'Bağlandım.' }, false); // bekle olmadan
    for (const r of [a, b, c]) { assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.ok, true); }
    assert.equal(d.status, 200);
    const m = await s.panel();
    const botMetinleri = m.filter((x) => x.from === 'bot').map((x) => x.text);
    assert.deepEqual(botMetinleri, ['Durdum.', 'Sunucudan atıldım: anti-cheat.', 'Odun topladım, 12 kütük.', 'Bağlandım.']);
    assert.equal(s.discordYazi.length, 0);
    assert.ok(!s.logs.some((l) => /Discord yok/.test(l)), s.logs.join('\n'));
  } finally { await s.kapat(); }
});

test('G37 B2: Discord on: a message with no request keeps the Discord path (even with the panel on)', async () => {
  const s = await kur({ discord: true, web: true });
  try {
    const r = await s.say({ text: 'Durdum.', channel: 'text' });
    assert.equal(r.status, 200);
    assert.equal(r.json.durum, 'yazildi');
    assert.deepEqual(s.discordYazi, ['Durdum.']);
    assert.deepEqual((await s.panel()).filter((x) => x.from === 'bot'), []);
  } finally { await s.kapat(); }
});

test('G37 B2: no text channel (Discord off, no panel; or only a chat channel without an owner target): dropped and logged', async () => {
  for (const k of [{}, { telegram: true }]) {
    const s = await kur(k);
    try {
      const r = await s.say({ text: 'Durdum.', channel: 'text' });
      assert.equal(r.status, 502, JSON.stringify(k));
      assert.equal(r.json.durum, 'hata');
      assert.match(r.json.hata, /Discord yok/);
      assert.ok(s.logs.some((l) => /yazılı kanala gönderilemedi: Discord yok/.test(l)), s.logs.join('\n'));
    } finally { await s.kapat(); }
  }
});

test('G37 B2: an explicit replyTo keeps its rule (unknown chat target without the key: 403)', async () => {
  const s = await kur({ web: true });
  try {
    const r = await s.say({ text: 'hi', replyTo: 'web:panel' });
    assert.equal(r.status, 403, 'bilinmeyen sohbet hedefi anahtarsız istekte reddedilir (eskisi gibi)');
    assert.deepEqual((await s.panel()).filter((x) => x.from === 'bot'), []);
  } finally { await s.kapat(); }
});

test('Codex 8: an answer to a chat request whose target was dropped (500 newer requests) is not sent to the owner panel', async () => {
  const s = await kur({ web: true, telegram: true });
  try {
    // the gateway behind the API: remember a Telegram request, then push it out of the bounded reply map
    const gw = s.gw;
    gw.remember('req-0001', 'telegram:123');
    for (let i = 0; i < 500; i++) gw.remember(`req-x${String(i).padStart(4, '0')}`, 'telegram:456');
    const r = await s.say({ text: 'cevap', channel: 'text', istekId: 'req-0001' });
    assert.equal(r.status, 410, JSON.stringify(r.json));
    assert.deepEqual((await s.panel()).filter((x) => x.from === 'bot'), [], 'nothing on the owner panel');
    // a known request still goes to its own chat; a game-event turn id (never a chat request) still reaches the panel
    const k = await s.say({ text: 'cevap 2', channel: 'text', istekId: 'req-x0499' });
    assert.equal(k.status, 200, JSON.stringify(k.json));
    const g = await s.say({ text: 'oyun olayı', channel: 'text', istekId: 'oyun-0002' });
    assert.equal(g.status, 200, JSON.stringify(g.json));
    assert.deepEqual((await s.panel()).filter((x) => x.from === 'bot').map((x) => x.text), ['oyun olayı']);
  } finally { await s.kapat(); }
});

test('Codex 11 E08: a chat request id carries its kind; an answer to it never reaches the owner panel, even after 20 000 newer requests', async () => {
  const s = await kur({ web: true, telegram: true });
  try {
    const gw = s.gw;
    // a real Telegram request through the gateway: its id is minted there
    const r0 = await gw.handle('telegram', { channel: 'telegram', userRef: 'telegram:9', replyTo: 'telegram:9', text: 'bot selam', isDirect: true });
    assert.ok(r0.istekId, JSON.stringify(r0));
    // push it out of both bounded memories (reply targets and chat ids)
    for (let i = 0; i < 20_001; i++) gw.remember(`req-y${i}`, 'telegram:456');
    assert.equal(gw.wasChatRequest(r0.istekId), true, 'the id itself says it was a chat request');
    const r = await s.say({ text: 'çok geç cevap', channel: 'text', istekId: r0.istekId });
    assert.equal(r.status, 410, JSON.stringify(r.json));
    assert.deepEqual((await s.panel()).filter((x) => x.from === 'bot'), [], 'nothing on the owner panel');
    // a game-event turn id is still a notice and reaches the panel
    const g = await s.say({ text: 'oyun olayı', channel: 'text', istekId: 'oyun-0003' });
    assert.equal(g.status, 200, JSON.stringify(g.json));
  } finally { await s.kapat(); }
});
