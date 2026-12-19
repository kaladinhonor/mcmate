[English](mcp-clients.md) | **Türkçe**

# MCP istemcilerini bağlama

mcmate'in Minecraft gövdesi bir MCP sunucusudur (stdio taşıması). Herhangi bir MCP istemcisi botu araçlarıyla yönetebilir: dünyayı gözlemlemek, beceri çalıştırmak, envanteri sorgulamak, eylemi iptal etmek.

MCP sunucusu tek başına oyuncu döngüsü **değildir**. Araçları başka bir yapay zekâya verir. Tam arkadaş (oyuncu + danışman, ses, sohbet kanalları, bütçeler, izinler) `mcmate start` ile başlayan süpervizördür. Kendi asistanını beyin olarak kullanmak ya da araçları denemek istiyorsan bir MCP istemcisini doğrudan bağla.

## Başlamadan önce

1. Bir kez derle: `npm run bootstrap` (sabitlenmiş protokol yığınını derler, sonra `npm ci --include=dev` ve `npm run build`; taze klonda tek başına `npm ci` başarısız olur).
2. Bot çalıştırmana izin verilen bir sunucu kullan (denemek için en iyisi kendi yerel sunucun).
3. Sunucu adı olarak `mcmate` seç. Sunucu adlarında `-` ve `_` kullanma: bazı istemciler adı bu karakterlerden böler.

## Ortam değişkenleri

| Değişken | Anlamı | Varsayılan |
|---|---|---|
| `MINECRAFT_HOST` | sunucu adresi | `127.0.0.1` |
| `MINECRAFT_PORT` | sunucu portu | `25565` |
| `MINECRAFT_USERNAME` | bot hesap adı (offline mod) | `Agent` |
| `MINECRAFT_AUTH` | `offline` ya da `microsoft` | `offline` |
| `MINECRAFT_VERSION` | oyun sürümü | algılanır |
| `AGENT_DB` | botun hafıza veritabanının yolu | `./data/agent.sqlite` |
| `MCP_TOOL_PROFILE` | `fast` daha küçük bir araç seti açar (`--fast` ile aynı) | tam |

Microsoft hesabı için önce `mcmate login` çalıştır. Bot için kendi ana hesabını asla kullanma ve bir hesabı kişiler arasında paylaşma.

## `mcmate mcp` ile başlat

`mcp-server.js` dosyasını kendin çağırmak yerine istemci `mcmate mcp` komutunu çalıştırabilir. Komut mcmate ayarlarını (bot adı, arkadaşlar, not klasörü, dil) okur ve aynı MCP sunucusunu stdio üzerinden **eklenti modunda** başlatır: hızlı araç profili, eklenti araçları (örneğin `wait_for_events` ve `stop_playing`) ve eklenti sınırları (güvenli bölgeler, oyun saatleri, saatlik araç çağrısı sınırı). Yalnız yerel (loopback) sunucuyu kabul eder; gerçek sunucu profili reddedilir. `mcmate mcp` olmadan doğrudan başlatılan sunucunun kişi listesi yoktur; bu yüzden `grant_permission` bir kişinin isteğine bağlanmaz. Eklenti modunun ne eklediği için bkz. [Harness eklentileri](plugins/README.tr.md).

```sh
mcmate mcp --dry-run          # başlatma planını yazdırır, hiçbir şey başlatmaz
mcmate mcp --profile NAME     # mcp-profiles.json içinden başka bir profil kullanır
mcmate mcp --no-connect       # Minecraft'a bağlanmaz (tools/list için)
```

İstemci ayarında `npm i -g mcmate` sonrası `"command": "mcmate", "args": ["mcp"]`, paketli kurulumda `"command": "npx", "args": ["-y", "mcmate", "mcp"]` kullan. Klonda `node /path/to/mcmate/tools/cli.mjs mcp` kullan.

## İstemci yapılandırması

Kopyalamaya hazır dosyalar [`config/mcp-clients/`](../config/mcp-clients/) altında. `/path/to/mcmate` yerine kendi kurulum yolunu yaz (Windows'ta düz eğik çizgi kullan, ör. `C:/apps/mcmate`).

| İstemci | Nerede | Örnek |
|---|---|---|
| Claude Desktop | Settings → Developer → Edit Config (`claude_desktop_config.json`) | `mcp-servers.json` |
| Claude Code | `claude mcp add --scope project mcmate -- node /path/to/mcmate/packages/mcp/dist/mcp-server.js` ya da projede `.mcp.json` | `mcp-servers.json` |
| OpenAI Codex CLI | `~/.codex/config.toml` | `codex-config.toml` |
| Gemini CLI | `~/.gemini/settings.json` ya da `.gemini/settings.json` | `gemini-settings.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` ya da `<workspace>/.agents/mcp_config.json` | `antigravity-mcp_config.json` |
| Cursor | `.cursor/mcp.json` ya da `~/.cursor/mcp.json` | `mcp-servers.json` |
| VS Code (Copilot) | çalışma alanında `.mcp.json` (eski `.vscode/mcp.json` kullanımdan kalktı) | `mcp-servers.json` |

İstemcilerin dosya yolları sık değişir; bir yol çalışmazsa istemcinin MCP belgesine bak.

## Uyum notları

- **Protokol:** stdio taşıması. Sunucu resmî MCP TypeScript SDK'sını kullanır ve standart initialize el sıkışmasını kullanan istemcilerle çalışır.
- **Araç adları:** bütün araçlar `snake_case` ve en çok 64 karakterdir; her istemcinin adlandırma kuralından geçer. `building.build_house` gibi beceri kimlikleri araç adı değil, `run_skill` argümanıdır.
- **Uzun süren beceriler:** bazı beceriler dakikalarca sürer. İstemcinin araç zaman aşımını artır: Codex `tool_timeout_sec = 300`, Gemini CLI `"timeout": 600000` (ms), Antigravity `"timeoutSeconds": 600`.
- **Gemini modelleri:** Gemini JSON Schema'nın yalnız bir alt kümesini kabul eder ve 10-20 etkin araçla en iyi çalışır. `--fast` (ya da `MCP_TOOL_PROFILE=fast`) kullan; gerekirse istemcinin araç süzgecini de kullan (Gemini CLI'da `includeTools`, Antigravity'de `enabledTools`).
- **Durdurma:** o anki eylemi durdurmak için `cancel_action` çağır. Süpervizördeki "stop" komutu aynı işi model çağrısı olmadan yapar. İstemcinin kendi döngüsünü duraklatmak ya da kesmek botu **durdurmaz**: çalışmakta olan bir beceri ya da arka plan işi MCP sunucusunda sürer. Durdurmak için modelin `cancel_action` çağırması gerekir; eklenti modunda (`mcmate mcp`) `stop_playing` da çağırabilir: o, çalışan işi iptal eder ve `resume_playing` gelene kadar eylem araçlarını durdurur (bir arkadaşın verdiği dur bu yolla kaldırılamaz).

## Sorun giderme

- `NOT_CONNECTED`: bot henüz oyunda değil; adres, port ve sürümü kontrol et, sonra bir durum aracını yeniden çağır.
- `AUTH_REQUIRED`: Microsoft hesapları için `mcmate login` çalıştır.
- İstemcide hiçbir şey olmuyor: sunucuyu elle başlat (`node packages/mcp/dist/mcp-server.js`) ve hata çıktısını oku.
