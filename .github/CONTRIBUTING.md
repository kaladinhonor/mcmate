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

Node.js 24 or newer. Windows, Linux and macOS are supported; CI runs on all three (Node 24 and 26).

```sh
npm run lint            # ESLint, JavaScript only (.js .mjs .cjs); TypeScript is checked by the compiler
npm run test:coverage   # the same tests as npm test, once, with a coverage table (Node 26) and .cache/coverage/lcov.info
```

CI runs the lint step and the coverage report on Linux with Node 26 only; coverage is a report, not a threshold.

## Pull requests

- Keep each pull request small and focused. Add or update tests for every behaviour change.
- `npm test`, `npm run lint`, `node tools/leak-gate.mjs`, `node tools/docs-i18n-check.mjs`, `node tools/ref-gate.mjs` and `node tools/hygiene-gate.mjs` must pass. The hygiene gate refuses `@ts-ignore`-style directives, TODO/FIXME/HACK/XXX markers, `eval(`, `new Function(` and `innerHTML`-style sinks in the sources (tests and vendor patches excluded); a justified exception goes in `.leak-gate/hygiene-allow.txt`. The reference gate checks that every import, script, workflow step and document link points at a file that exists; a justified exception goes in `.leak-gate/ref-gate-allow.json`.
- Run `npm run build` before `npm test` in a fresh clone. With `MCMATE_TEST_REQUIRE_BUILD=1` (set in CI) a missing build fails the tests instead of skipping them.
- Add a line under `Unreleased` in `CHANGELOG.md`.
- Sign off every commit (Developer Certificate of Origin): `git commit -s`. By signing off you certify that you wrote the change or have the right to submit it under the project license (see https://developercertificate.org/).
- Changes to `vendor-patches/` get the `needs-lab-run` label: a maintainer checks them against a test server before merging.

## Skipped tests

`npm test` prints a few skipped tests. Each one has a reason in the test itself; none hides a failure.

| Tests | Skipped when | Why |
|---|---|---|
| Generated-skill sandbox integration (`core-learning-memory.test.ts`, `g31-sandbox-linux.test.ts`) | Linux without unprivileged user namespaces (Ubuntu 24.04 restricts them through AppArmor); always on Windows and macOS | The sandbox needs unprivileged user namespaces (`unshare`). CI lifts the restriction on Ubuntu (`sysctl kernel.apparmor_restrict_unprivileged_userns=0`) so these run there, and sets `MCMATE_TEST_REQUIRE_SANDBOX=1` on Linux: a sandbox that does not work there fails the tests instead of skipping them. |
| Windows-only tests (ACLs, `.cmd` shims, `cmd.exe` and `icacls` process tests) | Linux and macOS | They check Windows behaviour. |
| `g26-identity-sdk.test.ts` profile login tests | macOS | The fake login cannot use the macOS Keychain. |
| `g27-sighup.test.ts` | Windows | Windows cannot deliver SIGHUP. |
| `physics-golden.test.ts` comparison with the original upstream file | everywhere | The original file is not shipped in the open-source layout. |
| Tests that read files of the private development tree (private settings, launchers, a private bridge) | everywhere | Those files exist only in the private development tree. |
| `stt-hints.test.mjs` | everywhere | It needs a speech model file that is not in the repository. |
| Tests that need a compiled build | never in CI | With `MCMATE_TEST_REQUIRE_BUILD=1` a missing build is an error, not a skip. |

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
