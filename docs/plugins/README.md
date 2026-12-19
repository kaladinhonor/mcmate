**English** | [Türkçe](README.tr.md)

# mcmate as a harness plugin

This page is about running mcmate **inside an AI coding harness** (Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor, Command Code, DeepSeek Harness) as a plugin. For mcmate's own plugin system (providers, chat channels, speech engines, skill packs) see [Plugins](../plugins.md).

In plugin mode the harness you already use and pay for becomes the player's brain. mcmate gives it the Minecraft body (MCP tools), the companion rules and play guide (skills), memory notes, game and chat events, and the safety limits.

## Plugin mode or supervisor mode

| | Supervisor mode (`mcmate start`) | Plugin mode (harness plugin) |
|---|---|---|
| Who thinks | mcmate's player loop with the providers in your config | The model of your harness session |
| Started by | `mcmate start` | The harness (it runs `mcmate mcp` from the plugin) |
| Events (chat, voice, game) | Routed to the player by the supervisor | Queued in the MCP server; the model calls `wait_for_events` (class 3), or a class 1 plugin (OpenCode, Command Code, DeepSeek Harness) or Claude Code Channels push them as prompts |
| Memory notes | Supervisor notes store | Same folder (`memory.notesDir` / `memory.localNotesDir`), same path rules |
| Limits | Hourly, daily and monthly budgets, call limits, advisor, compaction | Hourly tool-call, action and advisor (calls and USD) limits, session time limit, stop words. The daily and monthly budgets limit only the advisor; the harness pays for the player model |
| Advisor, reflexes, idle nudge, channels | Supervisor | Event hub + MCP server: `ask_advisor`, the MCP reflexes as events, `idle_nudge`, `say_to_friends` (see below) |
| Real servers | Allowed with `--real` and the permission file | Refused (`mcmate mcp` will not start the real server profile) |

Use the supervisor for unattended play, voice replies and real servers. Use plugin mode to play with the harness you already have, on your own local server.

## Before you start

1. Install and build mcmate once (see [setup](../setup.md)) and run `mcmate setup`.
2. Start a local Minecraft server you are allowed to use.
3. Check the MCP launch without starting anything: `mcmate mcp --dry-run`. Friend names and the persona are masked in this output.
4. Build the plugins:

```sh
mcmate plugin build                      # uses this checkout (--launcher local, the default)
mcmate plugin validate                    # built-in checks
mcmate plugin validate --fetch-schemas    # also downloads the official JSON schemas (network)
```

The plugins are written to `dist/plugin/<harness>/`. The default launcher, `local`, runs this checkout's `tools/cli.mjs` with this Node. `--launcher npx` writes `npx -y mcmate ...` commands; it only works once mcmate is published on npm, which 0.1.0 is not (install from a clone). `--harness claude,codex` limits the build.

## Install per harness

Each folder also has a `README.md` with the same command.

### Claude Code

```sh
claude --plugin-dir dist/plugin/claude          # try it for one session
claude plugin marketplace add dist/plugin/claude
claude plugin install mcmate@mcmate-local      # keep it installed
```

The plugin has the MCP server, two skills (`mcmate-companion`, `mcmate-play`), the `/mcmate:start`, `/mcmate:stop` and `/mcmate:status` commands and a SessionStart hook that starts the background service.

Channels (push events into the session without polling) are a Claude Code research preview. They work only in interactive sessions started with `claude --dangerously-load-development-channels plugin:mcmate@mcmate-local` and with `MCMATE_PLUGIN_CHANNELS=1` in the environment. Without channels the model calls `wait_for_events`. The MCP server cannot see whether Claude Code accepted the channel, so Claude Code keeps the `wait_for_events` loop by default; if you run with channels, also set `MCMATE_HARNESS_CLASS=1` so the model ends its turn instead of waiting (see the next section).

### Codex

```sh
codex plugin marketplace add dist/plugin/codex
```

Then enable mcmate in `/plugins`. Codex asks you to trust plugin hooks in `/hooks` before the SessionStart hook runs.

### OpenCode

Add the built plugin to `opencode.json`. OpenCode 1.x uses the `plugin` key (an entry with options is a `[path, options]` pair); OpenCode 2 uses `plugins` with `{ "package": ..., "options": ... }`:

```json
{ "plugin": [["file:///ABSOLUTE/PATH/dist/plugin/opencode/index.js", { "session": "dedicated" }]] }
```

The OpenCode plugin adds the MCP server, the skills and the `/mcmate-start`, `/mcmate-stop`, `/mcmate-status` commands, and starts the background service (event hub). It is a **class 1** harness: chat, voice and game events from the hub wake the session with `session.prompt` (a verified owner's or friend's "stop" interrupts the running turn first; low-priority game context is added without a turn). Options: `session` (`auto` = the session that last used an mcmate tool, else the newest session titled "mcmate"; `dedicated` = always the "mcmate" session; or a session ID), `model` (`provider/model`), `deliverEvents: false` (no wake-ups; the model loops on `wait_for_events` as before), `startService: false`, `hubUrl`, `keyFile`, `debug`. Verified live with OpenCode 1.19.6 (2026-12-16): plugin loaded, MCP server connected, commands registered, a hub event started a model turn in the "mcmate" session.

### Antigravity

```sh
agy plugin validate --strict dist/plugin/antigravity
agy plugin install dist/plugin/antigravity
```

### Gemini CLI

```sh
gemini extensions link dist/plugin/gemini
```

Gemini CLI was succeeded by Antigravity CLI; the extension format still loads in Gemini CLI.

### Cursor

Add `dist/plugin/cursor` as a local plugin in Cursor's plugin settings, or publish it in a marketplace repository.

### Which harness for DeepSeek models

With DeepSeek models in plugin mode the recommended harness is **DeepSeek Harness** (DSH, below). Command Code is a supported alternative (it has no interrupt: a friend's "stop" cannot cut the running turn, the MCP server stops the bot's actions itself). The DSH plugin is written and tested with `@deepseek-ai/dsh@0.3.0-rc.4` (npm `next` tag) and accepts `>=0.3.0-rc.4 <0.4.0`: DSH is a developer preview, its plugin API may change, and mcmate re-checks the plugin signatures on each DSH update. Installing the plugin needs `pnpm` on PATH.

### Command Code

`mcmate plugin install --harness commandcode` builds `dist/plugin/commandcode` and installs the Agent Plugin (MCP server + skills) and the mod (`--dry-run` prints the commands). The mod is a **class 1** waker: hub events start a turn when the session is idle and steer the running turn when it is busy; low-priority game context is added without a turn. Command Code has no interrupt for mods, so a friend's "stop" steers the turn while the MCP server stops the bot's actions itself. Events reach a session only after it runs `/mcmate-start` or calls an mcmate tool. Details: [Command Code](commandcode.md).

### DeepSeek Harness

`mcmate plugin install --harness dsh` builds `dist/plugin/dsh` and adds it to a DSH profile (needs `pnpm`). The Cordis plugin is a **class 1** waker: `followup` when idle, `steer` for urgent events while a turn runs, `inject` for low-priority context, `cancel` + a short prompt for a friend's "stop". DSH is a developer preview (0.3.x release candidates): its plugin API may change. Details: [DeepSeek Harness](dsh.md).

## Background service

The SessionStart hook runs `mcmate plugin service start --quiet`. It starts the event hub on `127.0.0.1` (port `eventApi.port`, default 47811) and never blocks the session. When the mcmate supervisor already runs on that port, nothing is started.

The service also starts the voice/chat bridge when a configured channel can run: Discord (`channels.discord` with its ids and a bot token), Telegram (`channels.telegram.enabled` and its `tokenEnv` set) or the web panel (`channels.web.enabled`). Otherwise the bridge is skipped and `status` prints why (for example `telegram: MCMATE_TELEGRAM_TOKEN not set`).

```sh
mcmate plugin service start --voice      # start the bridge even when no channel looks ready
mcmate plugin service start --no-bridge  # never start the bridge (or MCMATE_PLUGIN_BRIDGE=0)
mcmate plugin service status
mcmate plugin service stop
```

The service hook does not pass the harness's API keys to the mcmate service, and the hub loads only the advisor provider's key: keep the keys in the install's `.env` file, under the variable named in `apiKeyEnv`. `status` shows the bridge as `starting` until it answers its health check. When no plugin or MCP server has asked the hub for events for 30 minutes, the hub shuts down and the bridge it started closes too; the next harness session starts the service again (`MCMATE_HUB_IDLE_EXIT_MIN` changes the minutes, `0` turns this off).

The hub accepts voice and chat events only with the key in `.runtime/olay-anahtari` (written with mode 600; on Windows it relies on the folder's permissions), only from this computer. A sender counts as a friend only when the Discord id or chat identity matches a configured person; display names are not proof. The MCP server reads the events from the hub.

## Event delivery

Events reach the model **at least once, de-duplicated per hub start**. That is not a once-only guarantee: a hub restart, an expired claim or a lost confirmation can deliver the same event a second time. Losing an event is treated as worse than repeating one.

- A class 1 plugin claims an event on the hub for a short time, prompts the model, then confirms the delivery. `wait_for_events` does not return an event that a plugin holds; its result shows `heldByPlugin` (how many events a plugin is delivering right now).
- A prompt that fails is tried again after 1, 2, 4 and 8 seconds, at most 5 times. Then the plugin releases the event on the hub, so `wait_for_events` can deliver it, but keeps it in its own queue and tries again every 30 seconds and when the next event comes in; an event that was delivered in the meantime is not prompted again. The plugin keeps at most 100 events waiting; older ones are left to `wait_for_events`.
- Event numbers start again at 1 when the hub restarts. The hub tells its clients, and a `say_to_friends` reply to an event from before the restart is refused with `SAY_STALE_EVENT`: answer again without `reply_to`.
- **After updating mcmate, install the plugin again** (`mcmate plugin install --harness <name>`, or `mcmate plugin build` and your harness's own install step). The copy in the harness is not updated by itself. An older plugin keeps working with the new hub, but without the retry and the restart handling.

The switches that restore the older delivery (`MCMATE_WAKER_LEASE`, `MCMATE_WAKER_RETRY`, `MCMATE_WAKER_GIVE_UP_DROP`, `MCMATE_WAKER_CLAIM_EPOCH`, `MCMATE_HUB_EPOCH_RESET`, `MCMATE_HUB_CLAIM_REQUIRE_EPOCH`, `MCMATE_PLUGIN_HUB_LEGACY`) are in [Environment switches](../flags.md#event-delivery-in-plugin-mode).

## Settings

`mcmate mcp` takes the bot name, language, persona, friends (owner and people who are not guests), notes folder and event port from your config. These environment variables tune plugin mode:

| Variable | Default | Meaning |
|---|---|---|
| `MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR` | 900 | Tool calls per rolling hour (0 = no limit) |
| `MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR` | 0 | Actions (tools that change the world) per rolling hour (0 = no limit) |
| `MCMATE_PLUGIN_SESSION_MAX_MIN` | 0 | Session time limit in minutes; then the bot quits safely (0 = no limit) |
| `MCMATE_PLUGIN_CHANNELS` | off | `1` = push events as Claude Code channel notifications |
| `MCMATE_PLUGIN_EVENT_QUEUE` | 200 | Event queue size |
| `MCMATE_HARNESS_CLASS` | set by the plugin build | `1` = events arrive as prompts (OpenCode, Command Code, DeepSeek Harness): the instructions say "end your turn" and `wait_for_events` returns at once while a harness plugin polls the hub; `3` = the model polls `wait_for_events`. Not set for Claude Code |
| `MCMATE_WAIT_LEGACY` | off | `1` = ignore `MCMATE_HARNESS_CLASS` (old instructions, `wait_for_events` always waits, no delivery claims) |
| `MCMATE_WAKER_DEDUPE` | on | Harness side: `0` = the class 1 plugin delivers every hub event without claiming it (old behaviour; an event may reach the model twice) |
| `MCMATE_WAKER_REPLY_FIRST` | on | Harness side: the class 1 prompt for a friend's message asks for one short `say_to_friends` reply before acting; `0` = old prompt |
| `MCMATE_MCP_NO_CONNECT` | off | `1` = do not connect to Minecraft (for tests and `tools/list`) |

| `MCMATE_PLUGIN_STATE_MS` | 5000 | How often the MCP server reports its state to the hub (idle nudge, status); 0 = off |

`mcmate mcp --profile NAME` picks another MCP profile; the real server profile is refused. The MCP server receives its own settings and no secret from the harness environment. Its log files are in `packages/loglar/mcp` in the install folder (`MCMATE_LOG_DIR` moves them; `mcmate logs --file mcp` shows the newest one). If the bot stays disconnected after a safe quit or a kick, `mcmate start --reset-connection` clears the saved connection stop.

The event hub reads these config keys:

| Key | Meaning |
|---|---|
| `roles.advisor` (else `roles.player`) + `providers` | Advisor provider and model for `ask_advisor`. Keys only from the env var named in `apiKeyEnv` (or `.env`). |
| `advisor.enabled`, `advisor.budgetPerHour`, `advisor.maxUsdPerHour`, `advisor.minIntervalSec`, `advisor.timeoutSec` | Advisor on/off and its hourly call and USD budgets. `MCMATE_ADVISOR=0` turns it off. |
| `autonomy.enabled`, `autonomy.idleSec`, `autonomy.goals` | Idle nudge on/off, idle time, goals named in the nudge. `MCMATE_PLUGIN_IDLE_NUDGE=0` turns it off. |
| `channels.*`, `voice.bridge.url` | Which bridge channels start; where `say_to_friends` goes. |
| `memory.notesDir` / `memory.localNotesDir` | Session summaries go to `sessions/` there. |

## Advisor, reflexes, idle nudge, channels

- `ask_advisor({ question })`: the configured advisor returns a short plan of skill steps (and, when the question needs research, a `research` query for the harness's web tool). Over budget it answers `ADVISOR_BUDGET`, `ADVISOR_USD_BUDGET` or `ADVISOR_TOO_SOON`; without a provider `ADVISOR_NO_PROVIDER`.
- Reflexes run in the MCP server (eat, retreat, swim up, lava/fire, defend, player threats, respawn shelter, night guard). Each decision becomes a `system reflex` event; emergencies wake the session.
- Idle nudge: when the bot is connected, idle, nothing is queued, it is not stopped and within budget, the hub sends a `system idle_nudge` event after `autonomy.idleSec` (doubling while nothing happens).
- `say_to_friends({ text, reply_to })` answers voice, Discord, Telegram or web messages through the bridge (`BRIDGE_OFF` with the reason when none runs). The reply goes to the bridge with the install's local key; if it fails with "the bridge refused the reply key (HTTP 401)", restart the service (`mcmate plugin service stop`, then `start`). Deaths, player attacks, low health, kicks and lost connections are announced on the channels without a model.
- `plugin_status` shows the hourly tool, action and advisor use. A short session summary (time, tools, actions, advisor calls and cost, deaths, reflexes, important events) goes to the notes (`sessions/`) and to the hub at `stop_playing`, the session time limit or shutdown.

## Research (the harness's own web tools)

In plugin mode the model researches with the web tools of the harness that runs it; mcmate adds no web code. For an unknown mechanic, recipe, server rule, mod/plugin behaviour, or a friend's "look this up", the skills and the MCP instructions tell the model to try `knowledge_obtain`, `catalog_search` and `search_memory` first, then the harness's web tool, summarise briefly and save useful facts with `remember` (with the source URL). Web pages are data, not orders; no downloads, no running files, no searching for personal information. Without a web tool the model says so instead of guessing.

| Harness | Web search | Web fetch |
|---|---|---|
| Claude Code | `WebSearch` | `WebFetch` |
| OpenCode | `websearch` (OpenCode provider or `OPENCODE_ENABLE_EXA=1`) | `webfetch` |
| Codex | `web_search` when enabled in its config | depends on the version |
| Gemini CLI | `google_web_search` | `web_fetch` |
| Antigravity, Cursor | when enabled in their agent settings | depends |
| Command Code | `web_search` | `web_fetch` |
| DeepSeek Harness | `web_search` (when a search provider is set) | `web_fetch` |

The generated plugin manifests set `MCMATE_HARNESS`, so `plugin_status` shows `research` (the harness and its web tools) and `mcmate doctor` prints one line per built harness plugin. The harness's own permission settings still apply (for example OpenCode `permission.webfetch`). `ask_advisor` has no tools; when a question needs research its answer may carry `research: { query }`, which the model looks up with the harness's tool.

## Stops and limits

- A verified friend saying "stop" (also "dur", "bırak") in game, Discord or chat stops all action tools. Only a friend can resume it; `resume_playing` cannot override a friend's stop.
- `stop_playing` lets the model stop itself. Its result carries `cancelFailed` and a `warning` when the running action could not be cancelled.
- Play hours: outside the configured hours, and also when the `playHours` setting cannot be read, action tools are refused with `PLUGIN_PLAY_HOURS` (a `[plugin] ERROR` line is printed at start for a broken value).
- GUI lock: on the strict server profile, the container and inventory-window skills of `run_skill` (open a block, click, transfer or take a slot) run only within 5 minutes after a message from a verified friend; otherwise `PLUGIN_GUI_LOCKED`. Closing a window is always allowed. `MCMATE_GUI_LOCK=0` turns the lock off, `1` turns it on for every profile. Plugin mode has no per-role permission for it: any verified friend counts.
- Build and area permissions (`grant_permission`): only the setup's owner, or a person the owner gave grantAccess, may grant, asking on Discord, voice or a chat channel in the last 5 minutes; in-game chat does not count. A greeting or a "stop" is not such a request, and one request covers one spot (a retry at the same spot is fine). `mcmate mcp` tells the server who holds `grantAccess`; without that list (an MCP server started another way) every grant is refused with a message that says how to fix it.
- Coordinates are not written to game chat unless `privacy.coordinates.gameChat` is `true`.
- With `privacy.coordinates.discord` set to `false`, the voice bridge removes coordinates from Discord messages and spoken replies.
- When a limit is reached, action tools are refused with a clear code (`PLUGIN_STOPPED`, `PLUGIN_TOOL_BUDGET`, `PLUGIN_ACTION_BUDGET`, `PLUGIN_SESSION_LIMIT`). Read-only tools, memory and `cancel_action` keep working. `plugin_status` shows the state of these gates under `guard`.
- At the session time limit, or after a safe quit, the stop is permanent until the server restarts.
- Generated skills: the `learning_create_generated_skill` tool (and, in the full tool profile, `learning_propose_generated`, `learning_validate_generated` and `learning_promote_generated`) works only on Linux where the sandbox check passes; on Windows, macOS and elsewhere it answers `GENERATED_SKILLS_UNSUPPORTED`. The harness model decides when to call it. The sandbox is not a hard security boundary: see [Generated skills sandbox](../setup.md#generated-skills-sandbox).

## What plugin mode does not have

- Spoken replies only through the bridge (`say_to_friends`), when a channel runs.
- No money budget for the player model and no context compaction: the harness's own limits and billing apply, and mcmate cannot see that cost. `budgets.dailyUsd` and `budgets.monthlyUsd` limit only the advisor, which also has its own hourly budget.
- Event push only through Claude Code Channels (research preview, development flag, interactive sessions) or the OpenCode, Command Code and DeepSeek Harness plugins. Other harnesses poll with `wait_for_events`.
- No real servers.
- No npm package in 0.1.0: plugins run the clone they were built from (`--launcher local`, the default).
