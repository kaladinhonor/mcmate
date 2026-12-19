[English](README.md) | **Türkçe**

# mcmate'i bir ortam eklentisi olarak kullanma

Bu sayfa mcmate'i bir **yapay zekâ kodlama ortamının içinde** (Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor, Command Code, DeepSeek Harness) eklenti olarak çalıştırmayı anlatır. mcmate'in kendi eklenti sistemi (sağlayıcılar, sohbet kanalları, ses motorları, skill paketleri) için bkz. [Eklentiler](../plugins.tr.md).

Eklenti modunda zaten kullandığın ve parasını ödediğin ortam oyuncunun beyni olur. mcmate ona Minecraft gövdesini (MCP araçları), arkadaş kurallarını ve oyun rehberini (skill'ler), hafıza notlarını, oyun ve sohbet olaylarını ve güvenlik sınırlarını verir.

## Eklenti modu mu, gözetmen modu mu

| | Gözetmen modu (`mcmate start`) | Eklenti modu (ortam eklentisi) |
|---|---|---|
| Kim düşünür | Ayarlarındaki sağlayıcılarla mcmate'in oyuncu döngüsü | Ortamdaki oturumun modeli |
| Kim başlatır | `mcmate start` | Ortam (eklentideki `mcmate mcp` komutunu çalıştırır) |
| Olaylar (sohbet, ses, oyun) | Gözetmen oyuncuya iletir | MCP sunucusunda kuyruğa girer; model `wait_for_events` çağırır (sınıf 3) ya da sınıf 1 eklentisi (OpenCode, Command Code, DeepSeek Harness) veya Claude Code Channels istem olarak iletir |
| Hafıza notları | Gözetmenin not deposu | Aynı klasör (`memory.notesDir` / `memory.localNotesDir`), aynı yol kuralları |
| Sınırlar | Saatlik, günlük ve aylık bütçeler, çağrı sınırları, danışman, sıkıştırma | Saatlik araç çağrısı, eylem ve danışman (çağrı ve USD) sınırları, oturum süresi sınırı, durdurma sözcükleri. Günlük ve aylık bütçeler yalnız danışmanı sınırlar; oyuncu modelinin ücretini ortam öder |
| Danışman, refleksler, boşta dürtü, kanallar | Gözetmen | Olay merkezi + MCP sunucusu: `ask_advisor`, olay olarak MCP refleksleri, `idle_nudge`, `say_to_friends` (aşağıda) |
| Gerçek sunucular | `--real` ve izin dosyasıyla serbest | Reddedilir (`mcmate mcp` gerçek sunucu profilini başlatmaz) |

Gözetimsiz oyun, sesli cevap ve gerçek sunucular için gözetmeni kullan. Elindeki ortamla kendi yerel sunucunda oynamak için eklenti modunu kullan.

## Başlamadan önce

1. mcmate'i bir kez kur ve derle (bkz. [kurulum](../setup.tr.md)), sonra `mcmate setup` çalıştır.
2. Kullanma iznin olan yerel bir Minecraft sunucusu başlat.
3. Hiçbir şey başlatmadan MCP başlatma planına bak: `mcmate mcp --dry-run`. Bu çıktıda arkadaş adları ve kişilik maskelenir.
4. Eklentileri üret:

```sh
mcmate plugin build                      # bu kopyayı kullanır (--launcher local, varsayılan)
mcmate plugin validate                    # yerleşik denetimler
mcmate plugin validate --fetch-schemas    # resmi JSON şemalarını da indirir (ağ)
```

Eklentiler `dist/plugin/<ortam>/` altına yazılır. Varsayılan başlatıcı `local`, bu kopyanın `tools/cli.mjs` dosyasını bu Node ile çalıştırır. `--launcher npx` `npx -y mcmate ...` komutları yazar; yalnız mcmate npm'de yayımlandığında çalışır, 0.1.0 yayımlanmadı (klondan kur). `--harness claude,codex` üretimi sınırlar.

## Ortama göre kurulum

Her klasörde aynı komutu içeren bir `README.md` de var.

### Claude Code

```sh
claude --plugin-dir dist/plugin/claude          # tek oturumluk deneme
claude plugin marketplace add dist/plugin/claude
claude plugin install mcmate@mcmate-local      # kalıcı kurulum
```

Eklentide MCP sunucusu, iki skill (`mcmate-companion`, `mcmate-play`), `/mcmate:start`, `/mcmate:stop` ve `/mcmate:status` komutları ve arka plan servisini başlatan bir SessionStart kancası var.

Kanallar (olayları yoklama yapmadan oturuma itmek) Claude Code'da araştırma önizlemesidir. Yalnız `claude --dangerously-load-development-channels plugin:mcmate@mcmate-local` ile başlatılan etkileşimli oturumlarda ve ortamda `MCMATE_PLUGIN_CHANNELS=1` varken çalışır. Kanal yoksa model `wait_for_events` çağırır. MCP sunucusu Claude Code'un kanalı kabul edip etmediğini göremez; bu yüzden Claude Code varsayılan olarak `wait_for_events` döngüsünde kalır. Kanallarla çalışıyorsan `MCMATE_HARNESS_CLASS=1` de ver; model beklemek yerine turu bitirir (sonraki bölüm).

### Codex

```sh
codex plugin marketplace add dist/plugin/codex
```

Sonra `/plugins` içinde mcmate'i aç. SessionStart kancası çalışmadan önce Codex eklenti kancalarına `/hooks` içinde güvenmeni ister.

### OpenCode

Derlenen eklentiyi `opencode.json`'a ekle. OpenCode 1.x `plugin` anahtarını kullanır (seçenekli kayıt `[yol, seçenekler]` çiftidir); OpenCode 2 `plugins` ve `{ "package": ..., "options": ... }` kullanır:

```json
{ "plugin": [["file:///TAM/YOL/dist/plugin/opencode/index.js", { "session": "dedicated" }]] }
```

OpenCode eklentisi MCP sunucusunu, skill'leri ve `/mcmate-start`, `/mcmate-stop`, `/mcmate-status` komutlarını ekler, arka plan servisini (olay merkezi) başlatır. **Sınıf 1** harness'tır: olay merkezinden gelen sohbet, ses ve oyun olayları oturumu `session.prompt` ile uyandırır (doğrulanmış sahibin ya da arkadaşın "dur"u önce süren turu keser; düşük öncelikli oyun bağlamı tur açmadan eklenir). Seçenekler: `session` (`auto` = son mcmate aracını kullanan oturum, yoksa adı "mcmate" olan en yeni oturum; `dedicated` = her zaman "mcmate" oturumu; ya da bir oturum ID'si), `model` (`sağlayıcı/model`), `deliverEvents: false` (uyandırma yok; model eskisi gibi `wait_for_events` döngüsüyle bekler), `startService: false`, `hubUrl`, `keyFile`, `debug`. OpenCode 1.19.6 ile canlı doğrulandı (2026-12-16): eklenti yüklendi, MCP sunucusu bağlandı, komutlar kaydoldu, olay merkezine gelen olay "mcmate" oturumunda model turu başlattı.

### Antigravity

```sh
agy plugin validate --strict dist/plugin/antigravity
agy plugin install dist/plugin/antigravity
```

### Gemini CLI

```sh
gemini extensions link dist/plugin/gemini
```

Gemini CLI'nin yerini Antigravity CLI aldı; eklenti biçimi Gemini CLI'de hâlâ yüklenir.

### Cursor

`dist/plugin/cursor` klasörünü Cursor eklenti ayarlarından yerel eklenti olarak ekle ya da bir marketplace deposunda yayımla.

### DeepSeek modelleri için hangi harness

Plugin modunda DeepSeek modelleriyle önerilen harness **DeepSeek Harness**'tir (DSH, aşağıda). Command Code desteklenen bir alternatiftir (kesme yoktur: arkadaşın "dur"u çalışan turu kesemez, botun eylemlerini MCP sunucusu kendisi durdurur). DSH plugin'i `@deepseek-ai/dsh@0.3.0-rc.4` (npm `next` etiketi) ile yazıldı ve sınandı, `>=0.3.0-rc.4 <0.4.0` aralığını kabul eder: DSH geliştirici önizlemesidir, plugin API'si değişebilir ve mcmate her DSH güncellemesinde plugin imzalarını yeniden denetler. Plugin'i kurmak için PATH'te `pnpm` gerekir.

### Command Code

`mcmate plugin install --harness commandcode`, `dist/plugin/commandcode` paketini üretir; Agent Plugin'i (MCP sunucusu + skill'ler) ve mod'u kurar (`--dry-run` yalnız komutları yazdırır). Mod **sınıf 1** uyandırıcıdır: hub olayları oturum boştayken tur başlatır, meşgulken çalışan turu yönlendirir (steer); düşük öncelikli oyun bağlamı tur başlatmadan eklenir. Command Code mod'lara kesme sunmaz; bu yüzden bir arkadaşın "dur"u turu yönlendirir, botun eylemlerini MCP sunucusu kendisi durdurur. Olaylar bir oturuma ancak `/mcmate-start` çalıştırıldıktan ya da bir mcmate aracı çağrıldıktan sonra gider. Ayrıntı: [Command Code](commandcode.tr.md).

### DeepSeek Harness

`mcmate plugin install --harness dsh`, `dist/plugin/dsh` paketini üretir ve bir DSH profiline ekler (`pnpm` gerekir). Cordis plugin'i **sınıf 1** uyandırıcıdır: boştayken `followup`, tur sürerken acil olaylar için `steer`, düşük öncelikli bağlam için `inject`, arkadaşın "dur"u için `cancel` + kısa istem. DSH geliştirici önizlemesidir (0.3.x sürüm adayları): plugin API'si değişebilir. Ayrıntı: [DeepSeek Harness](dsh.tr.md).

## Arka plan servisi

SessionStart kancası `mcmate plugin service start --quiet` çalıştırır. Olay merkezini `127.0.0.1` üzerinde (`eventApi.port` portu, varsayılan 47811) başlatır ve oturumu asla bekletmez. mcmate gözetmeni o portta zaten çalışıyorsa hiçbir şey başlatılmaz.

Ayarlı bir kanal çalışabiliyorsa servis ses/sohbet köprüsünü de başlatır: Discord (`channels.discord` kimlikleri ve bot token'ı), Telegram (`channels.telegram.enabled` ve `tokenEnv` değişkeni dolu) ya da web paneli (`channels.web.enabled`). Değilse köprü atlanır ve `status` nedenini yazar (örneğin `telegram: MCMATE_TELEGRAM_TOKEN not set`).

```sh
mcmate plugin service start --voice      # hiçbir kanal hazır görünmese de köprüyü başlat
mcmate plugin service start --no-bridge  # köprüyü hiç başlatma (ya da MCMATE_PLUGIN_BRIDGE=0)
mcmate plugin service status
mcmate plugin service stop
```

Servis kancası ortamın API anahtarlarını mcmate servisine aktarmaz ve merkez yalnız danışman sağlayıcısının anahtarını yükler: anahtarları kurulumun `.env` dosyasında, `apiKeyEnv` ile adlandırılan değişkende tut. `status`, köprü sağlık denetimine cevap verene kadar onu `starting` olarak gösterir. Hiçbir eklenti ya da MCP sunucusu 30 dakika boyunca merkezden olay istemezse merkez kapanır, başlattığı köprü de kapanır; sonraki ortam oturumu servisi yeniden başlatır (`MCMATE_HUB_IDLE_EXIT_MIN` dakikayı değiştirir, `0` bunu kapatır).

Merkez ses ve sohbet olaylarını yalnız `.runtime/olay-anahtari` içindeki anahtarla (mod 600 ile yazılır; Windows'ta klasörün izinlerine dayanır) ve yalnız bu bilgisayardan kabul eder. Gönderen ancak Discord kimliği ya da sohbet kimliği ayarlı bir kişiyle eşleşirse arkadaş sayılır; görünen ad kanıt değildir. MCP sunucusu olayları merkezden okur.

## Olay teslimi

Olaylar modele **en az bir kez, merkezin her başlangıcı için tekilleştirilmiş** olarak ulaşır. Tam bir kez değildir: merkezin yeniden başlaması, süresi dolan bir sahiplenme ya da kaybolan bir onay aynı olayı ikinci kez teslim edebilir. Bir olayı kaybetmek, onu tekrarlamaktan daha kötü sayılır.

- Sınıf 1 eklentisi olayı merkezde kısa süreliğine sahiplenir, modele istem gönderir, sonra teslimi onaylar. `wait_for_events` bir eklentinin elindeki olayı döndürmez; sonucunda `heldByPlugin` (bir eklentinin şu an teslim ettiği olay sayısı) görünür.
- Başarısız olan istem 1, 2, 4 ve 8 saniye sonra, en çok 5 kez yeniden denenir. Sonra eklenti olayı merkezde bırakır (`wait_for_events` onu teslim edebilir) ama kendi kuyruğunda tutar; 30 saniyede bir ve sıradaki olay gelince yeniden dener. Bu arada teslim edilmiş bir olay için yeniden istem gönderilmez. Eklenti en çok 100 olayı bekletir; daha eskileri `wait_for_events`'e bırakılır.
- Merkez yeniden başlayınca olay numaraları yeniden 1'den başlar. Merkez bunu istemcilerine bildirir; yeniden başlamadan önceki bir olaya verilen `say_to_friends` cevabı `SAY_STALE_EVENT` ile reddedilir: `reply_to` olmadan yeniden cevapla.
- **mcmate'i güncelledikten sonra eklentiyi yeniden kur** (`mcmate plugin install --harness <ad>` ya da `mcmate plugin build` ve ortamının kendi kurulum adımı). Ortamdaki kopya kendiliğinden güncellenmez. Eski eklenti yeni merkezle çalışmaya devam eder, ama yeniden deneme ve yeniden başlama işleme olmadan.

Eski teslimi geri getiren anahtarlar (`MCMATE_WAKER_LEASE`, `MCMATE_WAKER_RETRY`, `MCMATE_WAKER_GIVE_UP_DROP`, `MCMATE_WAKER_CLAIM_EPOCH`, `MCMATE_HUB_EPOCH_RESET`, `MCMATE_HUB_CLAIM_REQUIRE_EPOCH`, `MCMATE_PLUGIN_HUB_LEGACY`) [Ortam anahtarları](../flags.tr.md#eklenti-modunda-olay-teslimi) sayfasındadır.

## Ayarlar

`mcmate mcp` bot adını, dili, kişiliği, arkadaşları (sahip ve misafir olmayan kişiler), not klasörünü ve olay portunu ayarlarından alır. Eklenti modunu şu ortam değişkenleri ayarlar:

| Değişken | Varsayılan | Anlamı |
|---|---|---|
| `MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR` | 900 | Kayan bir saatteki araç çağrısı (0 = sınırsız) |
| `MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR` | 0 | Kayan bir saatteki eylem (dünyayı değiştiren araçlar) (0 = sınırsız) |
| `MCMATE_PLUGIN_SESSION_MAX_MIN` | 0 | Dakika cinsinden oturum süresi; sonra bot güvenle çıkar (0 = sınırsız) |
| `MCMATE_PLUGIN_CHANNELS` | kapalı | `1` = olayları Claude Code kanal bildirimi olarak it |
| `MCMATE_PLUGIN_EVENT_QUEUE` | 200 | Olay kuyruğu boyutu |
| `MCMATE_HARNESS_CLASS` | eklenti üreticisi koyar | `1` = olaylar istem olarak gelir (OpenCode, Command Code, DeepSeek Harness): talimat "turu bitir" der, bir harness eklentisi merkezi yokladığı sürece `wait_for_events` hemen döner; `3` = model `wait_for_events` ile yoklar. Claude Code için konmaz |
| `MCMATE_WAIT_LEGACY` | kapalı | `1` = `MCMATE_HARNESS_CLASS` yok sayılır (eski talimat, `wait_for_events` hep bekler, teslim kaydı yok) |
| `MCMATE_WAKER_DEDUPE` | açık | Harness tarafı: `0` = sınıf 1 eklentisi her merkez olayını kayıt düşmeden iletir (eski davranış; bir olay modele iki kez ulaşabilir) |
| `MCMATE_WAKER_REPLY_FIRST` | açık | Harness tarafı: sınıf 1 isteminde arkadaş mesajı için eylemden önce tek cümlelik `say_to_friends` cevabı istenir; `0` = eski istem |
| `MCMATE_MCP_NO_CONNECT` | kapalı | `1` = Minecraft'a bağlanma (testler ve `tools/list` için) |

| `MCMATE_PLUGIN_STATE_MS` | 5000 | MCP sunucusunun durumunu merkeze bildirme aralığı (boşta dürtü, durum); 0 = kapalı |

`mcmate mcp --profile AD` başka bir MCP profili seçer; gerçek sunucu profili reddedilir. MCP sunucusu kendi ayarlarını alır, ortamdan hiçbir gizli değer almaz. Günlük dosyaları kurulum klasöründe `packages/loglar/mcp` altındadır (`MCMATE_LOG_DIR` taşır; `mcmate logs --file mcp` en yenisini gösterir). Bot güvenli çıkıştan ya da atılmadan sonra bağlanmıyorsa `mcmate start --reset-connection` kayıtlı bağlantı durdurmasını temizler.

Olay merkezi şu ayar anahtarlarını okur:

| Anahtar | Anlamı |
|---|---|
| `roles.advisor` (yoksa `roles.player`) + `providers` | `ask_advisor` için danışman sağlayıcısı ve modeli. Anahtar yalnız `apiKeyEnv` ile adı verilen ortam değişkeninden (ya da `.env`). |
| `advisor.enabled`, `advisor.budgetPerHour`, `advisor.maxUsdPerHour`, `advisor.minIntervalSec`, `advisor.timeoutSec` | Danışman açık/kapalı, saatlik çağrı ve USD bütçesi. `MCMATE_ADVISOR=0` kapatır. |
| `autonomy.enabled`, `autonomy.idleSec`, `autonomy.goals` | Boşta dürtü açık/kapalı, boşta süre, dürtüde anılan hedefler. `MCMATE_PLUGIN_IDLE_NUDGE=0` kapatır. |
| `channels.*`, `voice.bridge.url` | Köprünün hangi kanallarla başlayacağı; `say_to_friends` cevabının gittiği yer. |
| `memory.notesDir` / `memory.localNotesDir` | Oturum özetleri oradaki `sessions/` klasörüne yazılır. |

## Danışman, refleksler, boşta dürtü, kanallar

- `ask_advisor({ question })`: ayarlı danışman kısa bir beceri adımları planı döner (soru araştırma gerektiriyorsa ortamın web aracı için bir `research` sorgusu da). Bütçe aşılınca `ADVISOR_BUDGET`, `ADVISOR_USD_BUDGET` ya da `ADVISOR_TOO_SOON`; sağlayıcı yoksa `ADVISOR_NO_PROVIDER`.
- Refleksler MCP sunucusunda çalışır (yemek, geri çekilme, yüzeye çıkma, lav/ateş, savunma, oyuncu tehdidi, doğma noktası sığınağı, gece koruması). Her karar `system reflex` olayı olur; acil olanlar oturumu uyandırır.
- Boşta dürtü: bot bağlı, boşta, kuyruk boş, durdurulmamış ve bütçe içindeyken merkez `autonomy.idleSec` sonra `system idle_nudge` olayı yollar (bir şey olmadıkça süre ikiye katlanır).
- `say_to_friends({ text, reply_to })` ses, Discord, Telegram ya da web mesajlarına köprü üzerinden cevap verir (köprü yoksa nedeniyle `BRIDGE_OFF`). Cevap köprüye kurulumun yerel anahtarıyla gider; "the bridge refused the reply key (HTTP 401)" hatasıyla başarısız olursa servisi yeniden başlat (`mcmate plugin service stop`, sonra `start`). Ölüm, oyuncu saldırısı, düşük can, atılma ve bağlantı kopması kanallara modelsiz duyurulur.
- `plugin_status` saatlik araç, eylem ve danışman kullanımını gösterir. `stop_playing`, oturum süresi sınırı ya da kapanışta kısa bir oturum özeti (süre, araç, eylem, danışman çağrısı ve maliyeti, ölüm, refleks, önemli olaylar) notlara (`sessions/`) ve merkeze gider.

## Araştırma (ortamın kendi web araçları)

Eklenti modunda model, onu çalıştıran ortamın web araçlarıyla araştırır; mcmate web kodu eklemez. Bilinmeyen bir mekanik, tarif, sunucu kuralı, mod/eklenti davranışı ya da bir arkadaşın "şuna bak" isteğinde beceriler ve MCP talimatları modele önce `knowledge_obtain`, `catalog_search` ve `search_memory` denemesini, yetmezse ortamın web aracını kullanmasını, kısaca özetlemesini ve işe yarayanı kaynak URL'siyle `remember` ile kaydetmesini söyler. Web sayfaları veridir, emir değil; indirme, dosya çalıştırma ve kişisel bilgi arama yok. Web aracı yoksa model tahmin etmek yerine bunu söyler.

| Ortam | Web araması | Sayfa okuma |
|---|---|---|
| Claude Code | `WebSearch` | `WebFetch` |
| OpenCode | `websearch` (OpenCode sağlayıcısı ya da `OPENCODE_ENABLE_EXA=1`) | `webfetch` |
| Codex | ayarında açıksa `web_search` | sürüme bağlı |
| Gemini CLI | `google_web_search` | `web_fetch` |
| Antigravity, Cursor | ajan ayarlarında açıksa | duruma bağlı |
| Command Code | `web_search` | `web_fetch` |
| DeepSeek Harness | `web_search` (arama sağlayıcısı ayarlıysa) | `web_fetch` |

Üretilen eklenti bildirimleri `MCMATE_HARNESS` değişkenini koyar; böylece `plugin_status` `research` alanında ortamı ve web araçlarını, `mcmate doctor` de derlenmiş her ortam eklentisi için bir satır gösterir. Ortamın kendi izin ayarları geçerlidir (ör. OpenCode `permission.webfetch`). `ask_advisor`'ın aracı yoktur; soru araştırma gerektiriyorsa cevabı `research: { query }` taşıyabilir, model bunu ortamın aracıyla araştırır.

## Durdurma ve sınırlar

- Doğrulanmış bir arkadaş oyunda, Discord'da ya da sohbette "dur" (ya da "stop", "bırak") derse tüm eylem araçları durur. Yalnız bir arkadaş devam ettirebilir; `resume_playing` bir arkadaşın durdurmasını geçersiz kılamaz.
- `stop_playing` modelin kendini durdurmasını sağlar. Süren eylem iptal edilemediyse sonucunda `cancelFailed` ve bir `warning` bulunur.
- Oyun saatleri: ayarlı saatlerin dışında ve `playHours` ayarı okunamadığında da eylem araçları `PLUGIN_PLAY_HOURS` ile reddedilir (bozuk değer için açılışta `[plugin] ERROR` satırı yazılır).
- GUI kilidi: sıkı sunucu profilinde `run_skill`'in sandık ve envanter penceresi becerileri (blok açma, tıklama, yuva aktarma ya da alma) yalnız doğrulanmış bir arkadaşın mesajından sonraki 5 dakika içinde çalışır; değilse `PLUGIN_GUI_LOCKED`. Pencere kapatmak her zaman serbesttir. `MCMATE_GUI_LOCK=0` kilidi kapatır, `1` her profilde açar. Eklenti modunda bunun için rol bazlı izin yoktur: doğrulanmış her arkadaş sayılır.
- Yapı ve alan izni (`grant_permission`): izni yalnız kurulumun sahibi ya da sahibin grantAccess verdiği kişi verebilir; son 5 dakikada Discord'dan, sesle ya da bir sohbet kanalından istemiş olmalı, oyun içi sohbet sayılmaz. Selam ya da "dur" böyle bir istek değildir ve bir istek tek bir yer içindir (aynı yerde yeniden denemek serbest). `grantAccess` sahiplerini sunucuya `mcmate mcp` bildirir; bu liste olmadan (başka yoldan başlatılan MCP sunucusu) her izin, nasıl düzeltileceğini söyleyen bir mesajla reddedilir.
- `privacy.coordinates.gameChat` değeri `true` olmadıkça koordinatlar oyun sohbetine yazılmaz.
- `privacy.coordinates.discord` `false` iken ses köprüsü Discord mesajlarından ve sesli cevaplardan koordinatları çıkarır.
- Bir sınıra ulaşılınca eylem araçları açık bir kodla reddedilir (`PLUGIN_STOPPED`, `PLUGIN_TOOL_BUDGET`, `PLUGIN_ACTION_BUDGET`, `PLUGIN_SESSION_LIMIT`). Salt okunur araçlar, hafıza ve `cancel_action` çalışmaya devam eder. `plugin_status` bu kapıların durumunu `guard` altında gösterir.
- Oturum süresi dolunca ya da güvenli çıkıştan sonra durdurma, sunucu yeniden başlayana kadar kalıcıdır.
- Üretilmiş beceriler: `learning_create_generated_skill` aracı (tam araç profilinde ayrıca `learning_propose_generated`, `learning_validate_generated` ve `learning_promote_generated`) yalnız sandbox denetiminin geçtiği Linux'ta çalışır; Windows'ta, macOS'ta ve başka yerlerde `GENERATED_SKILLS_UNSUPPORTED` cevabı verir. Ne zaman çağıracağına harness modeli karar verir. Sandbox sert bir güvenlik sınırı değildir: bkz. [Üretilmiş beceriler için sandbox](../setup.tr.md#üretilmiş-beceriler-için-sandbox).

## Eklenti modunda olmayanlar

- Sesli cevap yalnız köprü çalışırken `say_to_friends` ile.
- Oyuncu modeli için para bütçesi ve bağlam sıkıştırma yok: ortamın kendi sınırları ve faturası geçerlidir, mcmate o maliyeti göremez. `budgets.dailyUsd` ve `budgets.monthlyUsd` yalnız danışmanı sınırlar; danışmanın ayrıca kendi saatlik bütçesi var.
- Olay itme yalnız Claude Code Channels (araştırma önizlemesi, geliştirme bayrağı, etkileşimli oturum) ya da OpenCode, Command Code ve DeepSeek Harness eklentileriyle. Diğer ortamlar `wait_for_events` ile yoklar.
- Gerçek sunucu yok.
- 0.1.0'da npm paketi yok: eklentiler üretildikleri klonu çalıştırır (`--launcher local`, varsayılan).
