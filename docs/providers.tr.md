[English](providers.md) | **Türkçe**

# Sağlayıcılar ve modeller

mcmate dil modelleriyle *sağlayıcılar* üzerinden konuşur. Her rol kendi sağlayıcısını ve modelini seçer; böylece karıştırabilirsin, örneğin hızlı ve ucuz bir oyuncu modeli ile daha güçlü bir danışman.

## Roller

| Rol | Görev | Gereken |
|---|---|---|
| `player` | Oyunda hareket eder: sohbeti okur, araç çağırır, botu yürütür. | Araç çağırma, uzun bağlam, düşük gecikme. |
| `advisor` | İstendiğinde ya da oyuncu takılınca büyük işleri (yapı, tarla, yolculuk) planlar. | Güçlü akıl yürütme. |
| `researcher` | İsteğe bağlı; danışman için bilgi arar. | Web erişimi işe yarar. |
| `summarizer` | İsteğe bağlı; uzun geçmişleri kısaltır. | Ucuz ve hızlı. |

Oyuncu her zaman Claude Agent SDK döngüsünde çalışır (olaylar, durdurma, sıkıştırma, hafıza, bütçeler). `claude-agent` sağlayıcısında (Anthropic API anahtarı ya da isteğe bağlı Claude girişi) SDK doğrudan Anthropic ile konuşur. OpenAI uyumlu bir sağlayıcıda ya da ChatGPT / Copilot abonelik girişlerinde süpervizör yerel bir çeviri geçidi açar (yalnız loopback, rastgele anahtar); geçit SDK'nın Anthropic Messages isteklerini o sağlayıcıya Chat Completions çağrısı olarak iletir. Bu yol **deneyseldir**: `mcmate doctor` uyarı gösterir, araç çağırma kalitesi modele bağlıdır ve model somut bir ad olmalıdır (`auto` olmaz). CLI alt süreç sağlayıcıları oyuncuyu yönetemez; `mcmate doctor` hata verir ve süpervizör açılmaz. Hiçbir zaman sessizce başka bir girişe geçmez.

Geçit üzerinden SDK'nın istediği her model (küçük yan iş modelleri dahil) ayarlı oyuncu modeline gider. Bazı adları başka modele göndermek için `MCMATE_PLAYER_MODEL_ALIASES` değişkenine `{"haiku":"gpt-5-mini"}` gibi bir JSON nesnesi ver (anahtarlar `haiku`, `sonnet`, `opus`, `small` ya da istenen adın kendisi). Çıkış sınırı düşük sağlayıcılar için `MCMATE_GATEWAY_MAX_TOKENS` yukarı gönderilen çıkış token sayısını sınırlar. Maliyet sağlayıcının bildirdiği fiyattan ya da katalog fiyatından gelir; ikisi de bilinmiyorsa yalnız saatlik çağrı sınırı uygulanır.

## API anahtarlı sağlayıcılar

Bunları `mcmate setup` içinde seç. Ayarlar yalnız ortam değişkeninin *adını* saklar; anahtar `.env`'e gider.

| Ön ayar | Değişken | Anahtar nereden alınır |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | Anthropic Console |
| `openai` | `OPENAI_API_KEY` | OpenAI Platform |
| `gemini` | `GEMINI_API_KEY` | Google AI Studio |
| `openrouter` | `OPENROUTER_API_KEY` | openrouter.ai, birçok sağlayıcı için tek anahtar |
| `custom` | `CUSTOM_API_KEY` | Herhangi bir OpenAI uyumlu uç; taban URL'yi sen verirsin |

### API'li abonelik planları

Bu planlar bir API anahtarı ve OpenAI uyumlu bir uç verir; bu yüzden her API anahtarlı sağlayıcı gibi çalışır. Ön ayar taban URL'yi doldurur; değiştiyse sağlayıcının belgesine bak ve `providers.<id>.baseUrl` değerini düzenle.

| Ön ayar | Değişken | Taban URL |
|---|---|---|
| `commandcode` | `COMMANDCODE_API_KEY` | `https://api.commandcode.ai/provider/v1` |
| `opencode-zen` | `OPENCODE_API_KEY` | `https://opencode.ai/zen/v1` |
| `opencode-go` | `OPENCODE_API_KEY` | `https://opencode.ai/zen/go/v1` |
| `openrouter` | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |
| `zai` | `ZAI_API_KEY` | `https://api.z.ai/api/coding/paas/v4` (Z.ai kodlama planı) |
| `kimi` | `KIMI_API_KEY` | `https://api.kimi.com/coding/v1` (Kimi Code planı; Moonshot platform API'si için `custom` ile `https://api.moonshot.ai/v1` kullan) |
| `minimax` | `MINIMAX_API_KEY` | `https://api.minimax.io/v1` |

Abonelik planları çoğu zaman çağrı başına fiyat bildirmez. mcmate bu durumda para yerine çağrı sayar; saatlik çağrı sınırını (`budgets.player.maxCallsPerHour`) düşük tut.

## Anthropic dışı oyuncunun tepki hızı

Bazı modeller tek turda çok sayıda araç çağırır (DeepSeek ölçümü: 10-56 çağrı, tur 1,5-4 dakika). Bu durumda arkadaşın mesajı süren adımı bekler. Anthropic dışı oyuncuda mcmate üç ayarı varsayılan olarak açar; Claude oyuncunun davranışı değişmez.

| Ayar (`session.pace`) | Varsayılan | Ne yapar |
|---|---|---|
| `urgentPreempt` | `true` | Tur sürerken gelen doğrulanmış arkadaş mesajı (Discord yazısı, sohbet kanalı, doğrulanmış oyun içi fısıltı ya da anma) turu hemen bitirir ve önce o cevaplanır. Sesli mesajlar her zaman böyle çalışır. |
| `maxToolsPerTurn` | `12` | Bu kadar araç çağrısından sonra modele turu kısa bitirmesi söylenir. `0` kapatır. |
| `maxTurnSec` | `150` | Daha uzun süren tur kesilir ve yeni bir turda devam eder. `0` kapatır. |
| `advisorTimeoutSec` | `90` | Anthropic dışı danışmanın zaman aşımı. Bu değerle `advisor.timeoutSec` arasından büyük olan kullanılır. |

Sağlayıcı ön ayarları kendi değerlerini verebilir (ön ayar dosyasında `pace`); `session.pace` ön ayarın önüne geçer. Danışman bir arkadaş isteğinde zaman aşımına düşerse ya da başarısız olursa oyuncuya kısa bir not gider ve oyuncu isteği kendisi planlar. Ortam anahtarları: `MCMATE_PACE=0` hepsini kapatır; `MCMATE_URGENT_PREEMPT`, `MCMATE_TURN_MAX_TOOLS`, `MCMATE_TURN_MAX_SEC` ve `MCMATE_ADVISOR_TIMEOUT_SEC` tek tek değerleri değiştirir.

Danışman rolü çözülemezse (örneğin `roles.advisor.provider` tanımlı olmayan bir sağlayıcıyı gösteriyorsa) danışman kapalıdır: süpervizör nedeniyle birlikte `advisor disabled: role configuration error` yazar ve danışman çağrısı yapmaz. Makinedeki Claude girişine düşmez (`MCMATE_ADVISOR_ROLE_FALLBACK=1` bu geri düşüşü geri getirir).

Danışmanın web araştırması (web araması, sayfa okuma, yapı planı indirme) Claude danışman gerektirir. Başka sağlayıcıdaki danışmanda araştırma istekleri normal plan yoluyla işlenir. Araştırmacı yalnız varsayılan porttaki `https` adreslerini okuyabilir; mcmate adı kendisi çözdükten sonra yerel ve özel adresleri reddeder. Bağlantıyı ise Agent SDK kurar ve adı kendi başına yeniden çözer.

## Yerel modeller (Ollama)

Ollama'yı kur, araç destekli bir model indir ve `ollama` ön ayarını seç. Anahtar gerekmez; varsayılan adres `http://127.0.0.1:11434/v1`.

## Model seçimi

- `mcmate models refresh` yapılandırılmış her sağlayıcının model listesini indirir ve `.runtime/models-cache.json` içinde önbelleğe alır. `mcmate models list` önbelleği ağa çıkmadan gösterir.
- `model: "auto"` rol için önerilen modeli katalogdan seçer (bağlam boyutu, araç desteği, fiyat, yenilik). Anthropic API anahtarı ya da Claude girişiyle katalog boşsa (henüz `mcmate models refresh` yapılmadıysa) oyuncu `claude-haiku-5-5`, danışman `claude-sonnet-5-5` alır; süpervizör logu seçimi yazar.
- Sabit bir kimlik (ör. `roles.advisor.model`) her zaman `auto`'nun önüne geçer. `autoUpgrade: true` sabit kimliği aynı ailenin yeni sürümlerine taşır.

```sh
npx mcmate config set roles.player.model auto
npx mcmate config set roles.advisor.provider openrouter
```

## Abonelik girişleri (isteğe bağlı)

Bazı sağlayıcılar API anahtarı yerine kendi sohbet aboneliğinle de kullanılabilir. Bu girişler **varsayılan olarak kapalıdır**. Birini `mcmate setup` içinde ya da `mcmate login --provider <id>` ile seçtiğinde mcmate şu uyarıyı gösterir:

> Bu, sağlayıcının kullanım koşullarını ihlal edebilir. Risk sana aittir. Aboneliği paylaşma ve aşırı kullanma.

Giriş yalnız `I understand` yazdıktan sonra açılır. mcmate `providers.<id>.subscriptionLogin: { "acceptedRisk": true, "acceptedAt": "<zaman>" }` kaydını yazar. Token'lar yalnız sahibinin okuyabileceği izinle yerel bir dosyada kalır (düz metin, şifreli değil); mcmate onları bilerek loglara yazmaz, ama log filtreleri desen tabanlıdır ve mutlak bir engel değildir (bkz. [Korumaların sınırları](setup.tr.md#korumaların-sınırları)); `mcmate doctor` yalnız var olup olmadığını söyler. 7/24 ya da çok kullanıcılı kullanım için API anahtarı önerilir. Bu ön ayarlar deneysel olarak işaretlidir.

| Ön ayar | Giriş | Adaptör |
|---|---|---|
| `claude-subscription` | Resmî Claude Code CLI girişiyle Claude aboneliğin. | `claude-agent` (`auth: "claude-login"`) |
| `chatgpt-subscription` | Resmî "Sign in with ChatGPT". | `chatgpt-login` |
| `copilot-subscription` | GitHub Copilot aboneliğin. | `copilot-login` |

Giriş için:

```sh
npx mcmate login --provider chatgpt-subscription
npx mcmate login --provider copilot-subscription
npx mcmate login --provider claude-subscription   # yalnız Claude Code girişinin var olduğunu denetler
```

Giriş henüz açık değilse komut önce uyarıyı gösterir ve `I understand` yazmanı ister (betikler `--accept-risk "I understand"` verebilir). Bundan önce sağlayıcıya hiçbir şey gönderilmez. Giriş için etkileşimli bir terminalde olman gerekir; terminal yoksa yalnız onayın kaydedilir.

Token'lar kurulum klasöründe `secrets/subscriptions.json` dosyasında düz metin olarak tutulur (git dışı, yalnız sahibinin okuyabileceği izin; başka bir yol için `MCMATE_SECRETS_FILE` ayarla). Bu dosyayı okuyabilen herkes girişleri kullanabilir. Dosya bozulursa mcmate onu `subscriptions.json.corrupt-<zaman>` adıyla saklar ve yenisini başlatır; yeniden giriş yaparsın. Hata mesajları yalnız HTTP durumunu ve bilinen bir hata kodunu taşıyacak biçimde kurulur; token ya da sağlayıcının yanıt metni yer almaz. Abonelik çağrıları fiyat bildirmez (`costSource: "unknown"`), bu yüzden yalnız çağrı sınırları geçerlidir.

### Sign in with ChatGPT

`mcmate login --provider chatgpt-subscription` bir adres yazdırır. Adresi tarayıcıda aç ve kendi ChatGPT Plus ya da Pro hesabınla giriş yap; tarayıcı aynı makinedeki `http://localhost:1455/auth/callback` adresine döner. Uzak bir sunucudaysan önce bu portu yönlendir (örneğin `ssh -L 1455:localhost:1455 <sunucu>`). mcmate token'ı kendisi yeniler. Giriş, resmî Codex CLI'ın mcmate'e gömülü olan herkese açık istemci kimliğini kullanır.

Model çağrıları ChatGPT aboneliklerinin kullandığı Responses ucuna (`https://chatgpt.com/backend-api/codex`) gider; botun eylemleri araç çağrılarıyla yapılır. Planının sunduğu bir model seç, örneğin `gpt-5.5`. Yalnız kişisel oyun için kullan; hesabı paylaşma. Abonelik sınırları geçerlidir.

### Claude aboneliği

Resmî Claude Code CLI ile bir kez `claude` çalıştırıp giriş yap. mcmate bu girişi kullanır, token'ı asla okumaz ya da kopyalamaz. `mcmate login --provider claude-subscription` yalnız Claude Code girişinin bulunup bulunmadığını söyler.

### GitHub Copilot

`mcmate login --provider copilot-subscription` bir GitHub adresi ve kısa bir kod yazdırır. Adresi aç, kodu gir ve onayla. mcmate GitHub token'ını saklar ve onu kısa ömürlü bir Copilot token'ıyla değiştirir; bu token süresi dolmadan yenilenir. Model çağrıları Copilot'un OpenAI uyumlu sohbet ucunu kullanır. Bazı yeni modeller orada yalnız Responses API'yi kabul eder; onlar için sağlayıcıda `"wire": "responses"` ayarla:

```sh
npx mcmate config set providers.copilot-subscription.wire responses
```

### Gelişmiş ayarlar

`baseUrl` model ucunu, `loginUrls.auth` / `loginUrls.exchange` giriş ve Copilot token adreslerini değiştirir. Testler ve vekil sunucular içindir; normal kullanımda boş bırak.

`baseUrl` verilmiş ama API anahtarı olmayan bir Claude sağlayıcısı, Claude abonelik girişini o adrese göndermez: alt süreç girişsiz başlar ve çağrı başarısız olur. O uca kendi anahtarını ver (`apiKeyEnv`).

## Oyuncu olarak kurulu harness (deneysel)

API anahtarın yok mu? **OpenCode** ya da **Codex CLI**'ı zaten kendi girişinle kullanıyorsan (abonelik ya da OpenCode'un ücretsiz modelleri), mcmate oyun içi oyuncuyu o harness'ın içinde çalıştırabilir. Harness'ı başsız sunucu olarak mcmate kendisi başlatır; geri kalan her şey aynı kalır: olay kuyruğu, Discord/ses/Telegram, hafıza ve notlar, bütçeler, "dur" ve danışman.

`mcmate setup` içinde seç ("Oyuncu nasıl çalışsın?" → "Kurulu harness") ya da elle yaz:

```json
{
  "providers": {
    "opencode": { "kind": "custom", "adapter": "opencode-serve" }
  },
  "roles": {
    "player": { "provider": "opencode", "model": "opencode/big-pickle", "effort": "medium" },
    "advisor": { "provider": "opencode", "model": "opencode/big-pickle", "effort": "high" }
  }
}
```

| Adaptör | Harness | Nasıl başlatılır | Model kimlikleri |
|---|---|---|---|
| `opencode-serve` | OpenCode | 127.0.0.1'de rastgele port ve parolayla `opencode serve` | OpenCode'un gösterdiği `<sağlayıcı>/<model>` (`opencode models`) |
| `codex-app-server` | Codex CLI | `codex app-server` (stdio üzerinden JSON-RPC) | Codex model adları |

Nasıl çalışır:

- **Araçlar**: mcmate kendi MCP sunucularını (Minecraft araçları ve botun say/not/danışman araçları) harness'a loopback HTTP adresinden, yalnız harness'ın ortamında duran rastgele bir anahtarla sunar. Her araç çağrısı, varsayılan oyuncudaki gibi mcmate'in kendi izin kurallarından ve kancalarından geçer.
- **Başka hiçbir şey**: OpenCode oyuncu ajanı yalnız mcmate'in araçlarını kullanabilir; kabuk, dosya düzenleme, web'den çekme ve harness'ın diğer araçları kapalıdır. Codex salt okunur sandbox ile çalışır ve her onay isteği reddedilir. Harness proje talimatlarını ya da `~/.claude/CLAUDE.md` dosyanı yüklemez.
- **Model ve effort**: `effort`, modelin bir varyantı varsa (örneğin `high`) OpenCode'da o varyanta, Codex'te akıl yürütme düzeyine karşılık gelir. Oyuncu ve danışman farklı modeller kullanabilir.
- **Kullanım ve maliyet**: token kullanımı harness'tan okunur. OpenCode her mesajın maliyetini bildirir (ücretsiz modellerde 0); Codex yalnız token bildirir, orada yalnız saatlik çağrı sınırı uygulanır.
- **Dur ve sıkıştırma**: "dur" harness'ın süren turunu keser. Sıkıştırmayı harness yapar; bağlam `session.autoCompactWindow` değerini aşınca mcmate de ister.
- **Giriş**: harness kendi girişini kullanır; mcmate onun tokenlerini okumaz, kopyalamaz. OpenCode'un ücretsiz modelleri giriş istemez ama kullanım sınırı vardır; sınır dolunca OpenCode "Free usage exceeded" der ve mcmate diğer hız sınırlarındaki gibi bekler. Sürekli kullanım için `opencode auth login` ile giriş yap (ya da OpenCode Go/Zen kullan). Codex için bir kez `codex login` çalıştır.
- **İlk açılış yavaş olabilir**: yeni bir makinede (örneğin yeni bir Colab çalışma zamanında) `opencode serve` ilk isteğe birkaç dakika geç cevap verebilir (bir denemede yaklaşık 6,5 dakika).
- **Program**: harness `PATH` üzerinde değilse `providers.<id>.harness.command` alanına tam yolunu yaz. `mcmate doctor` programın `--version` sorusuna cevap verdiğini denetler.

Bu yol **deneyseldir**: `mcmate doctor` uyarı gösterir. Codex sürücüsü belgelenmiş `codex app-server` protokolünü izler ve yalnız benzetilmiş bir sunucuyla test edildi. Claude Code için harness sürücüsü gerekmez: Claude abonelik girişini (ya da Anthropic anahtarını) seç, varsayılan oyuncu döngüsü onu kullanır.

## Antigravity

Antigravity yalnız iki yolla desteklenir:

- **MCP istemcisi olarak**: Antigravity mcmate MCP sunucusuna bağlanır ve botun araçlarını kendi modeliyle kullanır. Bkz. [MCP istemcileri](mcp-clients.tr.md).
- **Resmî `agy` CLI üzerinden**: kendin kurup giriş yaptığın CLI, danışman ve araştırmacı rolleri için alt süreç olarak çalıştırılır (deneysel).

mcmate Antigravity'nin iç uçlarını asla çağırmaz ve istemcisini taklit etmez. Antigravity için abonelik girişi ön ayarı yoktur.

## Agent SDK sürümü

Süpervizör `@anthropic-ai/claude-agent-sdk` paketini tam bir sürüme sabitler (`^` / `~` yok). Yükseltmek için `packages/supervisor/package.json` içindeki sürümü değiştir, `npm install`, ardından `npm run build` ve `npm test` çalıştır. Geçit sözleşme testi (`anthropic-gateway-sdk.test.ts`) gerçek SDK CLI'ını çeviri geçidine karşı çalıştırır; bu test geçmeden yükseltmeyi yayınlama.

## Anahtarlar ve gizli değerler

- Anahtarlar yalnız `.env`'de (ya da kendi ortamında) durur. Ayar dosyası `apiKeyEnv: "OPENAI_API_KEY"` gibi değişken adlarını tutar.
- Her süreç yalnız kullandığı anahtarları alır; API anahtarı ya da geçitle Claude alt süreci kullanıcı profilinin klasörü yerine kendi ayar klasörüyle çalışır. Bkz. [Güvenlik ve alt süreçlerin ortamı](setup.tr.md#güvenlik-ve-alt-süreçlerin-ortamı).
- `mcmate config set` gizli değere benzeyen anahtarları reddeder.
- Anahtarları issue'lara, loglara ya da ekran görüntülerine asla yapıştırma. Bir anahtar sızarsa sağlayıcıda iptal et ve yenisini oluştur.
