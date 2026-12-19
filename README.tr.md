[English](README.md) | **Türkçe**

# mcmate

**Minecraft: Java Edition sunucuna kendi oyuncusu olarak katılan, seninle konuşup senin koyduğun sınırlar içinde birlikte oynayan bir yapay zekâ arkadaşı.**

**Kimin için.** mcmate, kendi Minecraft: Java sunucusunu işleten, terminal ve Node.js ile rahat olan kişiler içindir. Henüz tek tıkla çalışan bir uygulama değil. Gerekenler: Node.js 24+ (Discord sesi için 24.17+), bir Minecraft: Java Edition **26.3** sunucusu (yalnız 26.3; başka sürümler desteklenmiyor), bot için ayrı bir Minecraft: Java hesabı ve bir API anahtarı ya da bir kodlama harness'ı. Yerel ses modelleri önce Türkçe içindir (konuşma tanıma, uyandırma sözcüğü ve yerel seslendirme sesleri); başka diller için bulut sesini kullan.

[![CI](https://github.com/kaladinhonor/mcmate/actions/workflows/ci.yml/badge.svg)](https://github.com/kaladinhonor/mcmate/actions/workflows/ci.yml)
[![GitHub sürümü](https://img.shields.io/github/v/release/kaladinhonor/mcmate)](https://github.com/kaladinhonor/mcmate/releases)
[![npm](https://img.shields.io/npm/v/mcmate)](https://www.npmjs.com/package/mcmate)
[![Lisans: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Özellikler

- **Sohbet botu değil, gerçek oyuncu.** Kendi hesabıyla girer, vanilla istemci gibi hareket etmeyi hedefler; MCP araçlarıyla kazar, inşa eder, tarım yapar, seni takip eder.
- **İstediğin model.** *Oyuncu* modeli oyunda hareket eder, *danışman* modeli büyük işleri planlar. Varsayılan Anthropic; OpenAI, Gemini, OpenRouter, Ollama ve OpenAI uyumlu her uç yerel çeviri geçidiyle çalışır (*deneysel*).
- **API anahtarı gerekmez.** Kurulu OpenCode'un (ücretsiz modelleri dahil) ya da Codex CLI'ın oyuncu olmasına izin ver (*deneysel*) ya da mcmate'i kodlama harness'ına eklenti olarak kur.
- **Her yerden konuş.** Oyun içi sohbet, Discord yazı ve ses, Telegram ve yerel web paneli. Konuşma tanıma ve seslendirme yerelde ya da bulutta çalışır.
- **Varsayılan olarak güvenli.** Sahip, arkadaş ve misafir rolleri, güvenli alanlar, oyun saatleri, saatlik bütçe, isteğe bağlı günlük ve aylık bütçeler ve model gerektirmeyen "dur". Fiyatı bilinmeyen bir model para bütçelerinde 0 sayılır ve günlüğe yazılır; eklenti modunda harness'ın kendi model harcaması mcmate bütçesine girmez.
- **Hatırlar.** Notlar ve hafıza bağımsız süpervizör ile eklenti modu arasında ortaktır.
- **Senin olduğun yerde çalışır.** Windows, Linux ve macOS; servis olarak, Docker'da ya da bir Google Colab not defterinde (ikisi de *deneysel*). Testler üç sistemde de koşuyor; canlı oyun Windows ve Linux'ta denendi, macOS'ta henüz denenmedi. Testler canlı bir Minecraft sunucusuna değil, sahte bileşenlere karşı koşar; elimizdeki canlı koşular [docs/measurements.tr.md](docs/measurements.tr.md) içinde. İngilizce ve Türkçe arayüz.

## Hızlı başlangıç

Gerekenler: Node.js 24+ (Discord sesi için 24.17+), kullanma iznin olan bir Minecraft: Java Edition 26.3 sunucusu (yalnız 26.3), bot için ayrı bir Minecraft: Java hesabı (asıl hesabını asla kullanma) ve bir model: API anahtarı, yerel Ollama ya da kurulu bir kodlama harness'ı (OpenCode / Codex CLI). Windows, Linux ve macOS. Git yalnız [kaynaktan kurulum](#kaynaktan-kurulum-geliştiriciler-için) için gerekir.

Üç kurulum yolu var:

- **Dene:** `npx mcmate setup`, sonra `npx mcmate start`. npm'in önbellek kopyası dışında kalıcı bir şey kurulmaz.
- **Kalıcı kur:** `npm i -g mcmate`, sonra `mcmate setup` ve `mcmate start`.
- **Bir klasöre kur:** `npm i mcmate` (npm sitesinin gösterdiği komut). O klasörde `npx mcmate setup`, `npx mcmate start` ve `npx mcmate doctor` çalıştır. Ayarlar ve veriler yine kullanıcı veri klasörüne gider, proje klasörüne asla gitmez.

Kurduktan sonra `npx mcmate` yaz (`npm i -g` ile kurduysan `mcmate`): henüz ayar yoksa kurulumu başlatmayı önerir. Sonra istediğin zaman `mcmate setup` ile yeniden çalıştırabilirsin. mcmate sen Türkçeyi seçmedikçe İngilizce konuşur (kurulumdaki dil sorusu, `--lang tr` ya da `MCMATE_LANG=tr`).

`mcmate setup` 6 kısa adımlık bir sihirbazdır: dil, yapay zekâ sağlayıcısı ve anahtar, modeller, Minecraft sunucusu, sen ve bot, ekstralar (Discord, ses). Ok tuşlarını ve Enter'ı kullan; Enter işaretli seçimi korur; Ctrl+C çıkar ve hiçbir şey kaydetmez. Kısa bir kurulum şöyle görünür ("…" burada çıkarılan satırları gösterir):

```text
┌  mcmate setup
│
…
◇  Adım 2/6: Yapay zekâ sağlayıcısı
│  Bot bir yapay zekâ modeliyle düşünür. Modelin nereden geleceğini seç; en iyi sonucu Anthropic
│  anahtarı verir.
│
◇  Bot hangi yapay zekâyı kullansın?
│  Anthropic (Claude) API anahtarı
│
◇  Anthropic API anahtarını yapıştır (gizli; Enter = sonra kendim .env'e eklerim)
│
│
…
◇  Özet ─────────────────────────────────────────────────────────────────────────╮
│  Yapay zekâ         Anthropic · sonra eklenecek (.env içinde ANTHROPIC_API_KEY) │
│  Aylık sınır        Sınır yok                                                   │
│  Sunucu             play.example.net:25565 · sürüm algılanır · Microsoft hesabı │
├─────────────────────────────────────────────────────────────────────────────────╯
◇  Bu ayarlar kaydedilsin mi?
│  Evet
│
◆  Ayarlar <ayar klasörü>\config.json dosyasına kaydedildi.
…
└  Bitti. Sıradaki: npx mcmate start (önce npx mcmate doctor ile kontrol edebilirsin).
```

Anahtar yazarken gizlenir ve yalnız kurulumun `.env` dosyasına kaydedilir. Ayrıntılar ve yerel ses için `mcmate voice install`: [docs/setup.tr.md](docs/setup.tr.md).

`mcmate --version` (ya da `-v`) kurulu sürümü yazar. `mcmate doctor` kurulumu denetler, `mcmate status` neyin çalıştığını gösterir, `mcmate stop` her şeyi durdurur, `mcmate update` mcmate'i günceller. Ayrıntılar: [docs/setup.tr.md](docs/setup.tr.md).

npm paketi yaklaşık 17 MB'tır (açılınca yaklaşık 160 MB) ve yamalı Minecraft 26.3 protokol yığınını çalışmaya hazır taşır: bilgisayarında hiçbir şey derlenmez ve mcmate'in kendi kurulum betiği yoktur. Paket kendi klasörüne asla yazmaz. Ayarların ve verilerin kullanıcı veri klasörüne gider: Windows'ta `%APPDATA%\mcmate`, macOS'ta `~/Library/Application Support/mcmate`, Linux'ta `$XDG_DATA_HOME/mcmate` (yoksa `~/.local/share/mcmate`); `--root` ya da `MCMATE_ROOT` başka bir klasör seçer ([ayarlar nerede saklanır](docs/setup.tr.md#ayarlar-nerede-saklanır)). `mcmate start`, `status` ve `doctor` yeni bir sürüm olduğunda haber verir; günde en çok bir kez ve bot açılırken hiç beklemeden. `MCMATE_NO_UPDATE_CHECK=1` bunu kapatır ([güncelleme](docs/setup.tr.md#güncelleme)).

Ses için kurulum betiği gerekmez. Opus, `opusscript` paketinden gelir (WebAssembly'ye derlenmiş libopus). Tek yerel ses modülü olan `sherpa-onnx-node` (yerel konuşma tanıma) isteğe bağlıdır ve platformun için hazır derlenmiş paket olarak gelir. `mcmate doctor` bir ses modülünün yüklenemediğini söylerse yeniden kur: `npm i -g mcmate` ya da klasörde `npm i mcmate`. Kurulum sırasında npm'in yazabileceği uyarılar [Bilinen kurulum uyarıları](docs/setup.tr.md#bilinen-kurulum-uyarıları) bölümünde açıklanır.

## Kaynaktan kurulum (geliştiriciler için)

mcmate'in kendisi üzerinde çalışacaksan ya da yayımlanmamış bir commit'i çalıştıracaksan bunu kullan. Her şey checkout'ta kalır: ayarlar, veriler ve günlükler. Node.js 24+ ve Git gerekir.

```sh
git clone https://github.com/kaladinhonor/mcmate.git && cd mcmate
npm run bootstrap     # sabitlenmiş 26.3 protokol yığınını derler, kurar ve paketleri derler
npx mcmate setup      # dil, rol başına model, sunucu, bot adı, sahip ve arkadaşlar
npx mcmate start
```

`npx mcmate doctor` kurulumu denetler, `npx mcmate status` neyin çalıştığını gösterir, `npx mcmate stop` her şeyi durdurur. Bot, `npm run bootstrap` komutunun kaynaktan derlediği yamalı Minecraft 26.3 protokol yığınına ihtiyaç duyar. Klonun içinde `npx mcmate` klonun kendi CLI'sini çalıştırır (hiçbir şey indirilmez); `node tools/cli.mjs` de aynı işi yapar. Checkout'u `mcmate update` ile güncelle (`git pull --ff-only` ve `npm run bootstrap` çalıştırır). Ayrıntılar: [docs/setup.tr.md](docs/setup.tr.md#kaynaktan-kurulum-geliştiriciler-için).

## Oynama yolları

| | Bağımsız (`mcmate start`) | Eklenti modu |
|---|---|---|
| Kim düşünür | mcmate'in oyuncu döngüsü (Claude Agent SDK) seçtiğin sağlayıcıyla ya da başsız sürülen kurulu harness'ın | Harness oturumunun modeli |
| mcmate ne ekler | Olay kuyruğu, Discord / ses / Telegram, hafıza, danışman, bütçeler, "dur" | MCP araçları, beceriler (kişilik, kurallar, nasıl oynanır), hafıza, olay kuyruğu, araç sınırları, "dur" |
| En uygun | Gözetimsiz oyun, sesli cevap, gerçek sunucular | Zaten kullandığın harness ile kendi yerel sunucunda oynamak |

Eklenti modu güvenli bölgeleri, saatlik araç çağrısı sınırını ve oyun saatlerini (MCP eylem kapısı) uygular. Günlük ve aylık para bütçeleri (`budgets.dailyUsd`, `budgets.monthlyUsd`) orada yalnız mcmate'in kendi harcamasını, yani danışmanı (`ask_advisor`) sınırlar: oyuncu modelinin ücretini harness öder, mcmate o maliyeti göremez. Discord koordinat maskesi (`privacy.coordinates.discord` değeri `false`) iki modda da çalışır: ses köprüsü her Discord mesajından ve sesli cevaptan koordinatları çıkarır. <!-- claim: setting=privacy.coordinates.discord standalone=applied plugin=applied --> Ayrıntılar ve ortam değişkenleri: [docs/setup.tr.md](docs/setup.tr.md#ortam-değişkenleri-ve-eklenti-modu-sınırları); bu sürümde değişen bir varsayılanı geri getiren anahtarlar: [docs/flags.tr.md](docs/flags.tr.md).

**Harness'lar.** *Uyandırma sınıfı* oyun ve sohbet olaylarının modele nasıl ulaştığını söyler: sınıf 1'de eklenti olayı oturuma kendisi iletir; sınıf 2'de mcmate harness'ı dışarıdan tek bir ACP istemcisiyle sürer; sınıf 3'te model `wait_for_events` ile bekler.

| Harness | Eklenti | Bugünkü uyandırma sınıfı | Oyuncu sürücüsü (bağımsız) |
|---|---|---|---|
| Claude Code | var | Channels ile 1 (araştırma önizlemesi, etkileşimli oturumlar), yoksa 3 | Varsayılan döngü (API anahtarı ya da isteğe bağlı Claude girişi) |
| OpenCode | var | 1, eklenti `session.prompt` (*deneysel*) | `opencode-serve` (*deneysel*) |
| Codex CLI | var | 3 (sınıf 2 planlı) | `codex-app-server` (*deneysel*, benzetilmiş sunucuyla denendi) |
| Antigravity, Gemini CLI, Cursor | var | 3 (sınıf 2 planlı) | — |
| Diğer MCP istemcileri (VS Code, Zed, Warp, …) | MCP ayarı | 3 | — |
| DeepSeek Harness (DeepSeek modelleri için önerilen; `@deepseek-ai/dsh` `0.3.0-rc.4` ile yazıldı ve sınandı, kabul edilen aralık `>=0.3.0-rc.4 <0.4.0`; `pnpm` gerekir; *deneysel*, DSH bir geliştirici önizlemesi) | var | 1 | — |
| Command Code (DeepSeek modelleri için desteklenen alternatif; kesme yok; *deneysel*, Command Code kendi mod API'sine deneysel diyor) | var | 1 | — |
| Amp, Copilot CLI, Pi, Crush | planlı | 1 (planlı) | — |

**Sağlayıcılar.** Anthropic (varsayılan), OpenAI, Google Gemini, OpenRouter, Ollama, OpenAI uyumlu her uç ve isteğe bağlı abonelik girişleri (ChatGPT, Claude, GitHub Copilot). Abonelik girişi sağlayıcının hizmet koşullarını ihlal edebilir ve risk sana aittir ([ayrıntı](docs/providers.tr.md#abonelik-girişleri-isteğe-bağlı)). Anthropic dışı oyuncular *deneysel*. Bkz. [docs/providers.tr.md](docs/providers.tr.md).

## Nasıl çalışır

```mermaid
flowchart LR
  you["Sen: oyun sohbeti, Discord, ses, Telegram, web"] --> sup
  subgraph sup["mcmate süpervizörü"]
    q["olay kuyruğu, roller, bütçeler, dur"]
  end
  sup <--> player["oyuncu modeli<br/>(Agent SDK, geçit ya da harness)"]
  sup <--> advisor["danışman modeli"]
  player --> mcp["mcmate MCP sunucusu<br/>beceriler, fizik, hafıza"]
  harness["harness eklentisi<br/>(Claude Code, OpenCode, Codex, ...)"] --> mcp
  mcp --> mc[("Minecraft sunucusu")]
```

## Belgeler

- [Kurulum](docs/setup.tr.md): kurulum, sihirbaz, verilerin saklandığı yer, güncelleme, kaldırma, ses ön koşulları, güvenlik, servis, Docker, roller
- [Google Colab](docs/colab.tr.md): botu, durumu Google Drive'a kaydedilen bir Colab not defterinde çalıştırma (*deneysel*; Drive'daki arşivler şifresizdir ve giriş token'ları içerir)
- [Minecraft bilgi kütüphanesi](docs/knowledge.tr.md): botun bilgiyi tahmin etmek yerine yerelde araması için senin bilgisayarında tutulan oyun verisi ve minecraft.wiki sayfaları
- [Ölçümler](docs/measurements.tr.md): neyi nerede ve nasıl ölçtük (maliyet, süre, bellek, ses gecikmesi), neyi ölçmedik
- [Ortam anahtarları](docs/flags.tr.md): bu sürümde değişen bir varsayılanı geri getiren anahtarlar ve güvenliği etkileyen eski anahtarlar
- [Sağlayıcılar ve modeller](docs/providers.tr.md): API anahtarları, yerel modeller, abonelik girişleri, oyuncu olarak harness
- [Harness eklentileri](docs/plugins/README.tr.md): Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor
- [MCP istemcileri](docs/mcp-clients.tr.md) · [Sohbet kanalları](docs/channels.tr.md) · [mcmate eklentileri](docs/plugins.tr.md) (sağlayıcılar, kanallar, ses, beceriler)
- [Değişiklikler (İngilizce)](CHANGELOG.md) · [Üçüncü taraf bildirimleri (İngilizce)](THIRD_PARTY_NOTICES.md)

## Güvenlik ve adil oyun

- Botu yalnız izin olan yerde çalıştır (kendi sunucun ya da kuralları bota izin veren bir sunucu) ve ona **kendine ait** bir Minecraft hesabı ver.
- Vanilla istemci gibi hareket etmeyi hedefler ve hile korumasını atlatmaya asla çalışmaz; atlatma ekleyen PR'lar kabul edilmez. Bilinen bir fark: durduktan hemen sonra bir ek konum paketi gönderir; vanilla istemci bunun için saniyede bir yaptığı güncellemeyi beklerdi. Hareket, geliştiricilerin kendi sunucularında GrimAC ile sınanır; başka hile koruma eklentileri denenmedi.
- Ayarları, bütçeleri ve modelleri yalnız sahip değiştirir. Botu durdurmak için **`dur`** (ya da `stop`) de. Kimliği doğrulanmış bir arkadaşın "dur" demesi model olmadan işlenir: süren eylemi iptal eder ve bağımsız modda bot, o tur bitene ya da bir arkadaş yeni bir şey isteyene kadar yeni eylem başlatmaz. Misafirin "dur" demesi yalnız sohbettir. Eklenti modunda MCP sunucusu durdan sonra eylem araçlarını reddeder; süren model turunun da kesilip kesilmeyeceği harness'a bağlıdır (bkz. [Harness eklentileri](docs/plugins/README.tr.md)).

## Katkıda bulunma

Hata bildirimleri, deneme raporları ve PR'lar memnuniyetle karşılanır. [Katkı rehberini](docs/tr/CONTRIBUTING.md), [davranış kurallarını](docs/tr/CODE_OF_CONDUCT.md) ve [güvenlik politikasını](docs/tr/SECURITY.md) oku.

## Lisans

[MIT](LICENSE). Üçüncü taraf kodlar ve lisansları [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) dosyasında. Bağımsız mod (`mcmate start`), npm'in kurduğu ve kendi (MIT olmayan) koşulları bulunan Claude Agent SDK'ya dayanır. Eklenti modunda MCP sunucusu onu yüklemez; yalnız arka plan servisinin danışman kodu yükler. Model ağırlıkları bu depoya dahil değildir.

**Resmî bir Minecraft ürünü değildir. Mojang veya Microsoft tarafından onaylanmamıştır ve onlarla ilişkili değildir.**
