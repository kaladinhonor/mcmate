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
- Storage of provider keys and tokens (they must stay in local configuration and never appear in logs).

## Out of scope

- Behaviour of third-party Minecraft servers, anti-cheat plugins or model providers.
- Issues that need an attacker who already controls your machine or your configuration files.
