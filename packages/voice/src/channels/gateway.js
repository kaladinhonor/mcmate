// Channel gateway (Task 14 item 2): runs the enabled chat adapters inside the bridge process.
// Incoming: adapter ctx.emit(ChannelEvent) → contract check → voice note STT (when a transcriber is wired) →
//   identity (people[].identities, exact) → istekIsle (modelless "stop" fast path, then POST /event as source "chat").
// Outgoing: /say with replyTo, or with an istekId that came from a chat event, is delivered to the originating
//   adapter instead of Discord (the supervisor echoes istekId on /say, so no supervisor turn tracking is needed).
// Discord keeps its own path in bridge.js; its adapter shell only gives it a uniform start/stop/send/health.
import { istekIsle, yeniIstekId } from '../request-flow.js';
import { uyandirmaCikar } from '../text.js';
import { channelEventError, parseReplyTo, cleanText, maskSecrets } from './contract.js';
import { chatIdentity } from './identity.js';

/**
 * Codex 11 E08: the explicit kind of a chat request id (`ch-` + random hex). Voice requests and game-event turns never
 * use it, so a /say whose istekId has it is a channel answer, never a notice for the owner's panel.
 */
export const CHAT_REQUEST_PREFIX = 'ch-';
export const isChatRequestId = (id) => typeof id === 'string' && id.startsWith(CHAT_REQUEST_PREFIX);
const UNSUPPORTED_VOICE = 'Voice notes are not supported here yet; please type your message.';

export class ChannelGateway {
  /**
   * @param {object} o
   * @param {() => object} o.settings              current settings object (people, channels)
   * @param {() => {kelimeler:string[], olayGonder:Function}} o.flow  istekIsle dependencies from the bridge
   * @param {(audio:object, meta:object) => Promise<string|null>} [o.transcribe]  voice note → text (optional)
   * @param {(...a:any[]) => void} [o.log]
   * @param {(...a:any[]) => void} [o.warn]
   * @param {(name:string) => string|null} [o.secret]  env-backed secret lookup (never logged)
   */
  constructor({ settings = () => ({}), flow, transcribe = null, log = () => {}, warn = () => {}, secret = () => null, replyTtlMs = 15 * 60_000, maxReplies = 500, now = () => Date.now() } = {}) {
    this.settings = settings;
    this.flow = flow;
    this.transcribe = transcribe;
    this.log = log;
    this.warn = warn;
    this.secret = secret;
    this.replyTtlMs = replyTtlMs;
    this.maxReplies = maxReplies;
    this.now = now;
    /** @type {Map<string, {adapter:object, running:boolean, error?:string}>} */
    this.channels = new Map();
    /** istekId → { replyTo, t } (insertion ordered; oldest dropped first) */
    this.replies = new Map();
    this.counters = { received: 0, rejected: 0, forwarded: 0, delivered: 0, deliverFailed: 0 };
  }

  add(adapter) {
    if (this.channels.has(adapter.id)) throw new Error(`channel already added: ${adapter.id}`);
    this.channels.set(adapter.id, { adapter, running: false });
    return this;
  }

  get(id) {
    return this.channels.get(id)?.adapter;
  }

  /** Context handed to adapter.start(). emit returns a promise of the flow result (adapters may ignore it). */
  contextFor(adapter) {
    const tag = `[${adapter.id}]`;
    return {
      emit: (e) => this.handle(adapter.id, e),
      log: (...a) => this.log(tag, ...a),
      warn: (...a) => this.warn(tag, ...a),
      secret: (name) => this.secret(name),
      stt: this.transcribe ? (audio, meta) => this.transcribe(audio, meta) : undefined,
    };
  }

  /** Starts every adapter; one failing channel does not stop the others. */
  async startAll() {
    const ids = [...this.channels.keys()];
    const r = await Promise.allSettled(ids.map((id) => this.start(id)));
    return Object.fromEntries(ids.map((id, i) => [id, r[i].status === 'fulfilled' ? { ok: true } : { ok: false, error: r[i].reason?.message ?? 'error' }]));
  }

  async start(id) {
    const c = this.channels.get(id);
    if (!c || c.running) return;
    try {
      await c.adapter.start(this.contextFor(c.adapter));
      c.running = true;
      c.error = undefined;
    } catch (e) {
      c.error = maskSecrets(e?.message ?? e);
      this.warn(`[${id}] start failed: ${c.error}`);
      throw new Error(c.error);
    }
  }

  async stopAll() {
    await Promise.allSettled([...this.channels.values()].map(async (c) => {
      c.running = false;
      await c.adapter.stop();
    }));
  }

  /** Remembers where the answers for a request go. */
  remember(istekId, replyTo) {
    if (!istekId || !replyTo) return;
    // Codex 8: ids of chat requests are kept longer than their reply targets (ids only), so that an answer whose
    // target was dropped from `replies` is never mistaken for a notice and sent to the owner's channel.
    this.chatIds ??= new Set();
    this.chatIds.delete(istekId);
    this.chatIds.add(istekId);
    while (this.chatIds.size > 20000) this.chatIds.delete(this.chatIds.keys().next().value);
    this.replies.delete(istekId);
    this.replies.set(istekId, { replyTo, t: this.now() });
    while (this.replies.size > this.maxReplies) this.replies.delete(this.replies.keys().next().value);
  }

  /** Reply target for an istekId (or undefined when unknown / expired). */
  replyTargetFor(istekId) {
    if (!istekId) return undefined;
    const r = this.replies.get(istekId);
    if (!r) return undefined;
    if (this.now() - r.t > this.replyTtlMs) return undefined; // kept (bounded by maxReplies) so isExpiredRequest() can tell
    return r.replyTo;
  }

  /** Task 20 C14: was this istekId a chat request whose reply target has expired? (a reply must not fall to Discord) */
  isExpiredRequest(istekId) {
    const r = istekId ? this.replies.get(istekId) : undefined;
    return !!r && this.now() - r.t > this.replyTtlMs;
  }

  /** Codex 8 / 11 E08: was this istekId a chat request (its kind prefix, or remembered; its reply target may be gone)? */
  wasChatRequest(istekId) {
    return !!istekId && (isChatRequestId(istekId) || !!this.chatIds?.has(istekId));
  }

  /** Task 20 C14: is replyTo a non-Discord chat target (running or not)? */
  isChatTarget(replyTo) {
    const p = parseReplyTo(replyTo);
    return !!p && p.channel !== 'discord';
  }

  /** Görev 20 A14(2): was this replyTo handed out by an incoming chat event (and not expired)? */
  knowsReplyTo(replyTo) {
    if (typeof replyTo !== 'string' || !replyTo) return false;
    const t = this.now();
    for (const r of this.replies.values()) if (r.replyTo === replyTo && t - r.t <= this.replyTtlMs) return true;
    return false;
  }

  /**
   * Görev 37 B2: where a message that answers no chat request goes when Discord is off: the owner target of the first
   * running adapter that has one (the web panel: "web:panel"). Telegram has none (it answers only a request's chat).
   */
  ownerTextTarget() {
    for (const c of this.channels.values()) {
      const t = c.adapter.ownerTarget;
      if (c.running && typeof t === 'string' && this.routes(t)) return t;
    }
    return undefined;
  }

  /** Is this replyTo handled by a running chat adapter (not Discord)? */
  routes(replyTo) {
    const p = parseReplyTo(replyTo);
    return !!p && p.channel !== 'discord' && !!this.channels.get(p.channel)?.running;
  }

  /**
   * Delivers a bot answer to a chat channel. Audio to a channel without voiceNotes falls back to text.
   * @returns {Promise<{ok:boolean, durum:string, hata?:string}>}
   */
  async deliver(replyTo, msg) {
    const p = parseReplyTo(replyTo);
    const c = p ? this.channels.get(p.channel) : undefined;
    if (!p || !c) { this.counters.deliverFailed++; return { ok: false, durum: 'hata', hata: 'unknown reply target' }; }
    if (!c.running) { this.counters.deliverFailed++; return { ok: false, durum: 'hata', hata: `channel ${p.channel} is not running` }; }
    try {
      const r = await c.adapter.send({ channel: p.channel, chatId: p.chatId }, msg);
      if (r?.ok) this.counters.delivered++; else this.counters.deliverFailed++;
      return r?.ok ? { ok: true, durum: r.durum ?? 'yazildi' } : { ok: false, durum: 'hata', hata: maskSecrets(r?.hata ?? 'send failed') };
    } catch (e) {
      this.counters.deliverFailed++;
      return { ok: false, durum: 'hata', hata: maskSecrets(e?.message ?? 'send failed') };
    }
  }

  /** Incoming ChannelEvent from an adapter. */
  async handle(channelId, e) {
    const c = this.channels.get(channelId);
    this.counters.received++;
    if (!c || !c.running) return { yol: 'dropped', reason: 'not running' };
    const err = channelEventError(e, channelId);
    if (err) { this.counters.rejected++; this.warn(`[${channelId}] event rejected: ${err}`); return { yol: 'dropped', reason: err }; }
    let text = typeof e.text === 'string' ? cleanText(e.text) : '';
    let textSource = 'yazi';
    // Görev 20 A36(2): in a group anyone may send a voice note; only people known by identity get speech-to-text
    // (DMs are already limited to allowed users). Old behaviour: MCMATE_GROUP_VOICE_ANYONE=1.
    if (!text && e.audio && e.isDirect === false && process.env.MCMATE_GROUP_VOICE_ANYONE !== '1' && !chatIdentity(this.settings(), e.userRef).arkadas) {
      this.counters.rejected++;
      return { yol: 'dropped', reason: 'voice note from an unknown group member' };
    }
    if (!text && e.audio) {
      if (!this.transcribe) {
        await this.deliver(e.replyTo, { kind: 'text', text: UNSUPPORTED_VOICE });
        return { yol: 'dropped', reason: 'voice notes unsupported' };
      }
      try {
        text = cleanText(await this.transcribe(e.audio, { channel: channelId }) ?? '');
      } catch (x) {
        this.warn(`[${channelId}] voice note STT failed: ${maskSecrets(x?.message ?? x)}`);
        text = '';
      }
      if (!text) return { yol: 'dropped', reason: 'empty transcript' };
      textSource = 'stt';
    }
    if (!text) return { yol: 'dropped', reason: 'empty' };
    const kim = chatIdentity(this.settings(), e.userRef, e.displayName);
    // Codex 11 E08: the id of a chat request names its kind (CHAT_REQUEST_PREFIX), so an answer to it is told apart
    // from a notice by the id alone, however many newer requests pushed it out of the bounded memories below.
    const istekId = `${CHAT_REQUEST_PREFIX}${yeniIstekId()}`;
    this.remember(istekId, e.replyTo);
    const f = this.flow();
    const deps = {
      kelimeler: f.kelimeler ?? [],
      komutlar: null, // voice channel commands (come/leave) are Discord only
      uyandirmaCikar,
      hizliNiyet: () => false, // modelless quick answers speak on Discord; not used for chat channels
      hizliCevapla: async () => false,
      onayCal: () => false,
      olayGonder: f.olayGonder,
      log: this.log,
      uyar: this.warn,
      zaman: f.zaman,
    };
    const r = await istekIsle({
      kaynak: 'yazi', metin: text, userId: e.userRef, kim, neden: e.isDirect ? undefined : 'mention', istekId,
      channel: channelId, userRef: e.userRef, replyTo: e.replyTo, textSource,
    }, deps);
    this.counters.forwarded++;
    this.log(`[${channelId}] ${text.length} chars -> ${r.yol}${r.ok === false ? ' (NOT delivered to supervisor)' : ''}`);
    return { ...r, istekId };
  }

  health() {
    const out = {};
    for (const [id, c] of this.channels) {
      let h = { ok: false };
      try { h = c.adapter.health() ?? { ok: false }; } catch { h = { ok: false, detail: 'health failed' }; }
      out[id] = { running: c.running, ...h, ...(c.error ? { error: c.error } : {}), capabilities: c.adapter.capabilities };
    }
    return out;
  }
}
