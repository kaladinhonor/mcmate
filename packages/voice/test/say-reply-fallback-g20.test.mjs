// Görev 20 C14 (bridge side): a /say answer for a chat channel that is not running, or for an expired chat request
// without replyTo, must not fall through to the Discord queue. MCMATE_REPLY_FALLBACK_DISCORD=1 restores the old path.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ChannelGateway } from '../src/channels/gateway.js';
import { apiSunucusu } from '../src/http-api.js';

const CAPS = { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false };

async function setup() {
  const discord = [];
  const delivered = [];
  const adapter = {
    id: 'fakechan', capabilities: CAPS,
    async start(ctx) { this.ctx = ctx; }, async stop() {},
    async send(to, msg) { delivered.push({ to, msg }); return { ok: true, durum: 'yazildi' }; },
    health() { return { ok: true }; },
  };
  let now = 1000;
  const gw = new ChannelGateway({
    settings: () => ({ people: [{ minecraftName: 'Bob', role: 'friend', identities: { fakechan: 'u1' } }] }),
    flow: () => ({ kelimeler: ['bot'], olayGonder: async () => ({ ok: true, status: 202, veri: {} }) }),
    now: () => now, replyTtlMs: 1000,
  });
  gw.add(adapter);
  const kuyruk = { ekle(x) { discord.push(x); return 1; }, ekleSonuclu(x) { discord.push(x); return { sira: 1, atilan: 0, sonuc: Promise.resolve({ durum: 'kuyrukta' }) }; }, uzunluk: 0, sayac: {} };
  const srv = apiSunucusu({ kuyruk, saglik: () => ({}), channels: gw, anahtarZorunlu: () => false });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const say = (body) => new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/say', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': data.length } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
    });
    r.on('error', reject); r.end(data);
  });
  return { gw, adapter, discord, delivered, say, tick: (ms) => { now += ms; }, close: () => new Promise((r) => srv.close(r)) };
}

test('C14: replyTo for a chat channel that is not running is an error, not a Discord message', async () => {
  const s = await setup();
  try {
    // adapter never started → not running
    const r = await s.say({ text: 'hi', replyTo: 'fakechan:room1', istekId: 'req-0001' });
    assert.equal(r.status, 502);
    assert.equal(r.json.ok, false);
    assert.match(r.json.hata, /not running/);
    assert.equal(s.discord.length, 0, 'nothing reaches the Discord queue');
  } finally { await s.close(); }
});

test('C14: expired chat request without replyTo is an error, not a Discord message', async () => {
  const s = await setup();
  try {
    await s.gw.startAll();
    const e = await s.adapter.ctx.emit({ channel: 'fakechan', route: 'fakechan', userRef: 'fakechan:u1', text: 'bot hi', isDirect: true, replyTo: 'fakechan:room1' });
    const ok = await s.say({ text: 'answer', istekId: e.istekId });
    assert.equal(ok.status, 200);
    assert.equal(s.delivered.length, 1);
    s.tick(5000);
    const late = await s.say({ text: 'late answer', istekId: e.istekId });
    assert.equal(late.status, 410);
    assert.match(late.json.hata, /expired/);
    assert.equal(s.discord.length, 0);
    // a plain (voice / Discord) request that was never a chat request keeps the Discord path
    const v = await s.say({ text: 'voice answer', istekId: 'voice-0001' });
    assert.equal(v.status, 200);
    assert.equal(s.discord.length, 1);
  } finally { await s.close(); }
});

test('C14: MCMATE_REPLY_FALLBACK_DISCORD=1 restores the old Discord fallback', async () => {
  const s = await setup();
  process.env.MCMATE_REPLY_FALLBACK_DISCORD = '1';
  try {
    const r = await s.say({ text: 'hi', replyTo: 'fakechan:room1', istekId: 'req-0002' });
    assert.equal(r.status, 200);
    assert.equal(s.discord.length, 1);
  } finally { delete process.env.MCMATE_REPLY_FALLBACK_DISCORD; await s.close(); }
});
