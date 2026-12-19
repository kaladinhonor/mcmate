# Third-Party Notices

mcmate itself is licensed under the MIT License (see LICENSE).
This project depends on, includes or adapts the third-party software listed below.
Items marked **included** have files in this repository; the patched npm builds (section C) and the runtime
dependencies of the MCP server are redistributed inside the npm package mcmate (not in this repository);
all others are installed by the user through npm, pip or download scripts and are not redistributed by this project.
The complete list of npm dependencies with their licenses is generated from `package-lock.json`
at release time (section G) and attached to each GitHub release as `npm-licenses.md`.

NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
Minecraft is a trademark of Mojang Synergies AB.

## A. Included, modified source files

- **mineflayer** 4.39.0 — MIT — Copyright (c) 2015 Andrew Kelley.
  Included, modified: `vendor-patches/mineflayer-*.js`.
- **prismarine-world** 3.7.0 — MIT — Copyright (c) 2020 PrismarineJS.
  Included, modified: `vendor-patches/prismarine-world-iterators.js` (parallel ray fix from upstream PR #165, commit f846d14).
- **prismarine-physics** 1.11.1 — MIT — Copyright (c) 2020 PrismarineJS.
  Included, modified: `vendor-patches/prismarine-physics-index.js`. The collision epsilon code in it is a
  clean-room implementation written from a behaviour specification.
- **mineflayer-pathfinder** 2.4.5 — MIT — Copyright (c) 2020 Karang.
  Included, modified: `vendor-patches/pathfinder-index.js`, `vendor-patches/pathfinder-heap.js` (A* heap fix from upstream PR #369), `vendor-patches/pathfinder-goto.js` (goto result fix from upstream PR #375, commit 84c3bd2).

Each modified file starts with an SPDX header naming the upstream version and copyright holder.

## B. Adapted source code

### opencodex (adapted source)

- Project: https://github.com/lidge-jun/opencodex (npm: @bitkyc08/opencodex)
- Version used: 2.100.27 (commit cbf9de29387b128101f6c625a83bff8ffa5c72c6)
- License: MIT
- Used for: model discovery helpers (bounded /models JSON reading, model-id validation, envelope
  extraction, non-chat model filters, model-row capability/limit heuristics, Gemini model-list parsing,
  OpenRouter and models.dev price/limit parsing), Sign in with ChatGPT OAuth flow (opt-in), ChatGPT
  subscription model calls over the Responses API (Chat Completions ↔ Responses mapping, SSE terminal events),
  GitHub Copilot device login and Copilot token exchange (opt-in), subscription provider endpoint presets, Anthropic
  Messages ↔ Chat Completions translation for a non-Anthropic player (request/response mapping, Messages SSE framing,
  error taxonomy). Adapted and modified; opencodex is not a runtime
  dependency and is never queried for the model list.
- Adapted files (ours → opencodex source, commit cbf9de29):
  - `packages/supervisor/src/provider/discovery/http.ts` ← `src/providers/model-discovery-limits.ts:1-16`,
    `src/providers/model-discovery.ts:67-71, 293-357, 430-444`
  - `packages/supervisor/src/provider/discovery/filters.ts` ← `src/codex/catalog/parsing.ts:222-248`,
    `src/providers/google-vertex-model-discovery.ts:33-35`, `src/providers/model-capability-inference.ts:39-43`,
    `src/codex/catalog/model-hints.ts:647-676, 842-905`
  - `packages/supervisor/src/provider/discovery/gemini.ts` ← `src/providers/google-ai-studio-model-discovery.ts:1-73`,
    `src/oauth/index.ts:1263-1270` (URL/header rule only)
  - `packages/supervisor/src/provider/discovery/openrouter.ts` ← `src/usage/price-catalog.ts:84-88, 131-148`,
    `src/codex/catalog/parsing.ts:265-269`
  - `packages/supervisor/src/provider/catalog.ts` ← `src/usage/price-catalog.ts:107-129`,
    `src/providers/azure-model-metadata.ts:42-59` (models.dev parsing only)
  - `packages/supervisor/src/provider/auth/chatgpt.ts` ← `src/oauth/chatgpt.ts:150-230, 268-285` (authorize
    parameters, code exchange, refresh grant), `src/oauth/chatgpt-shared.ts:11-41, 61-91` (client id, token URL,
    JWT account id, token response parsing). opencodex's `pkce.ts` and `callback-server.ts` are not used.
  - `packages/supervisor/src/provider/auth/copilot.ts` ← `src/oauth/github-copilot.ts:9-35, 107-136, 138-243,
    245-306` (client id, endpoints, editor headers, Copilot API host allowlist, device authorization and polling,
    GitHub refresh grant, copilot_internal token exchange), `src/providers/github-copilot-transport.ts:30-55`
    (editor headers on chat requests). Identity lookup and account pool are not used.
  - `packages/supervisor/src/provider/openai-compatible/responses.ts` ← `src/chat/inbound.ts:225-245, 490-650`
    (Chat Completions messages/tools → Responses input items and function tools), `src/adapters/openai-responses/usage.ts:5-34`
    (usage fields), `src/codex/warmup.ts:80-100, 176-185` (SSE frame parsing, terminal events).
  - `packages/supervisor/src/provider/subscription-plugins.ts` ← `src/providers/openai-forward-destination.ts:1`
    (ChatGPT subscription Responses endpoint), `src/codex/warmup.ts:31-33, 250-265` (request headers and body
    shape, default model ids).
  - `packages/supervisor/presets/providers/*.json` (data) ← endpoint URLs cross-checked with
    `src/providers/registry/entries-core.ts:532-545, 640-660, 920-922, 1101-1105`,
    `src/providers/registry/entries-extended.ts:607-627, 1161, 1227`, `src/types/opencode-go.ts:5`
    (each preset names its source in a `source` field; JSON files carry no comment header).
- Adapted files from the npm package `@bitkyc08/opencodex` version 2.100.27 (source under `package/src/`; Anthropic
  Messages ↔ Chat Completions translation gateway for the player; per-file mapping in
  `packages/supervisor/src/provider/anthropic-gateway/UPSTREAM.md`):
  - `packages/supervisor/src/provider/anthropic-gateway/request.ts` ← `src/protocols/codecs/messages-ir.ts`,
    `src/claude/inbound.ts`, `src/claude/inbound-content-options.ts`, `src/claude/inbound-model-options.ts`,
    `src/adapters/openai-chat/messages.ts`, `src/adapters/openai-chat/tool-schema.ts`
  - `packages/supervisor/src/provider/anthropic-gateway/response.ts` ← `src/claude/outbound.ts`,
    `src/protocols/encoders/messages.ts`
- Each adapted file starts with a notice comment naming the source files (and line ranges where they apply).

```
MIT License

Copyright (c) 2026 opencodex contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### mindcraft (ideas adapted, no code copied)

- **mindcraft** (github.com/mindcraft-bots/mindcraft) — MIT — Copyright (c) 2024 Kolby Nottingham. Ideas adapted (no code copied): hollow-block avoidance (patches/mineflayer-pathfinder+2.4.5.patch), death-place memory (src/agent/library/skills.js rememberDeaths).
  Files: `packages/mcp/src/hazards.ts` (hollow blocks), `packages/mcp/src/death-zones.ts` (death-place memory).

## C. Patched npm builds (built from source by `scripts/vendor-stack.mjs`; redistributed inside the npm package mcmate, not in this repository)

The npm package also ships the MCP server's runtime dependencies in node_modules; their licence texts are in THIRD_PARTY_LICENSES.md inside the package.

- **minecraft-data** 3.120.0 + PRs #1345 #1348 #1353 #1354 — MIT — PrismarineJS.
- **minecraft-protocol** 1.68.0 + PR #1553 — BSD-3-Clause — Copyright (c) 2020, PrismarineJS.
- **mineflayer** 4.39.0 + PRs #4206 #4245 — MIT.
- **prismarine-chunk** 1.41.0 + PRs #347 #349 — MIT — Copyright (c) 2021 PrismarineJS.
- **prismarine-physics** 1.11.1 + PR #145 — MIT.

## D. Notable runtime dependencies (installed by npm; those the MCP server needs are bundled in the npm package, see the note under section C)

- **@anthropic-ai/claude-agent-sdk** — proprietary, (c) Anthropic PBC, all rights reserved; use is subject to
  https://code.claude.com/docs/en/legal-and-compliance. Installed by npm, not redistributed (the npm package mcmate does not bundle it). Required by the
  standalone supervisor for every provider: the player loop, the tool permission hooks and the in-process MCP
  servers run in it, also when another provider's model answers through the translation gateway. In plugin mode
  the MCP server (`mcmate mcp`) does not load it; the background service loads it together with the advisor code
  (`ask_advisor`). mcmate itself is MIT; this dependency keeps its own terms.
- **@eksses/eafe** — MIT (direct dependency of the MCP package). **@modelcontextprotocol/sdk** — MIT. **zod** — MIT.
- **discord.js** and **@discordjs/*** — Apache-2.0 (`@discordjs/voice` is pinned to a development build of its
  1.0 line, see the changelog's known limitations). **opusscript** — MIT (includes libopus compiled to WebAssembly, BSD-3-Clause).
  **prism-media** — Apache-2.0.
- **sherpa-onnx-node** — Apache-2.0 (bundles ONNX Runtime, MIT).
- **prismarine-*** (auth, block, chat, entity, item, nbt, recipe, registry, windows, world, biome), **protodef**,
  **vec3** — MIT / BSD as declared by each package.
- **@azure/msal-node** — MIT. **fflate** — MIT.
- **@clack/prompts** and **@clack/core** — MIT (the `mcmate setup` screens), with **sisteransi**,
  **fast-wrap-ansi**, **fast-string-width** and **fast-string-truncated-width** — MIT.

## E. Optional Python text-to-speech service (installed by the user with pip)

- **ema-lightning** — Apache-2.0.
- **edge-tts** — LGPL-3.0-only AND MIT; used unmodified; it calls an online Microsoft service that is subject to
  Microsoft's terms.
- **torch** (CPU) — BSD-3-Clause and others. **soundfile** — BSD-3-Clause (some wheels bundle libsndfile,
  LGPL-2.1). **certifi** — MPL-2.0. **tqdm** — MPL-2.0 AND MIT. Others — BSD / MIT / Apache-2.0 / PSF-2.0.

## F. Models (downloaded during setup, never stored in this repository)

Models are not part of this repository or the npm package: download them from the sources below and keep their
license terms. The voice bridge prints each model's license and source when it loads it. `mcmate setup` (and
`mcmate voice install`) can download **seda-v0.2** for you after asking: it fetches the four files from a fixed
revision of the Hugging Face repository below and checks each file's size and SHA-256 before using it.

- **seda-v0.2** (atasoglu) — CC BY-SA 4.0 — https://huggingface.co/atasoglu/seda-v0.2.
  Attribution: "seda-v0.2 by atasoglu, licensed under CC BY-SA 4.0."
- **Silero VAD** v6 — MIT — https://github.com/snakers4/silero-vad.
- **EMA Lightning** (canberkkkkkk) — Apache-2.0 — https://huggingface.co/canberkkkkkk/ema-lightning.
- **Wake-word (keyword spotting) models**, optional, from the k2-fsa sherpa-onnx `kws-models` release
  (https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models; the sherpa-onnx code itself is Apache-2.0):
  - **sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01** (English, trained on GigaSpeech XL) — Apache-2.0, stated in
    the package's own README and on the ModelScope card https://www.modelscope.cn/models/pkufool/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.
    The GigaSpeech dataset has its own access terms (https://github.com/SpeechColab/GigaSpeech); read them if you
    plan commercial use.
  - **sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20** (Chinese and English) — Apache-2.0. The release archive has no
    license file; the license is stated on the ModelScope card https://www.modelscope.cn/models/pkufool/icefall-kws-zipformer-zh-en-3M-2025-12-20
    and a sherpa-onnx maintainer confirmed that it covers the whole model directory
    (https://github.com/k2-fsa/sherpa-onnx/issues/3802). Its training data is not documented upstream.
  - The `en.phone` pronunciation list in the zh-en package follows the **CMU Pronouncing Dictionary** — BSD-2-Clause-style
    license (Copyright (C) 1993-2015 Carnegie Mellon University) — https://github.com/cmusphinx/cmudict.
  - **seda-v0.2** (above) can also run as the wake-word model; the same CC BY-SA 4.0 terms apply.

## G. Full npm dependency list

Generated from `package-lock.json` for each release by `tools/npm-licenses.mjs` (production dependencies only; the
release fails if a license is unknown) and attached to the GitHub release as `npm-licenses.md`.
Run `node tools/npm-licenses.mjs package-lock.json` to produce it locally.

## H. Documentation and other content

- `.github/CODE_OF_CONDUCT.md` is adapted from the Contributor Covenant 3.0 — CC BY-SA 4.0 — Organization for Ethical
  Source. `docs/tr/CODE_OF_CONDUCT.md` is an unofficial translation under the same license.

## I. Tools referenced in documentation only (not included, not linked)

- ViaProxy / ViaVersion — GPL-3.0. GrimAC — GPL-3.0 (used only as a test tool on the maintainers' own servers).
  Paper — GPL-3.0.

## J. Minecraft game data and wiki content (on the user's machine only, never in this repository)

The Minecraft knowledge library (`docs/knowledge.md`) is created on the user's computer by `mcmate setup` and
`mcmate knowledge update`, in `data/knowledge/` of the install (or the folder `MCMATE_KNOWLEDGE_DIR` names). None of
its content is part of this repository, the packages or the releases; the code holds only the list of core page titles
(`packages/mcp/src/knowledge/wiki-pages.ts`).

- **Minecraft game data** (recipes, loot tables, tags, advancements, worldgen biomes and structures, block and registry
  reports) — (c) Mojang AB / Microsoft. Generated locally: mcmate downloads the official vanilla server jar of the
  configured version from Mojang (https://piston-meta.mojang.com, SHA-1 checked) and runs its built-in data generator
  on the user's computer. The jar is used under the Minecraft End User License Agreement
  (https://www.minecraft.net/en-us/eula), is deleted after the run and is not redistributed; neither is the generated
  data.
- **misode/mcmeta** (https://github.com/misode/mcmeta) — a community mirror of the same generator output, used as a
  fallback or with `--game mcmeta` (tags `<version>-data-json` and `<version>-summary`). Downloaded to the user's
  computer only, not redistributed. No license file was found in that repository; the data it publishes is Mojang's
  generated game data.
- **Minecraft Wiki** (https://minecraft.wiki) page text — CC BY-NC-SA 3.0
  (https://creativecommons.org/licenses/by-nc-sa/3.0/), non-commercial use only. Pages are downloaded to the user's
  computer only (a core pack during setup, which can be skipped, and single pages on demand) and are never part of
  this repository or the packages. Each stored page keeps its source URL, revision, license and retrieval time, and
  lookup results show them as attribution.
- Web notes stored with `minecraft_library_add` keep a short summary and the source link; their license is the one
  the page states, else "unknown (summary and link only)".
