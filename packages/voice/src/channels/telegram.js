// Telegram adapter (Task 14 item 2): Bot API over raw fetch with getUpdates long polling. No dependencies.
// - Text in/out; incoming voice notes are downloaded (≤ maxVoiceSec, ≤ maxVoiceBytes) and handed to ctx.stt when the
//   bridge wires a transcriber; otherwise the user gets a short "type instead" answer. Outgoing audio falls back
//   to text (Telegram sendVoice wants OGG/Opus; there is no OGG muxer here yet).
// - Only allowed users may DM the bot (channels.telegram.allowedUsers + people[].identities.telegram); everyone
//   else is dropped silently (counted, never answered). Group chats only when listed and the bot is addressed.
// - Owner capture: with ownerCapture: true and no allowed user yet, the first "/start <code>" sender is accepted once.
//   Görev 20 A36(2): the one-time code is MCMATE_TELEGRAM_CAPTURE_CODE, or a random code shown on the terminal only
//   (never logged); without it a stranger who DMs the bot first would be let in. Old behaviour (no code):
//   MCMATE_TELEGRAM_CAPTURE_NO_CODE=1.
// - Outgoing messages go only to allowed users' DMs and listed groups (A14(2): a /say replyTo cannot pick any chat).
// - A41(3): 401/404 from getUpdates (bad/revoked token) stops polling and shows the error in health(); retry_after
//   is capped; voice notes are handled in the background so a later text ("stop") does not wait for STT. Old serial
//   handling: MCMATE_TELEGRAM_SERIAL_UPDATES=1.
// - The token comes from the env var named in config (tokenEnv); it never appears in logs, errors or health().
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { maskSecrets, cleanText } from './contract.js';

export const TELEGRAM_MANIFEST = Object.freeze({
  id: 'telegram',
  apiVersion: 1,
  name: { en: 'Telegram', tr: 'Telegram' },
  capabilities: { text: true, voiceNotes: true, liveVoice: false, dm: true, groups: true },
  secrets: ['tokenEnv'],
});

export const DEFAULT_TELEGRAM_API = 'https://api.telegram.org';
const TOKEN_FORMAT = /^\d{3,}:[A-Za-z0-9_-]{10,}$/;
/** Longest retry_after honoured (Telegram sends it; a huge value would park the channel). */
export const MAX_RETRY_AFTER_SEC = 300;
/**
 * Task 26: longest `retry_after` a single sendMessage waits for before one retry. Telegram answers 429 with the number
 * of seconds to wait; before Task 26 that answer was dropped and the reply was lost. A longer wait is not slept (the
 * caller of /say is waiting): the error is returned with the delay in it. No retry at all: MCMATE_TELEGRAM_SEND_RETRY=0.
 */
export const MAX_SEND_RETRY_AFTER_SEC = 5;
/** getUpdates statuses that will not fix themselves (bad or revoked token, deleted bot). */
const FATAL_STATUS = new Set([401, 404]);
const CAPTURE_CODE = /^[A-Za-z0-9_-]{6,64}$/;
const sha = (s) => createHash('sha256').update(String(s)).digest();

/** Prints the owner-capture code on the terminal only (never into a log file). */
export function defaultAnnounceCaptureCode(code, { stdout = process.stdout } = {}) {
  if (stdout.isTTY) { stdout.write(`Telegram owner capture: send "/start ${code}" to the bot from your account.\n`); return true; }
  return false;
}

/** Only https:// (any host) or plain http to loopback (tests / local proxies). */
export function telegramApiBase(v = DEFAULT_TELEGRAM_API) {
  let u;
  try { u = new URL(String(v)); } catch { throw new Error('telegram apiBase is not a URL'); }
  const loop = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loop)) throw new Error('telegram apiBase must be https (http only for loopback)');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

class TelegramApiError extends Error {
  constructor(message, status, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/**
 * @param {object} config
 * @param {string} [config.tokenEnv]          env var NAME holding the bot token (default MCMATE_TELEGRAM_TOKEN)
 * @param {Iterable<string>} [config.allowedUsers]  Telegram user ids allowed to DM
 * @param {string[]} [config.groups]          group chat ids where the bot answers when addressed
 * @param {boolean} [config.ownerCapture]     accept the first /start sender while nobody is allowed
 * @param {string} [config.apiBase]           Bot API base URL (tests point this at a fake server)
 * @param {number} [config.pollTimeoutSec]    getUpdates long-poll timeout (default 50)
 * @param {number} [config.maxVoiceSec]       longer voice notes are refused (default 60)
 * @param {number} [config.maxVoiceBytes]     download cap (default 2 MB; Bot API allows 20 MB)
 * @param {object} [deps]
 * @param {object} [deps.env]                 environment (default process.env)
 * @param {(who:{id:string, username?:string}) => void} [deps.onOwnerCaptured]
 * @param {typeof fetch} [deps.fetch]
 */
export function createTelegramAdapter(config = {}, deps = {}) {
  const tokenEnv = config.tokenEnv || 'MCMATE_TELEGRAM_TOKEN';
  const apiBase = telegramApiBase(config.apiBase ?? DEFAULT_TELEGRAM_API);
  const allowed = new Set([...(config.allowedUsers ?? [])].map(String).filter((x) => /^\d{1,20}$/.test(x)));
  const groups = new Set((config.groups ?? []).map(String));
  const pollTimeoutSec = Math.max(0, Math.min(50, config.pollTimeoutSec ?? 50));
  const maxVoiceSec = config.maxVoiceSec ?? 60;
  const maxVoiceBytes = config.maxVoiceBytes ?? 2 * 1024 * 1024;
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetch ?? fetch;
  const serialUpdates = env.MCMATE_TELEGRAM_SERIAL_UPDATES === '1';
  let captureOpen = config.ownerCapture === true;
  /** sha256 of the one-time capture code; null = no code needed (legacy flag). */
  let captureDigest = null;

  let token = null;
  let ctx = null;
  let me = null;
  let running = false;
  let ac = null;
  let loopDone = null;
  let offset = 0;
  let lastError = null;
  let conflict = false;
  let voiceChain = Promise.resolve();
  const stats = { updates: 0, emitted: 0, dropped: 0, sent: 0 };
  const mask = (s) => maskSecrets(s, token ? [token] : []);
  const log = (...a) => ctx?.log(...a.map(mask));
  const warn = (...a) => ctx?.warn(...a.map(mask));

  async function call(method, params = {}, { signal, timeoutMs = 15_000 } = {}) {
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    let r;
    try {
      r = await fetchFn(`${apiBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        redirect: 'manual',
        signal: AbortSignal.any(signals),
      });
    } catch (e) {
      throw new TelegramApiError(`${method}: ${e?.name === 'TimeoutError' ? 'timeout' : e?.name === 'AbortError' ? 'aborted' : 'network error'}`, 0);
    }
    if (r.status >= 300 && r.status < 400) { r.body?.cancel?.(); throw new TelegramApiError(`${method}: redirect blocked`, r.status); }
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    if (!r.ok || !j?.ok) {
      const desc = typeof j?.description === 'string' ? j.description.slice(0, 160) : '';
      throw new TelegramApiError(mask(`${method}: HTTP ${r.status}${desc ? ` (${desc})` : ''}`), r.status, Number(j?.parameters?.retry_after) || undefined);
    }
    return j.result;
  }

  async function download(filePath, signal) {
    if (typeof filePath !== 'string' || !/^[A-Za-z0-9_./-]{1,200}$/.test(filePath) || filePath.includes('..')) throw new Error('bad file path');
    const r = await fetchFn(`${apiBase}/file/bot${token}/${filePath}`, { redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(20_000), signal]) });
    if (!r.ok) { r.body?.cancel?.(); throw new Error(`file download: HTTP ${r.status}`); }
    const chunks = [];
    let n = 0;
    for await (const c of r.body) {
      n += c.length;
      if (n > maxVoiceBytes) throw new Error('voice note too large');
      chunks.push(c);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }

  async function reply(chatId, text) {
    try { await call('sendMessage', { chat_id: chatId, text }); } catch (e) { warn(`reply failed: ${e.message}`); }
  }

  async function onUpdate(u) {
    stats.updates++;
    const m = u?.message;
    if (!m || !m.from || m.from.is_bot || !m.chat) return;
    const userId = String(m.from.id);
    const chatId = String(m.chat.id);
    const isDirect = m.chat.type === 'private';
    let text = typeof m.text === 'string' ? m.text : typeof m.caption === 'string' ? m.caption : '';
    let mentioned = false;
    if (isDirect) {
      const start = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/.exec(text) ?? (/^\/start(@\w+)?(\s|$)/.test(text) ? [] : null);
      if (start) {
        const codeOk = captureDigest === null || (typeof start[1] === 'string' && timingSafeEqual(sha(start[1]), captureDigest));
        if (captureOpen && allowed.size === 0 && codeOk) {
          captureOpen = false;
          allowed.add(userId);
          log(`owner captured via /start: telegram:${userId}`);
          try { deps.onOwnerCaptured?.({ id: userId, username: m.from.username }); } catch { /* */ }
          await reply(chatId, `Linked. Your Telegram id is ${userId}; add it to people[].identities.telegram to keep it.`);
        } else if (allowed.has(userId)) {
          await reply(chatId, 'Hi! Send me a message.');
        } else if (captureOpen && allowed.size === 0) {
          stats.dropped++;
          log(`owner capture: /start without the right code from telegram:${userId} ignored`);
        } else stats.dropped++;
        return;
      }
      if (!allowed.has(userId)) { stats.dropped++; return; } // unknown DM: silently dropped
    } else {
      if (!groups.has(chatId)) { stats.dropped++; return; }
      const name = me?.username ? `@${me.username}` : null;
      if (name && text.toLowerCase().includes(name.toLowerCase())) { mentioned = true; text = text.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' '); }
      if (me && m.reply_to_message?.from?.id === me.id) mentioned = true;
      if (!mentioned) return;
    }
    const displayName = [m.from.first_name, m.from.last_name].filter((x) => typeof x === 'string').join(' ') || m.from.username;
    const base = { channel: 'telegram', route: 'telegram', userRef: `telegram:${userId}`, displayName, isDirect, mentioned, replyTo: `telegram:${chatId}` };
    if (m.voice && !text.trim()) {
      const v = m.voice;
      if (Number(v.duration) > maxVoiceSec) { await reply(chatId, `Voice note too long (max ${maxVoiceSec} s).`); return; }
      if (!ctx.stt) { await reply(chatId, 'Voice notes are not supported here yet; please type your message.'); return; }
      if (Number(v.file_size) > maxVoiceBytes) { await reply(chatId, 'Voice note too large.'); return; }
      try {
        const f = await call('getFile', { file_id: v.file_id }, { signal: ac.signal });
        const ogg = await download(f?.file_path, ac.signal);
        stats.emitted++;
        await ctx.emit({ ...base, audio: { ogg, mime: v.mime_type || 'audio/ogg', durationSec: Number(v.duration) || 0 } });
      } catch (e) { warn(`voice note failed: ${e.message}`); }
      return;
    }
    text = cleanText(text);
    if (!text) return;
    stats.emitted++;
    await ctx.emit({ ...base, text });
  }

  async function loop() {
    let backoff = 1000;
    while (running) {
      try {
        const updates = await call('getUpdates', { offset, timeout: pollTimeoutSec, allowed_updates: ['message'] }, { signal: ac.signal, timeoutMs: (pollTimeoutSec + 15) * 1000 });
        backoff = 1000;
        conflict = false;
        lastError = null;
        for (const u of Array.isArray(updates) ? updates : []) {
          if (Number.isSafeInteger(u?.update_id)) offset = Math.max(offset, u.update_id + 1);
          if (!running) break;
          const handle = () => onUpdate(u).catch((e) => warn(`update failed: ${e?.message ?? e}`));
          // A41(3): voice notes (download + STT) run in the background, one after another; text is handled at once.
          if (!serialUpdates && u?.message?.voice) voiceChain = voiceChain.then(handle);
          else await handle();
        }
      } catch (e) {
        if (!running) break;
        if (e.status === 409) { conflict = true; lastError = 'another instance is polling this bot token'; } else lastError = e.message;
        warn(lastError);
        if (FATAL_STATUS.has(e.status)) {
          // Bad or revoked token - retrying forever only spams the API. Restart the bridge after fixing the token.
          running = false;
          warn('polling stopped: the bot token was rejected; fix it and restart the bridge');
          break;
        }
        const wait = e.retryAfter ? Math.min(e.retryAfter, MAX_RETRY_AFTER_SEC) * 1000 : backoff;
        backoff = Math.min(backoff * 2, 60_000);
        await sleep(wait, ac.signal);
      }
    }
  }

  return {
    id: 'telegram',
    capabilities: { ...TELEGRAM_MANIFEST.capabilities },
    async start(c) {
      if (running) return;
      ctx = c;
      const t = (c.secret?.(tokenEnv) ?? env[tokenEnv] ?? '').trim();
      if (!t) throw new Error(`Telegram token missing: set the ${tokenEnv} environment variable`);
      if (!TOKEN_FORMAT.test(t)) throw new Error(`Telegram token in ${tokenEnv} has an invalid format`);
      token = t;
      ac = new AbortController();
      captureDigest = null;
      if (captureOpen && allowed.size === 0 && env.MCMATE_TELEGRAM_CAPTURE_NO_CODE !== '1') {
        const own = String(env.MCMATE_TELEGRAM_CAPTURE_CODE ?? '').trim();
        if (own && CAPTURE_CODE.test(own)) captureDigest = sha(own);
        else {
          const code = randomBytes(9).toString('base64url').replace(/[-_]/g, 'x');
          captureDigest = sha(code);
          const shown = (deps.announceCaptureCode ?? defaultAnnounceCaptureCode)(code);
          if (shown === false) warn('owner capture code not shown (output is not a terminal); set MCMATE_TELEGRAM_CAPTURE_CODE and send "/start <code>"');
        }
      }
      me = await call('getMe');
      await call('deleteWebhook', { drop_pending_updates: false });
      // Skip messages sent while the bot was offline (old commands must not run all at once).
      const old = await call('getUpdates', { offset: -1, timeout: 0 });
      const last = Array.isArray(old) ? old[old.length - 1] : null;
      if (Number.isSafeInteger(last?.update_id)) offset = last.update_id + 1;
      running = true;
      lastError = null;
      log(`polling as @${me?.username ?? '?'} (${allowed.size} allowed user${allowed.size === 1 ? '' : 's'}${captureOpen && !allowed.size ? ', owner capture open' : ''})`);
      loopDone = loop();
    },
    async stop() {
      if (!running) return;
      running = false;
      ac?.abort();
      await loopDone?.catch(() => {});
      loopDone = null;
    },
    async send(target, msg) {
      const chatId = target === 'default' ? [...allowed][0] : target?.chatId;
      if (!running || !token) return { ok: false, hata: 'telegram is not running' };
      if (!chatId) return { ok: false, hata: 'no target chat' };
      // A14(2): only chats the bot may talk in (an allowed user's DM has the user's id as chat id, or a listed group).
      if (!allowed.has(String(chatId)) && !groups.has(String(chatId))) return { ok: false, hata: 'chat not allowed' };
      const text = String(msg?.text ?? '').trim();
      if (!text) return { ok: false, hata: 'empty message' };
      const gonder = () => call('sendMessage', { chat_id: chatId, text: text.slice(0, 4096) });
      const tamam = () => { stats.sent++; return { ok: true, durum: msg.kind === 'audio' ? 'yaziya_dustu' : 'yazildi' }; };
      try {
        await gonder();
        return tamam();
      } catch (e) {
        // 429: honour retry_after once (bounded); anything else, or a long delay, is reported to the caller.
        const bekle = e?.status === 429 && Number.isFinite(e.retryAfter) && e.retryAfter > 0 ? e.retryAfter : null;
        if (bekle === null || env.MCMATE_TELEGRAM_SEND_RETRY === '0') return { ok: false, hata: mask(e.message) };
        if (bekle > MAX_SEND_RETRY_AFTER_SEC) return { ok: false, hata: mask(`${e.message}; rate limited, retry after ${Math.round(bekle)} s`) };
        ctx?.warn?.(`telegram: rate limited, retrying sendMessage in ${bekle} s`);
        await sleep(bekle * 1000, ac?.signal);
        if (!running) return { ok: false, hata: 'telegram is not running' };
        try { await gonder(); return tamam(); } catch (e2) { return { ok: false, hata: mask(e2.message) }; }
      }
    },
    health() {
      return {
        ok: running && !conflict && !lastError,
        running,
        ...(lastError ? { detail: lastError } : {}),
        ...(me?.username ? { bot: `@${me.username}` } : {}),
        allowedUsers: allowed.size,
        ...(captureOpen && !allowed.size ? { ownerCapture: 'waiting for /start' } : {}),
        ...stats,
      };
    },
  };
}
