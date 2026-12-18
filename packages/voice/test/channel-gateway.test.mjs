// Channel registry, chat event body, istekIsle chat branch (Discord body unchanged), gateway identity / STT / routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerChannel, createChannel, _unregisterChannel } from '../src/channels/registry.js';
import { ChannelGateway } from '../src/channels/gateway.js';
import { chatIdentity, personByUserRef, telegramAllowedUsers } from '../src/channels/identity.js';
import { channelEventError, parseReplyTo, maskSecrets } from '../src/channels/contract.js';
import { mono48kTo16k } from '../src/channels/voice-note.js';
import { chatEventBody, olayGovdesi } from '../src/event.js';
import { istekIsle } from '../src/request-flow.js';
import { uyandirmaCikar } from '../src/text.js';

const CAPS = { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false };

test('registry: validates manifests, refuses duplicates, checks adapter capabilities', () => {
  const m = { id: 'example', apiVersion: 1, name: { en: 'Example' }, capabilities: CAPS };
  assert.throws(() => registerChannel({ ...m, id: 'Bad Id' }, () => ({})), /invalid channel id/);
  assert.throws(() => registerChannel({ ...m, apiVersion: 2 }, () => ({})), /apiVersion/);
  assert.throws(() => registerChannel({ ...m, capabilities: { text: true } }, () => ({})), /capabilities/);
  assert.throws(() => registerChannel(m, null), /factory/);
  registerChannel(m, (cfg) => ({ id: 'example', capabilities: { ...CAPS, groups: cfg.lie === true } }));
  try {
    assert.throws(() => registerChannel(m, () => ({})), /already registered/);
    assert.equal(createChannel('example').id, 'example');
    assert.throws(() => createChannel('example', { lie: true }), /capability groups differs/);
    assert.throws(() => createChannel('nope'), /unknown channel/);
  } finally {
    _unregisterChannel('example');
  }
});

test('contract helpers: event checks, replyTo parsing, secret masking', () => {
  const ok = { channel: 'telegram', route: 'telegram', userRef: 'telegram:1', text: 'hi', isDirect: true, replyTo: 'telegram:1' };
  assert.equal(channelEventError(ok, 'telegram'), null);
  assert.equal(channelEventError({ ...ok, userRef: 'web:1' }, 'telegram'), 'userRef invalid');
  assert.equal(channelEventError({ ...ok, replyTo: 'telegram:' + 'x'.repeat(300) }, 'telegram'), 'replyTo invalid');
  assert.equal(channelEventError({ ...ok, replyTo: 'web:panel' }, 'telegram'), 'replyTo invalid');
  assert.equal(channelEventError({ ...ok, text: ' ' }, 'telegram'), 'text or audio required');
  assert.equal(channelEventError({ ...ok, isDirect: 'yes' }, 'telegram'), 'isDirect must be boolean');
  assert.deepEqual(parseReplyTo('telegram:-1001'), { channel: 'telegram', chatId: '-1001' });
  assert.equal(parseReplyTo('telegram:'), null);
  assert.equal(parseReplyTo('x'), null);
  assert.equal(parseReplyTo('Bad:1'), null);
  assert.equal(maskSecrets('GET https://api.telegram.org/bot123456:AAbbccddeeffgghh/getMe failed'), 'GET https://api.telegram.org/bot***/getMe failed');
  assert.equal(maskSecrets('token=s3cr3t!', ['s3cr3t!']), 'token=***');
});

test('olay: chatEventBody validates; Discord body is unchanged', () => {
  const b = chatEventBody({ channel: 'web', userRef: 'web:panel', replyTo: 'web:panel', user: 'OwnerMc', text: 'hi', kaynak: 'yazi' });
  assert.deepEqual(b, { source: 'chat', channel: 'web', userRef: 'web:panel', user: 'OwnerMc', text: 'hi', priority: 'next', replyTo: 'web:panel', kaynak: 'yazi' });
  assert.throws(() => chatEventBody({ channel: 'discord', userRef: 'discord:1', text: 'x' }), /invalid channel/);
  assert.throws(() => chatEventBody({ channel: 'web', userRef: 'telegram:1', text: 'x' }), /userRef/);
  assert.throws(() => chatEventBody({ channel: 'web', userRef: 'web:p', replyTo: 'x'.repeat(257), text: 'x' }), /replyTo/);
  assert.deepEqual(Object.keys(olayGovdesi({ source: 'discord_text', user: 'Bob', discordId: '666666666666666666', text: 'a' })), ['source', 'user', 'discordId', 'text', 'priority']);
});

function flowDeps(sent) {
  return {
    kelimeler: ['bot'], komutlar: null, uyandirmaCikar,
    hizliNiyet: () => false, hizliCevapla: async () => false, onayCal: () => false,
    olayGonder: async (g) => { sent.push(g); return { ok: true, status: 202, veri: { ok: true } }; },
    log: () => {}, uyar: () => {},
  };
}

test('istekIsle: Discord events keep the old body; chat channels send source "chat" with userRef/replyTo', async () => {
  const sent = [];
  await istekIsle({ kaynak: 'yazi', metin: 'bot selam', userId: '666666666666666666', kim: { arkadas: true, user: 'Bob' }, neden: 'mention', istekId: 'aaaa1111' }, flowDeps(sent));
  assert.deepEqual(sent[0], { source: 'discord_text', user: 'Bob', discordId: '666666666666666666', text: 'bot selam', priority: 'now', kaynak: 'yazi', neden: 'mention', istekId: 'aaaa1111' });
  await istekIsle({ kaynak: 'yazi', metin: 'hello', userId: 'telegram:42', kim: { arkadas: true, user: 'Bob' }, istekId: 'bbbb2222', channel: 'telegram', userRef: 'telegram:42', replyTo: 'telegram:42', textSource: 'stt' }, flowDeps(sent));
  assert.deepEqual(sent[1], { source: 'chat', channel: 'telegram', userRef: 'telegram:42', user: 'Bob', text: 'hello', priority: 'next', route: 'telegram', replyTo: 'telegram:42', kaynak: 'stt', istekId: 'bbbb2222' });
  const r = await istekIsle({ kaynak: 'yazi', metin: 'stop', userId: 'web:panel', kim: { arkadas: true, user: 'OwnerMc' }, channel: 'web', userRef: 'web:panel', replyTo: 'web:panel' }, flowDeps(sent));
  assert.equal(r.yol, 'dur');
});

test('identity: exact identities match, legacy discordId, web:panel only when mapped (old owner fallback behind a flag), guests never friends', () => {
  const s = { people: [
    { minecraftName: 'Bob', role: 'friend', discordId: '666666666666666666', identities: { telegram: '42' } },
    { minecraftName: 'OwnerMc', role: 'owner' },
    { minecraftName: 'Gus', role: 'guest', identities: { telegram: '99' } },
  ], channels: { telegram: { allowedUsers: ['5', 'bad'] } } };
  assert.equal(personByUserRef(s, 'telegram:42').minecraftName, 'Bob');
  assert.equal(personByUserRef(s, 'telegram:4'), undefined);
  assert.equal(personByUserRef(s, 'telegram:99'), undefined);
  assert.equal(personByUserRef(s, 'discord:666666666666666666').minecraftName, 'Bob');
  assert.equal(personByUserRef(s, 'web:panel').minecraftName, 'OwnerMc', 'W12: owner fallback like supervisor/hub');
  process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK = '0';
  try { assert.equal(personByUserRef(s, 'web:panel'), undefined); } finally { delete process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK; }
  assert.equal(personByUserRef(s, 'telegram:hasOwnProperty'), undefined);
  assert.deepEqual(chatIdentity(s, 'telegram:7', 'Bob‮<x>'), { arkadas: false, user: 'misafir', displayName: 'Bobx' });
  assert.deepEqual([...telegramAllowedUsers(s)].sort(), ['42', '5']);
});

function gateway(o = {}) {
  const sent = [];
  const delivered = [];
  const adapter = {
    id: 'fakechan',
    capabilities: CAPS,
    started: 0,
    async start(ctx) { this.ctx = ctx; this.started++; },
    async stop() {},
    async send(to, msg) { delivered.push({ to, msg }); return { ok: true, durum: 'yazildi' }; },
    health() { return { ok: true }; },
  };
  let now = 1000;
  const gw = new ChannelGateway({
    settings: () => ({ people: [{ minecraftName: 'Bob', role: 'friend', identities: { fakechan: 'u1' } }] }),
    flow: () => ({ kelimeler: ['bot'], olayGonder: async (g) => { sent.push(g); return { ok: true, status: 202, veri: {} }; } }),
    now: () => now,
    replyTtlMs: 1000,
    ...o,
  });
  gw.add(adapter);
  return { gw, adapter, sent, delivered, tick: (ms) => { now += ms; } };
}

test('gateway: forwards valid events with identity, remembers the reply target, rejects bad events', async () => {
  const { gw, adapter, sent, delivered, tick } = gateway();
  await gw.startAll();
  assert.equal(adapter.started, 1);
  const r = await adapter.ctx.emit({ channel: 'fakechan', route: 'fakechan', userRef: 'fakechan:u1', text: '  hi \u0007there ', isDirect: true, replyTo: 'fakechan:room1' });
  assert.equal(r.yol, 'olay');
  assert.equal(sent[0].user, 'Bob');
  assert.equal(sent[0].text, 'hi there');
  assert.equal(gw.replyTargetFor(r.istekId), 'fakechan:room1');
  assert.equal(gw.routes('fakechan:room1'), true);
  assert.equal(gw.routes('discord:1'), false);
  assert.deepEqual(await gw.deliver('fakechan:room1', { kind: 'text', text: 'answer' }), { ok: true, durum: 'yazildi' });
  assert.deepEqual(delivered[0].to, { channel: 'fakechan', chatId: 'room1' });
  assert.equal((await gw.deliver('other:1', { kind: 'text', text: 'x' })).ok, false);
  tick(2000);
  assert.equal(gw.replyTargetFor(r.istekId), undefined, 'reply targets expire');
  const bad = await adapter.ctx.emit({ channel: 'fakechan', userRef: 'evil:u1', text: 'x', isDirect: true, replyTo: 'fakechan:r' });
  assert.equal(bad.yol, 'dropped');
  assert.equal(sent.length, 1);
  const guest = await adapter.ctx.emit({ channel: 'fakechan', userRef: 'fakechan:zz', text: 'stop', isDirect: false, replyTo: 'fakechan:r', displayName: 'Zed' });
  assert.equal(guest.yol, 'olay', 'guest stop is not the modelless fast path');
  assert.equal(sent[1].user, 'misafir');
  assert.equal(sent[1].displayName, 'Zed');
  assert.equal(sent[1].neden, 'mention');
  await gw.stopAll();
  assert.equal((await adapter.ctx.emit({ channel: 'fakechan', userRef: 'fakechan:u1', text: 'x', isDirect: true, replyTo: 'fakechan:r' })).yol, 'dropped');
});

test('gateway: voice notes need a transcriber; with one the text goes out as kaynak "stt"', async () => {
  const a = gateway();
  await a.gw.startAll();
  const r = await a.adapter.ctx.emit({ channel: 'fakechan', userRef: 'fakechan:u1', audio: { ogg: new Uint8Array(3) }, isDirect: true, replyTo: 'fakechan:r' });
  assert.equal(r.yol, 'dropped');
  assert.match(a.delivered[0].msg.text, /not supported/);
  const b = gateway({ transcribe: async (audio) => (audio.ogg.length === 3 ? 'come home' : '') });
  await b.gw.startAll();
  const r2 = await b.adapter.ctx.emit({ channel: 'fakechan', userRef: 'fakechan:u1', audio: { ogg: new Uint8Array(3) }, isDirect: true, replyTo: 'fakechan:r' });
  assert.equal(r2.yol, 'olay');
  assert.equal(b.sent[0].text, 'come home');
  assert.equal(b.sent[0].kaynak, 'stt');
  const c = gateway({ transcribe: async () => { throw new Error('decoder broke'); } });
  await c.gw.startAll();
  assert.equal((await c.adapter.ctx.emit({ channel: 'fakechan', userRef: 'fakechan:u1', audio: { ogg: new Uint8Array(3) }, isDirect: true, replyTo: 'fakechan:r' })).yol, 'dropped');
});

test('gateway: a channel that fails to start does not block the others; reply map is bounded', async () => {
  const { gw } = gateway({ maxReplies: 3 });
  gw.add({ id: 'broken', capabilities: CAPS, async start() { throw new Error('bad token bot123456:AAsecretsecretsecret'); }, async stop() {}, async send() { return { ok: false }; }, health() { return { ok: false }; } });
  const r = await gw.startAll();
  assert.equal(r.fakechan.ok, true);
  assert.equal(r.broken.ok, false);
  assert.ok(!r.broken.error.includes('AAsecret'));
  assert.equal(gw.health().broken.running, false);
  for (let i = 0; i < 5; i++) gw.remember('id' + i, 'fakechan:' + i);
  assert.equal(gw.replies.size, 3);
  assert.equal(gw.replyTargetFor('id0'), undefined);
  assert.equal(gw.replyTargetFor('id4'), 'fakechan:4');
});

test('voice-note: 48 kHz mono s16 → 16 kHz float with carry-over', () => {
  const buf = Buffer.alloc(8 * 2);
  for (let i = 0; i < 8; i++) buf.writeInt16LE(16384, i * 2);
  const st = { rest: [] };
  const a = mono48kTo16k(buf, st);
  assert.equal(a.length, 2);
  assert.ok(Math.abs(a[0] - 0.5) < 1e-6);
  assert.equal(st.rest.length, 2);
  assert.equal(mono48kTo16k(Buffer.alloc(2), st).length, 1);
});
