// Fake Telegram Bot API for tests (node:http on 127.0.0.1:0). No real network.
import http from 'node:http';

export const FAKE_TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghij';

export async function startFakeTelegram({ token = FAKE_TOKEN, me = { id: 999, is_bot: true, username: 'mcmate_test_bot' }, files = {} } = {}) {
  const calls = [];
  const updates = [];
  const waiters = new Set();
  const failures = []; // { method, status, body, times }
  let nextId = 1;

  const wake = () => { for (const w of [...waiters]) w(); };

  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      const b = Buffer.from(JSON.stringify(body));
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length });
      res.end(b);
    };
    const fm = /^\/file\/bot([^/]+)\/(.+)$/.exec(req.url);
    if (fm) {
      calls.push({ method: 'file', path: fm[2] });
      if (fm[1] !== token) return send(401, { ok: false });
      const f = files[fm[2]];
      if (!f) return send(404, { ok: false });
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.length });
      return res.end(f);
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (!m) return send(404, { ok: false, description: 'Not Found' });
      if (m[1] !== token) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      const method = m[2];
      let params = {};
      try { params = raw ? JSON.parse(raw) : {}; } catch { return send(400, { ok: false }); }
      calls.push({ method, params });
      const f = failures.find((x) => x.method === method && x.times > 0);
      if (f) { f.times--; return send(f.status, f.body); }
      switch (method) {
        case 'getMe': return send(200, { ok: true, result: me });
        case 'deleteWebhook': return send(200, { ok: true, result: true });
        case 'sendMessage': return send(200, { ok: true, result: { message_id: nextId++, chat: { id: params.chat_id }, text: params.text } });
        case 'getFile': return send(200, { ok: true, result: { file_id: params.file_id, file_path: `voice/${params.file_id}.oga` } });
        case 'getUpdates': {
          const offset = Number(params.offset ?? 0);
          const pick = () => (offset < 0 ? updates.slice(offset) : updates.filter((u) => u.update_id >= offset));
          const now = pick();
          if (now.length || !params.timeout) return send(200, { ok: true, result: now });
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            waiters.delete(finish);
            clearTimeout(t);
            if (!res.writableEnded && !res.destroyed) send(200, { ok: true, result: pick() });
          };
          const t = setTimeout(finish, Math.min(Number(params.timeout) * 1000, 1000));
          waiters.add(finish);
          res.on('close', () => { if (!res.writableEnded) { done = true; waiters.delete(finish); clearTimeout(t); } });
          return;
        }
        default: return send(400, { ok: false, description: 'unknown method' });
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let updateId = 1000;
  return {
    base,
    token,
    calls,
    pushUpdate(message) { updates.push({ update_id: ++updateId, message }); wake(); return updateId; },
    /** The next `times` calls of `method` answer with status/body. */
    fail(method, status, body, times = 1) { failures.push({ method, status, body, times }); },
    sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params),
    async close() { for (const w of [...waiters]) w(); server.closeAllConnections?.(); await new Promise((r) => server.close(() => r())); },
  };
}

/** Telegram message objects. */
export const dm = (fromId, text, extra = {}) => ({ message_id: Math.floor(Math.random() * 1e6), from: { id: fromId, is_bot: false, first_name: 'User' + fromId }, chat: { id: fromId, type: 'private' }, date: 0, text, ...extra });
export const groupMsg = (chatId, fromId, text, extra = {}) => ({ message_id: Math.floor(Math.random() * 1e6), from: { id: fromId, is_bot: false, first_name: 'User' + fromId }, chat: { id: chatId, type: 'supergroup' }, date: 0, text, ...extra });

/** Waits until cond() is truthy (polling, max ms). */
export async function waitFor(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}
