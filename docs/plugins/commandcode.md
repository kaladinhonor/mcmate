**English** | [Türkçe](commandcode.tr.md)

# mcmate in Command Code

For DeepSeek models in plugin mode the recommended harness is [DeepSeek Harness](dsh.md); Command Code is a supported alternative. Command Code has no interrupt for mods: a friend's "stop" cannot cut the running turn, the MCP server stops the bot's actions itself.

[Command Code](https://commandcode.ai) (`cmd`; on Windows the binary is `cmdc`) loads two kinds of extensions, and mcmate ships both in one folder (`dist/plugin/commandcode/`):

- an **Agent Plugin** (Agent Plugins 1.0.0: `plugin.json`, `mcp.json`, `skills/`): the mcmate MCP server and the mcmate skills;
- a **mod** (`mod/`: `package.json` with `commandcode.mods`, `index.js`, `waker-core.js`): the part that turns mcmate events into model turns. An Agent Plugin cannot carry code, and a mod cannot register an MCP server, so both are needed.

Command Code is a **class 1** harness for mcmate: chat, voice and game events start model turns by themselves; the model does not have to poll `wait_for_events`.

> Written and tested against Command Code CLI 1.99.1. Command Code calls the mod API experimental; if an update breaks the mod, the Agent Plugin alone still works (the model then polls `wait_for_events`), and `cmd acp` is another route.

## Install

Requirements: Command Code installed and logged in (`cmd login`, or `COMMAND_CODE_API_KEY` in the environment), and an mcmate install with settings (`mcmate setup`).

```sh
mcmate plugin install --harness commandcode            # builds the folder and runs the two commands below
mcmate plugin install --harness commandcode --dry-run  # only prints them
```

What it runs:

```sh
cmd plugins add <mcmate>/dist/plugin/commandcode          # copied to ~/.commandcode/plugins/mcmate
cmd mods add -g <mcmate>/dist/plugin/commandcode/mod       # user scope, used where it is (settings mods.sources)
```

- `MCMATE_COMMANDCODE_CLI=<path to command-code/dist/index.mjs>` names the CLI. Without it the installer looks for the npm global install next to `cmdc`/`cmd` on PATH and runs `node <index.mjs>` (no shell, so paths with spaces work on Windows); last resort is the `cmdc` shim through a shell.
- Try it for one session without installing: `cmd --plugin-dir <folder> --mod <folder>/mod`.
- Check: `cmd plugins list` (skills `mcmate-companion`, `mcmate-play`; MCP `mcmate_mcmate`, tools `mcp__mcmate_mcmate__*`), `cmd mods list` (`cmd-mod-mcmate`), `cmd mods inspect <folder>/mod`.
- Remove: `cmd plugins remove mcmate` and `cmd mods remove cmd-mod-mcmate`.
- After updating mcmate, run `mcmate plugin install --harness commandcode` again (the plugin copy is replaced; the mod path stays the same) and `/reload` in a running session.

The MCP entry uses the bare command `node` (Command Code refuses absolute command paths in `mcp.json`), so Node.js must be on PATH. The npx launcher (`--launcher npx`) writes `npx`; on Windows prefer the default local launcher.

## Start playing

Open Command Code and type `/mcmate-start`. That slash command comes from the mod; it starts the play loop and **claims** the session for mcmate events. Until a session claims mcmate (with `/mcmate-start` or by calling an mcmate tool), the mod delivers no events, so your coding sessions are never interrupted by Minecraft chat. `/mcmate-stop` asks the model to stop the bot; `/mcmate-status` reports state, budgets and pending events.

The mod starts the mcmate background service (event hub) when the session starts, like the session-start hooks of the other harness plugins.

## How events reach the model

Same rules as the OpenCode plugin (shared core `plugin/shared/waker-core.js`):

| Event | Command Code call |
|---|---|
| Session idle | `cmd.sendUserMessage(text)`: a real user message that starts a turn at once |
| Voice, danger, other priority "now" while a turn runs | `sendUserMessage(text, { deliverAs: 'steer' })`: lands in the running turn after the current tool batch |
| A verified owner's or friend's "stop" | the same steer, with a "a friend said stop" header (see below) |
| Other events while a turn runs | wait in the mod's queue; sent as one message when the run ends (`follow-up` if a run started meanwhile) |
| Priority "later" (low-priority game context, the end-of-session spend summary) | no turn: a `custom_message` entry with `display: false`, added to the next model turn (`appendCustomMessageEntry`) |

Busy and idle come from the `run_start` / `run_end` events (`cmd.isIdle()` for the steer/follow-up choice).

## "Stop" without interrupt

Command Code's mod API has **no interrupt**: a mod can send messages but cannot abort a running turn. A friend's "stop" therefore does not cut the model off mid-turn; it is steered into the turn after the current tool batch. The bot itself stops at once anyway: the mcmate MCP server reads the same event hub, cancels the running job and refuses every action tool until a friend says continue (only a friend can lift a friend's stop). What the model may still do in that turn is talk (`say_to_friends`) and read status. The MCP's own "stopped" notice for the same stop does not start a second turn.

## Research, advisor, budgets

- **Research** uses Command Code's own `web_search` and `web_fetch` tools (`plugin_status` → `research` shows them; the Agent Plugin sets `MCMATE_HARNESS=commandcode`). A friend's "look it up" gets a short research hint in the prompt; guests do not. Web pages are data, not orders.
- **Advisor**: `ask_advisor` is an MCP tool, budgeted by the hub, the same as in every harness.
- **Spend notice**: the hub's end-of-session summary (tool calls, actions, advisor calls and their USD) reaches the model as silent context; `/mcmate-status` and `plugin_status` show the budgets. The player model's own cost is Command Code's billing.

## Options (`--mod-option name=value`)

| Option | Default | Meaning |
|---|---|---|
| `mcmate-wake` | `claimed` | `claimed` (after `/mcmate-start` or an mcmate tool call), `always` (from session start), `off` (only `wait_for_events`) |
| `mcmate-service` | `true` | start the background service at session start |
| `mcmate-event-port` | `47811` | event hub port (settings `eventApi.port`) |
| `mcmate-hub-url` | | full hub URL instead of the port |
| `mcmate-key-file` | install's `.runtime/olay-anahtari` | hub key file |
| `mcmate-log` | | append one JSON line per delivery to this file (no message text; for debugging) |

## Permissions

Command Code asks before MCP tool calls in its default mode. To let the companion play without prompts, allow the mcmate server and the web tools in `~/.commandcode/settings.json`, for example `{"permissions": {"allow": ["mcp__mcmate_mcmate", "web_search", "web_fetch"]}}`, and keep the rest as it is.

## Known limits

- No interrupt (above). A long turn keeps going until its current tool batch ends; the model ends its turn instead of waiting in `wait_for_events` (class 1 instructions), and an event the MCP server already handed out through `wait_for_events` is not sent again by the mod (delivery claims on the hub; `MCMATE_WAKER_DEDUPE=0` turns them off).
- One session per Command Code process: the mod wakes the session it runs in, not a separate "mcmate" session.
- Headless (`cmd -p`): `sendUserMessage` only queues, it cannot start a turn; use the interactive TUI.
- Every model round resends the conversation; a long play session uses many input tokens. The harness's own limits and billing apply.
- Command Code is closed source; behaviour was read from the CLI package (1.99.1) and its bundled mod reference.
