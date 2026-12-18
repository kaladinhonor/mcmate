// Discord adapter shell (Task 14 item 2). Discord stays the default channel and keeps its existing code path in
// bridge.js (voice receive, wake word, commands, quick answers, /say queue). This shell only wraps that path in the
// common ChannelAdapter shape so the gateway, health output and the contract test treat every channel alike.
// It does NOT emit through the gateway: Discord messages still go bridge.js → istekIsle exactly as before.
export const DISCORD_MANIFEST = Object.freeze({
  id: 'discord',
  apiVersion: 1,
  name: { en: 'Discord', tr: 'Discord' },
  capabilities: { text: true, voiceNotes: false, liveVoice: true, dm: false, groups: true },
  secrets: ['DISCORD_TOKEN'],
});

/**
 * @param {object} config  unused (Discord settings stay in ses/ayarlar.json + channels.discord)
 * @param {object} deps    hooks from bridge.js
 * @param {() => Promise<void>} deps.start          existing discordBaslat()
 * @param {() => void|Promise<void>} [deps.stop]    destroy the client / leave voice
 * @param {(text:string) => Promise<void>} deps.sendText   existing yaziGonder (text channel, mentions off)
 * @param {(text:string) => {ok:boolean,durum?:string}} [deps.speak]  queue TTS on the voice channel
 * @param {() => object} [deps.health]
 */
export function createDiscordAdapter(config = {}, deps = {}) {
  let running = false;
  let starting = null;
  return {
    id: 'discord',
    capabilities: { ...DISCORD_MANIFEST.capabilities },
    async start() {
      if (running) return;
      if (!starting) starting = Promise.resolve(deps.start?.()).then(() => { running = true; }).finally(() => { starting = null; });
      await starting;
    },
    async stop() {
      if (!running) return;
      running = false;
      try { await deps.stop?.(); } catch { /* best effort */ }
    },
    async send(_target, msg) {
      const text = String(msg?.text ?? '').trim();
      if (!text) return { ok: false, hata: 'empty message' };
      if (!running) return { ok: false, hata: 'Discord is not connected' };
      try {
        if (msg.kind === 'audio' && deps.speak) {
          const r = deps.speak(text);
          return r?.ok === false ? { ok: false, hata: r.hata ?? 'voice failed' } : { ok: true, durum: 'caliyor' };
        }
        if (!deps.sendText) return { ok: false, hata: 'Discord is not connected' };
        await deps.sendText(text);
        return { ok: true, durum: msg.kind === 'audio' ? 'yaziya_dustu' : 'yazildi' };
      } catch (e) {
        return { ok: false, hata: String(e?.message ?? 'send failed') };
      }
    },
    health() {
      try { return { ok: running, ...(deps.health?.() ?? {}) }; } catch { return { ok: running }; }
    },
  };
}
