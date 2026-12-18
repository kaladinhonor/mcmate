[English](UPSTREAM.md) | **Türkçe**

# Kaynak kökeni: anthropic-gateway

Çeviri geçidi **opencodex** (MIT, https://github.com/lidge-jun/opencodex, npm `@bitkyc08/opencodex`) **2.100.27
sürümünden** uyarlanmış kod içerir (npm paketi; kaynak `package/src/` altında). opencodex bir bağımlılık değildir. Lisans
metni: `THIRD_PARTY_NOTICES.md` (opencodex bölümü).

opencodex Messages → Responses → iç IR → sağlayıcı biçimi yolunu izler. Biz tek doğrudan geçiş yaparız: Messages →
Chat Completions ve Chat Completions → Messages. Oyuncunun sağlayıcı taşıyıcıları (`openai-compatible/http.ts` ChatClient,
ChatGPT/Codex aboneliği için `openai-compatible/responses.ts` ResponsesTransport, Copilot) zaten Chat Completions
biçiminde konuşur.

| Bizim dosya | opencodex 2.100.27 kaynağı | Alınan |
|---|---|---|
| `request.ts` | `src/protocols/codecs/messages-ir.ts`, `src/claude/inbound.ts`, `src/claude/inbound-content-options.ts`, `src/claude/inbound-model-options.ts`, `src/adapters/openai-chat/messages.ts`, `src/adapters/openai-chat/tool-schema.ts` | kullanıcı / asistan / tool_result yürüyüşü, `[tool error]` öneki, araç kataloğu, görsel blokları, system birleştirme ve faturalama satırı silme, tool_choice, thinking → effort, cevapsız çağrıya yer tutucu sonuç, araç sonucu görselleri |
| `response.ts` | `src/claude/outbound.ts`, `src/protocols/encoders/messages.ts` | hata türleri, "prompt is too long" ifadesi, kullanım alanları, SSE çerçeve sırası, ping'ler, akış ortasında `error` |
| `server.ts`, `ledger.ts` | — (bizim) | loopback sunucu, token ve Host denetimi, iptal yayılımı, model takma adları, kullanım/maliyet defteri |

Ayrıntılı işlev listesi İngilizce sürümdedir.

## opencodex güncellemesini taşıma

1. `npm pack @bitkyc08/opencodex@<yeni>` ile depo dışındaki geçici bir klasöre indir ve aç.
2. Tablodaki dosyaları 2.100.27 ile yeni sürüm arasında karşılaştır; yalnız doğrudan Messages ↔ Chat Completions geçişine
   uyan değişiklikleri taşı.
3. Her dosya başlığındaki, bu tablodaki ve `THIRD_PARTY_NOTICES.md` içindeki sürümü güncelle.
4. `supervisor/` içinde `npm test` çalıştır (`anthropic-gateway-sdk.test.ts` gerçek Agent SDK CLI'ını çalıştırır).

## Agent SDK sürümü

`@anthropic-ai/claude-agent-sdk`, bu paketin `package.json` dosyasında tam sürüme sabitlenir. Yükseltmek için sürümü değiştir,
bu paketin klasöründe `npm install`, ardından `npm run build && npm test`; `anthropic-gateway-sdk.test.ts` geçmeli.
