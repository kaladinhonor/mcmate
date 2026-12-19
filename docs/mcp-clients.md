**English** | [Türkçe](mcp-clients.tr.md)

# Connecting MCP clients

The Minecraft body of mcmate is an MCP server (stdio transport). Any MCP client can drive the bot with its tools: observe the world, run skills, query the inventory, cancel an action.

The MCP server on its own is **not** the player loop. It gives tools to another AI. The full companion (player + advisor, voice, chat channels, budgets, permissions) is the supervisor started with `mcmate start`. Connect an MCP client directly when you want to use your own assistant as the brain, or to try the tools.

## Before you start

1. Build once: `npm run bootstrap` (builds the pinned protocol stack, then `npm ci --include=dev` and `npm run build`; `npm ci` alone fails on a fresh clone).
2. Use a server where you are allowed to run a bot (your own local server is best for trying it).
3. Pick the server name `mcmate`. Avoid `-` and `_` in server names: some clients split names at those characters.

## Environment variables

| Variable | Meaning | Default |
|---|---|---|
| `MINECRAFT_HOST` | server address | `127.0.0.1` |
| `MINECRAFT_PORT` | server port | `25565` |
| `MINECRAFT_USERNAME` | bot account name (offline mode) | `Agent` |
| `MINECRAFT_AUTH` | `offline` or `microsoft` | `offline` |
| `MINECRAFT_VERSION` | game version | detected |
| `AGENT_DB` | path of the bot's memory database | `./data/agent.sqlite` |
| `MCP_TOOL_PROFILE` | `fast` exposes a smaller tool set (same as `--fast`) | full |

For a Microsoft account run `mcmate login` first. Never use your own main account for the bot, and never share an account between people.

## Start it with `mcmate mcp`

Instead of calling `mcp-server.js` yourself, a client can run the `mcmate mcp` command. It reads your mcmate settings (bot name, friends, notes folder, language) and starts the same MCP server over stdio in **plugin mode**: the fast tool profile, the plugin tools (for example `wait_for_events` and `stop_playing`) and the plugin limits (safe zones, play hours, the hourly tool-call limit). It accepts only a local (loopback) server; the real server profile is refused. Started directly, without `mcmate mcp`, the server has no people list, so `grant_permission` is not tied to a person's request. See [Harness plugins](plugins/README.md) for what plugin mode adds.

```sh
mcmate mcp --dry-run          # print the launch plan, start nothing
mcmate mcp --profile NAME     # use another profile from mcp-profiles.json
mcmate mcp --no-connect       # do not connect to Minecraft (for tools/list)
```

In a client's config use `"command": "mcmate", "args": ["mcp"]` after `npm i -g mcmate`, or `"command": "npx", "args": ["-y", "mcmate", "mcp"]` for a packaged install. In a clone use `node /path/to/mcmate/tools/cli.mjs mcp`.

## Client configuration

Ready-to-copy files are in [`config/mcp-clients/`](../config/mcp-clients/). Replace `/path/to/mcmate` with your install path (on Windows use forward slashes, e.g. `C:/apps/mcmate`).

| Client | Where | Example |
|---|---|---|
| Claude Desktop | Settings → Developer → Edit Config (`claude_desktop_config.json`) | `mcp-servers.json` |
| Claude Code | `claude mcp add --scope project mcmate -- node /path/to/mcmate/packages/mcp/dist/mcp-server.js`, or `.mcp.json` in the project | `mcp-servers.json` |
| OpenAI Codex CLI | `~/.codex/config.toml` | `codex-config.toml` |
| Gemini CLI | `~/.gemini/settings.json` or `.gemini/settings.json` | `gemini-settings.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` or `<workspace>/.agents/mcp_config.json` | `antigravity-mcp_config.json` |
| Cursor | `.cursor/mcp.json` or `~/.cursor/mcp.json` | `mcp-servers.json` |
| VS Code (Copilot) | `.mcp.json` in the workspace (the older `.vscode/mcp.json` is deprecated) | `mcp-servers.json` |

Client file locations change often; check your client's MCP documentation if a path does not work.

## Compatibility notes

- **Protocol:** stdio transport. The server uses the official MCP TypeScript SDK and works with clients that use the standard initialize handshake.
- **Tool names:** all tools are `snake_case` and at most 64 characters, so they pass every client's naming rules. Skill ids such as `building.build_house` are arguments of `run_skill`, not tool names.
- **Long-running skills:** some skills run for minutes. Raise the client's tool timeout: Codex `tool_timeout_sec = 300`, Gemini CLI `"timeout": 600000` (ms), Antigravity `"timeoutSeconds": 600`.
- **Gemini models:** Gemini accepts only a subset of JSON Schema and works best with 10 to 20 active tools. Use `--fast` (or `MCP_TOOL_PROFILE=fast`) and, if needed, the client's tool filter (`includeTools` in Gemini CLI, `enabledTools` in Antigravity).
- **Stopping:** call `cancel_action` to stop the current action. The supervisor's "stop" command does the same without a model call. Pausing or interrupting the client's own loop does **not** stop the bot: a skill or background job that is already running keeps going in the MCP server. To stop it, the model must call `cancel_action`; in plugin mode (`mcmate mcp`) it can also call `stop_playing`, which cancels the running job and stops the action tools until `resume_playing` (a stop from a friend cannot be lifted that way).

## Troubleshooting

- `NOT_CONNECTED`: the bot is not in the game yet; check host, port and version, then call a status tool again.
- `AUTH_REQUIRED`: run `mcmate login` for Microsoft accounts.
- Nothing happens in the client: start the server by hand (`node packages/mcp/dist/mcp-server.js`) and read its error output.
