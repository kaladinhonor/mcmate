**English** | [Türkçe](dsh.tr.md)

# mcmate in DeepSeek Harness (DSH)

**Recommended harness for DeepSeek models in plugin mode.** Command Code is a supported alternative ([Command Code](commandcode.md)). The plugin is written and tested with `@deepseek-ai/dsh@0.3.0-rc.4`; the accepted range is `>=0.3.0-rc.4 <0.4.0`. Installing the plugin needs `pnpm` on PATH.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`, MIT) is built from Cordis plugins. mcmate ships a DSH **bundle** (`dist/plugin/dsh/`): a Cordis plugin that wakes a session on mcmate events, the mcmate MCP server through DSH's own MCP client, and the mcmate skills. DSH is a **class 1** harness for mcmate: chat, voice and game events start model turns by themselves; the model does not have to poll `wait_for_events`.

> **Release candidate.** Written and tested against `@deepseek-ai/dsh 0.3.0-rc.4` (npm `next` tag). DSH is a developer preview and says compatibility-breaking changes will come; the bundle declares `engines.dsh: ">=0.3.0-rc.4 <0.4.0"`, so DSH refuses to load it on another minor version. Only `0.3.0-rc.4` is tested: a later `0.3.x` build is accepted but unverified, and mcmate re-checks the plugin signatures on each DSH update. `mcmate plugin install --harness dsh` reads `dsh --version` and warns when the installed DSH is outside the range. If a newer DSH breaks it, use the ACP route (`dsh acp`) or tell us.

## Install

Requirements: Node.js `^24.22.3 || >=26.13.1` (DSH's own range), DSH installed in the accepted range, best at the tested version (`npm install -g @deepseek-ai/dsh@0.3.0-rc.4`; the same build is the npm `next` tag), **pnpm on PATH** (`dsh plugin` runs pnpm in the profile folder; `npm install -g pnpm`), and an mcmate install with settings (`mcmate setup`).

```sh
mcmate plugin install --harness dsh          # builds dist/plugin/dsh and runs: dsh plugin --profile web add <folder>
mcmate plugin install --harness dsh --dry-run   # only prints the command
dsh web                                      # the Web UI with mcmate loaded
```

- `MCMATE_DSH_PROFILE=<name>` installs into another profile (for example `sdk` or a custom one); `dsh --profile <name>` then boots it.
- `MCMATE_DSH_BIN=<path to @deepseek-ai/dsh/lib/bin.js>` names the CLI. Without it the installer looks for the npm global install on PATH and runs `node <bin.js>` (no shell, so install paths with spaces work on Windows).
- By hand: `mcmate plugin build --harness dsh`, then `dsh plugin --profile web add <mcmate>/dist/plugin/dsh`. `dsh --profile web --dump-config` shows a `# == dsh-mcmate` layer. Remove with `dsh plugin --profile web remove dsh-mcmate`.

The folder is linked, not copied: rebuild it (`mcmate plugin build --harness dsh`) after updating mcmate. Like any DSH plugin, the bundle's code runs unsandboxed inside DSH.

## What the bundle contains

| Part | How DSH loads it |
|---|---|
| `package.json` | `dsh.bundle.patch: ./cordis.patch.yml`, `engines.dsh` |
| `cordis.patch.yml` | one `insert` with two rows: `mcmate` (the plugin, `./index.js`) and `mcmate-mcp` (`@deepseek-ai/dsh-mcp-client`, stdio, `mcmate mcp`, `MCMATE_HARNESS=dsh`, `MCMATE_HARNESS_CLASS=1`, `toolCallTimeoutMs: 120000` so the fallback `wait_for_events` wait never hits DSH's 60 s default) |
| `index.js`, `waker-core.js` | the Cordis plugin and mcmate's shared event -> turn rules |
| `skills/` | `mcmate-companion`, `mcmate-play`, registered on DSH's skill registry; `/mcmate-start`, `/mcmate-stop`, `/mcmate-status` are user-only skills (type them at the start of a message) |

The MCP tools appear as `mcp__mcmate__<tool>`. DSH strips environment variables whose names contain `KEY`, `PASSWORD`, `SECRET` or `TOKEN` (and all `DSH_*`) from MCP children; mcmate's MCP server needs none of them (model keys stay with DSH).

## How events reach the model

The plugin starts the mcmate background service (event hub) and reads its events. Per event (same rules as the OpenCode plugin, `plugin/shared/waker-core.js`):

| Event | DSH call |
|---|---|
| anything, session idle | `agent.followup(message)`: a new turn |
| ordinary message while a turn runs | queued; sent as one followup when `agent/status` turns `idle` |
| urgent (voice, danger, priority `now`) while a turn runs | `agent.steer(message)`: the running turn reads it at its next step, nothing is aborted |
| low-priority game context (`later`) | `agent.inject(message)`: model context without a turn; it rides the next request |
| a verified owner's or friend's "stop" (voice, Discord, chat) | `agent.cancel({ kind: 'user' })` aborts the running turn, then a short followup tells the model. The MCP server stops the bot by itself (it reads the same hub) and refuses action tools until a friend says continue; its "stopped" notice does not start a second turn. A stop typed in game chat is handled by the MCP server, which forwards the notice. |

Budget and spending notices arrive the same way as in OpenCode: `plugin_status` shows the hourly tool/action/advisor budgets, refused calls return the budget codes, and the session summary at the end comes as a hub event (added without a turn).

**Which session.** Plugin option `session`: `auto` (default) = the session that last called an mcmate MCP tool or ran `/mcmate-start`; else the newest session titled "mcmate"; else a new session titled "mcmate" (Web profile; created in the plugin's `cwd`, default the directory DSH started in). `dedicated` = always the "mcmate" session (`/mcmate-start` makes the current session that one). Any other value = that session ID. Unrelated sessions are never prompted. Profiles without the Web session controller (`sdk`, `acp`) cannot create sessions: run `/mcmate-start` (or any mcmate tool) in a session first; events wait in the queue until then.

## Options

Override the `mcmate` row from your profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`). A patch replaces the whole `config`, so restate every key you need:

```yaml
- id: mcmate
  config:
    session: dedicated        # auto | dedicated | <session id>
    cwd: /path/for/new/mcmate/sessions
    startService: true        # false: the event hub is started elsewhere
    deliverEvents: true       # false: no wake-ups, the model polls wait_for_events
    eventPort: 47811          # or hubUrl: http://127.0.0.1:47811
    debug: false              # true: delivery problems on stderr
```

To pass extra settings to the MCP server (for example `MCMATE_CONFIG`), override the `mcmate-mcp` row the same way and copy its `command`, `args` and `env` from the generated `cordis.patch.yml`.

## Model

Any DSH model route works. DeepSeek: sign in or set a DeepSeek API key in **Settings → Models**. An OpenAI-compatible gateway is a custom provider (Settings → Models → Add model provider → Custom model API, or in the profile patch):

```yaml
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        apiKeyEnv: MY_GATEWAY_API_KEY      # read from DSH's environment, never written here
        api: openai-completions
        baseURL: https://gateway.example/v1
        compat: { maxTokensField: max_tokens }
        models:
          - id: deepseek-v4-flash
```

## Research

The model uses DSH's own web tools (no mcmate web code): `web_fetch` is built in (public HTTP(S) only); `web_search` needs a search provider: a DeepSeek account sign-in or `DEEPSEEK_API_KEY` (DeepSeek Search API), or another provider chosen in **Settings → Web search**. Without one, the model says it cannot search instead of inventing. `plugin_status` shows this as `research` (`MCMATE_HARNESS=dsh`).

## Verified

2026-12-18 with `@deepseek-ai/dsh 0.3.0-rc.4` on Windows, DeepSeek V4.1 Flash through an OpenAI-compatible gateway, real event hub and the real `mcmate mcp` (no game connection):

- `dsh --profile sdk` (JSON-RPC): a hub event on an idle session started a turn in about 0.3 s; `say_to_friends` reached the channel bridge; a `later` event started no turn and reached the model with the next request; an urgent voice message while `wait_for_events` ran was steered into the same turn; a friend's "dur" ended the running turn at once (`aborted`, cause `user`) and the stop prompt followed; the MCP server's own stop notice reached the hub; the skill catalog listed `mcmate-companion` and `mcmate-play`, and `/mcmate-status` ran `connection_status` and `plugin_status`. 0 tool errors.
- `dsh --profile web` with no session open: the plugin created one session titled "mcmate", woke it, and reused it for the next event.

## Known limits

- Release-candidate API: `followup`, `steer`, `inject`, `cancel` and the event names are read from the installed DSH source and may change.
- `dsh headless "<task>"` answers one task and exits, so nothing can wake it later; use `dsh web` (or `dsh --profile sdk` from your own client).
- Sessions without a live agent are resumed through the Web session controller; in other profiles the plugin only reaches sessions that are open in the process.
- A steered message reaches the model at the next step boundary: during a long tool call (for example `wait_for_events`) it waits for that call (the MCP server also returns `wait_for_events` early on the same event). In class 1 the model ends its turn instead of waiting, and `wait_for_events` returns at once while the plugin polls the hub; an event is delivered once, either as a prompt or from `wait_for_events`.
- Not verified yet: a live game session with a Minecraft server (planned next).
