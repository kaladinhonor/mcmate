**English** | [Türkçe](UPSTREAM.tr.md)

# Upstream provenance: anthropic-gateway

The translation gateway adapts code from **opencodex** (MIT, https://github.com/lidge-jun/opencodex,
npm `@bitkyc08/opencodex`), **version 2.100.27** (npm tarball; source under `package/src/`).
opencodex is not a dependency. Licence text: `THIRD_PARTY_NOTICES.md` (opencodex section).

opencodex translates Messages → Responses → internal IR → provider wire. We do one direct pass
Messages → Chat Completions and Chat Completions → Messages, because the player's provider transports
(`openai-compatible/http.ts` ChatClient, `openai-compatible/responses.ts` ResponsesTransport for the
ChatGPT/Codex subscription, Copilot) already speak a Chat Completions-shaped interface.

| Our file | opencodex 2.100.27 source | What was taken |
|---|---|---|
| `request.ts` | `src/protocols/codecs/messages-ir.ts` (`messagesConversationToIr`, `toolResultContent`, `toolCatalog`) | user / assistant / tool_result walk, `[tool error]` prefix, tool catalog filtering (server tools skipped) |
| | `src/claude/inbound.ts` (`anthropicImageBlockUrl`, request shape checks) | image block → data/remote URL, `file` source refused, error messages |
| | `src/claude/inbound-content-options.ts` (`systemToInstructions`, `stripClaudeBillingHeader`, `toolChoiceToResponses`) | system blocks joined, billing line stripped, tool_choice mapping incl. `disable_parallel_tool_use` |
| | `src/claude/inbound-model-options.ts` (`effortForThinkingBudget`, `effortFromOutputConfig`) | thinking budget / output_config.effort → effort tier |
| | `src/adapters/openai-chat/messages.ts` (`messagesToChatFormat`, `toolResultImageChatParts`) | placeholder result for unanswered calls, user text deferred after a tool batch, tool-result images in a follow-up user message |
| | `src/adapters/openai-chat/tool-schema.ts` (`toolsToChatFormat`, `toolChoiceToChatFormat`) | function tool shape; schema sanitizing itself is ours (`openai-compatible/schema.ts`) |
| `response.ts` | `src/claude/outbound.ts` (`anthropicErrorType`, `anthropicErrorBody`, `claudePromptTooLongMessage`, `isThroughputLimitText`, `isContextOverflowText`, `anthropicUsage`, `sseFrame`, `messageSnapshot`) | error taxonomy, "prompt is too long" rewording (Claude Code compacts on it), usage fields, SSE frame format, message_start snapshot |
| | `src/protocols/encoders/messages.ts` (`createAnthropicMessageWriter`) | SSE event order (message_start + ping, content_block_start/delta/stop, message_delta, message_stop), keepalive pings, mid-stream `error` frame |
| `server.ts` | — (ours) | loopback HTTP server, token + Host checks, abort propagation, model aliases, streaming commit timer |
| `ledger.ts` | — (ours) | usage / cost ledger |

## Porting an opencodex update

1. `npm pack @bitkyc08/opencodex@<new>` into a scratch directory outside the repo and unpack it.
2. Diff the source files in the table between 2.100.27 and the new version; port only changes that apply to a direct
   Messages ↔ Chat Completions pass (no reasoning envelopes, hosted web search, documents, Responses-only features).
3. Update the version in each file header, in this table and in `THIRD_PARTY_NOTICES.md`.
4. Run `npm test` in `supervisor/` (the gateway contract test `anthropic-gateway-sdk.test.ts` drives the real Agent SDK CLI).

## Agent SDK version

`@anthropic-ai/claude-agent-sdk` is pinned to an exact version in this package's `package.json`. Upgrade by bumping the pin,
`npm install` in this package's folder, then `npm run build && npm test`; `anthropic-gateway-sdk.test.ts` must pass (it fails if the
CLI changes how it talks to `ANTHROPIC_BASE_URL`).
