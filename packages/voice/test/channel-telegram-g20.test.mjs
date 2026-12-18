// Görev 20: Telegram bağdaştırıcısı düzeltmeleri (sahte Bot API, ağ yok).
//  A14(2) send yalnız izinli kullanıcı/grup sohbetlerine; A41(3) 401/404'te yoklama durur, retry_after sınırlı,
//  metin güncellemesi sesli not işinin arkasında beklemez; A36(2) ownerCapture tek kullanımlık kod ister.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramAdapter, MAX_RETRY_AFTER_SEC } from '../src/channels/telegram.js';
import { startFakeTelegram, FAKE_TOKEN, dm, waitFor } from './fake-telegram.mjs';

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
  const announced = [];
  const a = createTelegramAdapter({ apiBase: fake.base, pollTimeoutSec: 1, allowedUsers: ['42'], ...config }, {
    env: { MCMATE_TELEGRAM_TOKEN: FAKE_TOKEN, ...env },
    onOwnerCaptured: (w) => captured.push(w),
    announceCaptureCode: (code) => announced.push(code),
  });
  return { a, ctx, events, logs, captured, announced };
}

test('A14(2) telegram.send: izinli kullanıcı ve listelenmiş grup dışındaki sohbete gönderilmez', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx } = harness(fake, { groups: ['-1001'] });
  try {
    await a.start(ctx);
    assert.equal((await a.send({ channel: 'telegram', chatId: '42' }, { kind: 'text', text: 'dm' })).ok, true);
    assert.equal((await a.send({ channel: 'telegram', chatId: '-1001' }, { kind: 'text', text: 'grup' })).ok, true);
    const r = await a.send({ channel: 'telegram', chatId: '-999' }, { kind: 'text', text: 'keyfi sohbet' });
    assert.equal(r.ok, false);
    assert.match(r.hata, /not allowed/);
    assert.equal((await a.send({ channel: 'telegram', chatId: '7' }, { kind: 'text', text: 'yabancı' })).ok, false);
    assert.deepEqual(fake.sent().map((p) => String(p.chat_id)), ['42', '-1001']);
  } finally { await a.stop(); await fake.close(); }
});

test('A41(3) telegram: getUpdates 401 kalıcı hata → yoklama durur, health lastError gösterir', async () => {
  const fake = await startFakeTelegram();
  const { a, ctx } = harness(fake);
  try {
    await a.start(ctx);
    fake.fail('getUpdates', 401, { ok: false, error_code: 401, description: 'Unauthorized' }, 50);
    await waitFor(() => a.health().running === false, 4000);
    const n = fake.calls.filter((c) => c.method === 'getUpdates').length;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(fake.calls.filter((c) => c.method === 'getUpdates').length, n, 'yeniden denenmez');
    assert.match(a.health().detail, /401/);
    assert.equal(a.health().ok, false);
  } finally { await a.stop(); await fake.close(); }
});

test('A41(3) telegram: retry_after en çok MAX_RETRY_AFTER_SEC', () => {
  assert.ok(MAX_RETRY_AFTER_SEC <= 300);
});

test('A41(3) telegram: sesli not STT sürerken arkasından gelen metin ("dur") beklemeden iletilir', async () => {
  const fake = await startFakeTelegram({ files: { 'voice/v1.oga': Buffer.from('OggS-fake') } });
  let sttBitir;
  const h = harness(fake, {}, { stt: async () => 'unused' });
  h.ctx.emit = async (e) => {
    h.events.push(e);
    if (e.audio) await new Promise((r) => { sttBitir = r; }); // sesli not işi uzun sürüyor
    return { yol: 'olay', ok: true };
  };
  try {
    await h.a.start(h.ctx);
    fake.pushUpdate(dm(42, undefined, { voice: { file_id: 'v1', duration: 3, mime_type: 'audio/ogg' } }));
    await waitFor(() => h.events.length >= 1);
    fake.pushUpdate(dm(42, 'dur'));
    await waitFor(() => h.events.some((e) => e.text === 'dur'), 3000);
    sttBitir?.();
  } finally { sttBitir?.(); await h.a.stop(); await fake.close(); }
});

test('A36(2) telegram ownerCapture: kodsuz /start sahip yakalamaz; doğru kodla bir kez yakalanır', async () => {
  const fake = await startFakeTelegram();
  const h = harness(fake, { allowedUsers: [], ownerCapture: true });
  try {
    await h.a.start(h.ctx);
    assert.equal(h.announced.length, 1);
    const code = h.announced[0];
    assert.match(code, /^[A-Za-z0-9]{8,}$/);
    assert.ok(!h.logs.join('\n').includes(code), 'kod loga yazılmaz');
    fake.pushUpdate(dm(66, '/start'));
    fake.pushUpdate(dm(67, '/start yanlis-kod'));
    await waitFor(() => h.a.health().dropped >= 2);
    assert.equal(h.captured.length, 0, 'kodsuz/yanlış kodlu /start yakalamaz');
    fake.pushUpdate(dm(77, `/start ${code}`));
    await waitFor(() => h.captured.length === 1);
    assert.equal(h.captured[0].id, '77');
    fake.pushUpdate(dm(88, `/start ${code}`));
    await waitFor(() => h.a.health().dropped >= 3);
    assert.equal(h.captured.length, 1, 'tek kullanımlık');
  } finally { await h.a.stop(); await fake.close(); }
});

test('A36(2) telegram ownerCapture: MCMATE_TELEGRAM_CAPTURE_CODE kullanıcı kodu; MCMATE_TELEGRAM_CAPTURE_NO_CODE=1 eski davranış', async () => {
  const fake = await startFakeTelegram();
  const h = harness(fake, { allowedUsers: [], ownerCapture: true }, { env: { MCMATE_TELEGRAM_CAPTURE_CODE: 'benimkodum123' } });
  try {
    await h.a.start(h.ctx);
    assert.equal(h.announced.length, 0, 'kullanıcı kodu duyurulmaz');
    fake.pushUpdate(dm(77, '/start benimkodum123'));
    await waitFor(() => h.captured.length === 1);
  } finally { await h.a.stop(); await fake.close(); }
  const fake2 = await startFakeTelegram();
  const h2 = harness(fake2, { allowedUsers: [], ownerCapture: true }, { env: { MCMATE_TELEGRAM_CAPTURE_NO_CODE: '1' } });
  try {
    await h2.a.start(h2.ctx);
    fake2.pushUpdate(dm(77, '/start'));
    await waitFor(() => h2.captured.length === 1);
  } finally { await h2.a.stop(); await fake2.close(); }
});
