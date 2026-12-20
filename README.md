**English** | [Türkçe](README.tr.md)

# mcmate

**An AI companion that joins your Minecraft: Java Edition server as its own player, talks with you and plays alongside you, inside the limits you set.**

**Who it is for.** mcmate is for people who run their own Minecraft: Java server and are comfortable with a terminal and Node.js. It is not a one-click app yet. You need Node.js 24+ (24.17+ for Discord voice), a Minecraft: Java Edition **26.3** server (only 26.3; other versions are not supported), a separate Minecraft: Java account for the bot, and either an API key or a coding harness. The local voice models are Turkish first (speech-to-text, wake word and the local text-to-speech voices); use cloud voice for other languages.

[![CI](https://github.com/kaladinhonor/mcmate/actions/workflows/ci.yml/badge.svg)](https://github.com/kaladinhonor/mcmate/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/kaladinhonor/mcmate)](https://github.com/kaladinhonor/mcmate/releases)
[![npm](https://img.shields.io/npm/v/mcmate)](https://www.npmjs.com/package/mcmate)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Features

- **A real player, not a chat bot.** It joins as its own account, aims to move like the vanilla client and mines, builds, farms and follows you through an MCP toolset.
- **Bring any model.** A *player* model acts in the game and an *advisor* model plans bigger jobs. Anthropic is the default; OpenAI, Gemini, OpenRouter, Ollama and any OpenAI-compatible endpoint work through a local translation gateway (*experimental*).
- **No API key needed.** Let your installed OpenCode (including its free models) or Codex CLI be the player (*experimental*), or install mcmate as a plugin in your coding harness.
- **Talk to it anywhere.** In-game chat, Discord text and voice, Telegram and a local web panel. Speech-to-text and text-to-speech run locally or in the cloud.
- **Safe by default.** Owner, friend and guest roles, safe zones, play hours, an hourly budget, optional daily and monthly budgets, and a "stop" that needs no model. A model with no known price counts as 0 in the money budgets and the log says so; in plugin mode the harness's own model spend is not part of mcmate's budget.
- **Remembers.** Notes and memory shared between the standalone supervisor and plugin mode.
- **Runs where you do.** Windows, Linux and macOS, as a service, in Docker or in a Google Colab notebook (both *experimental*). The tests run on all three systems; live play has been tried on Windows and Linux, not yet on macOS. The tests run against fakes, not a live Minecraft server; the live runs we have are in [docs/measurements.md](docs/measurements.md). English and Turkish interface.

## Quick start

Requirements: Node.js 24+ (24.17+ for Discord voice), a Minecraft: Java Edition 26.3 server you are allowed to use (26.3 only), a separate Minecraft: Java account for the bot (never your main account), and a model: an API key, a local Ollama, or an installed coding harness (OpenCode / Codex CLI). Windows, Linux and macOS. Git is needed only to [install from source](#install-from-source-for-developers).

Three ways to install it:

- **Try it:** `npx mcmate setup`, then `npx mcmate start`. Nothing stays installed except npm's cached copy.
- **Keep it:** `npm i -g mcmate`, then `mcmate setup` and `mcmate start`.
- **Installed into a folder** with `npm i mcmate` (the command the npm website shows): run it from that folder with `npx mcmate setup`, `npx mcmate start` and `npx mcmate doctor`. Settings and data still go to the user data folder, never into the project folder.

After installing, type `npx mcmate` (or `mcmate` after `npm i -g`): with no settings yet it offers to start the setup. Run `mcmate setup` again any time later. mcmate speaks English unless you choose Turkish (the setup's language question, `--lang tr` or `MCMATE_LANG=tr`).

`mcmate setup` is a wizard with 6 short steps: language, AI provider and key, models, the Minecraft server, you and the bot, extras (Discord, voice). Use the arrow keys and Enter; Enter keeps the marked choice; Ctrl+C quits and saves nothing. A short run looks like this ("…" marks lines left out here):

```text
┌  mcmate setup
│
…
◇  Step 2/6: AI model provider
│  The bot thinks with an AI model. Choose where it comes from; an Anthropic key works best.
│
◇  Which AI should the bot use?
│  Anthropic (Claude) API key
│
◇  Paste your Anthropic API key (hidden; Enter = I will add it to .env later)
│  ▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪
│
…
◇  Summary ───────────────────────────────────────────────────────╮
│  AI                 Anthropic · sk-ant-…ZZZZ                     │
│  Monthly limit      $25                                          │
│  Server             127.0.0.1:25565 · version detected · offline │
├──────────────────────────────────────────────────────────────────╯
◇  Save these settings?
│  Yes
│
◆  Saved settings to <settings folder>\config.json.
…
└  Done. Next: npx mcmate start (check first with npx mcmate doctor).
```

The key is hidden while you type and saved only in the install's `.env` file. Details, including `mcmate voice install` for local voice: [docs/setup.md](docs/setup.md).

`mcmate --version` (or `-v`) prints the installed version. `mcmate doctor` checks the installation, `mcmate status` shows what runs, `mcmate stop` stops everything, `mcmate update` updates mcmate. Details: [docs/setup.md](docs/setup.md).

The npm package is about 17 MB (about 160 MB unpacked) and carries the patched Minecraft 26.3 protocol stack ready to run: nothing is built on your computer and mcmate itself has no install script. It never writes into its own folder. Your settings and data go to your user data folder: `%APPDATA%\mcmate` on Windows, `~/Library/Application Support/mcmate` on macOS, `$XDG_DATA_HOME/mcmate` (else `~/.local/share/mcmate`) on Linux; `--root` or `MCMATE_ROOT` picks another folder ([where settings are stored](docs/setup.md#where-settings-are-stored)). `mcmate start`, `status` and `doctor` tell you when a newer release exists, at most once a day and never while the bot starts; `MCMATE_NO_UPDATE_CHECK=1` turns that off ([update](docs/setup.md#update)).

Voice needs no install script. Opus comes from `opusscript` (libopus compiled to WebAssembly). The one native voice module, `sherpa-onnx-node` (local speech-to-text), is optional and comes as a prebuilt package for your platform. If `mcmate doctor` says a voice module cannot be loaded, reinstall: `npm i -g mcmate`, or `npm i mcmate` in the folder. Warnings that npm may print during install are explained in [Known install warnings](docs/setup.md#known-install-warnings).

## Install from source (for developers)

Use this to work on mcmate itself or to run a commit that is not released. Everything stays in the checkout: settings, data and logs. It needs Node.js 24+ and Git.

```sh
git clone https://github.com/kaladinhonor/mcmate.git && cd mcmate
npm run bootstrap     # builds the pinned 26.3 protocol stack, installs and compiles
npx mcmate setup      # language, model per role, server, bot name, owner and friends
npx mcmate start
```

`npx mcmate doctor` checks the installation, `npx mcmate status` shows what runs, `npx mcmate stop` stops everything. The bot needs a patched Minecraft 26.3 protocol stack that `npm run bootstrap` builds from source. Inside the clone, `npx mcmate` runs the clone's own CLI (nothing is downloaded); `node tools/cli.mjs` does the same. Update a checkout with `mcmate update` (it runs `git pull --ff-only` and `npm run bootstrap`). Details: [docs/setup.md](docs/setup.md#install-from-source-for-developers).

## Ways to play

| | Standalone (`mcmate start`) | Plugin mode |
|---|---|---|
| Who thinks | mcmate's player loop (Claude Agent SDK) with the provider you chose, or your installed harness driven headless | The model of your harness session |
| What mcmate adds | Event queue, Discord / voice / Telegram, memory, advisor, budgets, "stop" | MCP tools, skills (persona, rules, how to play), memory, event queue, tool limits, "stop" |
| Best for | Unattended play, voice replies, real servers | Playing with the harness you already use, on your own local server |

Plugin mode applies safe zones, the hourly tool-call limit and play hours (the MCP action gate). The daily and monthly money budgets (`budgets.dailyUsd`, `budgets.monthlyUsd`) limit only what mcmate itself spends there, which is the advisor (`ask_advisor`): the harness pays for the player model and mcmate cannot see that cost. The Discord coordinate mask (`privacy.coordinates.discord` set to `false`) works in both modes: the voice bridge removes coordinates from every Discord message and spoken reply. <!-- claim: setting=privacy.coordinates.discord standalone=applied plugin=applied --> Details and environment variables: [docs/setup.md](docs/setup.md#environment-variables-and-plugin-mode-limits); the switches that restore a default this release changed: [docs/flags.md](docs/flags.md).

**Harnesses.** A *wake class* says how game and chat events reach the model: class 1, the plugin pushes them into the session itself; class 2, mcmate drives the harness from outside through one ACP client; class 3, the model polls with `wait_for_events`.

| Harness | Plugin | Wake class today | Player driver (standalone) |
|---|---|---|---|
| Claude Code | yes | 1 with Channels (research preview, interactive sessions), else 3 | Default loop (API key or opt-in Claude login) |
| OpenCode | yes | 1, plugin `session.prompt` (*experimental*) | `opencode-serve` (*experimental*) |
| Codex CLI | yes | 3 (class 2 is planned) | `codex-app-server` (*experimental*, tested against a simulated server) |
| Antigravity, Gemini CLI, Cursor | yes | 3 (class 2 is planned) | — |
| Any other MCP client (VS Code, Zed, Warp, …) | MCP config | 3 | — |
| DeepSeek Harness (recommended for DeepSeek models; written and tested with `@deepseek-ai/dsh` `0.3.0-rc.4`, accepted range `>=0.3.0-rc.4 <0.4.0`; needs `pnpm`; *experimental*, DSH is a developer preview) | yes | 1 | — |
| Command Code (supported alternative for DeepSeek models; no interrupt; *experimental*, Command Code calls its mod API experimental) | yes | 1 | — |
| Amp, Copilot CLI, Pi, Crush | planned | 1 (planned) | — |

**Providers.** Anthropic (default), OpenAI, Google Gemini, OpenRouter, Ollama, any OpenAI-compatible endpoint, and opt-in subscription logins (ChatGPT, Claude, GitHub Copilot). A subscription login may violate the provider's terms of service, and the risk is yours ([details](docs/providers.md#subscription-logins-opt-in)). Non-Anthropic players are *experimental*. See [docs/providers.md](docs/providers.md).

## How it works

```mermaid
flowchart LR
  you["You: game chat, Discord, voice, Telegram, web"] --> sup
  subgraph sup["mcmate supervisor"]
    q["event queue, roles, budgets, stop"]
  end
  sup <--> player["player model<br/>(Agent SDK, gateway or harness)"]
  sup <--> advisor["advisor model"]
  player --> mcp["mcmate MCP server<br/>skills, physics, memory"]
  harness["harness plugin<br/>(Claude Code, OpenCode, Codex, ...)"] --> mcp
  mcp --> mc[("Minecraft server")]
```

## Docs

- [Setup](docs/setup.md): install, wizard, where data is stored, update, uninstall, voice prerequisites, security, service, Docker, roles
- [Google Colab](docs/colab.md): run the bot in a Colab notebook with its state saved to Google Drive (*experimental*; the snapshots on Drive are not encrypted and hold sign-in tokens)
- [Minecraft knowledge library](docs/knowledge.md): game data and minecraft.wiki pages kept on your computer, so the bot looks facts up locally instead of guessing
- [Measurements](docs/measurements.md): what we measured (cost, time, memory, voice latency), where and how, and what we did not measure
- [Environment switches](docs/flags.md): the switches that restore a default this release changed, and the older ones that affect safety
- [Providers and models](docs/providers.md): API keys, local models, subscription logins, harness as player
- [Harness plugins](docs/plugins/README.md): Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor
- [MCP clients](docs/mcp-clients.md) · [Chat channels](docs/channels.md) · [mcmate plugins](docs/plugins.md) (providers, channels, speech, skills)
- [Changelog](CHANGELOG.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Safety & fair play

- Run the bot only where you have permission (your own server, or one whose rules allow bots), and give it **its own** Minecraft account.
- It aims to move like the vanilla client and never tries to evade anti-cheat; pull requests that add evasion are declined. One known difference: right after it stops moving it sends one extra position packet, where the vanilla client would wait for its once-a-second update. Movement is tested with GrimAC on the maintainers' own servers; other anti-cheat plugins are untested.
- Only the owner changes settings, budgets and models. Say **`stop`** (or `dur`) to stop the bot. A verified friend's "stop" is handled without a model: it cancels the running action, and in standalone mode the bot starts no new action until that turn has ended or a friend asks for something new. A guest's "stop" is only chat. In plugin mode the MCP server refuses action tools after a stop; whether the running model turn is also cut depends on the harness (see [Harness plugins](docs/plugins/README.md)).

## Contributing

Bug reports, test reports and pull requests are welcome. Read [CONTRIBUTING](.github/CONTRIBUTING.md), the [code of conduct](.github/CODE_OF_CONDUCT.md) and the [security policy](.github/SECURITY.md).

## License

[MIT](LICENSE). Third-party code and its licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Standalone mode (`mcmate start`) depends on the Claude Agent SDK, which npm installs and which has its own, non-MIT terms. In plugin mode the MCP server does not load it; only the advisor code of the background service does. Model weights are not part of this repository.

**Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.**
