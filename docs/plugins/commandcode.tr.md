[English](commandcode.md) | **Türkçe**

# Command Code'da mcmate

Plugin modunda DeepSeek modelleri için önerilen harness [DeepSeek Harness](dsh.tr.md)'tir; Command Code desteklenen bir alternatiftir. Command Code'da mod'lar için kesme yoktur: arkadaşın "dur"u çalışan turu kesemez, botun eylemlerini MCP sunucusu kendisi durdurur.

[Command Code](https://commandcode.ai) (`cmd`; Windows'ta komut adı `cmdc`) iki tür eklenti yükler; mcmate ikisini tek klasörde verir (`dist/plugin/commandcode/`):

- **Agent Plugin** (Agent Plugins 1.0.0: `plugin.json`, `mcp.json`, `skills/`): mcmate MCP sunucusu ve mcmate skill'leri;
- **mod** (`mod/`: `commandcode.mods` içeren `package.json`, `index.js`, `waker-core.js`): mcmate olaylarını model turlarına çeviren parça. Agent Plugin kod taşıyamaz, mod da MCP sunucusu kaydedemez; ikisi birlikte gerekir.

Command Code mcmate için **sınıf 1** ortamdır: sohbet, ses ve oyun olayları model turunu kendiliğinden başlatır; modelin `wait_for_events` ile yoklaması gerekmez.

> Command Code CLI 1.99.1 ile yazıldı ve denendi. Command Code mod API'sini deneysel sayıyor; bir güncelleme modu bozarsa Agent Plugin tek başına çalışmaya devam eder (model o zaman `wait_for_events` ile yoklar), `cmd acp` de başka bir yoldur.

## Kurulum

Gerekenler: kurulu ve giriş yapılmış Command Code (`cmd login` ya da ortamda `COMMAND_CODE_API_KEY`) ve ayarları yapılmış bir mcmate kurulumu (`mcmate setup`).

```sh
mcmate plugin install --harness commandcode            # klasörü üretir ve aşağıdaki iki komutu çalıştırır
mcmate plugin install --harness commandcode --dry-run  # yalnız yazdırır
```

Çalıştırdıkları:

```sh
cmd plugins add <mcmate>/dist/plugin/commandcode          # ~/.commandcode/plugins/mcmate altına kopyalanır
cmd mods add -g <mcmate>/dist/plugin/commandcode/mod       # kullanıcı kapsamı, yerinde kullanılır (ayar mods.sources)
```

- `MCMATE_COMMANDCODE_CLI=<command-code/dist/index.mjs yolu>` CLI'yi belirtir. Verilmezse kurucu PATH'teki `cmdc`/`cmd` yanındaki npm global kurulumunu arar ve `node <index.mjs>` çalıştırır (kabuk yok, Windows'ta boşluklu yollar sorun olmaz); son çare kabuk üzerinden `cmdc`.
- Kurmadan tek oturum denemek için: `cmd --plugin-dir <klasör> --mod <klasör>/mod`.
- Denetim: `cmd plugins list` (skill'ler `mcmate-companion`, `mcmate-play`; MCP `mcmate_mcmate`, araçlar `mcp__mcmate_mcmate__*`), `cmd mods list` (`cmd-mod-mcmate`), `cmd mods inspect <klasör>/mod`.
- Kaldırma: `cmd plugins remove mcmate` ve `cmd mods remove cmd-mod-mcmate`.
- mcmate'i güncelledikten sonra `mcmate plugin install --harness commandcode` komutunu yeniden çalıştırın (plugin kopyası yenilenir, mod yolu aynı kalır), açık oturumda `/reload` yazın.

MCP girdisi yalın `node` komutunu kullanır (Command Code `mcp.json` içinde mutlak komut yolunu reddeder); Node.js PATH'te olmalı. npx başlatıcısı (`--launcher npx`) `npx` yazar; Windows'ta varsayılan yerel başlatıcıyı tercih edin.

## Oyuna başlama

Command Code'u açıp `/mcmate-start` yazın. Bu eğik çizgi komutu moddan gelir; oyun döngüsünü başlatır ve oturumu mcmate olayları için **sahiplenir**. Bir oturum mcmate'i sahiplenmeden (`/mcmate-start` ya da bir mcmate aracı çağrısı) mod hiçbir olay iletmez; kodlama oturumlarınız Minecraft sohbetiyle bölünmez. `/mcmate-stop` modelden botu durdurmasını ister; `/mcmate-status` durum, bütçe ve bekleyen olayları özetler.

Mod, diğer ortam eklentilerinin oturum başı kancaları gibi, oturum başında mcmate arka plan servisini (olay merkezi) başlatır.

## Olaylar modele nasıl ulaşır

OpenCode eklentisiyle aynı kurallar (ortak çekirdek `plugin/shared/waker-core.js`):

| Olay | Command Code çağrısı |
|---|---|
| Oturum boşta | `cmd.sendUserMessage(text)`: hemen tur başlatan gerçek kullanıcı mesajı |
| Tur sürerken ses, tehlike ve diğer "now" öncelikliler | `sendUserMessage(text, { deliverAs: 'steer' })`: süren tura, o anki araç grubundan sonra girer |
| Doğrulanmış sahip ya da arkadaşın "dur"u | aynı yönlendirme, "a friend said stop" başlığıyla (aşağıya bakın) |
| Tur sürerken diğer olaylar | modun kuyruğunda bekler; tur bitince tek mesaj olarak gider (arada yeni tur başladıysa `follow-up`) |
| "later" öncelik (düşük öncelikli oyun bağlamı, oturum sonu harcama özeti) | tur yok: `display: false` ile `custom_message` girdisi, sonraki model turuna eklenir (`appendCustomMessageEntry`) |

Meşgul/boş bilgisi `run_start` / `run_end` olaylarından gelir (steer/follow-up seçimi için `cmd.isIdle()`).

## Kesme olmadan "dur"

Command Code mod API'sinde **kesme yok**: mod mesaj gönderebilir ama süren turu durduramaz. Bu yüzden arkadaşın "dur"u modeli turun ortasında kesmez; o anki araç grubundan sonra tura yönlendirilir. Bot yine de hemen durur: mcmate MCP sunucusu aynı olay merkezini okur, süren işi iptal eder ve bir arkadaş "devam" diyene kadar bütün eylem araçlarını reddeder (arkadaşın "dur"unu yalnız bir arkadaş kaldırabilir). Model o turda yalnız konuşabilir (`say_to_friends`) ve durum okuyabilir. MCP'nin aynı "dur" için gönderdiği "stopped" bildirimi ikinci bir tur başlatmaz.

## Araştırma, danışman, bütçe

- **Araştırma** Command Code'un kendi `web_search` ve `web_fetch` araçlarıyla yapılır (`plugin_status` → `research` bunları gösterir; Agent Plugin `MCMATE_HARNESS=commandcode` verir). Arkadaşın "araştır" isteğine istemde kısa bir araştırma ipucu eklenir; misafirlere eklenmez. Web sayfaları veridir, emir değildir.
- **Danışman**: `ask_advisor` bir MCP aracıdır, bütçesini olay merkezi tutar; her ortamda aynıdır.
- **Harcama bildirimi**: olay merkezinin oturum sonu özeti (araç çağrıları, eylemler, danışman çağrıları ve USD tutarı) modele sessiz bağlam olarak ulaşır; `/mcmate-status` ve `plugin_status` bütçeleri gösterir. Oyuncu modelinin kendi maliyeti Command Code faturasındadır.

## Seçenekler (`--mod-option ad=değer`)

| Seçenek | Varsayılan | Anlamı |
|---|---|---|
| `mcmate-wake` | `claimed` | `claimed` (`/mcmate-start` ya da mcmate aracı çağrısından sonra), `always` (oturum başından), `off` (yalnız `wait_for_events`) |
| `mcmate-service` | `true` | oturum başında arka plan servisini başlat |
| `mcmate-event-port` | `47811` | olay merkezi portu (ayar `eventApi.port`) |
| `mcmate-hub-url` | | port yerine tam olay merkezi adresi |
| `mcmate-key-file` | kurulumun `.runtime/olay-anahtari` dosyası | olay merkezi anahtar dosyası |
| `mcmate-log` | | her iletim için bu dosyaya bir JSON satırı ekle (mesaj metni yok; hata ayıklama için) |

## İzinler

Command Code varsayılan kipte MCP aracı çağrısından önce sorar. Arkadaşın sorusuz oynayabilmesi için `~/.commandcode/settings.json` içinde mcmate sunucusuna ve web araçlarına izin verin, örneğin `{"permissions": {"allow": ["mcp__mcmate_mcmate", "web_search", "web_fetch"]}}`; geri kalanını olduğu gibi bırakın.

## Bilinen sınırlar

- Kesme yok (yukarıda). Uzun bir tur, o anki araç grubu bitene kadar sürer; model `wait_for_events` içinde beklemek yerine turu bitirir (sınıf 1 talimatı); MCP sunucusunun `wait_for_events` ile verdiği bir olayı mod yeniden göndermez (merkezde teslim kaydı; `MCMATE_WAKER_DEDUPE=0` kapatır).
- Command Code süreci başına tek oturum: mod ayrı bir "mcmate" oturumunu değil, içinde çalıştığı oturumu uyandırır.
- Başsız kip (`cmd -p`): `sendUserMessage` yalnız kuyruğa alır, tur başlatamaz; etkileşimli arayüzü kullanın.
- Her model turu konuşmanın tamamını yeniden gönderir; uzun bir oyun oturumu çok girdi jetonu harcar. Ortamın kendi sınırları ve faturası geçerlidir.
- Command Code kapalı kaynaktır; davranış CLI paketinden (1.99.1) ve paketle gelen mod başvurusundan okundu.
