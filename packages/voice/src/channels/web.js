// Local web panel adapter (Task 14 item 2): node:http, loopback only, no dependencies.
// Security:
//   - binds only to 127.0.0.1 / localhost / ::1 (any other host is refused at start); remote address re-checked;
//   - Host must be <loopback>:<port> (DNS rebinding) and Origin, when present, must be this panel (CSRF);
//     cookie-authenticated POSTs must carry a matching Origin;
//   - a random key per start: the URL fragment (#k=...) never reaches the server or logs; the page posts it once to
//     /api/session and gets an HttpOnly SameSite=Strict cookie. Scripts may also send "Authorization: Bearer <key>".
//     Görev 20 A36(1): the cookie holds a random server-side session id (never the key) and its name carries the port
//     (cookies do not separate ports: another local service on 127.0.0.1 must not receive a usable panel key);
//     at most MAX_SSE_CLIENTS event streams, a stream that stops reading (write buffer full) is closed.
//     Keys are compared as SHA-256 digests with crypto.timingSafeEqual;
//   - strict CSP (no inline script/style), nosniff, no-referrer, frame-ancestors none, no-store.
// Features: status (bridge + supervisor GET /health), chat (→ gateway → supervisor /event as source "chat"; answers
// come back through /say routing), stop (same modelless "stop" path as Discord).
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText } from './contract.js';

export const WEB_MANIFEST = Object.freeze({
  id: 'web',
  apiVersion: 1,
  name: { en: 'Local web panel', tr: 'Yerel web paneli' },
  capabilities: { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false },
  secrets: ['panelKey'],
});

export const DEFAULT_WEB_PORT = 47815;
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
export const COOKIE_NAME = 'mcmate_panel';
/** Görev 20 A36(1): per-port cookie name. */
export const cookieNameFor = (port) => `${COOKIE_NAME}_${port}`;
export const KEY_FORMAT = /^mcmate_panel_[A-Za-z0-9_-]{43}$/;
const SESSION_FORMAT = /^[A-Za-z0-9_-]{43}$/;
export const MAX_SSE_CLIENTS = 16;
const MAX_SESSIONS = 32;
const MAX_BODY = 16 * 1024;
const BACKLOG = 50;
const ASSET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web-panel');
const ASSETS = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/panel.js': ['panel.js', 'text/javascript; charset=utf-8'],
  '/panel.css': ['panel.css', 'text/css; charset=utf-8'],
};
export const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
});

/** Throws unless the host is a loopback name (the panel is never exposed on the network). */
export function assertLoopbackHost(host) {
  if (!LOOPBACK_HOSTS.includes(String(host))) throw new Error(`web panel host must be loopback (${LOOPBACK_HOSTS.join(', ')}), got "${host}"`);
  return host;
}

const digest = (s) => createHash('sha256').update(String(s)).digest();
/** Constant-time key check (format first, then SHA-256 digests compared with timingSafeEqual). */
export function keyMatches(given, expectedDigest) {
  if (typeof given !== 'string' || !KEY_FORMAT.test(given)) {
    timingSafeEqual(expectedDigest, expectedDigest); // keep timing flat for malformed input too
    return false;
  }
  return timingSafeEqual(digest(given), expectedDigest);
}

const isLoopbackAddr = (a) => a === '::1' || /^(::ffff:)?127\./.test(String(a ?? ''));
const hostPart = (h) => (h === '::1' ? '[::1]' : h);

function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * @param {object} config
 * @param {string} [config.host]   loopback only (default 127.0.0.1)
 * @param {number} [config.port]   default 47815; 0 = any free port (tests)
 * @param {string} [config.supervisorUrl]  default http://127.0.0.1:47811
 * @param {object} [deps]
 * @param {(url:string, info:{port:number}) => void} [deps.announce]  prints the URL with key (console only)
 * @param {() => object} [deps.status]  bridge status for /api/status
 * @param {typeof fetch} [deps.fetch]
 */
export function createWebAdapter(config = {}, deps = {}) {
  const host = assertLoopbackHost(config.host ?? '127.0.0.1');
  const wantPort = config.port ?? DEFAULT_WEB_PORT;
  const supervisorUrl = String(config.supervisorUrl ?? 'http://127.0.0.1:47811').replace(/\/+$/, '');
  const fetchFn = deps.fetch ?? fetch;
  let server = null;
  let ctx = null;
  let keyDigest = null;
  let port = 0;
  let running = false;
  const clients = new Set();
  /** session id digests (base64) → created ms; insertion ordered, oldest dropped first */
  const sessions = new Map();
  const backlog = [];
  let seq = 0;
  let keepAlive = null;
  const assets = {};

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const allowedOrigins = () => new Set([...allowedHosts()].map((h) => `http://${h}`));

  function send(res, code, body, extra = {}) {
    const isBuf = Buffer.isBuffer(body);
    const b = isBuf ? body : Buffer.from(body === undefined ? '' : JSON.stringify(body));
    res.writeHead(code, { ...SECURITY_HEADERS, ...(isBuf ? {} : body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }), 'content-length': b.length, ...extra });
    res.end(b);
  }

  function readJson(req, res) {
    return new Promise((resolve) => {
      if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) { req.resume(); send(res, 415, { ok: false, error: 'content-type must be application/json' }); return resolve(undefined); }
      const chunks = [];
      let n = 0;
      let over = false;
      req.on('data', (c) => {
        if (over) return;
        n += c.length;
        if (n > MAX_BODY) { over = true; res.on('finish', () => req.socket.destroy()); send(res, 413, { ok: false, error: 'body too large' }, { connection: 'close' }); return resolve(undefined); }
        chunks.push(c);
      });
      req.on('end', () => {
        if (over) return;
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { send(res, 400, { ok: false, error: 'invalid JSON' }); resolve(undefined); }
      });
      req.on('error', () => resolve(undefined));
    });
  }

  /** 'bearer' | 'cookie' | null (missing) | false (wrong) */
  function auth(req) {
    const h = String(req.headers.authorization ?? '');
    if (h) {
      const m = /^Bearer\s+(\S+)$/i.exec(h);
      return m && keyMatches(m[1], keyDigest) ? 'bearer' : false;
    }
    const c = cookieValue(req.headers.cookie, cookieNameFor(port));
    if (c === undefined) return null;
    return SESSION_FORMAT.test(c) && sessions.has(digest(c).toString('base64')) ? 'cookie' : false;
  }

  async function supervisorHealth() {
    try {
      const r = await fetchFn(`${supervisorUrl}/health`, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
      const j = await r.json();
      return r.ok && j && typeof j === 'object' ? j : { ok: false, error: `HTTP ${r.status}` };
    } catch {
      return { ok: false, error: 'unreachable' };
    }
  }

  /** A36(1): a stream that does not read (buffer full) is closed instead of growing memory. */
  function writeClient(c, line) {
    if (c.writableNeedDrain || c.destroyed) { clients.delete(c); try { c.destroy(); } catch { /* */ } return; }
    try { c.write(line); } catch { clients.delete(c); }
  }

  function push(msg) {
    const item = { id: ++seq, t: Date.now(), ...msg };
    backlog.push(item);
    while (backlog.length > BACKLOG) backlog.shift();
    const line = `id: ${item.id}\ndata: ${JSON.stringify(item)}\n\n`;
    for (const c of clients) writeClient(c, line);
    return item;
  }

  async function handler(req, res) {
    const [p] = String(req.url ?? '/').split('?');
    if (!isLoopbackAddr(req.socket.remoteAddress)) return send(res, 403, { ok: false, error: 'forbidden' });
    if (!allowedHosts().has(String(req.headers.host ?? '').toLowerCase())) return send(res, 403, { ok: false, error: 'host not allowed' });
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins().has(String(origin).toLowerCase())) return send(res, 403, { ok: false, error: 'origin not allowed' });
    if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { ok: false, error: 'cross-site request' });

    if (req.method === 'GET' && Object.hasOwn(ASSETS, p)) {
      const [file, type] = ASSETS[p];
      return send(res, 200, assets[file], { 'content-type': type });
    }
    if (p === '/api/session' && req.method === 'POST') {
      const b = await readJson(req, res);
      if (b === undefined) return;
      if (!keyMatches(b?.key, keyDigest)) return send(res, 401, { ok: false, error: 'invalid key' });
      const sid = randomBytes(32).toString('base64url');
      sessions.set(digest(sid).toString('base64'), Date.now());
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      return send(res, 204, undefined, { 'set-cookie': `${cookieNameFor(port)}=${sid}; HttpOnly; SameSite=Strict; Path=/` });
    }
    if (!p.startsWith('/api/')) return send(res, 404, { ok: false, error: 'not found' });
    const a = auth(req);
    if (a === null) { req.resume(); return send(res, 401, { ok: false, error: 'key required' }); }
    if (a === false) { req.resume(); return send(res, 401, { ok: false, error: 'invalid key' }); }
    if (req.method === 'POST' && a === 'cookie' && origin === undefined) { req.resume(); return send(res, 403, { ok: false, error: 'origin required' }); }

    if (req.method === 'GET' && p === '/api/status') {
      let bridge = {};
      try { bridge = deps.status?.() ?? {}; } catch { bridge = { ok: false }; }
      return send(res, 200, { ok: true, bridge, supervisor: await supervisorHealth() });
    }
    if (req.method === 'GET' && p === '/api/messages') return send(res, 200, { ok: true, messages: backlog });
    if (req.method === 'GET' && p === '/api/events') {
      if (clients.size >= MAX_SSE_CLIENTS) return send(res, 429, { ok: false, error: 'too many event streams' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
      res.write(': connected\n\n');
      for (const item of backlog) res.write(`id: ${item.id}\ndata: ${JSON.stringify(item)}\n\n`);
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && (p === '/api/chat' || p === '/api/stop')) {
      const b = await readJson(req, res);
      if (b === undefined) return;
      const text = p === '/api/stop' ? 'stop' : cleanText(b?.text);
      if (!text) return send(res, 400, { ok: false, error: 'text required' });
      let r;
      try {
        r = await ctx.emit({ channel: 'web', route: 'web', userRef: 'web:panel', text, isDirect: true, mentioned: true, replyTo: 'web:panel' });
      } catch (e) {
        return send(res, 502, { ok: false, error: 'bridge error' });
      }
      if (p === '/api/stop' && r?.dogrulanmadi) return send(res, 502, { ok: false, forwarded: true, error: 'stop sent but not verified', path: r?.yol ?? null });
      const delivered = r?.ok !== false && r?.yol !== 'dropped';
      // Görev 20 C12: ok only when the stop is confirmed (supervisor modelless stop: r.iptal); "forwarded" alone is not
      // "stopped" (the plugin hub only queues it, and a panel that is not mapped to a person is a guest).
      if (p === '/api/stop') return send(res, delivered ? 202 : 502, { ok: delivered && r?.iptal === true, forwarded: delivered, path: r?.yol ?? null });
      return send(res, delivered ? 202 : 502, { ok: delivered, path: r?.yol ?? null });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  }

  return {
    id: 'web',
    capabilities: { ...WEB_MANIFEST.capabilities },
    // Görev 37 B2: the panel is the owner's own page; with Discord off a message that answers no request comes here.
    ownerTarget: 'web:panel',
    async start(c) {
      if (running) return;
      ctx = c;
      for (const [file] of Object.values(ASSETS)) assets[file] ??= readFileSync(path.join(ASSET_DIR, file));
      const key = `mcmate_panel_${randomBytes(32).toString('base64url')}`;
      keyDigest = digest(key);
      server = http.createServer((req, res) => {
        handler(req, res).catch(() => { if (!res.headersSent) send(res, 500, { ok: false }); else res.destroy(); });
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(wantPort, host, () => { server.off('error', reject); resolve(); });
      });
      port = server.address().port;
      running = true;
      keepAlive = setInterval(() => { for (const cl of clients) writeClient(cl, ': ping\n\n'); }, 25_000);
      keepAlive.unref?.();
      const url = `http://${hostPart(host)}:${port}/#k=${key}`;
      const announce = deps.announce ?? defaultAnnounce;
      announce(url, { port });
      c.log?.(`listening on http://${hostPart(host)}:${port}/ (key printed to the console only)`);
    },
    async stop() {
      if (!running) return;
      running = false;
      clearInterval(keepAlive);
      for (const cl of clients) { try { cl.end(); } catch { /* */ } }
      clients.clear();
      await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
      server = null;
      keyDigest = null;
      sessions.clear();
    },
    async send(_target, msg) {
      const text = String(msg?.text ?? '').trim();
      if (!text) return { ok: false, hata: 'empty message' };
      if (!running) return { ok: false, hata: 'web panel is not running' };
      push({ from: 'bot', text: text.slice(0, 4000) });
      return { ok: true, durum: msg.kind === 'audio' ? 'yaziya_dustu' : clients.size ? 'yazildi' : 'kuyrukta' };
    },
    health() {
      return { ok: running, ...(running ? { url: `http://${hostPart(host)}:${port}/` } : {}), clients: clients.size };
    },
    /** Tests: the bound port. */
    get port() { return port; },
  };
}

/**
 * Prints the panel URL with its key to the console only. When stdout is not a terminal (e.g. redirected into a log
 * file by a launcher) the key is NOT printed; set MCMATE_WEB_PANEL_URL_FILE to a path to receive the URL instead.
 */
export function defaultAnnounce(url, { stdout = process.stdout, env = process.env } = {}) {
  const plain = url.replace(/#.*$/, '');
  if (stdout.isTTY) { stdout.write(`Web panel: ${url}\n`); return; }
  const file = env.MCMATE_WEB_PANEL_URL_FILE?.trim();
  if (file) {
    try {
      mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      writeFileSync(path.resolve(file), url + '\n', { encoding: 'utf8', mode: 0o600 });
      stdout.write(`Web panel: ${plain} (URL with key written to MCMATE_WEB_PANEL_URL_FILE)\n`);
      return;
    } catch { /* fall through */ }
  }
  stdout.write(`Web panel: ${plain} (key not shown: output is not a terminal; set MCMATE_WEB_PANEL_URL_FILE)\n`);
}
