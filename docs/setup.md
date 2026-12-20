**English** | [Türkçe](setup.tr.md)

# Setup

`mcmate setup` asks a few questions and writes your settings. You can run it again at any time, or change a single setting with `mcmate config`.

## Requirements

- Node.js 24 or newer. Git is needed only to [install from source](#install-from-source-for-developers). The Discord voice channel needs Node.js 24.17 or newer (see [Local voice prerequisites](#local-voice-prerequisites)).
- Windows, Linux or macOS.
- A Minecraft: Java Edition server where you may run a bot (your own local server is best for a first try).
- A separate Minecraft account for the bot. Never use your main account.
- At least one model provider: an API key, a local Ollama, or an opt-in subscription login (see [Providers and models](providers.md)).

## Install from npm

There are three ways to install it.

Try it. Nothing stays installed except npm's cached copy:

```sh
npx mcmate setup          # runs the wizard
npx mcmate start
```

Keep it:

```sh
npm i -g mcmate
mcmate setup
mcmate start
```

Install it into a folder. This is the command the npm website shows on every package page:

```sh
npm i mcmate
npx mcmate setup
npx mcmate start
npx mcmate doctor
```

Run these from that folder. Settings and data still go to the user data folder, as with a global install, never into the project folder. In such an install, `mcmate update` prints the command to run in that folder (`npm i mcmate@latest`) instead of running it. `mcmate --version` (or `-v`) prints the installed version.

The commands in the rest of this guide are written `npx mcmate ...`, which works in a source checkout, in a folder install and with `npx`. After `npm i -g mcmate`, write `mcmate ...` instead.

- **One package.** `mcmate` is a single npm package of about 17 MB packed (about 160 MB unpacked). The patched Minecraft 26.3 protocol stack is already inside it: nothing is built on your computer and mcmate itself has no install script. Only Java Edition data is included.
- **Nothing is written into the package folder.** Settings, logs and data go to your user data folder (see [Data folder of an npm or npx install](#data-folder-of-an-npm-or-npx-install)).
- **Voice needs no install script.** Opus comes from `opusscript` (libopus compiled to WebAssembly). The only native voice module is `sherpa-onnx-node` (local speech-to-text), an optional dependency that comes as a prebuilt package for your platform. If it cannot be installed, mcmate still installs, local speech-to-text stays off and `mcmate doctor` says so. If `mcmate doctor` says a voice module cannot be loaded, reinstall (`npm i -g mcmate`, or `npm i mcmate` in the folder).
- **Opus cost.** We measured decoding 60 s of 48 kHz stereo audio at 0.35 % of real time with `opusscript` and 0.26 % with the old native `@discordjs/opus`; encoding took 1.32 % and 1.24 %. Both use libopus, so the sound quality is the same.

## Known install warnings

npm may print these during install. None of them means mcmate is broken.

- **`npm warn EBADENGINE ... @discordjs/voice ... required: { node: '>=24.17.0' }`** on Node older than 24.17. Only the Discord voice channel needs Node 24.17; the rest runs on Node 24. `mcmate setup` and `mcmate doctor` say it when a Discord voice channel is configured, and `mcmate start` refuses to start with voice on an older Node. Fix: update Node to 24.17 or newer. mcmate's own `engines` stays `>=24` on purpose: raising it would add a second EBADENGINE line without removing this one, and would wrongly tell text-only users they cannot run it.
- **`npm warn deprecated` for a `@discordjs/voice` 1.0.0-dev build ("This version is deprecated").** mcmate pins a development build of the Discord voice library. The stable 0.19.2 also supports DAVE (Discord's end-to-end voice encryption), but its receive path hands frames it cannot decrypt yet to the Opus decoder and does not handle a session downgrade. The development build drops such frames and handles the downgrade, and mcmate listens to speech. discord.js marks every development build deprecated as soon as a newer one is published, so this warning is expected. It does not mean the build is broken.
- **`npm audit`** should report no findings for mcmate's own packages. Findings that name other packages in the same folder belong to those packages. Never run `npm audit fix --force` on an mcmate install: npm may offer to "fix" by installing mcmate 0.0.1, an old placeholder release, which is a downgrade.
- **`npm notice New major version of npm available`** is npm's own notice. It is unrelated to mcmate.
- **PowerShell: "npx.ps1 cannot be loaded because running scripts is disabled on this system"** (also for `npm`). This is Windows' default script policy, not mcmate. Type `npx.cmd mcmate` (and `npm.cmd`) in PowerShell, or use the Command Prompt (cmd), where `npx mcmate` works as is.

## Install from source (for developers)

Use this to work on mcmate itself or to run a commit that is not released. Everything stays in the checkout.

```sh
git clone https://github.com/kaladinhonor/mcmate.git
cd mcmate
npm run vendor:stack
npm ci --include=dev
npm run build
npx mcmate setup
```

`npm run bootstrap` runs `vendor:stack`, `npm ci --include=dev` and `npm run build` in one step. The patched Minecraft 26.3 protocol stack is built from source here. Inside the clone, `npx mcmate` runs the clone's own CLI and downloads nothing. If a voice module fails to load, run `npm install` in the clone; no voice module needs a build or an install script. A clone that still has `@discordjs/opus` installed from an older checkout keeps working: prism-media prefers it.

## Run the wizard

The first `mcmate` (or `npx mcmate`) without a command offers the setup when there is no settings file yet. The question is "Start the setup now?" and takes one key: `y` or `n`, and Enter means yes. Yes starts the wizard; no prints the command for later (`mcmate setup` after `npm i -g`, else `npx mcmate setup`). `mcmate start` without settings makes the same offer; without a terminal (a script, a service) it stops with an error that names the setup command. With settings, or without a terminal, `mcmate` alone prints the help as before. npm itself prints nothing after the install: npm hides the output of install scripts and mcmate deliberately has none.

The wizard has 6 steps. Each step has a header ("Step 2/6: ...") and one sentence that says what it is for. You choose from lists with the arrow keys and Enter. A yes/no question takes one key (`y` or `n`). Enter keeps the marked default. Ctrl+C quits at any point with "Setup cancelled. Nothing was saved." and writes nothing. If the wizard's screen library cannot be loaded, it falls back to plain line prompts with the same questions.

This is a short run on Windows. The fake key was refused by Anthropic, and "Keep this key anyway" was chosen. Lines with "…" are left out here.

```text
┌  mcmate setup
│
│  6 short steps. Use the arrow keys and Enter; Enter keeps the marked choice. Ctrl+C quits without
│  saving anything.
│
…
◇  Step 2/6: AI model provider
│  The bot thinks with an AI model. Choose where it comes from; an Anthropic key works best.
│
◇  Which AI should the bot use?
│  Anthropic (Claude) API key
│
●  Get your Anthropic key here: https://console.anthropic.com/settings/keys
│
◇  Paste your Anthropic API key (hidden; Enter = I will add it to .env later)
│  ▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪▪
│
▲  Anthropic refused this key (HTTP 401). It may be copied incompletely, deleted, or out of credit.
│
◇  What now?
│  Keep this key anyway
│
…
◇  Summary ─────────────────────────────────────────────────────────╮
│  Language           English                                       │
│  AI                 Anthropic · sk-ant-…ZZZZ                      │
│  Player model       claude-haiku-5-5                              │
│  Advisor model      claude-sonnet-5-5                             │
│  Monthly limit      $25                                           │
│  Server             127.0.0.1:25565 · version detected · offline  │
│  Bot name           MateBot                                       │
│  Owner              Steve                                         │
│  Idle               It plays on its own                           │
├───────────────────────────────────────────────────────────────────╯
◇  Save these settings?
│  Yes
│
◆  Saved settings to <settings folder>\config.json.
●  Secrets file <settings folder>\.env (owner-only permissions) now lists: ANTHROPIC_API_KEY. Values
│   are never printed; fill in any empty ones there.
…
└  Done. Next: npx mcmate start (check first with npx mcmate doctor).
```

### Questions

1. **Language**: English (default) or Türkçe. mcmate is English unless a language is chosen explicitly: this answer (`language` in the settings file), `--lang` or `MCMATE_LANG`. The operating system language is not used. It sets the language of the wizard, the command line and the bot's chat, and also of the model-free "stop" reply, the game event texts of the MCP server and the supervisor's model-free notifications.
2. **AI provider**: the Anthropic API key is marked as recommended. The list also has OpenAI, Gemini, OpenRouter, Ollama on this computer, a monthly coding plan, an AI tool you already use (experimental), a subscription login (experimental; it shows a risk warning and needs you to type `I understand`) and any OpenAI-compatible server (see [Providers and models](providers.md)).
   - **Your key.** The wizard asks for the key itself and hides it: you see one mask character for every character you type or paste. It is saved under the standard variable name (for example `ANTHROPIC_API_KEY`) in the install's `.env` file and is never shown again.
   - **Free check.** The key is checked through the provider's model list. That is not a model call and costs nothing. If the provider refuses the key, you can paste it again, keep it anyway or skip it. Without a network connection the key is saved anyway, and `mcmate doctor` checks it later.
   - **Wrong text.** If you type the key's *name* from the provider's website instead of the key, you get a clear message.
3. **Models**: a list for the *player* (acts in the game and is called often) and one for the *advisor* (plans bigger jobs). The recommended model is marked and a one-line note tells the cost. "Another model" lets you type a model name. For a paid API key the wizard also asks for a **monthly spending limit**: No limit, $10, $25, $50, $100 or Other amount. The bot pauses when the limit is reached (see [Budgets and limits](#budgets-and-limits)).
4. **Minecraft server**: on this computer (with a port) or an address. The version is detected when the bot connects, or you type it. Then the account type:
   - **Premium (Microsoft account)**: the wizard offers to sign in right after saving and to open the browser. The code link is clickable in terminals that support it (see [Microsoft login](#microsoft-login)).
   - **Offline**: no account is needed. The wizard asks the bot's name and whether the server has a password plugin (`/register`, `/login`). If it has, see "Login plugin" below.
   - **Login plugin**: the wizard never asks for the password. It adds an empty line to `.env` for you to fill in. mcmate does not apply this setting yet: the MCP server reads the login password only from the file named by `SERVER_LOGIN_PASSWORD_FILE` in its profile (see [Settings that are not applied yet](#settings-that-are-not-applied-yet)).
   - **Owner's permission**: for a server that is not on your own machine, the wizard asks whether the server owner allows bots. Yes is saved with a timestamp for that address and port (`server.ownerPermission`), so `mcmate start` does not need `--real` for that server. If you later change the address or the port, the permission no longer applies by itself: run `mcmate setup` again (or start once with `--real` when the saved permission names no port, as in older settings). No means the bot will not join it.
5. **You and the bot**: your Minecraft name (the bot never logs in with it), friends with their roles, and what the bot does when nobody gives it a task: it plays on its own (recommended, `autonomy.enabled`) or it waits for messages. Playing on its own costs more model calls; the limits still apply. To turn it off later: `mcmate config set autonomy.enabled false`, or `"autonomy": false` in an answers file.
6. **Extras** (all optional):
   - **Discord bot**: you paste the bot token (hidden). The server and channel IDs come with a one-line "how to copy an ID" help.
   - **Voice**: pick the voice language from a list. If local voice parts are missing, the wizard offers to download the speech model `seda-v0.2` (about 67 MB, CC BY-SA 4.0, size and SHA-256 are checked) and to set up the Python speech-output environment after saving. You can do it later with `mcmate voice install`.
   - **Advanced settings**: only here you find the environment variable names for keys, Discord and the login password, the harness command, the hourly call and USD limits, the daily USD limit and another provider for the advisor. If you paste a key into a name field here, it is masked and the wizard offers to save it as the key. The old hourly budget questions are not in the main flow any more.

At the end the wizard shows a summary box with the key masked and asks "Save these settings?". After saving it lists the files it wrote, runs the downloads (see [Downloads](#downloads)), offers the voice download if you chose voice, and prints one last line: "Done. Next: npx mcmate start (check first with npx mcmate doctor)." (`mcmate start` and `mcmate doctor` after a global install). With a Microsoft account, sign in the bot once with `mcmate login --microsoft` if you did not do it in the wizard.

`mcmate doctor` is plainer now. Having no monthly limit is an info line, not a warning, and each message says what to do.

### Voice install

```sh
npx mcmate voice install          # asks first
npx mcmate voice install --yes    # no question, for scripts and runs without a terminal
```

`mcmate voice install` downloads and sets up the local voice parts that are still missing: the speech model `seda-v0.2` and the Python speech-output environment. It tells you when voice is not turned on in your settings or when nothing is missing. See [Local voice prerequisites](#local-voice-prerequisites).

### Microsoft login

```sh
npx mcmate login --microsoft
```

mcmate shows a direct sign-in link that already holds a one-time code (clickable in terminals that support links; in the setup it also offers to open the browser), and the code and the Microsoft address separately in case the page asks. Sign in with the bot's Microsoft account yourself; the password never passes through mcmate. The tokens are cached in `data/ms-cache/` (change it with `server.microsoftLogin.cacheDir` or `MCMATE_MS_CACHE_DIR`) and refreshed automatically, so the code is needed only once. A relative cache folder is relative to the install folder. With a Microsoft account `server.username` names the cache files, so changing it needs a new sign-in. The bot's in-game name is written to `data/minecraft-name.txt`. mcmate signs in as the official Minecraft Java client; that client does not use Xbox title verification, so it is switched off.

### Non-interactive setup

For scripts and tests, put the answers in a JSON file:

```json
{
  "language": "en",
  "providers": [
    { "preset": "anthropic" },
    { "preset": "openrouter", "apiKeyEnv": "OPENROUTER_API_KEY" }
  ],
  "roles": {
    "player": { "provider": "anthropic", "model": "auto" },
    "advisor": { "provider": "openrouter", "model": "auto" }
  },
  "server": { "host": "127.0.0.1", "port": 25565, "auth": "offline", "username": "MateBot" },
  "botName": "Mate",
  "owner": { "minecraftName": "Owner" },
  "friends": [{ "minecraftName": "Alice" }],
  "voice": { "enabled": false },
  "autonomy": true,
  "budget": { "maxCallsPerHour": 400, "maxUsdPerHour": 2 }
}
```

For a server with a login plugin, a Microsoft account and the owner's permission, extend `server` like this (`ownerPermission` is `true` or the server address typed again, and is saved for this address and port; a permission object that names another server is refused; `microsoftLoginNow` starts the device-code login right after the settings are written):

```json
{
  "server": {
    "host": "play.example.org", "auth": "microsoft",
    "loginPlugin": { "passwordEnv": "MCMATE_LOGIN_PASSWORD" },
    "ownerPermission": "play.example.org"
  },
  "microsoftLoginNow": false
}
```

```sh
npx mcmate setup --answers answers.json
```

The answers file keeps the same format as before, so older files still work. An existing settings file is kept unless you add `--force`. A subscription-login preset in an answers file also needs `"acceptRisk": "I understand"`. Avoid putting keys in answers files; add them to `.env` instead.

### Downloads

At its end, the setup (the wizard and `--answers` alike) prints a list of downloads and runs them:

```
Downloads:
  - Minecraft knowledge pack (game data + ~200 wiki pages), about 1-3 minutes. Skip: --skip-knowledge
```

The knowledge pack is the game data of the server's Minecraft version and the core pages of minecraft.wiki, stored on your computer in `data/knowledge/` for the bot's `minecraft_lookup` tool. `npx mcmate setup --skip-knowledge` skips it; `npx mcmate knowledge update` downloads it later. A download that fails is reported and does not fail the setup. The wizard shows the progress: percent, megabytes, speed and time left. See [Minecraft knowledge library](knowledge.md). If you chose local voice and parts are missing, the wizard also offers the voice download (see [Voice install](#voice-install)).

## Where settings are stored

Settings and data live in the install's **root folder**. Where it is depends on how mcmate was installed:

| Install | Root folder |
|---|---|
| Source checkout (git clone) | The checkout itself, as always. |
| `npm i -g mcmate`, or `npx mcmate` | Your user data folder (see [below](#data-folder-of-an-npm-or-npx-install)). |
| Either, with `--root` or `MCMATE_ROOT` | The folder you name. |

| File | Content |
|---|---|
| `config.json` | All settings, English keys, `"version": 1`. Holds only the *names* of the variables that contain keys. |
| `config.local.json` | Optional local override; used instead of `config.json` when it exists. |
| `.env` | Secret values (API keys, Discord token). Written with owner-only permissions: mode 600 on Linux and macOS; on Windows mcmate tries to reduce the file's access list to the current user with `icacls` (best effort: if that step fails, `mcmate setup` prints a warning and the file keeps the permissions of its folder). Never commit it. |
| `.runtime/` | Model catalog cache, process state, the cache of the update check (`update-check.json`). |
| `data/` | Bot notes and local databases, the spend ledger, the Microsoft login cache and the bot's game name. |
| `data/knowledge/` | The Minecraft knowledge library: game data and wiki pages, downloaded or generated on your computer (see [Minecraft knowledge library](knowledge.md)). You can delete it; `mcmate knowledge update` downloads it again. |
| `data/logs/` | Logs: `supervisor/`, `mcp/` and `sessions/` (session summaries). |
| `data/voice/` | Voice models, cache and recordings, the text-to-speech Python environment and its log. |
| `bot/` | The bot's working folder and memory database. Your own `CLAUDE.md`, `mcp-profiles.json` or `notifications.json` here replace the copy that comes with the package. |

`MCMATE_ROOT` and `MCMATE_CONFIG` (or `--root` and `--config`) point mcmate to another install folder or settings file. `--root` wins over `MCMATE_ROOT`. In a source checkout the logs, voice files and bot folder keep their usual places inside the checkout.

### Data folder of an npm or npx install

A packaged install never writes into its own folder (inside `node_modules`). Without `--root` or `MCMATE_ROOT`, its root folder is:

| System | Root folder |
|---|---|
| Windows | `%APPDATA%\mcmate` |
| macOS | `~/Library/Application Support/mcmate` |
| Linux | `$XDG_DATA_HOME/mcmate`, or `~/.local/share/mcmate` when `XDG_DATA_HOME` is not set |

`mcmate setup` creates the folder. `mcmate doctor` prints the folder in use. Updating or removing the package leaves it alone, so your settings survive an update (see [Uninstall](#uninstall) to delete it). `mcmate service install` writes the folder into the service definition, so the service finds the same settings.

## Change settings later

```sh
npx mcmate config                       # list all settings
npx mcmate config get server.port
npx mcmate config set server.port 25566
npx mcmate config set roles.player.model auto
npx mcmate models refresh               # update the model lists
```

Values are read as JSON when possible (`25566`, `true`, `["a","b"]`), otherwise as text. Every change is checked against the settings schema and refused if it would make the file invalid. Keys that look like secrets (`apiKey`, `token`, `password`) are refused: put the value in `.env` and store the variable name (`apiKeyEnv`). When the settings schema cannot be loaded (the supervisor package is not built), `config set` writes nothing; run `npm run build` first.

## Start, stop and check

```sh
npx mcmate doctor             # Node, settings, keys present, logins, ports, vendor patches
npx mcmate doctor --json      # the same as JSON (variable names and yes/no only, never a value)
npx mcmate start              # runs the supervisor in this terminal
npx mcmate start --detach     # runs it in the background; output goes to .runtime/logs/
npx mcmate status             # processes, supervisor health, provider of each role, channels
npx mcmate logs --lines 100   # end of the newest log file
npx mcmate logs --follow      # keep printing new lines (Ctrl+C to stop)
npx mcmate stop               # stops only what mcmate started
```

- `doctor` changes nothing. It checks that the variable of each provider key is set, never prints the value. A spend ledger (`data/spend-ledger.json`) that is damaged or cannot be read is an error: repair the file, or move it away (the totals then continue from `data/spend-ledger.json.bak` when that copy is readable; delete both files to restart from zero). `--quick` skips the vendor patch check; `--real` also requires the owner's permission for a remote server. When the wizard recorded the owner's permission for that server, `mcmate start` does not need `--real`. `start` runs the same checks first and refuses to start on an error unless you add `--force`.
- `doctor` also shows how mcmate was installed (kind, code folder and settings folder), whether a newer release exists, and whether the optional native voice modules load. A module that cannot be loaded is reported with the command that fixes it; when voice is not configured, nothing is missing yet.
- `start` records the process in `.runtime/mcmate-processes.json`. `stop` asks the supervisor to shut down cleanly and, if needed, stops its process tree, but only after checking that the recorded process is still ours (same process ID, same program, same script). A process ID that now belongs to another program is never touched. `stop` waits for the safe quit, the session summary and the session-end hook before it stops the process tree (at least 150 seconds; `MCMATE_STOP_GRACE_SEC` sets another time), and a second `stop` during that wait does not cut it short.
- `start` in this terminal also starts the voice bridge when a channel is configured, and stops that bridge again when the supervisor exits. With `--detach` or as a service, the bridge stops with `mcmate stop`; it also closes itself when the supervisor process it was started for is gone (`MCMATE_BRIDGE_OWNER_WATCH=0` turns that off).
- `logs --file NAME` picks the newest log file whose name contains `NAME` (`logs --file mcp` shows the MCP server's log); `logs --delete --days 14` deletes older log files, the MCP server's logs included.

## Voice settings

All voice settings are in `config.json` under `voice` (and `budgets`); keys are not, they stay in `.env` (see below). Defaults keep everything local. What the local models need is in [Local voice prerequisites](#local-voice-prerequisites).

| Setting | Default | Meaning |
|---|---|---|
| `voice.provider` | `local` | `local` (on-device speech-to-text and text-to-speech), `cloud-free` (Gemini speech-to-text + Google Cloud Chirp 3 HD text-to-speech) or `cloud-paid` (ElevenLabs Scribe + Flash). |
| `voice.wake.mode` | `kws` | `kws` (a small local keyword spotter listens, the full speech model only runs after a wake word), `text` (transcribe everything, then match the name) or `both`. With a cloud provider, `text` and `both` send all speech in the channel to that provider. |
| `voice.idleUnloadMin` | `10` | Minutes without speech in the voice channel before the local models leave memory. `0` keeps them loaded. While a person is in the bot's voice channel, the wake-word and speech-to-text models load as soon as they join, so the first wake answer is not delayed; when the channel is empty they unload after about 60 seconds. `MCMATE_VOICE_WARM_ON_JOIN=0` restores load-on-first-speech. |
| `budgets.voiceUsd` | none | Monthly cap in US dollars for cloud voice. The month is the UTC calendar month; `MCMATE_TIMEZONE` does not change it. The cap is strict: the cost of a call is reserved before the call, a call that would pass the cap is not made, and a call that ends unclear (time-out, server error) is counted at its estimated price. At the cap the bridge switches to the local models and says so in `/health` (`provider.maliyet`). |
| `voice.cloud.acceptFreeTierDataUse` | `false` | Must be `true` before `cloud-free` turns on (see warning below). |
| `voice.cloud.sttModel`, `ttsVoice`, `elevenlabsVoiceId`, `timeouts`, `pricing` | documented defaults | Model and voice names, timeouts (speech-to-text 8 s, text-to-speech 10 s) and price overrides for the cost counter. |

**Free-tier warning.** On the free Gemini tier, content you send (here: the voice channel's audio) may be used by Google to improve its products. Tell everyone in the voice channel before you enable `cloud-free`. mcmate refuses to start it until you set `voice.cloud.acceptFreeTierDataUse` to `true`, and stays on the local models with a warning.

**Keys.** Keys never go in `config.json`. Put them in the install's `.env` file: `GEMINI_API_KEY` and `GOOGLE_TTS_API_KEY` for `cloud-free`, `ELEVENLABS_API_KEY` for `cloud-paid`. `mcmate start` passes the voice bridge only the tokens of the open channels (Discord if the Discord channel is open, Telegram if Telegram is open) and the keys of the selected voice provider. If a key is missing, the bridge still starts on the local models, but `/health` shows `provider.error` and the log has a warning (there is no silent fallback). On any cloud error or timeout a single request falls back to the local models; the counters are in `/health` under `provider`. The cost ledger is `.runtime/voice-cost.json` (one entry per UTC month); prices default to the public list prices and can be overridden in `voice.cloud.pricing`. If that file is damaged or cannot be written while a cap is set, cloud voice stops and the local models are used: repair or delete the file (deleting resets this month's total) and restart the bridge.

The Google Cloud text-to-speech call sends the key in the `x-goog-api-key` header. Whether your Google project accepts an API key for that service (some set-ups only allow OAuth) is not verified here: if it answers 401/403, the bridge reports it and uses the local voice.

## Local voice prerequisites

Voice is optional. Text channels (Discord text, Telegram, the web panel) need none of this. Model files are not part of the repository or the download. `mcmate voice install` (or the wizard, right after saving) downloads the speech model and sets up the Python environment; you keep their license terms ([THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), section F).

| Part | Where it goes | What is needed |
|---|---|---|
| Speech-to-text model `seda-v0.2` (Turkish) | `packages/voice/modeller/seda-v0.2/` | `encoder.int8.onnx`, `decoder.onnx`, `joiner.int8.onnx`, `tokens.txt` |
| Wake-word model (`voice.wake.model`, default `seda-v0.2`: the same folder as above) | `packages/voice/modeller/kws/<model folder>/` for `gigaspeech-3.3M` and `zh-en-3M` | The encoder, decoder, joiner and `tokens.txt` files of that model; `mcmate doctor` lists the exact names that are missing |
| Local text-to-speech (Python) | `packages/voice/tts/.venv` | A virtual environment with the packages of `packages/voice/tts/requirements.lock.txt` |
| Node.js for the Discord voice channel | — | Node 24.17 or newer (the rest of mcmate needs Node 24) |

`@discordjs/voice` is pinned to a development build on purpose. The stable 0.19.2 has a DAVE decryption bug (joining a channel that already has people in it can end in `DecryptionFailed`, with no recovery), and the fix exists only in the development line. mcmate will move to the stable 1.0 when it is released. npm marks the pinned build as deprecated and may print a warning when you install; that is expected.

Create the text-to-speech environment from the install folder:

```sh
python3 -m venv packages/voice/tts/.venv                  # Windows: py -3 -m venv packages\voice\tts\.venv
packages/voice/tts/.venv/bin/python -m pip install -r packages/voice/tts/requirements.lock.txt --extra-index-url https://download.pytorch.org/whl/cpu
# Windows: packages\voice\tts\.venv\Scripts\python.exe -m pip install -r packages\voice\tts\requirements.lock.txt --extra-index-url https://download.pytorch.org/whl/cpu
```

The lock file pins the CPU build of PyTorch (`torch==...+cpu`). That build is published on the PyTorch package index, not on PyPI, so the command adds that index with `--extra-index-url`.

The text-to-speech service keeps its model and caches under `packages/voice/modeller/` (`hf/`, `cache/`), not in your home directory.

`mcmate doctor` checks all of this without loading a model and prints one line per part (the names below are the `id` values of `mcmate doctor --json`):

| Line | Meaning |
|---|---|
| voice.stt | The local speech-to-text model is installed, or which files are missing in which folder. |
| voice.kws | The wake-word model is installed, or what is missing. An error (not a warning) when the voice provider uses cloud speech-to-text, the wake mode is `kws`, the wake-word model is missing and the Discord voice channel is configured. |
| voice.tts | The Python environment and the text-to-speech script exist, or the two commands that create them. |
| voice.cloud | For a cloud provider: the keys are set and, for `cloud-free`, the consent is given; otherwise the names of the missing variables. |
| node.voice | Node is too old for the Discord voice channel: update Node to 24.17 or newer. Discord text needs `channels.discord.voiceChannelId` as well, so removing that ID, like setting `channels.discord.enabled` to `false`, turns Discord off completely, text included. |

`MCMATE_DOCTOR_VOICE_ASSETS=0` skips the four voice lines.

What happens when something is missing:

- **No speech-to-text model:** the bridge still starts and the text channels work; the bot does not listen in the voice channel. `MCMATE_STT_REQUIRED=1` restores the old behaviour (the bridge exits).
- **Cloud provider, wake mode `kws`, no wake-word model:** the cloud provider is **not** switched to listening to everything. The bridge listens with the local speech-to-text model when it is installed, otherwise voice input stays off. With `voice.wake.mode` set to `text` or `both`, all speech in the channel goes to the cloud provider; choose that only when everybody in the channel agrees. `MCMATE_VOICE_KWS_FALLBACK=text` restores the old behaviour.
- **Local text-to-speech fails:** the answer is sent as text. The bridge does not switch to the online `edge-tts` voice on its own, because that sends the answer text to an online Microsoft service. `MCMATE_TTS_EDGE_FALLBACK=1` turns that fallback on; set it only if you accept that.
- **Cloud voice** (`voice.provider` `cloud-free` or `cloud-paid`): the keys come from the environment (`.env`), never from `config.json`. Custom addresses in `voice.cloud.endpoints` must use `https`; plain `http` is accepted for loopback addresses only (`MCMATE_VOICE_CLOUD_ALLOW_HTTP=1` lifts that).
- **Language:** cloud speech uses `voice.language`, else `language` (`en` when neither is set); `voice.cloud.languageCode` and `voice.cloud.ttsLanguageCode` win over both. Voice in 0.1.0 is Turkish first: the local speech-to-text model and the spoken voice commands (join the voice channel, leave it, stop) are Turkish; the short fixed answers exist in Turkish and English.

The supervisor sends spoken answers to the bridge with `POST /say`. The bridge accepts that request only with the install's local event key in the `x-mcmate-event-key` header; mcmate's own processes send it.

## Run as a service

```sh
npx mcmate service install --dry-run   # show the files and commands first
npx mcmate service install
npx mcmate service status
npx mcmate service uninstall
```

| System | What is created |
|---|---|
| Windows | A launcher in `.runtime/service/` and a per-user Task Scheduler task that runs at log on (`schtasks`). |
| Linux | A systemd user unit `~/.config/systemd/user/mcmate.service`; lingering is enabled so it starts at boot. |
| macOS | A launch agent `~/Library/LaunchAgents/io.github.mcmate.plist` (runs at log in). |

## Budgets and limits

| Setting | Default | What it limits |
|---|---|---|
| `budgets.player.maxCallsPerHour`, `budgets.player.maxUsdPerHour` | 400 calls, no money limit | The player's model calls and cost per hour. At the limit the bot stops acting on its own; requests from verified friends are still answered up to the next row's limit. |
| `budgets.human.maxCallsPerHour`, `budgets.human.maxUsdPerHour` | 1.5 times the player limit | The hourly total including friends' requests. At this limit everything waits until the hour has room again; a friend who asks gets a short "out of quota" answer without a model. `MCMATE_HOURLY_HUMAN=0`: the player limit stops everything at once (old behaviour). |
| `budgets.dailyUsd`, `budgets.monthlyUsd` | none | Money per day and per month for the models (player, advisor, researcher), counted in `data/spend-ledger.json` with the day and month of `MCMATE_TIMEZONE`. Cloud voice is not part of these totals; it has its own cap, `budgets.voiceUsd`. A model with no known price counts as 0 in these totals and the log says so; with such a model only the call limits stop it. In plugin mode the external harness's own model spend is not counted. |
| `budgets.onLimit` | `pause` | What happens at the daily or monthly limit: `pause` starts no new turn until the day or month changes; `stop` stops the supervisor. |
| `advisor.budgetPerHour`, `advisor.maxUsdPerHour` | see `mcmate config` | Advisor calls and advisor cost per hour; above it the advisor is skipped. |
| `budgets.voiceUsd` | none | Cloud voice per UTC month, counted in its own ledger and not included in the daily and monthly totals above (see [Voice settings](#voice-settings)). |
| `playHours` | none (always) | The hours in which a new turn may start. A running turn finishes and the bot stays connected; play hours are not a session length limit. |
| `session.maxTurnsPerQuery` | 200 | How many model round trips one player turn may take, so a runaway chain of tool calls ends. `0` removes the limit (the supervisor prints a warning at start). `MCMATE_PLAYER_MAX_TURNS=0` restores the old behaviour (no limit). |

- **During a turn.** The daily and monthly budgets are also checked while a turn runs: the cost of every model call is estimated from the list price and the turn is cut when a limit is reached. A player behind the translation gateway is checked before each call to the provider. A harness player (OpenCode, Codex CLI) is not estimated during a turn: its cost is counted when the turn ends, and the hourly call limit is what stops a long turn. The same holds for a model that is not a Claude model and has no list price in mcmate's table: there is no estimate during the turn, and the log says so once (`butce_tahmin_yok`). A turn that ends without a result (stopped, cut, ended by an error) has its estimate written to the ledger. `MCMATE_BUDGET_MIDTURN=0` checks finished turns only (old behaviour).
- **A ledger that cannot be trusted stops paid turns.** When `data/spend-ledger.json` cannot be read, is damaged or cannot be written while a daily or monthly budget is set, no new paid turn starts. A damaged file is kept as `spend-ledger.json.corrupt-<time>` and the last good copy (`spend-ledger.json.bak`) takes its place; without a usable copy, repair the file. When the file is missing and the copy can be read, the totals start from the copy; to reset the totals, delete both files. `MCMATE_LEDGER_FAIL_OPEN=1` treats a bad file as an empty ledger again.
- **Who is told.** When a limit is reached, the shared channel gets a short text without amounts. The text with the amounts goes only to the owner, as a private Discord message, when the owner has a Discord id in `people[]`. The private message needs a voice bridge of this release: with an older bridge still running, only the short text goes out and the log has a `bildirim_ozel_yok` line, so restart the bridge after an update. `MCMATE_BUDGET_NOTICE_LEGACY=1` restores the single text with the amount.
- **What it costs.** The cost per hour, token use and memory we measured in development runs are on the [Measurements](measurements.md) page. They are single runs, not a promise.

## Environment variables and plugin mode limits

In plugin mode the MCP server applies safe zones, play hours and the hourly tool-call limit. The daily and monthly money budgets (`budgets.dailyUsd`, `budgets.monthlyUsd`) limit only the advisor (`ask_advisor`) there: mcmate records that spend in the same ledger and stops the advisor at the limit, but the harness pays for the player model and mcmate cannot see or limit that cost. The Discord coordinate mask (`privacy.coordinates.discord`, default `true` = allowed) works in both modes: with `false` the voice bridge replaces coordinates in every Discord text, private message and spoken reply with a short marker, and the quick "where are you" answer declines. The rule is pattern based (the same as for game chat): a position written out in words is not caught. Restart the bridge after changing it. <!-- claim: setting=privacy.coordinates.discord standalone=applied plugin=applied -->

The table below lists the variables you are most likely to need. The switches that restore a default this release changed, and the older switches that affect safety, are in [Environment switches](flags.md); that page is not a list of every variable the code reads.

| Variable | Effect |
|---|---|
| `MCMATE_COLAB_STATE_DIR`, `MCMATE_COLAB_SAVE_MIN`, `MCMATE_COLAB_MAX_HOURS`, `MCMATE_COLAB_KEEP` | Colab mode: the state folder, the minutes between saves (default 5), the hours until the bot stops (default 11.5) and the number of snapshots kept (default 3). See [Google Colab](colab.md); the snapshots on Drive are not encrypted, read the warning at the top of that page first. |
| `MCMATE_KNOWLEDGE_DIR`, `MCMATE_KNOWLEDGE_OFFLINE`, `MCMATE_JAVA` | Knowledge library: its folder (default `data/knowledge`, relative to the install folder), `1` = `minecraft_lookup` answers from the local library only and never contacts minecraft.wiki, and the Java program for the game data generator. See [Minecraft knowledge library](knowledge.md). |
| `MCMATE_TIMEZONE` | IANA time zone for play hours and for the day and month of the supervisor's spend ledger (default: the system zone). The voice cost ledger does not use it: its month is the UTC month. |
| `MCMATE_SAFE_ZONES=0` | Ignore `safeZones` (old behaviour). |
| `MCMATE_RUNTIME_POLICY=0` | Standalone: do not apply play hours, budgets and zones at run time (old behaviour; the warning is still printed). |
| `MCMATE_PROFILE_ONLY=1` | Ignore the server saved by `mcmate setup`; use the profile in `mcp-profiles.json` only. |
| `MCMATE_SETTINGS_SERVER=1` | Private layout only: apply the saved server like the open-source layout does. |
| `MCMATE_OWNER_IMPLICIT=0` | Do not add the owner to `people[]` automatically. |
| `MCMATE_GRANT_LIMITS` | Set by mcmate (JSON): the narrowing from `permissions.grant`, with which the MCP can only narrow its built-in `grant_permission` limits, and always `granters`, the people who hold `grantAccess` (see "Roles" below). In plugin mode a missing or empty `granters` list means nobody may grant. |
| `MCMATE_PLAY_HOURS` | Set by mcmate from `playHours` (JSON) for plugin mode. A value that cannot be read closes the gate: action tools are refused until the setting is fixed (`MCMATE_PLAY_HOURS_INVALID_OPEN=1` treats it as "always open" again). |
| `MCMATE_COORDS_GAME_CHAT` | Set by mcmate from `privacy.coordinates.gameChat` (`1` allowed, `0` blocked; a value you set yourself allows coordinates only when it is `1`, `true`, `yes` or `on`); the strict profile blocks coordinates in game chat, with a pattern filter (see [Limits of the protections](#limits-of-the-protections)). When the setting is not written, the default is blocked, in standalone and in plugin mode. |

### Settings that are not applied yet

These settings are in the settings file and are accepted, but mcmate does not use them yet. mcmate prints a warning at start when one of them has a value other than the default. They stay in the schema so that an existing settings file keeps working.

| Setting | What happens instead |
|---|---|
| `server.loginPlugin.kind`, `server.loginPlugin.passwordEnv` | The MCP server reads the login password only from the file named by `SERVER_LOGIN_PASSWORD_FILE` in its profile. |
| `logging.retentionDays` | Logs are not deleted automatically; use `mcmate logs --delete --days N`. |
| `notifications` | Notification settings are not implemented yet. |
| `voice.stt.model` | The voice bridge uses its built-in speech-to-text model. |
| `voice.stt.corrections` | The voice bridge always applies its own corrections. |
| `voice.tts.engine`, `voice.tts.url` | The voice bridge uses its built-in text-to-speech. |
| `plugins` | External plugins are not loaded (see [mcmate plugins](plugins.md)). |
| `persona` | Standalone mode does not add the persona to the player prompt yet; plugin mode applies it. |

<!-- claim: setting=server.loginPlugin.kind standalone=unapplied plugin=unapplied --> <!-- claim: setting=server.loginPlugin.passwordEnv standalone=unapplied plugin=unapplied --> <!-- claim: setting=logging.retentionDays standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.stt.model standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.stt.corrections standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.tts.engine standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.tts.url standalone=unapplied plugin=unapplied -->

## Security and the environment of child processes

mcmate runs several processes (the supervisor, the voice bridge, the MCP server, the event hub in plugin mode, the model's own CLI, the text-to-speech service). Each one gets only the part of the environment that its job needs.

- **Keys go only to the process that uses them.** `mcmate start` merges `.env` with the shell environment and then selects per process: the supervisor gets the API keys of the providers that a role uses; the voice bridge gets only the tokens of the open channels and the keys of the selected voice provider (`cloud-free` only after `voice.cloud.acceptFreeTierDataUse` is `true`); in plugin mode the event hub gets the advisor provider's key; the MCP server gets no API key and no chat token (of the secrets it gets only mcmate's own local event keys). A provider that no role points to does not get its key passed on.
- **Names that look like secrets are dropped by default.** A variable whose name contains `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD` or `CREDENTIAL`, has `PAT` or `KEY` as a word of its own, or ends in `KEY` or `KEYS`, does not reach a child process unless that process is the one that uses it. `TOKENS` and `TOKENIZ...` are not read as `TOKEN`, so limits such as `MAX_THINKING_TOKENS` pass, and so does a secret you store under a name like `MY_TOKENS`. The rule reads the name only: a secret under a name with none of these parts is treated as an ordinary variable. A key under a name of your own passes only when the settings name it (`apiKeyEnv` on a provider, `tokenEnv` on a channel), and then only to the process that uses it. On Windows the names are compared without regard to case.
- **Host markers are removed.** When you start mcmate from inside a desktop app, an editor extension or a remote session, that host leaves marker variables in the environment. They are not passed on, so the model's CLI cannot switch to the host's login. Variables that would switch the Claude child process to another provider or login (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` and the names that belong to them) are not passed to it either: the bot uses the provider in its settings only, and running it through those cloud platforms is not a supported setup.
- **Isolated Claude settings folder.** With an API key, a custom `baseUrl` or the translation gateway, the Claude child process uses `.runtime/claude-config` in the install folder and never sees the Claude login of your user profile. With the opt-in Claude subscription login it uses the profile's own folder, because that is where the login lives. `MCMATE_CLAUDE_CONFIG_DIR=home` restores the old behaviour; an absolute path selects another folder. After the update a saved session of an API-key or gateway player does not resume on the first start, because its transcript is not in the new folder.
- **The secrets file.** `.env` is written with owner-only permissions: mode 600 on Linux and macOS; on Windows mcmate tries to reduce its access list to the current user with `icacls`. That step is best effort: if it fails, the file keeps the permissions it inherits from its folder and `mcmate setup` prints a warning at its end, so check the file yourself then (`MCMATE_ENV_ACL=0` skips the step). When it works, Windows' own `SYSTEM` and `Administrators` entries can stay on the list next to yours; no other account keeps access. The event hub key in `.runtime/` is written with mode 600; on Windows it relies on the permissions of the folder it is in.
- **"Stop".** A verified friend's "stop" cancels the running action without a model. After it, the bot cannot start a new action until that model turn has ended or a verified friend asks for something new; looking around, chat, notes and the tools that cancel or revoke keep working. A greeting, a short acknowledgement ("ok", "yes"), the bot's name alone, another "stop" or a "quit" is not such a request. The short reply ("Stopped." / "Durdum.") follows `language`.
- **Permission locks.** The locks of the supervisor (giving items away, force-dropping a protected item, the GUI lock of the strict profile, the build area limit, building while a plan is awaited) apply to every input form that `run_skill` accepts; a form the MCP server would not accept is refused.
- **Wrong login trap.** When the player is set up with an API key, a custom `baseUrl` or the gateway but an answer shows that a subscription login paid for the call, the supervisor cuts the turn, closes the gate like a budget limit and tells the owner. The trap watches the player's answers only: the advisor, the researcher and the plugin-mode advisor are protected by the two points above (host markers, isolated settings folder) and have no such check while they run. `MCMATE_IDENTITY_TRAP=0` turns the trap off.
- **Saved sessions.** A saved player session is resumed only in the context it was created in (server, bot, owner, provider, login mode, system prompt). After such a change the player starts one new session. The supervisor log says why in its `oturum_devam` line (`neden`, with the names of the fields that changed, never their values); the saved record keeps only SHA-256 digests of the context. `MCMATE_SESSION_CONTEXT_CHECK=0` restores the old rule.
- **Logs.** With `privacy.persistModelTranscripts` set to `false`, the supervisor log keeps only fields from a fixed list (ids, codes, counters) per line type, and only numbers and yes/no values for line types it does not know; model text, tool inputs and people's messages are not written. `logging.level` `quiet` drops three kinds of line only: the model's own text, tool calls and tool results. What the bot says in chat, the advisor's lines and the notices are still written with their text; to keep all text out of the log, set `privacy.persistModelTranscripts` to `false`. `MCMATE_LOG_FILTER_LEGACY=1` restores the older filter, which removed known text fields only.
- **Status endpoint.** The MCP status endpoint (`GET http://127.0.0.1:47814/status`) gives the bot's position, dimension, players nearby, inventory, account name, health and food only to a request with the event key in the `x-mcmate-event-key` header (the supervisor and the voice bridge send it); without it the answer has only connection, activity, job and time fields and `limited: true`. `/health` needs no key.
- **Windows command paths.** A harness or CLI that has to be started through a `.cmd` or `.bat` file is refused when its path or an argument contains one of `" % ! & | < > ^`. Point the setting at the program's `.js` or `.exe` file instead.

The switches that loosen one of the protections above, and `MCMATE_CHILD_ENV_LEGACY=1` (every child process inherits the whole environment again; mcmate prints a warning at start while it is set), are listed with their defaults in [Environment switches](flags.md). They exist for diagnosis and for the first days after an update; do not leave them on.

### Limits of the protections

- **Privacy filters are pattern-based.** The filters for coordinates, player names, keys and tokens (game chat, notes, the knowledge library, logs) match patterns. They catch the known forms and are not an absolute block: an unusual spelling, encoding or split can get through. Reports of a way around a filter are welcome (see the [security policy](../.github/SECURITY.md)).
- **In-game identity on an offline-mode server is only a name.** An offline-mode server does not check who a player is, and the UUID of an offline-mode player comes from the name. Anyone can join under a friend's or the owner's name, and mcmate cannot tell the difference. For permissions, items and commands, use the Discord or chat identity (`discordId`, `identities`), not the in-game name.
- **Build and container protection is off by default on a local server.** In the local profile (a loopback server such as `127.0.0.1`; the profile is called `local`) the protection of builds and containers is off unless you set `PROTECTION=1` in the profile's environment in `mcp-profiles.json`. The strict profile for public servers always turns it on.

### Generated skills sandbox

The model can write a small planning function (a *generated skill*) that returns a list of steps of existing skills. mcmate runs that code only where it can isolate it.

**This sandbox is not a security boundary for untrusted code.** It separates user, network, PID and `/proc` and kills the process group with SIGKILL at the time limit, but there is no separate root filesystem. Only run code from trusted sources.

- **On Linux** the code runs in a child process started with `unshare` in a new user, network and pid namespace (at the time limit the whole group is killed with SIGKILL, so a signal handler in the code cannot outlive the limit), with a fresh `/proc`, the Node permission model (`--permission`, read access to its own file only), a heap limit of 64 MB and a time limit of 1.5 seconds. It receives its input on standard input (the observation, not the bot object) and only `PATH` and `LANG` as environment, so it holds no keys and has no network. The source may be 64 KiB, the output 1 MiB and the plan 64 steps. The plan is checked against the registered skills before any step runs.
- **On Windows and macOS, and on Linux where unprivileged user namespaces are off** (Ubuntu 24.04 with its AppArmor restriction, Docker without extra rights, Colab), generated skills are switched off: the tools answer `GENERATED_SKILLS_UNSUPPORTED`. Composite skills still work. There is no separate on/off switch; the feature is on where the start-up check passes.

What it does not guarantee:

- The Node permission model is **not a security boundary against malicious code**; the Node documentation says so. File isolation rests on it alone.
- There is no seccomp filter and no separate file system: code that gets past the permission model can read and write what your user can.
- The 64 MB limit is a limit of the JavaScript heap, not of all memory the process can use.

## Update

### Update notice

`mcmate start`, `mcmate status` and `mcmate doctor` look up the newest release and print one line when yours is older.

- At most one request a day. The answer is kept in `.runtime/update-check.json`; it times out after 2 seconds, and nothing is printed when you are offline.
- `start` never waits for the network: it shows what was kept and refreshes it in the background.
- An npm or npx install asks the npm registry; a source install asks the newest GitHub Release.
- Switch it off with `MCMATE_NO_UPDATE_CHECK=1` (any value except empty, `0`, `false`, `no` or `off`; the install's `.env` is read too) or `NO_UPDATE_NOTIFIER` (any value that is not empty). It is off by itself in CI (`CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `BUILD_NUMBER`, `RUN_ID`, `TF_BUILD`) and in tests. See [Environment switches](flags.md#update-notice).

### `mcmate update`

```sh
mcmate update             # finds out how mcmate was installed and shows what to run
mcmate update --yes       # runs it without asking
mcmate update --json      # prints only the plan or the result, as JSON
```

If the bot is running, `mcmate update` asks you to run `mcmate stop` first and does nothing else. What it does depends on the install:

| Install | `mcmate update` |
|---|---|
| npm, global | Runs `npm i -g mcmate@latest` after you confirm (the default answer is No); `--yes` skips the question. Without a terminal and without `--yes` it only prints the command. |
| npm, inside a project (`npm i mcmate`) | Prints `npm i mcmate@latest` to run in that folder instead of running it. |
| `npx` | Suggests `npx mcmate@latest`. |
| Git checkout | Runs `git pull --ff-only` and `npm run bootstrap`. With local changes it runs nothing and tells you. |
| Source folder without git (unpacked archive) | Points to the newest Release page. |

Check the result with `mcmate doctor`. Your settings and data are not touched. Voice needs no install script any more, so an update needs no extra npm setting for it.

### Upgrading from 0.1.0

- Stop mcmate before you update and start it again afterwards, so that the voice bridge, the event hub and the MCP server all run the new version.
- If you use a harness plugin, install it again the way you installed it (see [Harness plugins](plugins/README.md)): the installed copy keeps the old waker until you do.
- `grant_permission`: the `friend` role alone no longer lets a person grant permissions. Give the people who should grant `grantAccess` in `people[].permissions` (the owner always may). The request has to come through Discord, voice or a chat channel, so in plugin mode a channel bridge must run.
- Old environment variable names, the old local key headers and the switches marked *Deprecated* in [Environment switches](flags.md) still work and print one warning line each; removed switches are ignored with a warning. The tables are on that page.
- The tool names the model sees changed (`ask_advisor`, `schematic_*`), so a saved player session starts fresh once after the update. If you keep your own copy of the player prompt (your own `CLAUDE.md` in the data folder, or an edited `packages/bot/CLAUDE.md`), rename the tools in it.

## Uninstall

1. Stop the bot: `mcmate stop`. If you installed the service, remove it first: `mcmate service uninstall`.
2. Remove the package: `npm rm -g mcmate`.
3. npm does not touch your settings and data. To delete them as well, delete the data folder (only after you copied anything you want to keep: it holds `.env` with your keys, notes and the knowledge library). If you used `--root` or `MCMATE_ROOT`, delete that folder instead.

```sh
# Windows (PowerShell)
Remove-Item -Recurse -Force "$env:APPDATA\mcmate"

# macOS
rm -rf ~/"Library/Application Support/mcmate"

# Linux
rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/mcmate"
```

A source checkout is removed by deleting its folder.

## Troubleshooting

- `mcmate doctor` checks the installation without changing anything; `mcmate status` and `mcmate logs` show what is running.
- `mcmate help <command>` lists the options of a command. Unknown commands get a suggestion of the closest one.
- `mcmate --lang tr <command>` or `MCMATE_LANG=tr` switches the interface language for one run. Without them and without `language` in the settings, everything is English, also on a Turkish system.
- If `npm run vendor:stack` cannot download an archive, it tries again and then names the address and the reason. Download that file yourself and pass it with `--mcdata-base <file>` (`MCMATE_VENDOR_FETCH_ATTEMPTS` sets the number of tries, 1 to 10).
- A behaviour changed after an update? [Environment switches](flags.md) lists the switches that restore the defaults this release changed.

## Docker (experimental)

The `docker/` folder has a `Dockerfile` and `compose.yaml`. The image build rebuilds the Minecraft protocol stack (`npm run vendor:stack`), installs dependencies and builds every package. Voice models are not part of the image, and models or caches placed inside the container are lost when it is removed.

1. Run `mcmate setup` once on the host and copy `config.json` into `./data/`. Put secrets in `.env` (see `.env.example`).
2. If the Minecraft server runs on the same machine, use `host.docker.internal` instead of `127.0.0.1` in `packages/bot/mcp-profiles.json`.
3. From the repository root, start it with `docker compose -f docker/compose.yaml up -d --build` and follow the log with `docker compose -f docker/compose.yaml logs -f`.

Settings, notes, the Microsoft sign-in cache and the logs (`data/logs/`, with the session summaries in `data/logs/sessions/`; `MCMATE_SESSION_SUMMARY_DIR` names another folder) are in `./data`; the bot's memory database is in the named volume `bot-data`. The container runs as user id 1000, so on Linux `./data` must be writable by that user. `compose.yaml` gives the container 3 minutes to stop (`stop_grace_period`), so the bot can leave the game safely first.

The Docker setup has not been tested end to end yet. Reports are welcome.

## Roles: owner, friends, guests

Every sender is matched to a person through `people[]`: Minecraft name (verified UUID in game), `discordId`, and
`identities` for chat channels (`telegram`, `web`). Unmatched senders are **guests**. The role decides what they may do:

| Permission | owner | trusted | friend | guest |
|---|---|---|---|---|
| chat with the bot | yes | yes | yes | yes |
| game requests (`command`, `gui`, `give`) | yes | yes | yes | no |
| "stop" (model-less) and emergency quit (`stop`, `quit`) | yes | yes | yes | no |
| ask the advisor (`advisor`) | yes | yes | yes | no |
| web research (`research`) | yes | yes | no | no |
| others' builds / area permissions (`grantAccess`) | yes | no | no | no |
| settings, budget, model, management commands (`manage`) | yes | no | no | no |

- `permissions.roles.<role>` replaces a row; `people[].permissions` adds permissions to one person (never to guests).
- The owner is `owner.minecraftName`; add the owner to `people[]` with `role: "owner"` and a `discordId` so Discord
  and chat messages are recognised as the owner. `mcmate setup` asks for it, and for each friend's role.
- A guest's "stop" reaches the bot as chat; it does not cancel anything.
- A person whose `role` is not `owner`, `trusted` or `friend` (a typo such as `Guest` or `admin` too) is a guest
  everywhere; a person without `role` is a friend.
- Build and area permissions (`grant_permission`): only the setup's owner, or a person the owner gave grantAccess, may
  grant, and only with **their own explicit permission sentence** on Discord, voice or a chat channel (the web panel
  too) in the last 5 minutes. The bot never asks for a confirmation: say it when you mean it. Sentences that open a
  permission (the code recognises them; the model does not decide):
  - "you can use the chest", "you may open the barrel", "go ahead and take it", "help yourself", "feel free to use the
    furnace", "it's yours", "permission granted", "I give you permission"
  - "sandığı kullanabilirsin", "eve girebilirsin", "izin veriyorum", "al kullan", "iznin var"

  Anything else opens nothing: small talk ("how are you?"), a greeting ("hi there"), a question ("can you use the
  chest?"), a command ("open the chest", "dig"), "stop" or "leave the game", in-game chat, and any sentence with a
  negation ("don't take it", "sandığı kullanma", "izin vermiyorum"). The permission is bound to the person who wrote
  the sentence, that channel and that message (its event id is written into the permission's note); one sentence
  covers one spot (the same x,y,z in the same dimension). When the sentence names a place the bot remembers
  (`mark_location`, for example "you can use the chest at home" with a place called "home", or "evin sandığını
  kullanabilirsin"), the permission must be at that place (within 16 blocks, same dimension). The same rule applies in
  both modes; an MCP server that a client starts directly, without `mcmate mcp` (see [MCP clients](mcp-clients.md)),
  has no people list and does not check it.
- Stopping the bot: say **`stop`** (or **`dur`**) on voice, Discord, a chat channel or in game; the bot's name may come
  before it. No model is involved. Short waits ("wait a minute", "hold on", "dur bir dakika", "biraz bekle") and
  explicit cancels of an action ("stop mining", "stop following me", "kazmayı bırak") are stops too; "don't stop",
  "sakın durma" and "keep mining" are not. Say "continue" (or "devam") to go on.
- Plugin mode uses the same people list: the event hub marks events `owner` / `friend` / `guest`. Of the table above,
  plugin mode applies the `grantAccess` row (`mcmate mcp` passes its holders to the MCP server); the other rows are not
  applied there.
