**English** | [Türkçe](providers.tr.md)

# Providers and models

mcmate talks to language models through *providers*. Each role picks its own provider and model, so you can mix them, for example a fast cheap player model and a stronger advisor.

## Roles

| Role | Job | Needs |
|---|---|---|
| `player` | Acts in the game: reads chat, calls tools, moves the bot. | Tool calling, a long context, low latency. |
| `advisor` | Plans bigger jobs (builds, farms, trips) when asked or when the player is stuck. | Strong reasoning. |
| `researcher` | Optional; looks things up for the advisor. | Web access helps. |
| `summarizer` | Optional; shortens long histories. | Cheap and fast. |

The player always runs in the Claude Agent SDK loop (events, interrupt, compaction, memory, budgets). With a `claude-agent` provider (an Anthropic API key, or the opt-in Claude login) the SDK talks to Anthropic directly. With an OpenAI-compatible provider, or the ChatGPT / Copilot subscription logins, the supervisor starts a local translation gateway (loopback only, random token) that turns the SDK's Anthropic Messages requests into Chat Completions calls on that provider. This path is **experimental**: `mcmate doctor` shows a warning, tool calling quality depends on the model, and the model must be a concrete name (not `auto`). CLI-subprocess providers cannot drive the player; `mcmate doctor` reports an error and the supervisor refuses to start. It never falls back to another login silently.

Through the gateway, every model the SDK asks for (including small side-task models) maps to the configured player model. To send some names elsewhere, set `MCMATE_PLAYER_MODEL_ALIASES` to a JSON object such as `{"haiku":"gpt-5-mini"}` (keys `haiku`, `sonnet`, `opus`, `small` or exact requested names). `MCMATE_GATEWAY_MAX_TOKENS` caps the output tokens sent upstream for providers with a lower limit. Costs come from the provider's reported price or the catalog price; when neither is known only the hourly call limit applies.

## API-key providers

Choose these in `mcmate setup`. The settings store only the *name* of the environment variable; the key goes to `.env`.

| Preset | Variable | Where to get a key |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | Anthropic Console |
| `openai` | `OPENAI_API_KEY` | OpenAI Platform |
| `gemini` | `GEMINI_API_KEY` | Google AI Studio |
| `openrouter` | `OPENROUTER_API_KEY` | openrouter.ai, one key for many vendors |
| `custom` | `CUSTOM_API_KEY` | Any OpenAI-compatible endpoint; you give the base URL |

### Subscription plans with an API

These plans give you an API key and an OpenAI-compatible endpoint, so they work like any API-key provider. The preset fills in the base URL; check the provider's documentation if it has changed and edit `providers.<id>.baseUrl`.

| Preset | Variable | Base URL |
|---|---|---|
| `commandcode` | `COMMANDCODE_API_KEY` | `https://api.commandcode.ai/provider/v1` |
| `opencode-zen` | `OPENCODE_API_KEY` | `https://opencode.ai/zen/v1` |
| `opencode-go` | `OPENCODE_API_KEY` | `https://opencode.ai/zen/go/v1` |
| `openrouter` | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |
| `zai` | `ZAI_API_KEY` | `https://api.z.ai/api/coding/paas/v4` (Z.ai coding plan) |
| `kimi` | `KIMI_API_KEY` | `https://api.kimi.com/coding/v1` (Kimi Code plan; for the Moonshot platform API use `custom` with `https://api.moonshot.ai/v1`) |
| `minimax` | `MINIMAX_API_KEY` | `https://api.minimax.io/v1` |

Subscription plans often do not report a price per call. mcmate then counts calls instead of money, so keep the hourly call limit (`budgets.player.maxCallsPerHour`) low.

## Reaction speed of non-Anthropic players

Some models chain many tool calls in one turn (measured with DeepSeek: 10-56 calls, a turn takes 1.5-4 minutes). A friend's message would then wait for the running step. For a non-Anthropic player mcmate turns on three settings by default; a Claude player keeps the old behaviour.

| Setting (`session.pace`) | Default | What it does |
|---|---|---|
| `urgentPreempt` | `true` | A verified friend's message (Discord text, chat channel, verified in-game whisper or mention) that arrives during a running turn ends that turn at once and is answered first. Voice messages always do this. |
| `maxToolsPerTurn` | `12` | After this many tool calls the model is told to finish the turn briefly. `0` turns it off. |
| `maxTurnSec` | `150` | A turn that runs longer is ended and continues in a new turn. `0` turns it off. |
| `advisorTimeoutSec` | `90` | Advisor timeout for a non-Anthropic advisor. The larger of this and `advisor.timeoutSec` is used. |

Provider presets may set their own values (`pace` in the preset file); `session.pace` wins over the preset. If the advisor times out or fails on a friend's request, the player gets a short note and plans the request itself. Environment switches: `MCMATE_PACE=0` turns all of it off; `MCMATE_URGENT_PREEMPT`, `MCMATE_TURN_MAX_TOOLS`, `MCMATE_TURN_MAX_SEC` and `MCMATE_ADVISOR_TIMEOUT_SEC` override single values.

If the advisor role cannot be resolved (for example `roles.advisor.provider` names a provider that is not defined), the advisor is off: the supervisor prints `advisor disabled: role configuration error` with the reason and makes no advisor call. It does not fall back to the Claude login of the machine (`MCMATE_ADVISOR_ROLE_FALLBACK=1` restores that fallback).

Web research by the advisor (web search, page reading, blueprint downloads) needs a Claude advisor. With another advisor provider, research requests use the normal planning path. The researcher may only read `https` addresses on the default port, and mcmate refuses local and private addresses after resolving the name itself; the connection is then made by the Agent SDK, which resolves the name again on its own.

## Local models (Ollama)

Install Ollama, pull a model with tool support, and choose the `ollama` preset. No key is needed; the default address is `http://127.0.0.1:11434/v1`.

## Choosing models

- `mcmate models refresh` downloads the model list of every configured provider and caches it in `.runtime/models-cache.json`. `mcmate models list` shows the cache without network access.
- `model: "auto"` picks the recommended model for the role from the catalog (context size, tool support, price, recency). With an Anthropic API key or the Claude login and an empty catalog (no `mcmate models refresh` yet), the player gets `claude-haiku-5-5` and the advisor `claude-sonnet-5-5`; the supervisor log names the choice.
- A fixed id (for example `roles.advisor.model`) always wins over `auto`. `autoUpgrade: true` moves a fixed id to newer versions of the same family.

```sh
npx mcmate config set roles.player.model auto
npx mcmate config set roles.advisor.provider openrouter
```

## Subscription logins (opt-in)

Some providers can also be used with your own chat subscription instead of an API key. These logins are **off by default**. When you choose one, in `mcmate setup` or with `mcmate login --provider <id>`, mcmate shows this warning:

> This may violate the provider's terms of service. The risk is yours. Do not share the subscription or use it excessively.

The login is turned on only after you type `I understand`. mcmate records `providers.<id>.subscriptionLogin: { "acceptedRisk": true, "acceptedAt": "<time>" }`. Tokens stay in a local file with owner-only permissions (plain text, not encrypted); mcmate does not write them to logs on purpose, but its log filters are pattern-based and not an absolute block (see [Limits of the protections](setup.md#limits-of-the-protections)), and `mcmate doctor` only says whether one exists. For 24/7 or multi-user use, an API key is recommended. These presets are marked experimental.

| Preset | Login | Adapter |
|---|---|---|
| `claude-subscription` | Your Claude subscription through the official Claude Code CLI login. | `claude-agent` (`auth: "claude-login"`) |
| `chatgpt-subscription` | The official "Sign in with ChatGPT". | `chatgpt-login` |
| `copilot-subscription` | Your GitHub Copilot subscription. | `copilot-login` |

Sign in with:

```sh
npx mcmate login --provider chatgpt-subscription
npx mcmate login --provider copilot-subscription
npx mcmate login --provider claude-subscription   # only checks that the Claude Code login exists
```

If the login is not turned on yet, the command shows the warning first and asks for `I understand` (scripts can pass `--accept-risk "I understand"`). Nothing is sent to the provider before that. Signing in needs you at an interactive terminal; without one, only your consent is saved.

Tokens are stored as plain text in `secrets/subscriptions.json` in the install folder (git-ignored, owner-only permissions; set `MCMATE_SECRETS_FILE` to use another path). Anyone who can read that file can use the logins. If the file is damaged, mcmate keeps it as `subscriptions.json.corrupt-<time>` and starts a new one, so you sign in again. Error messages are built to carry only the HTTP status and a known error code, not a token or the provider's response text. Subscription calls report no price (`costSource: "unknown"`), so only the call limits apply.

### Sign in with ChatGPT

`mcmate login --provider chatgpt-subscription` prints an address. Open it in your browser and sign in with your own ChatGPT Plus or Pro account; the browser returns to `http://localhost:1455/auth/callback` on the same machine. On a remote host, forward that port first (for example `ssh -L 1455:localhost:1455 <host>`). mcmate refreshes the token on its own. The sign-in uses the public client id of the official Codex CLI, which is built into mcmate.

Model calls go to the Responses endpoint that ChatGPT subscriptions use (`https://chatgpt.com/backend-api/codex`), with tool calls for the bot's actions. Pick a model your plan offers, for example `gpt-5.5`. Use it for personal play only; do not share the account. Subscription limits apply.

### Claude subscription

Run `claude` once and log in with the official Claude Code CLI. mcmate uses that login and never reads or copies the token. `mcmate login --provider claude-subscription` only tells you whether the Claude Code login was found.

### GitHub Copilot

`mcmate login --provider copilot-subscription` prints a GitHub address and a short code. Open the address, enter the code and approve. mcmate stores the GitHub token and swaps it for a short-lived Copilot token, renewed before it expires. Model calls use Copilot's OpenAI-compatible chat endpoint. Some newer models accept only the Responses API there; for those set `"wire": "responses"` on the provider:

```sh
npx mcmate config set providers.copilot-subscription.wire responses
```

### Advanced settings

`baseUrl` replaces the model endpoint, and `loginUrls.auth` / `loginUrls.exchange` replace the sign-in and Copilot token addresses. They exist for tests and proxies; leave them unset for normal use.

A Claude provider with a `baseUrl` but no API key does not send your Claude subscription login to that address: the child process starts without a login and the call fails. Give the endpoint its own key (`apiKeyEnv`).

## Installed harness as the player (experimental)

No API key? If you already use **OpenCode** or the **Codex CLI** with your own login (a subscription, or OpenCode's free models), mcmate can run the in-game player inside that harness. mcmate starts the harness itself as a headless server and keeps doing everything else: the event queue, Discord/voice/Telegram, memory and notes, budgets, "stop" and the advisor.

Choose it in `mcmate setup` ("How should the player run?" → "Installed harness"), or set it by hand:

```json
{
  "providers": {
    "opencode": { "kind": "custom", "adapter": "opencode-serve" }
  },
  "roles": {
    "player": { "provider": "opencode", "model": "opencode/big-pickle", "effort": "medium" },
    "advisor": { "provider": "opencode", "model": "opencode/big-pickle", "effort": "high" }
  }
}
```

| Adapter | Harness | Started as | Model ids |
|---|---|---|---|
| `opencode-serve` | OpenCode | `opencode serve` on 127.0.0.1, random port and password | `<provider>/<model>` as OpenCode shows them (`opencode models`) |
| `codex-app-server` | Codex CLI | `codex app-server` (JSON-RPC over stdio) | Codex model names |

How it works:

- **Tools**: mcmate serves its MCP servers (the Minecraft tools and the bot's own say/notes/advisor tools) to the harness on a loopback HTTP address with a random key that lives only in the harness's environment. Every tool call goes through mcmate's own permission rules and hooks, exactly as with the default player.
- **Nothing else**: the OpenCode player agent may only use mcmate's tools; shell, file editing, web fetch and the harness's other tools are switched off. Codex runs with a read-only sandbox and every approval request is declined. The harness does not load your project instructions or `~/.claude/CLAUDE.md`.
- **Model and effort**: `effort` maps to the model's variant in OpenCode when the model has one (for example `high`), and to Codex's reasoning effort. The player and the advisor can use different models.
- **Usage and cost**: token use is read from the harness. OpenCode reports cost per message (free models cost 0); Codex reports tokens only, so only the hourly call limit applies there.
- **Stop and compaction**: "stop" aborts the harness's running turn. Compaction happens in the harness; mcmate also asks for it when the context grows past `session.autoCompactWindow`.
- **Login**: the harness uses its own login; mcmate never reads or copies its tokens. OpenCode's free models need no login, but they have a usage limit; when it is reached OpenCode answers "Free usage exceeded" and mcmate waits like any other rate limit. Sign in with `opencode auth login` (or use OpenCode Go/Zen) for steady use. For Codex run `codex login` once.
- **First start can be slow**: on a new machine (for example a fresh Colab runtime) `opencode serve` can take several minutes to answer the first request (about 6.5 minutes in one test).
- **Binary**: if the harness is not on `PATH`, set `providers.<id>.harness.command` to its full path. `mcmate doctor` checks that the binary answers `--version`.

This path is **experimental**: `mcmate doctor` shows a warning. The Codex driver follows the documented `codex app-server` protocol and is tested against a simulated server only. Claude Code needs no harness driver: pick the Claude subscription login (or an Anthropic key) and the default player loop uses it.

## Antigravity

Antigravity is supported in two ways only:

- **As an MCP client**: Antigravity connects to the mcmate MCP server and uses its own model to drive the bot's tools. See [MCP clients](mcp-clients.md).
- **Through the official `agy` CLI**, which you install and log in to yourself, run as a subprocess for the advisor and researcher roles (experimental).

mcmate never calls Antigravity's internal endpoints and never imitates its client. There is no Antigravity subscription-login preset.

## Agent SDK version

The supervisor pins `@anthropic-ai/claude-agent-sdk` to an exact version (no `^` / `~`). To upgrade it, bump the pin in `packages/supervisor/package.json`, run `npm install`, then `npm run build` and `npm test`. The gateway contract test (`anthropic-gateway-sdk.test.ts`) runs the real SDK CLI against the translation gateway; do not ship an upgrade unless it passes.

## Keys and secrets

- Keys live only in `.env` (or your own environment). The settings file holds variable names such as `apiKeyEnv: "OPENAI_API_KEY"`.
- Each process gets only the keys it uses, and with an API key or a gateway the Claude child process runs with its own settings folder instead of your user profile's. See [Security and the environment of child processes](setup.md#security-and-the-environment-of-child-processes).
- `mcmate config set` refuses keys that look like secrets.
- Never paste keys into issues, logs or screenshots. If a key leaks, revoke it at the provider and create a new one.
