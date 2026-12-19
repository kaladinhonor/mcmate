**English** | [Türkçe](channels.tr.md)

# Chat channels

The bot talks to people through **channels**. Discord is the default and the only channel with live voice. Two more channels ship built in and are **off by default**:

| Channel | Text | Voice notes | Live voice | Direct messages | Groups | Needs |
|---|---|---|---|---|---|---|
| Discord (default) | yes | no | yes | no | yes | bot token, server and channel ids |
| Telegram | yes | incoming (experimental) | no | yes | yes (opt-in) | bot token from BotFather |
| Local web panel | yes | no | no | yes | no | nothing (local key per start) |

All channels live in the voice bridge process (`packages/voice`) and share its speech engines. The supervisor does not know about channels: it receives events on `POST /event` and answers with `POST /say`. No channel needs a public URL, and none adds a dependency.

## Configuration

Add the channels you want under `channels` in `config.json`. Secrets never go into this file; Telegram reads its token from the environment variable named in `tokenEnv`.

```json
{
  "channels": {
    "discord": { "enabled": true },
    "telegram": { "enabled": true, "tokenEnv": "MCMATE_TELEGRAM_TOKEN", "allowedUsers": [], "groups": [], "ownerCapture": false },
    "web": { "enabled": true, "host": "127.0.0.1", "port": 47815 }
  },
  "people": [
    { "minecraftName": "Steve", "role": "owner", "identities": { "telegram": "123456789", "web": "panel" } }
  ]
}
```

- `channels.discord.enabled: false` starts the bridge without Discord (Telegram or web panel only).
- `mcmate start` also starts the voice bridge and `mcmate stop` stops it. After changing channel settings, run `mcmate stop` and then `mcmate start`.

## Identity and permissions

Who someone is comes only from an exact match in `people[].identities.<channel>` (Discord also accepts the older `discordId`). Display names are never used for identity. Anyone without a match is a **guest**: their messages reach the bot labelled as a guest, and their "stop" does not cancel work. The supervisor checks identity again and does not trust the bridge.

The web panel identity is `web:panel`. If nobody has `identities.web`, the panel acts as the person with role `owner`, because only someone who can read the bridge console gets the panel key.

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and copy the token.
2. Put the token in an environment variable, for example `MCMATE_TELEGRAM_TOKEN`. Never paste it into `config.json`.
3. Add your Telegram user id to `people[].identities.telegram` or `channels.telegram.allowedUsers`. If you do not know it, set `ownerCapture: true` once and start the voice bridge in a terminal: it prints a one-time code. Send `/start <code>` to your bot, and the bot replies with your id; then add it to your settings and turn `ownerCapture` off again. When the bridge does not run in a terminal the code is not shown: set your own code (6 to 64 letters, digits, `-` or `_`) in `MCMATE_TELEGRAM_CAPTURE_CODE` and send `/start` with that code. A plain `/start` without the code links nobody.
4. Set `channels.telegram.enabled: true` and restart.

Behaviour:

- The bot uses `getUpdates` long polling. Messages sent while it was offline are skipped on start.
- Direct messages from users who are not allowed are dropped silently (only counted).
- Group chats are used only when listed in `groups` and the bot is mentioned or replied to.
- Answers go back to the chat the message came from. Spoken answers fall back to text. When Telegram answers "too many requests", the bridge waits the few seconds Telegram asks for and tries once more.
- Incoming voice notes are transcribed with the bridge's speech-to-text engine (experimental). Notes longer than 60 seconds are refused.
- The token never appears in logs, error messages or health output. If two processes poll the same token, health reports "another instance is polling this bot token".

## Local web panel

Set `channels.web.enabled: true` and restart mcmate (`mcmate stop`, then `mcmate start`; it starts the bridge too). On start it prints one line:

```text
Web panel: http://127.0.0.1:47815/#k=mcmate_panel_...
```

Open that URL in a browser on the same computer. The panel shows status (supervisor and channels), a chat box, and a **Stop** button that uses the same model-free stop path as saying "stop" on Discord.

Security:

- It listens only on a loopback address (`127.0.0.1`, `localhost` or `::1`); any other `host` is refused.
- Requests must use a loopback `Host` header, and browser requests must come from the panel's own `Origin`.
- A new random key is created on every start. The key is in the URL fragment (`#k=`), which browsers never send to the server. The page exchanges it once for an `HttpOnly`, `SameSite=Strict` cookie and removes it from the address bar. Scripts can send `Authorization: Bearer <key>` instead. Keys are compared in constant time.
- Responses carry a strict Content Security Policy (no inline scripts) and `no-store`.
- The key is printed only to a terminal. When the bridge output goes to a log file, the key is not printed; set `MCMATE_WEB_PANEL_URL_FILE` to a file path to receive the URL instead.
- Anyone who can open the URL acts as the owner. On a shared computer, keep the URL private.

## How answers find their way back

Every chat message gets a request id. The supervisor already returns that id on `/say`, so the bridge sends the answer to the channel and chat the message came from. A `/say` may also carry an explicit `replyTo` (for example `telegram:123456789` or `web:panel`). Without either, the answer goes to Discord as before; when Discord is off (`channels.discord.enabled: false`) it goes to the web panel if the panel is running, and is dropped and logged only when no text channel is running.

The bridge accepts `POST /say` only with the install's local event key in the `x-mcmate-event-key` header; the supervisor and the plugin-mode event hub send it. Because that key travels in the request, `voice.bridge.url` must be an `https` address or plain `http` on a loopback address; for a bridge on another machine use `https` (`MCMATE_BRIDGE_URL_ALLOW_HTTP=1` accepts any `http` address, the old behaviour). A `/say` with `dmUserId` goes only to that Discord user as a private message; the answer reports the state `ozel` (sent) or `ozel_basarisiz` (it could not be sent, for example because the user does not accept private messages).

## Adding a channel

A channel is a manifest plus a factory registered with `registerChannel(manifest, create)` in `packages/voice/src/channels/`:

```js
registerChannel(
  { id: 'example', apiVersion: 1, name: { en: 'Example' },
    capabilities: { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false },
    secrets: ['tokenEnv'] },
  (config, deps) => ({
    id: 'example',
    capabilities: { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false },
    async start(ctx) { /* on each message: ctx.emit({ channel, route, userRef: 'example:<id>', text, isDirect, replyTo: 'example:<chat>' }) */ },
    async stop() {},
    async send(target, msg) { return { ok: true, durum: 'yazildi' } },
    health() { return { ok: true } },
  }),
)
```

Add a fixture for it to `test/channel-contract.test.mjs`; the shared contract test then checks start/stop, sending, text fallback for audio, the event shape, and that secrets never reach the logs.
