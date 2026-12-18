// Built-in channels (static registration) and the bridge hook that builds the gateway from settings.
// Discord stays the default and keeps its own path in bridge.js; Telegram and the web panel are off unless
// `channels.telegram.enabled` / `channels.web.enabled` is true in config.json.
import { registerChannel, getChannel, createChannel, listChannels } from './registry.js';
import { DISCORD_MANIFEST, createDiscordAdapter } from './discord.js';
import { TELEGRAM_MANIFEST, createTelegramAdapter } from './telegram.js';
import { WEB_MANIFEST, createWebAdapter, DEFAULT_WEB_PORT } from './web.js';
import { ChannelGateway } from './gateway.js';
import { telegramAllowedUsers } from './identity.js';

for (const [m, f] of [[DISCORD_MANIFEST, createDiscordAdapter], [TELEGRAM_MANIFEST, createTelegramAdapter], [WEB_MANIFEST, createWebAdapter]]) {
  if (!getChannel(m.id)) registerChannel(m, f);
}

export { registerChannel, getChannel, createChannel, listChannels, ChannelGateway };

/** Is Discord enabled? (channels.discord.enabled !== false; the --discordsuz flag is handled by bridge.js) */
export const discordEnabled = (settings) => settings?.channels?.discord?.enabled !== false;

/**
 * Builds the chat gateway for the enabled non-Discord channels (Discord keeps its own path).
 * @param {object} o
 * @param {() => object} o.settings
 * @param {() => object} o.flow          istekIsle deps from the bridge (kelimeler, olayGonder, zaman)
 * @param {string} o.supervisorUrl
 * @param {() => object} [o.status]      bridge status for the web panel
 * @param {Function} [o.transcribe]      voice note → text (optional)
 * @param {object} [o.env]
 * @returns {{gateway: ChannelGateway, enabled: string[]}}
 */
export function buildGateway({ settings, flow, supervisorUrl, status, transcribe = null, log, warn, env = process.env, announce }) {
  const s = settings() ?? {};
  const gateway = new ChannelGateway({ settings, flow, transcribe, log, warn, secret: (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? env[name] ?? null : null) });
  const enabled = [];
  const tg = s.channels?.telegram;
  if (tg?.enabled === true) {
    gateway.add(createChannel('telegram', {
      tokenEnv: tg.tokenEnv,
      allowedUsers: telegramAllowedUsers(s),
      groups: tg.groups,
      ownerCapture: tg.ownerCapture === true,
      ...(env.MCMATE_TELEGRAM_API_BASE ? { apiBase: env.MCMATE_TELEGRAM_API_BASE } : {}),
    }, { env }));
    enabled.push('telegram');
  }
  const web = s.channels?.web;
  if (web?.enabled === true) {
    gateway.add(createChannel('web', {
      host: web.host ?? '127.0.0.1',
      port: web.port ?? DEFAULT_WEB_PORT,
      supervisorUrl,
    }, { status: () => ({ channels: gateway.health(), ...(status?.() ?? {}) }), ...(announce ? { announce } : {}) }));
    enabled.push('web');
  }
  return { gateway, enabled };
}
