// Telegram adapter against a fake Bot API (no real Telegram, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramAdapter, telegramApiBase } from '../src/channels/telegram.js';
import { startFakeTelegram, FAKE_TOKEN, dm, groupMsg, waitFor } from './fake-telegram.mjs';

function harness(fake, config = {}, { stt, env = {} } = {}) {
  const events = [];
  const logs = [];
  const ctx = {
    emit: async (e) => { events.push(e); return { yol: 'olay', ok: true }; },
    log: (...a) => logs.push(a.join(' ')),
    warn: (...a) => logs.push(a.join(' ')),
    ...(stt ? { stt } : {}),
  };
  const captured = [];
  const a = createTelegramAdapter({ apiBase: fake.base, pollTimeoutSec: 1, allowedUsers: ['42'], ...config }, { env: { MCMATE_TELEGRAM_TOKEN: FAKE_TOKEN, ...env }, onOwnerCaptured: (w) => captured.push(w) });
  return { a, ctx, events, logs, captured };
}

test('telegram: start skips the backlog, allowed DM is emitted, unknown DM dropped silently, offset advances', async () => {
  const fake = await startFakeTelegram();
  fake.pushUpdate(dm(42, 'old command while offline'));
  const { a, ctx, events, logs } = harness(fake);
  try {
    await a.start(ctx);
    assert.deepEqual(fake.calls.slice(0, 3).map((c) => c.method), ['getMe', 'deleteWebhook', 'getUpdates']);
    fake.pushUpdate(dm(7, 'hello from a stranger'));
    fake.pushUpdate(dm(42, 'hi bot'));
    await waitFor(() => events.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 1);
    const e = events[0];
    assert.equal(e.channel, 'telegram');
    assert.equal(e.userRef, 'telegram:42');
    assert.equal(e.replyTo, 'telegram:42');
    assert.equal(e.text, 'hi bot');
    assert.equal(e.isDirect, true);
    assert.equal(fake.sent().length, 0, 'strangers get no answer');
    assert.ok(a.health().dropped >= 1);
    const offsets = fake.calls.filter((c) => c.method === 'getUpdates').map((c) => c.params.offset);
    assert.equal(offsets[0], -1);
    for (let i = 2; i < offsets.length; i++) assert.ok(offsets[i] >= offsets[i - 1]);
    assert.ok(offsets.at(-1) > 1002);
    assert.ok(!logs.join('\n').includes(FAKE_TOKEN));
  } finally {
    await a.stop();
    await fake.close();
  }
});

test('telegram: groups only when listed and addressed (mention or reply to the bot)', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx, events } = harness(fake, { groups: ['-1001'] });
  try {
    await a.start(ctx);
    fake.pushUpdate(groupMsg(-2002, 42, '@mcmate_test_bot hi')); // unlisted group
    fake.pushUpdate(groupMsg(-1001, 42, 'just chatting'));     // not addressed
    fake.pushUpdate(groupMsg(-1001, 55, '@McMate_Test_Bot come here'));
    fake.pushUpdate(groupMsg(-1001, 56, 'yes', { reply_to_message: { from: { id: 999 } } }));
    await waitFor(() => events.length >= 2);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 2);
    assert.equal(events[0].text, 'come here');
    assert.equal(events[0].mentioned, true);
    assert.equal(events[0].isDirect, false);
    assert.equal(events[0].replyTo, 'telegram:-1001');
    assert.equal(events[0].userRef, 'telegram:55');
    assert.equal(events[1].text, 'yes');
  } finally {
    await a.stop();
    await fake.close();
  }
});

test('telegram: owner capture via /start only when configured, only once', async () => {
  const fake = await startFakeTelegram();
  // Görev 20 A36(2): capture needs the one-time code (here set by the user; random code: channel-telegram-g20.test.mjs).
  const { a, ctx, events, captured } = harness(fake, { allowedUsers: [], ownerCapture: true }, { env: { MCMATE_TELEGRAM_CAPTURE_CODE: 'capture123' } });
  try {
    await a.start(ctx);
    fake.pushUpdate(dm(77, '/start capture123'));
    await waitFor(() => captured.length === 1);
    assert.deepEqual(captured[0].id, '77');
    fake.pushUpdate(dm(88, '/start capture123'));
    fake.pushUpdate(dm(88, 'let me in'));
    fake.pushUpdate(dm(77, 'now I am the owner'));
    await waitFor(() => events.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 1);
    assert.equal(events[0].userRef, 'telegram:77');
    assert.equal(captured.length, 1);
    assert.equal(fake.sent().length, 1, 'only the captured owner got a reply');
    assert.equal(String(fake.sent()[0].chat_id), '77');
  } finally {
    await a.stop();
    await fake.close();
  }
  // Not configured: /start from a stranger is dropped silently.
  const fake2 = await startFakeTelegram();
  const h2 = harness(fake2, { allowedUsers: [] });
  try {
    await h2.a.start(h2.ctx);
    fake2.pushUpdate(dm(77, '/start'));
    await waitFor(() => h2.a.health().dropped >= 1);
    assert.equal(fake2.sent().length, 0);
    assert.equal(h2.captured.length, 0);
  } finally {
    await h2.a.stop();
    await fake2.close();
  }
});

test('telegram: voice notes go to ctx.stt via getFile/download; too long or no STT → short reply', async () => {
  const ogg = Buffer.from('OggS fake opus bytes');
  const fake = await startFakeTelegram({ files: { 'voice/v1.oga': ogg } });
  const { a, ctx, events } = harness(fake, {}, { stt: async () => 'unused' });
  try {
    await a.start(ctx);
    fake.pushUpdate(dm(42, undefined, { voice: { file_id: 'v1', duration: 3, mime_type: 'audio/ogg' } }));
    await waitFor(() => events.length === 1);
    assert.deepEqual(Buffer.from(events[0].audio.ogg), ogg);
    assert.equal(events[0].text, undefined);
    fake.pushUpdate(dm(42, undefined, { voice: { file_id: 'v2', duration: 300 } }));
    await waitFor(() => fake.sent().length === 1);
    assert.match(fake.sent()[0].text, /too long/);
  } finally {
    await a.stop();
    await fake.close();
  }
  const fake2 = await startFakeTelegram();
  const h = harness(fake2);
  try {
    await h.a.start(h.ctx);
    fake2.pushUpdate(dm(42, undefined, { voice: { file_id: 'v1', duration: 3 } }));
    await waitFor(() => fake2.sent().length === 1);
    assert.match(fake2.sent()[0].text, /not supported/);
    assert.equal(h.events.length, 0);
    assert.equal(fake2.calls.some((c) => c.method === 'getFile'), false);
  } finally {
    await h.a.stop();
    await fake2.close();
  }
});

test('telegram: 429 retry_after is honoured, 409 reported in health, recovery afterwards', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx, events } = harness(fake);
  try {
    await a.start(ctx);
    fake.fail('getUpdates', 409, { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' });
    await waitFor(() => /another instance/.test(a.health().detail ?? ''));
    assert.equal(a.health().ok, false);
    fake.fail('getUpdates', 429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0.05 } });
    fake.pushUpdate(dm(42, 'after the storm'));
    await waitFor(() => events.length === 1, 5000);
    await waitFor(() => a.health().ok === true, 5000);
  } finally {
    await a.stop();
    await fake.close();
  }
});

test('telegram: stop() aborts a pending long poll; start/stop twice is safe', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx } = harness(fake);
  try {
    await a.start(ctx);
    await a.start(ctx);
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    await a.stop();
    assert.ok(Date.now() - t0 < 900, `stop took ${Date.now() - t0} ms`);
    await a.stop();
    assert.equal(a.health().ok, false);
  } finally {
    await fake.close();
  }
});

test('telegram: send goes to the replyTo chat; audio falls back to text; token never in errors/logs', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx, logs } = harness(fake, { allowedUsers: ['42', '5'], groups: ['-1001'] }); // Görev 20 A14(2): only allowed chats
  try {
    assert.equal((await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'text', text: 'x' })).ok, false); // not running
    await a.start(ctx);
    assert.deepEqual(await a.send({ channel: 'telegram', chatId: '-1001' }, { kind: 'text', text: 'hello group' }), { ok: true, durum: 'yazildi' });
    assert.deepEqual(await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'audio', wav: new Uint8Array(4), text: 'spoken' }), { ok: true, durum: 'yaziya_dustu' });
    assert.deepEqual(fake.sent().map((p) => [String(p.chat_id), p.text]), [['-1001', 'hello group'], ['42', 'spoken']]);
    fake.fail('sendMessage', 400, { ok: false, description: `Bad Request: bot${FAKE_TOKEN} chat not found` });
    const r = await a.send({ channel: 'telegram', chatId: '5' }, { kind: 'text', text: 'x' });
    assert.equal(r.ok, false);
    assert.ok(!r.hata.includes(FAKE_TOKEN));
    assert.ok(!JSON.stringify(a.health()).includes(FAKE_TOKEN));
  } finally {
    await a.stop();
    await fake.close();
  }
  assert.ok(!logs.join('\n').includes(FAKE_TOKEN));
  // Wrong token → error without the token; missing env → names the variable only.
  const fake2 = await startFakeTelegram({ token: '111:AAOtherTokenForFakeServer_xyz' });
  const h = harness(fake2);
  try {
    await assert.rejects(h.a.start(h.ctx), (e) => !e.message.includes(FAKE_TOKEN) && /getMe: HTTP 401/.test(e.message));
  } finally {
    await fake2.close();
  }
  const noEnv = createTelegramAdapter({ apiBase: 'http://127.0.0.1:9' }, { env: {} });
  await assert.rejects(noEnv.start({ emit() {}, log() {}, warn() {} }), /set the MCMATE_TELEGRAM_TOKEN environment variable/);
  const bad = createTelegramAdapter({ apiBase: 'http://127.0.0.1:9', tokenEnv: 'X_TOKEN' }, { env: { X_TOKEN: 'not-a-token' } });
  await assert.rejects(bad.start({ emit() {}, log() {}, warn() {} }), (e) => /invalid format/.test(e.message) && !e.message.includes('not-a-token'));
});

test('telegram: apiBase must be https (plain http only for loopback)', () => {
  assert.equal(telegramApiBase(), 'https://api.telegram.org');
  assert.equal(telegramApiBase('http://127.0.0.1:1234/'), 'http://127.0.0.1:1234');
  assert.throws(() => telegramApiBase('http://example.com'), /https/);
  assert.throws(() => telegramApiBase('file:///etc/passwd'), /https/);
  assert.throws(() => telegramApiBase('nope'), /URL/);
});
