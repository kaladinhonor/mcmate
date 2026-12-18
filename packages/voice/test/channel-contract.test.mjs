// Shared channel contract: every registered adapter (discord shell, telegram, web) passes the same checks.
//  - start/stop twice are safe; health() is synchronous and never throws;
//  - send('default' | target, text) returns a SendResult; audio to a channel that cannot send it falls back to text;
//  - emitted events follow the contract (userRef prefix, replyTo ≤256 bytes, isDirect boolean);
//  - secrets never appear in logs or health output.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { listChannels, createChannel, getChannel } from '../src/channels/index.js';
import { channelEventError, CAPABILITY_KEYS } from '../src/channels/contract.js';
import { startFakeTelegram, FAKE_TOKEN, dm, waitFor } from './fake-telegram.mjs';

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': data.length, ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end(data);
  });
}

/** Per-channel fixture: { adapter, secret, trigger(): Promise<void> (makes the adapter emit one event), cleanup } */
const FIXTURES = {
  async discord() {
    const sent = [];
    const adapter = createChannel('discord', {}, { start: async () => {}, stop: async () => {}, sendText: async (t) => { sent.push(t); }, health: () => ({ voiceConnected: false }) });
    return { adapter, secret: null, trigger: null, cleanup: async () => {} };
  },
  async telegram() {
    const fake = await startFakeTelegram();
    const adapter = createChannel('telegram', { apiBase: fake.base, pollTimeoutSec: 1, allowedUsers: ['42'] }, { env: { MCMATE_TELEGRAM_TOKEN: FAKE_TOKEN } });
    return { adapter, secret: FAKE_TOKEN, trigger: async () => fake.pushUpdate(dm(42, 'contract hello')), cleanup: () => fake.close() };
  },
  async web() {
    let key = null;
    const adapter = createChannel('web', { port: 0, supervisorUrl: 'http://127.0.0.1:9' }, { announce: (url) => { key = /#k=(.+)$/.exec(url)[1]; } });
    return {
      adapter,
      get secret() { return key; },
      trigger: async () => { assert.equal(await post(adapter.port, '/api/chat', { text: 'contract hello' }, { authorization: `Bearer ${key}` }), 202); },
      cleanup: async () => {},
    };
  },
};

test('contract: every built-in channel is registered with honest capabilities', () => {
  const ids = listChannels().map((m) => m.id);
  for (const id of ['discord', 'telegram', 'web']) assert.ok(ids.includes(id), id);
  for (const m of listChannels()) {
    for (const k of CAPABILITY_KEYS) assert.equal(typeof m.capabilities[k], 'boolean', `${m.id}.${k}`);
    assert.equal(m.apiVersion, 1);
    assert.ok(Object.isFrozen(m));
    assert.ok(FIXTURES[m.id], `contract fixture missing for ${m.id}`);
  }
  assert.equal(getChannel('__proto__'), undefined);
  assert.equal(getChannel('constructor'), undefined);
});

for (const id of Object.keys(FIXTURES)) {
  test(`contract[${id}]: start/stop, send, audio fallback, event shape, health, no secrets in logs`, async () => {
    const f = await FIXTURES[id]();
    const { adapter } = f;
    const logs = [];
    const events = [];
    const ctx = { emit: async (e) => { events.push(e); return { yol: 'olay', ok: true }; }, log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
    try {
      assert.equal(adapter.id, id);
      const h0 = adapter.health();
      assert.equal(typeof h0.ok, 'boolean');
      await adapter.start(ctx);
      await adapter.start(ctx); // second start is a no-op
      const target = id === 'telegram' ? { channel: id, chatId: '42' } : 'default';
      const r = await adapter.send(target, { kind: 'text', text: 'contract text' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(typeof r.durum, 'string');
      const empty = await adapter.send(target, { kind: 'text', text: '  ' });
      assert.equal(empty.ok, false);
      assert.equal(typeof empty.hata, 'string');
      if (!adapter.capabilities.voiceNotes || id === 'telegram') {
        const a = await adapter.send(target, { kind: 'audio', wav: new Uint8Array(8), text: 'spoken words' });
        assert.equal(a.ok, true);
        assert.equal(a.durum, 'yaziya_dustu');
      }
      if (f.trigger) {
        await f.trigger();
        await waitFor(() => events.length >= 1);
        for (const e of events) assert.equal(channelEventError(e, id), null, JSON.stringify(e));
      }
      const h = adapter.health();
      assert.equal(typeof h.ok, 'boolean');
      await adapter.stop();
      await adapter.stop(); // second stop is a no-op
      const before = events.length;
      if (f.trigger && id === 'telegram') {
        await f.trigger();
        await new Promise((x) => setTimeout(x, 100));
        assert.equal(events.length, before, 'no emit after stop');
      }
      assert.equal((await adapter.send(target, { kind: 'text', text: 'after stop' })).ok, false);
      if (f.secret) {
        assert.ok(!logs.join('\n').includes(f.secret), 'secret in logs');
        assert.ok(!JSON.stringify(adapter.health()).includes(f.secret), 'secret in health');
      }
    } finally {
      await adapter.stop();
      await f.cleanup();
    }
  });
}
