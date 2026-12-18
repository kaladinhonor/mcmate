**English** | [Türkçe](../docs/tr/CONTRIBUTING.md)

# Contributing

Thanks for helping. This project is an AI companion that plays Minecraft: Java Edition with you. It is not an official Minecraft product and is not approved by or associated with Mojang or Microsoft.

## Before you start

- Open an issue first for larger changes, so we can agree on the approach.
- You do **not** need a Minecraft server, a Minecraft account or any model API key to contribute. All tests run offline with fake providers.
- Only run the bot on servers where you have permission. Pull requests that add anti-cheat evasion, griefing or account-sharing features are declined.

## Development setup

```sh
npm run bootstrap      # vendor:stack (pinned protocol stack from source), then npm ci --include=dev and npm run build
npm test
```

Node.js 24 or newer. Windows, Linux and macOS are supported; CI runs on Windows and Linux.

## Pull requests

- Keep each pull request small and focused. Add or update tests for every behaviour change.
- `npm test`, `node tools/leak-gate.mjs`, `node tools/docs-i18n-check.mjs` and `node tools/ref-gate.mjs` must pass. The reference gate checks that every import, script, workflow step and document link points at a file that exists; a justified exception goes in `.leak-gate/ref-gate-allow.json`.
- Run `npm run build` before `npm test` in a fresh clone. With `MCMATE_TEST_REQUIRE_BUILD=1` (set in CI) a missing build fails the tests instead of skipping them.
- Add a line under `Unreleased` in `CHANGELOG.md`.
- Sign off every commit (Developer Certificate of Origin): `git commit -s`. By signing off you certify that you wrote the change or have the right to submit it under the project license (see https://developercertificate.org/).
- Changes to `vendor-patches/` get the `needs-lab-run` label: a maintainer checks them against a test server before merging.

## Naming and language

- Commands, sub-commands, flags, tool names, configuration keys and environment variables are English only. There are no translated aliases.
- Code, identifiers and comments are in English.
- Text shown to users (help, messages, setup questions, tool descriptions) goes through `locales/<lang>.json`; never hard-code it.

## Documentation translations

- Every document exists in English (`X.md`) and Turkish (`X.tr.md`) side by side. The first line is the language switcher. Exception: the community files in `.github/` (this file, `SECURITY.md`, `CODE_OF_CONDUCT.md`) keep their Turkish versions in `docs/tr/`.
- If you change one language, update the other in the same pull request.
- If you cannot translate, add `<!-- i18n: outdated -->` at the top of the other file and ask for the `needs-translation` label; a maintainer finishes the translation before the next release.
- Exempt from translation: license files, `CHANGELOG.md`, `docs/adr/`, `.github/` templates, skill files in `plugin/skills/` (defaults in `tools/docs-i18n-check.mjs`, extra entries in `docs/i18n.json`).

## Privacy

Never commit tokens, keys, server addresses, player names, Discord IDs, local paths or logs. `tools/leak-gate.mjs` blocks most of them; remove such data from logs you attach to issues.

## AI-assisted contributions

AI-assisted code is welcome. You are responsible for it: read it, test it, and be ready to explain it.

## Plugins

Providers, channels, speech engines and skills are plugins. See [docs/plugins.md](../docs/plugins.md) for the manifest, contract tests and `mcmate create plugin`.
