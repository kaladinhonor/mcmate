// Local web panel: loopback-only binding, Host/Origin checks, per-start key (timing-safe), CSP, and the
// status / chat / stop flows against a fake supervisor. Answers come back through the bridge /say routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createWebAdapter, assertLoopbackHost, keyMatches, defaultAnnounce, SECURITY_HEADERS } from '../src/channels/web.js';
import { ChannelGateway } from '../src/channels/gateway.js';
import { olayGonder } from '../src/event.js';
import { apiSunucusu } from '../src/http-api.js';

/** Raw request (lets tests set Host / Origin freely). */
function req(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, text: b, json }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function fakeSupervisor() {
  const events = [];
  const s = http.createServer((q, res) => {
    let b = '';
    q.on('data', (c) => (b += c));
    q.on('end', () => {
      if (q.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, state: 'idle', model: 'fake-model' })); }
      if (q.url === '/event') {
        const g = JSON.parse(b);
        events.push(g);
        res.writeHead(202, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, id: 'e1', ...(g.text === 'stop' || g.text === 'dur' ? { modelsizDur: true } : {}) }));
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, events, close: () => new Promise((r) => { s.closeAllConnections?.(); s.close(r); }) };
}

// Görev 20 C12: the panel is a person only through identities.web = "panel".
async function setup({ people = [{ minecraftName: 'OwnerMc', role: 'owner', identities: { web: 'panel' } }] } = {}) {
  const sup = await fakeSupervisor();
  const logs = [];
  let announced = null;
  const gw = new ChannelGateway({
    settings: () => ({ people }),
    flow: () => ({ kelimeler: ['bot'], olayGonder: (g) => olayGonder(sup.url, g, { anahtar: null }) }),
    log: (...a) => logs.push(a.join(' ')),
    warn: (...a) => logs.push(a.join(' ')),
  });
  const web = createWebAdapter({ port: 0, supervisorUrl: sup.url }, { announce: (url) => { announced = url; }, status: () => ({ channels: gw.health() }) });
  gw.add(web);
  await gw.startAll();
  const key = /#k=(.+)$/.exec(announced)[1];
  return { sup, gw, web, port: web.port, key, logs, announced, auth: { authorization: `Bearer ${key}` }, async close() { await gw.stopAll(); await sup.close(); } };
}

test('web: only loopback hosts are accepted', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1']) assert.equal(assertLoopbackHost(h), h);
  for (const h of ['0.0.0.0', '::', '192.168.1.10', 'example.com', '']) {
    assert.throws(() => assertLoopbackHost(h), /loopback/);
    assert.throws(() => createWebAdapter({ host: h }), /loopback/);
  }
});

test('web: key compare is format-checked and timing-safe (digest compare)', () => {
  const key = 'mcmate_panel_' + 'A'.repeat(43);
  const d = createHash('sha256').update(key).digest();
  assert.equal(keyMatches(key, d), true);
  assert.equal(keyMatches('mcmate_panel_' + 'B'.repeat(43), d), false); // same length, wrong
  assert.equal(keyMatches(key + 'x', d), false); // different length
  assert.equal(keyMatches('short', d), false);
  assert.equal(keyMatches(undefined, d), false);
  assert.equal(keyMatches({ toString: () => key }, d), false);
});

test('web: static page with strict CSP; announce prints the key URL once; key not in logs', async () => {
  const s = await setup();
  try {
    assert.match(s.announced, /^http:\/\/127\.0\.0\.1:\d+\/#k=mcmate_panel_[A-Za-z0-9_-]{43}$/);
    const r = await req(s.port);
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /text\/html/);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k], v, k);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    assert.doesNotMatch(r.headers['content-security-policy'], /unsafe-inline/);
    assert.doesNotMatch(r.text, /<script>[^<]/); // no inline script
    assert.ok(!r.text.includes(s.key));
    assert.equal((await req(s.port, { path: '/panel.js' })).status, 200);
    assert.ok(!s.logs.join('\n').includes(s.key));
  } finally {
    await s.close();
  }
});

test('web: no key → 401, wrong key → 401, wrong Host / Origin / cross-site → 403', async () => {
  const s = await setup();
  try {
    assert.equal((await req(s.port, { path: '/api/status' })).status, 401);
    assert.equal((await req(s.port, { path: '/api/status', headers: { authorization: 'Bearer mcmate_panel_' + 'x'.repeat(43) } })).status, 401);
    assert.equal((await req(s.port, { path: '/api/status', headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await req(s.port, { path: '/api/status', headers: { cookie: 'mcmate_panel=mcmate_panel_' + 'y'.repeat(43) } })).status, 401);
    assert.equal((await req(s.port, { method: 'POST', path: '/api/chat', body: { text: 'hi' } })).status, 401);
    assert.equal((await req(s.port, { path: '/api/status', headers: { ...s.auth, host: `evil.example:${s.port}` } })).status, 403);
    assert.equal((await req(s.port, { path: '/api/status', headers: { ...s.auth, host: `127.0.0.1:1` } })).status, 403);
    assert.equal((await req(s.port, { path: '/', headers: { host: 'attacker.test' } })).status, 403);
    assert.equal((await req(s.port, { path: '/api/status', headers: { ...s.auth, origin: 'http://evil.example' } })).status, 403);
    assert.equal((await req(s.port, { path: '/api/status', headers: { ...s.auth, origin: 'null' } })).status, 403);
    assert.equal((await req(s.port, { path: '/api/status', headers: { ...s.auth, 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await req(s.port, { method: 'POST', path: '/api/session', body: { key: 'mcmate_panel_' + 'z'.repeat(43) } })).status, 401);
    assert.equal(s.sup.events.length, 0);
  } finally {
    await s.close();
  }
});

test('web: session cookie (HttpOnly, SameSite=Strict); cookie POST needs a matching Origin; status proxies the supervisor', async () => {
  const s = await setup();
  try {
    const r = await req(s.port, { method: 'POST', path: '/api/session', body: { key: s.key }, headers: { origin: `http://127.0.0.1:${s.port}` } });
    assert.equal(r.status, 204);
    const c = r.headers['set-cookie'][0];
    assert.match(c, /HttpOnly/);
    assert.match(c, /SameSite=Strict/);
    assert.match(c, /Path=\//);
    const cookie = c.split(';')[0];
    const st = await req(s.port, { path: '/api/status', headers: { cookie } });
    assert.equal(st.status, 200);
    assert.equal(st.json.supervisor.model, 'fake-model');
    assert.equal(st.json.bridge.channels.web.ok, true);
    assert.equal((await req(s.port, { method: 'POST', path: '/api/chat', body: { text: 'x' }, headers: { cookie } })).status, 403); // no Origin
    const ok = await req(s.port, { method: 'POST', path: '/api/chat', body: { text: 'hello' }, headers: { cookie, origin: `http://localhost:${s.port}`, host: `localhost:${s.port}` } });
    assert.equal(ok.status, 202);
    // Supervisor unreachable → status still answers
    await s.sup.close();
    const down = await req(s.port, { path: '/api/status', headers: s.auth });
    assert.equal(down.json.supervisor.ok, false);
  } finally {
    await s.gw.stopAll();
  }
});

test('web: chat reaches the supervisor as source "chat"; the answer comes back through /say to the panel (SSE)', async () => {
  const s = await setup();
  const kuyruk = { ekle() { throw new Error('discord queue must not be used'); }, uzunluk: 0, sayac: {} };
  const bridge = apiSunucusu({ kuyruk, saglik: () => ({}), channels: s.gw, anahtarZorunlu: () => false });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const bport = bridge.address().port;
  try {
    // SSE first, so the live message is seen
    const sse = await new Promise((resolve) => {
      const chunks = [];
      const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { host: `127.0.0.1:${s.port}`, ...s.auth } }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (d) => chunks.push(d));
        resolve({ res, req: r, chunks, text: () => chunks.join('') });
      });
    });
    assert.equal(sse.res.headers['content-type'], 'text/event-stream; charset=utf-8');
    const r = await req(s.port, { method: 'POST', path: '/api/chat', body: { text: 'bot where are you' }, headers: s.auth });
    assert.equal(r.status, 202);
    assert.equal(r.json.path, 'olay');
    const ev = s.sup.events[0];
    assert.equal(ev.source, 'chat');
    assert.equal(ev.channel, 'web');
    assert.equal(ev.userRef, 'web:panel');
    assert.equal(ev.replyTo, 'web:panel');
    assert.equal(ev.user, 'OwnerMc');
    assert.equal(ev.kaynak, 'yazi');
    assert.equal(ev.discordId, undefined);
    assert.match(ev.istekId, /^ch-[a-f0-9]{10}$/); // Codex 11 E08: a chat request id names its kind
    // supervisor answers with the same istekId (as it does today) → routed to the web panel, not Discord
    const say = await req(bport, { method: 'POST', path: '/say?bekle=1', body: { text: 'At the base.', channel: 'voice', istekId: ev.istekId } });
    assert.equal(say.status, 200);
    assert.equal(say.json.ok, true);
    assert.equal(say.json.durum, 'yazildi');
    const deadline = Date.now() + 2000;
    while (!sse.text().includes('At the base.') && Date.now() < deadline) await new Promise((x) => setTimeout(x, 10));
    assert.match(sse.text(), /"text":"At the base\."/);
    // explicit replyTo works too; unknown istekId falls back to the Discord queue
    const say2 = await req(bport, { method: 'POST', path: '/say', body: { text: 'Second.', replyTo: 'web:panel' } });
    assert.equal(say2.status, 200);
    const msgs = await req(s.port, { path: '/api/messages', headers: s.auth });
    assert.deepEqual(msgs.json.messages.map((m) => m.text), ['At the base.', 'Second.']);
    const fallback = await req(bport, { method: 'POST', path: '/say', body: { text: 'to discord', istekId: 'deadbeef00' } });
    assert.equal(fallback.status, 400); // our fake Discord queue throws → proves the old path was taken
    // stop() closes open SSE streams
    const closed = new Promise((x) => sse.res.on('close', x));
    await s.gw.stopAll();
    await closed;
  } finally {
    await new Promise((r) => { bridge.closeAllConnections?.(); bridge.close(r); });
    await s.gw.stopAll();
    await s.sup.close();
  }
});

test('web: stop uses the modelless stop path (verified owner); guests do not get the fast path', async () => {
  const s = await setup();
  try {
    const r = await req(s.port, { method: 'POST', path: '/api/stop', body: {}, headers: s.auth });
    assert.equal(r.status, 202);
    assert.deepEqual(r.json, { ok: true, forwarded: true, path: 'dur' });
    assert.equal(s.sup.events.at(-1).text, 'dur'); // Görev 20 A31(3): canonical stop text
    assert.equal(s.sup.events.at(-1).source, 'chat');
  } finally {
    await s.close();
  }
  const g = await setup({ people: [{ minecraftName: 'Gus', role: 'guest', identities: { web: 'panel' } }] });
  try {
    const r = await req(g.port, { method: 'POST', path: '/api/stop', body: {}, headers: g.auth });
    assert.equal(r.json.path, 'olay'); // forwarded as a normal message; the supervisor decides
    assert.equal(g.sup.events.at(-1).user, 'misafir');
  } finally {
    await g.close();
  }
});

test('web: oversized body → 413, non-JSON → 415, empty text → 400', async () => {
  const s = await setup();
  try {
    assert.equal((await req(s.port, { method: 'POST', path: '/api/chat', body: { text: 'x'.repeat(20 * 1024) }, headers: s.auth })).status, 413);
    assert.equal((await req(s.port, { method: 'POST', path: '/api/chat', body: 'text=hi', headers: { ...s.auth, 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await req(s.port, { method: 'POST', path: '/api/chat', body: { text: '   ' }, headers: s.auth })).status, 400);
    assert.equal(s.sup.events.length, 0);
  } finally {
    await s.close();
  }
});

test('web: default announce prints the key only to a terminal', () => {
  const out = [];
  const url = 'http://127.0.0.1:47815/#k=mcmate_panel_' + 'Q'.repeat(43);
  defaultAnnounce(url, { stdout: { isTTY: true, write: (s) => out.push(s) }, env: {} });
  assert.ok(out[0].includes('#k=mcmate_panel_'));
  out.length = 0;
  defaultAnnounce(url, { stdout: { isTTY: false, write: (s) => out.push(s) }, env: {} });
  assert.ok(!out.join('').includes('mcmate_panel_'));
  assert.match(out.join(''), /http:\/\/127\.0\.0\.1:47815\//);
});
