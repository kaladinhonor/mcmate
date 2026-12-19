**English** | [Türkçe](plugins.tr.md)

# Plugins

Providers, chat channels, speech engines and skill packs are plugins. Most additions need no code at all: an OpenAI-compatible provider, a server profile or a new language is just data.

## What a plugin is

A plugin is an ES module that exports a **manifest** and a **factory** (`create(config)`). The core registers it in the registry for its kind and builds instances from your settings.

| Kind | Adds | Factory returns |
|---|---|---|
| `provider` | A model provider with a new protocol | `listModels()` and `complete()` (providers are `complete()`-only; the player loop is the Claude Agent SDK, so manifests declare `startAgent: false`) |
| `channel` | A chat channel (Discord, Telegram, web panel, ...) | `capabilities`, `start(ctx)`, `stop()`, `send(target, { text })`, events via `ctx.emit(event)` (see [channels](channels.md)) |
| `stt` | A speech-to-text engine | `transcribe({ samples, sampleRate, language })` |
| `tts` | A text-to-speech engine | `synthesize({ text, language })` |
| `skills` | A pack of in-game skills | `skills: [{ name, description, inputSchema, run }]` |

Plugins run local code with your permissions; install only plugins you trust. In-game limits (permissions, safe zones, budgets, "stop") are enforced by the core, outside the skill code; 0.1.0 loads no external skill packs, so this has only been tested with the built-in skills. In harness plugin mode the MCP server enforces safe zones, play hours and the tool-call limit; the daily and monthly money budgets limit only the advisor there, and the Discord coordinate mask (`privacy.coordinates.discord`) is applied by the voice bridge in both modes (see [setup](setup.md#environment-variables-and-plugin-mode-limits)). <!-- claim: setting=privacy.coordinates.discord standalone=applied plugin=applied -->

## Manifest

```js
export const manifest = {
  id: 'my-channel',          // unique within its kind
  kind: 'channel',           // provider | channel | stt | tts | skills
  apiVersion: 1,             // plugin API version this plugin targets
  stability: 'experimental', // stable | experimental | deprecated
  capabilities: { text: true, voice: false },
  setup: [],                 // questions `mcmate setup` asks for this plugin
  secrets: ['MY_CHANNEL_TOKEN'], // environment variable NAMES, never values
  permissions: [],
}
```

## API version

`apiVersion` is a whole number. The core accepts plugins built for its own version and for the previous one; anything else is refused with a clear message when the plugin is registered. Deprecated parts keep working with a warning for one minor release and are removed in the next major release. The changelog has a separate "Plugin API" section.

## Registry and loading

- Each kind has one registry. Registering checks the manifest `id`, that `kind` matches the registry, the `apiVersion`, and that the id is not taken.
- **0.1.0 does not load external plugins.** The built-in providers, channels and speech engines are registered by the core; there is no setting that loads a package or a folder at run time (a `plugins` list in `config.json` is ignored, and `mcmate doctor` warns about it). Loading third-party code from the settings needs a reviewed permission model first, so it is left out of 0.1.0.
- To add a plugin today, contribute it to this repository: the generator below gives you the module shape and a contract test, and a pull request registers it next to the built-in ones.

## Create a plugin

```sh
npx mcmate create plugin --kind channel --name my-channel
npx mcmate create plugin --kind provider --name my-provider --dir ../mcmate-plugin-my-provider
npx mcmate create plugin --kind tts --name my-voice --dry-run   # print the files only
```

The generator writes a dependency-free package:

| File | Content |
|---|---|
| `package.json` | `mcmate-plugin-<name>`, ES module, `npm test` runs the contract test |
| `index.mjs` | manifest + `create()` with the members its kind needs |
| `test/contract.test.mjs` | contract test stub (`node:test`, no network) |
| `README.md` | next steps (0.1.0 does not load external plugins: contribute it in a pull request) |

## Contract tests

The contract test checks what the core checks: the manifest `id`, `kind` and `apiVersion`, that `create()` returns the members its kind needs, and that `secrets` are variable names, not values. Run it with `npm test` (or `node --test test/`) in the plugin folder.

As you add behaviour, add tests to the stub in the same style: fake servers only, never the network.

## Adding a provider without code

An OpenAI-compatible provider needs no plugin. Add it to the settings with its base URL and the name of the variable that holds the key:

```sh
npx mcmate config set providers.my-endpoint '{"kind":"custom","adapter":"openai-compatible","baseUrl":"https://llm.example.com/v1","apiKeyEnv":"MY_ENDPOINT_KEY"}'
npx mcmate models refresh --provider my-endpoint
```

To share it with everyone, contribute it as a provider preset; see [Providers and models](providers.md).
