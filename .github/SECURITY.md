**English** | [Türkçe](../docs/tr/SECURITY.md)

# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **Security → Report a vulnerability** (private vulnerability reporting). Do not open a public issue.

We aim to acknowledge a report within 7 days and to publish a fix or mitigation within 30 days for confirmed issues.

## Supported versions

| Version | Supported |
|---|---|
| latest `0.x` release | yes |
| older releases | no |

## In scope

- Prompt injection from in-game chat, voice or channel messages that makes the bot run tools it should not (for example breaking area limits, permissions or budgets).
- The download and file-reading tools (path traversal, unsafe file types, executing downloaded content).
- The local HTTP API (it must listen on loopback only and require its key).
- Storage of provider keys and tokens (they must stay in local configuration and must not appear in logs).
- Ways around the privacy filters (coordinates, player names, keys, tokens). The filters are pattern-based and not an absolute block, so reports of a bypass are accepted; see [Limits of the protections](../docs/setup.md#limits-of-the-protections).
- Escape from the generated skills sandbox on Linux: generated code that reads files, reaches the network or signals other processes; see [Generated skills sandbox](../docs/setup.md#generated-skills-sandbox).

## Out of scope

- Behaviour of third-party Minecraft servers, anti-cheat plugins or model providers.
- Issues that need an attacker who already controls your machine or your configuration files.

## Known limits

These are documented behaviour, not secret defects. Ideas to harden them are welcome.

- The privacy filters match patterns and catch the known forms only.
- The Node permission model is not a security boundary against malicious code (Node's own documentation says so). In the generated skills sandbox, file isolation rests on it alone; there is no seccomp filter.
- On an offline-mode Minecraft server an in-game identity is only a name and can be imitated. Use the Discord or chat identity for permissions, items and commands.
- In the local profile, build and container protection is off unless `PROTECTION=1` is set.
- Colab snapshots on Google Drive are not encrypted and hold sign-in tokens (see [Google Colab](../docs/colab.md)).
