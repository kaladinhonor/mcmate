// Task 26: Telegram sendMessage 429 — the bounded `retry_after` is honoured once instead of losing the reply.
// Local fake Telegram server only (127.0.0.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramAdapter, MAX_SEND_RETRY_AFTER_SEC } from '../src/channels/telegram.js';
import { startFakeTelegram, FAKE_TOKEN } from './fake-telegram.mjs';

const hiz = (retry_after) => ({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after } });

function harness(fake, env = {}) {
  const logs = [];
  const ctx = { emit: async () => ({ yol: 'olay', ok: true }), log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const a = createTelegramAdapter({ apiBase: fake.base, pollTimeoutSec: 1, allowedUsers: ['42'] }, { env: { MCMATE_TELEGRAM_TOKEN: FAKE_TOKEN, ...env } });
  return { a, ctx, logs };
}

test('telegram.send: 429 with a short retry_after is retried once and delivered; a long one is reported, not slept', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx, logs } = harness(fake);
  try {
    await a.start(ctx);
    fake.fail('sendMessage', 429, hiz(1));
    const t0 = Date.now();
    const r = await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'text', text: 'answer' });
    assert.equal(r.ok, true, 'before Task 26 this reply was lost');
    assert.ok(Date.now() - t0 >= 900, 'waited the advertised second');
    assert.equal(fake.sent().length, 2, 'one refused attempt + one retry');
    assert.ok(logs.some((l) => /rate limited/.test(l)));
    // long delay: no sleep, the caller gets the delay
    fake.fail('sendMessage', 429, hiz(MAX_SEND_RETRY_AFTER_SEC + 60));
    const t1 = Date.now();
    const uzun = await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'text', text: 'later' });
    assert.equal(uzun.ok, false);
    assert.match(uzun.hata, /retry after 65 s/);
    assert.ok(Date.now() - t1 < 800);
    // retry also refused: one retry only
    fake.fail('sendMessage', 429, hiz(1), 2);
    const n = fake.sent().length;
    const iki = await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'text', text: 'twice' });
    assert.equal(iki.ok, false);
    assert.equal(fake.sent().length, n + 2);
    assert.ok(!JSON.stringify([r, uzun, iki, logs]).includes(FAKE_TOKEN), 'the token is never in a result or log line');
  } finally { await a.stop(); await fake.close(); }
});

test('telegram.send: MCMATE_TELEGRAM_SEND_RETRY=0 keeps the old behaviour (no retry)', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx } = harness(fake, { MCMATE_TELEGRAM_SEND_RETRY: '0' });
  try {
    await a.start(ctx);
    fake.fail('sendMessage', 429, hiz(1));
    const r = await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'text', text: 'answer' });
    assert.equal(r.ok, false);
    assert.equal(fake.sent().length, 1);
  } finally { await a.stop(); await fake.close(); }
});
