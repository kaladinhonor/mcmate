[English](setup.md) | **Türkçe**

# Kurulum

`mcmate setup` birkaç soru sorar ve ayarlarını yazar. İstediğin zaman yeniden çalıştırabilir ya da tek bir ayarı `mcmate config` ile değiştirebilirsin.

## Gereksinimler

- Node.js 24 ya da üstü. Git yalnız [kaynaktan kurulum](#kaynaktan-kurulum-geliştiriciler-için) için gerekir. Discord ses kanalı Node.js 24.17 ya da üstünü ister (bkz. [Yerel ses ön koşulları](#yerel-ses-ön-koşulları)).
- Windows, Linux ya da macOS.
- Bot çalıştırmana izin verilen bir Minecraft: Java Edition sunucusu (ilk deneme için en iyisi kendi yerel sunucun).
- Bot için ayrı bir Minecraft hesabı. Ana hesabını asla kullanma.
- En az bir model sağlayıcısı: API anahtarı, yerel Ollama ya da isteğe bağlı bir abonelik girişi (bkz. [Sağlayıcılar ve modeller](providers.tr.md)).

## npm ile kurulum

Üç kurulum yolu var.

Dene. npm'in önbellek kopyası dışında kalıcı bir şey kurulmaz:

```sh
npx mcmate setup          # sihirbazı çalıştırır
npx mcmate start
```

Kalıcı kur:

```sh
npm i -g mcmate
mcmate setup
mcmate start
```

Bir klasöre kur. Bu, npm sitesinin her paket sayfasında gösterdiği komuttur:

```sh
npm i mcmate
npx mcmate setup
npx mcmate start
npx mcmate doctor
```

Bunları o klasörden çalıştır. Ayarlar ve veriler, global kurulumda olduğu gibi kullanıcı veri klasörüne gider, proje klasörüne asla gitmez. Böyle bir kurulumda `mcmate update` komutu çalıştırmak yerine o klasörde çalıştırılacak komutu (`npm i mcmate@latest`) yazar. `mcmate --version` (ya da `-v`) kurulu sürümü yazar.

Bu kılavuzun geri kalanındaki komutlar `npx mcmate ...` biçiminde yazılmıştır; bu biçim kaynak checkout'unda, klasör kurulumunda ve `npx` ile çalışır. `npm i -g mcmate` sonrasında bunun yerine `mcmate ...` yaz.

- **Tek paket.** `mcmate`, sıkıştırılmış yaklaşık 17 MB'lık (açılınca yaklaşık 160 MB) tek bir npm paketidir. Yamalı Minecraft 26.3 protokol yığını zaten içindedir: bilgisayarında hiçbir şey derlenmez ve mcmate'in kendi kurulum betiği yoktur. Yalnız Java Edition verisi dahildir.
- **Paket klasörüne hiçbir şey yazılmaz.** Ayarlar, günlükler ve veriler kullanıcı veri klasörüne gider (bkz. [npm ya da npx kurulumunun veri klasörü](#npm-ya-da-npx-kurulumunun-veri-klasörü)).
- **Ses için kurulum betiği gerekmez.** Opus, `opusscript` paketinden gelir (WebAssembly'ye derlenmiş libopus). Tek yerel ses modülü `sherpa-onnx-node` (yerel konuşma tanıma) isteğe bağlı bir bağımlılıktır ve platformun için hazır derlenmiş paket olarak gelir. Kurulamazsa mcmate yine kurulur, yerel konuşma tanıma kapalı kalır ve `mcmate doctor` bunu söyler. `mcmate doctor` bir ses modülünün yüklenemediğini söylerse yeniden kur (`npm i -g mcmate` ya da klasörde `npm i mcmate`).
- **Opus maliyeti.** 48 kHz stereo sesin 60 saniyesini çözmek `opusscript` ile gerçek zamanın %0,35'i, eski yerel `@discordjs/opus` ile %0,26'sı kadar sürdü; kodlama %1,32 ve %1,24 sürdü. İkisi de libopus kullanır, bu yüzden ses kalitesi aynıdır.

## Bilinen kurulum uyarıları

npm kurulum sırasında bunları yazabilir. Hiçbiri mcmate'in bozuk olduğu anlamına gelmez.

- **`npm warn EBADENGINE ... @discordjs/voice ... required: { node: '>=24.17.0' }`**, Node 24.17'den eskiyse çıkar. Yalnız Discord ses kanalı Node 24.17 ister; geri kalanı Node 24 ile çalışır. Discord ses kanalı ayarlıysa `mcmate setup` ve `mcmate doctor` bunu söyler; `mcmate start` eski bir Node'da sesle başlamayı reddeder. Çözüm: Node'u 24.17 ya da üstüne güncelle. mcmate'in kendi `engines` değeri bilerek `>=24` kalır: yükseltmek bu satırı kaldırmadan ikinci bir EBADENGINE satırı ekler ve yalnız yazı kullananlara yanlışlıkla çalıştıramayacaklarını söyler.
- **`@discordjs/voice` 1.0.0-dev derlemesi için `npm warn deprecated` ("This version is deprecated").** mcmate, Discord ses kitaplığının bir geliştirme derlemesini sabitler. Kararlı 0.19.2 de DAVE'i (Discord'un uçtan uca ses şifrelemesi) destekler; ancak alma yolu henüz çözemediği kareleri Opus çözücüsüne verir ve oturumun eski sürüme düşmesini işlemez. Geliştirme derlemesi bu kareleri atar ve sürüm düşmesini işler; mcmate de konuşmayı dinler. discord.js, daha yeni bir derleme yayımlanır yayımlanmaz her geliştirme derlemesini kullanımdan kalkmış işaretler; bu yüzden bu uyarı beklenir. Derlemenin bozuk olduğu anlamına gelmez.
- **`npm audit`**, mcmate'in kendi paketleri için bulgu vermemelidir. Aynı klasördeki başka paketleri anan bulgular o paketlere aittir. Bir mcmate kurulumunda `npm audit fix --force` komutunu asla çalıştırma: npm, eski bir yer tutucu sürüm olan mcmate 0.0.1'i kurarak "düzeltmeyi" önerebilir; bu bir sürüm düşürmedir.
- **`npm notice New major version of npm available`** npm'in kendi bildirimidir. mcmate ile ilgisi yoktur.
- **PowerShell: "npx.ps1 cannot be loaded because running scripts is disabled on this system"** (`npm` için de). Bu Windows'un varsayılan betik politikasıdır, mcmate ile ilgisi yoktur. PowerShell'de `npx.cmd mcmate` (ve `npm.cmd`) yaz ya da Komut İstemi'ni (cmd) kullan; orada `npx mcmate` olduğu gibi çalışır.

## Kaynaktan kurulum (geliştiriciler için)

mcmate'in kendisi üzerinde çalışacaksan ya da yayımlanmamış bir commit'i çalıştıracaksan bunu kullan. Her şey checkout'ta kalır.

```sh
git clone https://github.com/kaladinhonor/mcmate.git
cd mcmate
npm run vendor:stack
npm ci --include=dev
npm run build
npx mcmate setup
```

`npm run bootstrap`, `vendor:stack`, `npm ci --include=dev` ve `npm run build` adımlarını tek seferde çalıştırır. Yamalı Minecraft 26.3 protokol yığını burada kaynaktan derlenir. Klonun içinde `npx mcmate` klonun kendi CLI'sini çalıştırır ve hiçbir şey indirmez. Bir ses modülü yüklenemezse klonda `npm install` çalıştır; hiçbir ses modülü derleme ya da kurulum betiği gerektirmez. Eski bir checkout'tan `@discordjs/opus` kurulu kalmış bir klon çalışmaya devam eder: prism-media onu tercih eder.

## Sihirbazı çalıştır

Henüz ayar dosyası yokken komutsuz ilk `mcmate` (ya da `npx mcmate`) kurulumu önerir. Soru "Kurulumu şimdi başlatayım mı?" biçimindedir ve tek tuş ister: `e` ya da `h`, Enter evet demektir. Evet sihirbazı başlatır; hayır sonrası için komutu yazar (`npm i -g` ile kurulduysa `mcmate setup`, değilse `npx mcmate setup`). Ayar yokken `mcmate start` da aynı teklifi yapar; terminal yoksa (betik, hizmet) kurulum komutunu söyleyen bir hatayla durur. Ayar varsa ya da terminal yoksa yalnız `mcmate` eskisi gibi yardımı yazar. npm kurulumdan sonra kendisi bir şey yazmaz: npm kurulum betiklerinin çıktısını gizler, mcmate'in de bilerek kurulum betiği yoktur.

Sihirbaz 6 adımdır. Her adımın bir başlığı ("Adım 2/6: ...") ve ne işe yaradığını anlatan tek bir cümlesi vardır. Listelerden ok tuşları ve Enter ile seçersin. Evet/hayır sorusu tek tuş ister (`e` ya da `h`). Enter işaretli varsayılanı korur. Ctrl+C her an çıkar, "Kurulum iptal edildi. Hiçbir şey kaydedilmedi." der ve hiçbir şey yazmaz. Sihirbazın ekran kitaplığı yüklenemezse aynı sorularla düz satır sorularına döner.

Aşağıdaki, Windows'ta Microsoft hesaplı ve uzak sunuculu kısa bir kurulumdur. Anthropic anahtarı sonra eklenmek üzere boş bırakıldı. "…" olan satırlar burada çıkarıldı.

```text
┌  mcmate setup
│
│  6 short steps. Use the arrow keys and Enter; Enter keeps the marked choice. Ctrl+C quits without
│  saving anything.
│
…
◇  Adım 2/6: Yapay zekâ sağlayıcısı
│  Bot bir yapay zekâ modeliyle düşünür. Modelin nereden geleceğini seç; en iyi sonucu Anthropic
│  anahtarı verir.
│
◇  Bot hangi yapay zekâyı kullansın?
│  Anthropic (Claude) API anahtarı
│
●  Anthropic anahtarını buradan oluştur: https://console.anthropic.com/settings/keys
│
◇  Anthropic API anahtarını yapıştır (gizli; Enter = sonra kendim .env'e eklerim)
│
│
●  Şimdilik anahtar yok. Sonra kurulumu yeniden çalıştır ya da .env dosyasına
│  ANTHROPIC_API_KEY=anahtarın satırını ekle.
│
…
◇  Adım 4/6: Minecraft sunucusu
│  Botun oynayacağı yer. En kolay başlangıç bu bilgisayardaki bir sunucu.
│
◇  Sunucu nerede?
│  İnternette ya da başka bir bilgisayarda
│
◇  Sunucu adresi (ör. play.example.net ya da play.example.net:25570)
│  play.example.net
│
◇  Nasıl bir sunucu?
│  Premium: bot kendi Microsoft hesabıyla girer
│
●  Bot için ayrı bir Microsoft hesabı kullan, asla kendi hesabını değil. Girişi Microsoft sayfasında
│   kendin yaparsın; mcmate şifreyi hiç görmez.
│
◇  Botun play.example.net sunucusunda oynamasına izin var mı?
│  Evet, sunucu sahibi botlara izin veriyor
│
…
◇  Özet ───────────────────────────────────────────────────────────────────────────╮
│  Dil                Türkçe                                                       │
│  Yapay zekâ         Anthropic · sonra eklenecek (.env içinde ANTHROPIC_API_KEY)  │
│  Oyuncu modeli      claude-haiku-5-5                                             │
│  Danışman modeli    claude-sonnet-5-5                                            │
│  Aylık sınır        Sınır yok                                                    │
│  Sunucu             play.example.net:25565 · sürüm algılanır · Microsoft hesabı  │
│  Bot izni           evet (kaydedildi)                                            │
│  Bot adı            Mate                                                         │
│  Sahip              Steve                                                        │
├──────────────────────────────────────────────────────────────────────────────────╯
◇  Bu ayarlar kaydedilsin mi?
│  Evet
│
◆  Ayarlar <ayar klasörü>\config.json dosyasına kaydedildi.
●  Gizli dosya <ayar klasörü>\.env (yalnız sahibi okuyabilir) artık şunları içeriyor:
│  ANTHROPIC_API_KEY. Değerler asla yazdırılmaz; boş olanları orada doldur.
●  Sıradaki: botun Microsoft hesabına `npx mcmate login --microsoft` ile giriş yap.
…
└  Bitti. Sıradaki: npx mcmate start (önce npx mcmate doctor ile kontrol edebilirsin).
```

### Sorular

1. **Dil**: English (varsayılan) ya da Türkçe. Dil açıkça seçilmedikçe mcmate İngilizcedir: bu cevap (ayar dosyasındaki `language`), `--lang` ya da `MCMATE_LANG`. İşletim sisteminin dili kullanılmaz. Sihirbazın, komut satırının ve botun sohbet dilini belirler; ayrıca modelsiz "dur" cevabının, MCP sunucusunun oyun olayı metinlerinin ve süpervizörün modelsiz bildirimlerinin dilidir.
2. **Yapay zekâ sağlayıcısı**: Anthropic API anahtarı önerilen olarak işaretlidir. Listede ayrıca OpenAI, Gemini, OpenRouter, bu bilgisayardaki Ollama, aylık kodlama planı, zaten kullandığın bir yapay zekâ aracı (deneysel), abonelik girişi (deneysel; risk uyarısı gösterir ve `I understand` yazmanı ister) ve OpenAI uyumlu herhangi bir sunucu vardır (bkz. [Sağlayıcılar ve modeller](providers.tr.md)).
   - **Anahtarın.** Sihirbaz anahtarın kendisini ister ve gizler: yazdığın ya da yapıştırdığın her karakter için tek bir maske karakteri görürsün. Anahtar, kurulumun `.env` dosyasında standart değişken adıyla (örneğin `ANTHROPIC_API_KEY`) saklanır ve bir daha gösterilmez.
   - **Ücretsiz denetim.** Anahtar, sağlayıcının model listesi üzerinden denetlenir. Bu bir model çağrısı değildir ve para tutmaz. Sağlayıcı anahtarı reddederse yeniden yapıştırabilir, yine de saklayabilir ya da geçebilirsin. İnternet yoksa anahtar yine de kaydedilir ve `mcmate doctor` onu sonra denetler.
   - **Yanlış metin.** Anahtarın yerine sağlayıcı sitesindeki anahtarın *adını* yazarsan açık bir mesaj alırsın.
3. **Modeller**: *oyuncu* (oyunda hareket eder, sık çağrılır) ve *danışman* (büyük işleri planlar) için birer liste. Önerilen model işaretlidir ve tek satırlık bir not maliyeti söyler. "Başka bir model" bir model adı yazmana izin verir. Ücretli API anahtarında sihirbaz ayrıca **aylık harcama sınırı** sorar: Sınır yok, 10 $, 25 $, 50 $, 100 $ ya da Başka tutar. Sınıra gelince bot durur (bkz. [Bütçeler ve sınırlar](#bütçeler-ve-sınırlar)).
4. **Minecraft sunucusu**: bu bilgisayar (bir portla) ya da bir adres. Sürüm bot bağlanırken algılanır ya da kendin yazarsın. Sonra hesap türü:
   - **Premium (Microsoft hesabı)**: sihirbaz kaydettikten hemen sonra giriş yapmayı ve tarayıcıyı açmayı önerir. Kod bağlantısı bunu destekleyen terminallerde tıklanabilir (bkz. [Microsoft girişi](#microsoft-girişi)).
   - **Çevrimdışı (offline)**: hesap gerekmez. Sihirbaz botun adını ve sunucuda şifre eklentisi (`/register`, `/login`) olup olmadığını sorar. Varsa aşağıdaki "Giriş eklentisi" maddesine bak.
   - **Giriş eklentisi**: sihirbaz şifreyi asla sormaz. Doldurman için `.env` dosyasına boş bir satır ekler. mcmate bu ayarı henüz uygulamıyor: MCP sunucusu giriş şifresini yalnız profilindeki `SERVER_LOGIN_PASSWORD_FILE` ile adı verilen dosyadan okur (bkz. [Henüz uygulanmayan ayarlar](#henüz-uygulanmayan-ayarlar)).
   - **Sahibin izni**: kendi makinende olmayan bir sunucu için sihirbaz sunucu sahibinin botlara izin verip vermediğini sorar. Evet, o adres ve port için zaman damgasıyla kaydedilir (`server.ownerPermission`); böylece `mcmate start` o sunucu için `--real` istemez. Adresi ya da portu sonra değiştirirsen izin kendiliğinden geçerli olmaz: `mcmate setup`'ı yeniden çalıştır (ya da kayıtlı izin eski ayarlardaki gibi port içermiyorsa bir kez `--real` ile başlat). Hayır, botun o sunucuya girmeyeceği anlamına gelir.
5. **Sen ve bot**: Minecraft adın (bot bu hesapla asla bağlanmaz), rolleriyle arkadaşların ve kimse bota iş vermediğinde botun ne yapacağı: kendi başına oynar (önerilen, `autonomy.enabled`) ya da mesaj bekler. Kendi başına oynamak daha çok model çağrısı demektir; sınırlar yine geçerlidir. Sonradan kapatmak için: `mcmate config set autonomy.enabled false` ya da cevap dosyasında `"autonomy": false`.
6. **Ekstralar** (hepsi isteğe bağlı):
   - **Discord botu**: bot token'ını yapıştırırsın (gizli). Sunucu ve kanal kimlikleri, tek satırlık bir "kimlik nasıl kopyalanır" yardımıyla gelir.
   - **Ses**: ses dilini listeden seçersin. Yerel ses parçaları eksikse sihirbaz, kaydettikten sonra `seda-v0.2` konuşma modelini (yaklaşık 67 MB, CC BY-SA 4.0, boyut ve SHA-256 denetlenir) indirmeyi ve Python konuşma çıkışı ortamını kurmayı önerir. İstersen sonra `mcmate voice install` ile yaparsın.
   - **Gelişmiş ayarlar**: anahtarlar, Discord ve giriş şifresi için ortam değişkeni adları, harness komutu, saatlik çağrı ve USD sınırları, günlük USD sınırı ve danışman için başka bir sağlayıcı yalnız burada bulunur. Buradaki bir ad alanına anahtar yapıştırırsan maskelenir ve sihirbaz onu anahtar olarak kaydetmeyi önerir. Eski saatlik bütçe soruları artık ana akışta yok.

Sonunda sihirbaz, anahtarın maskelendiği bir özet kutusu gösterir ve "Bu ayarlar kaydedilsin mi?" diye sorar. Kaydettikten sonra yazdığı dosyaları listeler, indirmeleri çalıştırır (bkz. aşağıdaki İndirilecekler bölümü), sesi seçtiysen ses indirmesini önerir ve son bir satır yazar: "Bitti. Sıradaki: npx mcmate start (önce npx mcmate doctor ile kontrol edebilirsin)." (global kurulumdan sonra `mcmate start` ve `mcmate doctor`). Microsoft hesabıyla sihirbazda giriş yapmadıysan botu bir kez `mcmate login --microsoft` ile giriş yaptır.

`mcmate doctor` artık daha sadedir. Aylık sınırın olmaması uyarı değil, bilgi satırıdır ve her mesaj ne yapacağını söyler.

### Ses kurulumu

```sh
npx mcmate voice install          # önce sorar
npx mcmate voice install --yes    # soru yok; betikler ve terminalsiz çalıştırma için
```

`mcmate voice install` yerel sesin hâlâ eksik parçalarını indirir ve kurar: `seda-v0.2` konuşma modeli ve Python konuşma çıkışı ortamı. Ses ayarlarında açık değilse ya da eksik bir şey yoksa bunu söyler. Bkz. [Yerel ses ön koşulları](#yerel-ses-ön-koşulları).

### Microsoft girişi

```sh
npx mcmate login --microsoft
```

mcmate tek seferlik kodu zaten içeren doğrudan bir giriş bağlantısı gösterir (bağlantıyı destekleyen terminallerde tıklanabilir; kurulumda tarayıcıyı açmayı da teklif eder); sayfa sorarsa diye kodu ve Microsoft adresini ayrıca yazar. Botun Microsoft hesabıyla girişi kendin yap; şifre mcmate'ten hiç geçmez. Token'lar `data/ms-cache/` içinde önbelleğe alınır (`server.microsoftLogin.cacheDir` ya da `MCMATE_MS_CACHE_DIR` ile değiştirilebilir) ve kendiliğinden yenilenir; kod yalnız bir kez gerekir. Göreli bir önbellek klasörü kurulum klasörüne görelidir. Microsoft hesabında önbellek dosyalarını `server.username` adlandırır; onu değiştirmek yeni bir giriş ister. Botun oyun içi adı `data/minecraft-name.txt` dosyasına yazılır. mcmate resmî Minecraft Java istemcisi olarak giriş yapar; bu istemci Xbox title doğrulaması kullanmadığı için doğrulama kapalıdır.

### Etkileşimsiz kurulum

Betikler ve testler için cevapları bir JSON dosyasına yaz:

```json
{
  "language": "tr",
  "providers": [
    { "preset": "anthropic" },
    { "preset": "openrouter", "apiKeyEnv": "OPENROUTER_API_KEY" }
  ],
  "roles": {
    "player": { "provider": "anthropic", "model": "auto" },
    "advisor": { "provider": "openrouter", "model": "auto" }
  },
  "server": { "host": "127.0.0.1", "port": 25565, "auth": "offline", "username": "MateBot" },
  "botName": "Mate",
  "owner": { "minecraftName": "Owner" },
  "friends": [{ "minecraftName": "Alice" }],
  "voice": { "enabled": false },
  "autonomy": true,
  "budget": { "maxCallsPerHour": 400, "maxUsdPerHour": 2 }
}
```

Giriş eklentili, Microsoft hesaplı ve sahibinin izni olan bir sunucu için `server` alanını şöyle genişlet (`ownerPermission` `true` ya da yeniden yazılmış sunucu adresidir ve bu adres ile port için kaydedilir; başka bir sunucuyu belirten izin nesnesi reddedilir; `microsoftLoginNow` ayarlar yazıldıktan hemen sonra cihaz kodu girişini başlatır):

```json
{
  "server": {
    "host": "play.example.org", "auth": "microsoft",
    "loginPlugin": { "passwordEnv": "MCMATE_LOGIN_PASSWORD" },
    "ownerPermission": "play.example.org"
  },
  "microsoftLoginNow": false
}
```

```sh
npx mcmate setup --answers answers.json
```

Cevap dosyası eskisiyle aynı biçimde kalır, yani eski dosyalar çalışmaya devam eder. Var olan ayar dosyası `--force` vermezsen korunur. Cevap dosyasındaki abonelik girişi ön ayarı ayrıca `"acceptRisk": "I understand"` ister. Anahtarları cevap dosyasına koyma; `.env`'e ekle.

### İndirilecekler

Kurulum sonunda (sihirbazda da `--answers` ile de) indirilecekler listesini yazar ve indirir:

```
İndirilecekler:
  - Minecraft bilgi paketi (oyun verisi + ~200 wiki sayfası), yaklaşık 1-3 dakika. Atlamak için: --skip-knowledge
```

Bilgi paketi, sunucunun Minecraft sürümüne ait oyun verisi ve minecraft.wiki'nin temel sayfalarıdır; botun `minecraft_lookup` aracı için senin bilgisayarında `data/knowledge/` içinde saklanır. `npx mcmate setup --skip-knowledge` onu atlar; `npx mcmate knowledge update` sonra indirir. Başarısız bir indirme bildirilir ve kurulumu başarısız yapmaz. Sihirbaz ilerlemeyi gösterir: yüzde, megabayt, hız ve kalan süre. Bkz. [Minecraft bilgi kütüphanesi](knowledge.tr.md). Yerel sesi seçtiysen ve parçalar eksikse sihirbaz ses indirmesini de önerir (bkz. [Ses kurulumu](#ses-kurulumu)).

## Ayarlar nerede saklanır

Ayarlar ve veriler kurulumun **kök klasöründe** durur. Kökün nerede olduğu mcmate'in nasıl kurulduğuna bağlıdır:

| Kurulum | Kök klasör |
|---|---|
| Kaynak checkout'u (git clone) | Her zamanki gibi checkout'un kendisi. |
| `npm i -g mcmate` ya da `npx mcmate` | Kullanıcı veri klasörün ([aşağıya](#npm-ya-da-npx-kurulumunun-veri-klasörü) bak). |
| İkisi de, `--root` ya da `MCMATE_ROOT` ile | Adını verdiğin klasör. |

| Dosya | İçerik |
|---|---|
| `config.json` | Tüm ayarlar, İngilizce anahtarlar, `"version": 1`. Anahtarları tutan değişkenlerin yalnız *adlarını* içerir. |
| `config.local.json` | İsteğe bağlı yerel geçersiz kılma; varsa `config.json` yerine kullanılır. |
| `.env` | Gizli değerler (API anahtarları, Discord token'ı). Yalnız sahibinin okuyabileceği izinle yazılır: Linux ve macOS'ta mod 600; Windows'ta mcmate dosyanın erişim listesini `icacls` ile yalnız geçerli kullanıcıya indirmeyi dener (en iyi çaba: bu adım başarısız olursa `mcmate setup` uyarı yazar ve dosya klasörünün izinleriyle kalır). Asla commit'leme. |
| `.runtime/` | Model kataloğu önbelleği, süreç durumu, güncelleme denetiminin önbelleği (`update-check.json`). |
| `data/` | Bot notları ve yerel veritabanları, harcama defteri, Microsoft giriş önbelleği ve botun oyun adı. |
| `data/knowledge/` | Minecraft bilgi kütüphanesi: senin bilgisayarında indirilen ya da üretilen oyun verisi ve wiki sayfaları (bkz. [Minecraft bilgi kütüphanesi](knowledge.tr.md)). Silebilirsin; `mcmate knowledge update` yeniden indirir. |
| `data/logs/` | Günlükler: `supervisor/`, `mcp/` ve `sessions/` (oturum özetleri). |
| `data/voice/` | Ses modelleri, önbellek ve kayıtlar, seslendirme Python ortamı ve günlüğü. |
| `bot/` | Botun çalışma klasörü ve hafıza veritabanı. Buraya koyduğun kendi `CLAUDE.md`, `mcp-profiles.json` ya da `notifications.json` dosyaların paketle gelen kopyanın yerine geçer. |

`MCMATE_ROOT` ve `MCMATE_CONFIG` (ya da `--root` ve `--config`) mcmate'i başka bir kurulum klasörüne ya da ayar dosyasına yönlendirir. `--root`, `MCMATE_ROOT`'tan önceliklidir. Kaynak checkout'unda günlükler, ses dosyaları ve bot klasörü checkout içindeki her zamanki yerlerinde kalır.

### npm ya da npx kurulumunun veri klasörü

Paketli kurulum kendi klasörüne (`node_modules` içi) asla yazmaz. `--root` ya da `MCMATE_ROOT` yoksa kök klasörü şudur:

| Sistem | Kök klasör |
|---|---|
| Windows | `%APPDATA%\mcmate` |
| macOS | `~/Library/Application Support/mcmate` |
| Linux | `$XDG_DATA_HOME/mcmate`; `XDG_DATA_HOME` tanımlı değilse `~/.local/share/mcmate` |

`mcmate setup` klasörü oluşturur. `mcmate doctor` kullanılan klasörü yazar. Paketi güncellemek ya da kaldırmak bu klasöre dokunmaz; ayarların güncellemeden sonra da durur (silmek için bkz. [Kaldırma](#kaldırma)). `mcmate service install` klasörü servis tanımına yazar; servis de aynı ayarları bulur.

## Ayarları sonra değiştir

```sh
npx mcmate config                       # tüm ayarları listele
npx mcmate config get server.port
npx mcmate config set server.port 25566
npx mcmate config set roles.player.model auto
npx mcmate models refresh               # model listelerini güncelle
```

Değerler mümkünse JSON olarak okunur (`25566`, `true`, `["a","b"]`), değilse metin olarak. Her değişiklik ayar şemasıyla denetlenir; dosyayı geçersiz kılacaksa reddedilir. Gizli değere benzeyen anahtarlar (`apiKey`, `token`, `password`) reddedilir: değeri `.env`'e koy, ayara değişken adını (`apiKeyEnv`) yaz. Ayar şeması yüklenemiyorsa (süpervizör paketi derlenmemiş) `config set` hiçbir şey yazmaz; önce `npm run build` çalıştır.

## Başlat, durdur ve denetle

```sh
npx mcmate doctor             # Node, ayarlar, anahtar varlığı, girişler, portlar, paket yamaları
npx mcmate doctor --json      # aynısı JSON olarak (yalnız değişken adları ve evet/hayır, asla değer)
npx mcmate start              # süpervizörü bu terminalde çalıştırır
npx mcmate start --detach     # arka planda çalıştırır; çıktı .runtime/logs/ altına gider
npx mcmate status             # süreçler, süpervizör sağlığı, her rolün sağlayıcısı, kanallar
npx mcmate logs --lines 100   # en yeni log dosyasının sonu
npx mcmate logs --follow      # yeni satırları yazdırmaya devam et (durdurmak için Ctrl+C)
npx mcmate stop               # yalnız mcmate'in başlattıklarını durdurur
```

- `doctor` hiçbir şeyi değiştirmez. Her sağlayıcı anahtarının değişkeninin ayarlı olduğunu denetler, değeri asla yazdırmaz. Bozuk ya da okunamayan harcama defteri (`data/spend-ledger.json`) hatadır: dosyayı onar ya da başka yere taşı (toplamlar o zaman, okunabiliyorsa `data/spend-ledger.json.bak` kopyasından sürer; sıfırdan başlamak için iki dosyayı da sil). `--quick` paket yaması denetimini atlar; `--real` uzak sunucu için sahibin iznini de şart koşar. Sihirbaz o sunucu için sahibin iznini kaydettiyse `mcmate start` `--real` istemez. `start` önce aynı denetimleri çalıştırır ve hata varsa `--force` vermedikçe başlamaz.
- `doctor` ayrıca mcmate'in nasıl kurulduğunu (tür, kod klasörü ve ayar klasörü), daha yeni bir sürüm olup olmadığını ve isteğe bağlı yerel ses modüllerinin yüklenip yüklenmediğini gösterir. Yüklenemeyen modül, onu düzelten komutla birlikte bildirilir; ses ayarlı değilse henüz eksik olan bir şey yoktur.
- `start` süreci `.runtime/mcmate-processes.json` dosyasına kaydeder. `stop` süpervizörden düzgün kapanmasını ister, gerekirse süreç ağacını durdurur; ama önce kayıtlı sürecin hâlâ bizim olduğunu denetler (aynı süreç kimliği, aynı program, aynı betik). Artık başka bir programa ait olan süreç kimliğine asla dokunulmaz. `stop`, süreç ağacını durdurmadan önce güvenli çıkışı, oturum özetini ve oturum sonu kancasını bekler (en az 150 saniye; `MCMATE_STOP_GRACE_SEC` başka bir süre verir); bu bekleme sırasında verilen ikinci `stop` beklemeyi kısaltmaz.
- Bu terminaldeki `start`, bir kanal ayarlıysa ses köprüsünü de başlatır ve süpervizör çıkınca o köprüyü yeniden durdurur. `--detach` ile ya da servis olarak çalışırken köprü `mcmate stop` ile durur; uğruna başlatıldığı süpervizör süreci yok olunca kendini de kapatır (`MCMATE_BRIDGE_OWNER_WATCH=0` bunu kapatır).
- `logs --file NAME` adında `NAME` geçen en yeni log dosyasını seçer (`logs --file mcp` MCP sunucusunun günlüğünü gösterir); `logs --delete --days 14` MCP sunucusunun günlükleri dahil daha eski log dosyalarını siler.

## Ses ayarları

Ses ayarlarının hepsi `config.json` içinde `voice` (ve `budgets`) altındadır; anahtarlar orada değil, `.env` içinde durur (aşağıya bak). Varsayılanlar her şeyi yerelde tutar. Yerel modellerin ne gerektirdiği [Yerel ses ön koşulları](#yerel-ses-ön-koşulları) bölümündedir.

| Ayar | Varsayılan | Anlamı |
|---|---|---|
| `voice.provider` | `local` | `local` (cihazda konuşmadan yazıya ve yazıdan konuşmaya), `cloud-free` (Gemini konuşmadan yazıya + Google Cloud Chirp 3 HD yazıdan konuşmaya) ya da `cloud-paid` (ElevenLabs Scribe + Flash). |
| `voice.wake.mode` | `kws` | `kws` (küçük yerel anahtar sözcük dinleyicisi dinler, tam konuşma modeli yalnız uyandırma sözcüğünden sonra çalışır), `text` (her şeyi yazıya çevirip adı eşleştirir) ya da `both`. Bulut sağlayıcıda `text` ve `both`, kanaldaki bütün konuşmayı o sağlayıcıya gönderir. |
| `voice.idleUnloadMin` | `10` | Ses kanalında konuşma olmadan geçen bu kadar dakikadan sonra yerel modeller bellekten çıkar. `0` hep yüklü tutar. Botun ses kanalında biri varken uyandırma ve konuşma tanıma modelleri o kişi girer girmez yüklenir, ilk uyandırma beklemez; kanal boşalınca ~60 sn sonra boşalır. `MCMATE_VOICE_WARM_ON_JOIN=0` eski davranışa (ilk sözde yükleme) döner. |
| `budgets.voiceUsd` | yok | Bulut ses için aylık dolar sınırı. Ay, UTC takvim ayıdır; `MCMATE_TIMEZONE` bunu değiştirmez. Sınır katıdır: çağrının maliyeti çağrıdan önce ayrılır, sınırı aşacak çağrı yapılmaz, belirsiz biten çağrı (zaman aşımı, sunucu hatası) tahmini fiyatıyla sayılır. Sınırda köprü yerel modellere geçer ve `/health` içinde (`provider.maliyet`) yazar. |
| `voice.cloud.acceptFreeTierDataUse` | `false` | `cloud-free` açılmadan önce `true` olmalı (aşağıdaki uyarı). |
| `voice.cloud.sttModel`, `ttsVoice`, `elevenlabsVoiceId`, `timeouts`, `pricing` | belgelenmiş varsayılanlar | Model ve ses adları, zaman aşımları (konuşmadan yazıya 8 sn, yazıdan konuşmaya 10 sn) ve maliyet sayacı için fiyat değişiklikleri. |

**Ücretsiz katman uyarısı.** Ücretsiz Gemini katmanında gönderdiğiniz içerik (burada ses kanalının sesi) Google tarafından ürünlerini geliştirmek için kullanılabilir. `cloud-free` açmadan önce ses kanalındaki herkesi bilgilendirin. `voice.cloud.acceptFreeTierDataUse` değerini `true` yapana kadar mcmate bunu açmaz; uyarı verip yerel modellerle sürer.

**Anahtarlar.** Anahtarlar asla `config.json` içine yazılmaz. Kurulumun `.env` dosyasına koyun: `cloud-free` için `GEMINI_API_KEY` ve `GOOGLE_TTS_API_KEY`, `cloud-paid` için `ELEVENLABS_API_KEY`. `mcmate start` ses köprüsüne yalnız açık kanalların token'larını (Discord kanalı açıksa Discord, Telegram açıksa Telegram) ve seçili ses sağlayıcısının anahtarlarını aktarır. Anahtar yoksa köprü yine yerel modellerle açılır ama `/health` içinde `provider.error` görünür ve günlükte uyarı olur (sessiz düşüş yok). Bulut hatasında ya da zaman aşımında ilgili istek yerel modellere düşer; sayaçlar `/health` altında `provider` içindedir. Maliyet defteri `.runtime/voice-cost.json` (UTC ayı başına bir kayıt); fiyatlar herkese açık liste fiyatlarıdır ve `voice.cloud.pricing` ile değiştirilir. Sınır ayarlıyken bu dosya bozuksa ya da yazılamıyorsa bulut ses durur ve yerel modeller kullanılır: dosyayı onarın ya da silin (silmek bu ayın toplamını sıfırlar) ve köprüyü yeniden başlatın.

Google Cloud yazıdan konuşmaya çağrısı anahtarı `x-goog-api-key` başlığında gönderir. Google projenizin bu hizmet için API anahtarı kabul edip etmediği (bazı kurulumlar yalnız OAuth'a izin verir) burada doğrulanmadı: 401/403 dönerse köprü bunu bildirir ve yerel sesi kullanır.

## Yerel ses ön koşulları

Ses isteğe bağlıdır. Yazı kanalları (Discord yazı, Telegram, web paneli) bunların hiçbirini gerektirmez. Model dosyaları depoda ya da indirilen pakette yoktur; onları `mcmate voice install` (ya da sihirbaz, kaydettikten hemen sonra) indirir ve Python ortamını kurar; lisans koşullarına uyarsın ([THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), F bölümü; İngilizce).

| Parça | Nereye konur | Ne gerekir |
|---|---|---|
| Konuşmadan yazıya modeli `seda-v0.2` (Türkçe) | `packages/voice/modeller/seda-v0.2/` | `encoder.int8.onnx`, `decoder.onnx`, `joiner.int8.onnx`, `tokens.txt` |
| Uyandırma sözcüğü modeli (`voice.wake.model`, varsayılan `seda-v0.2`: yukarıdaki klasörün aynısı) | `gigaspeech-3.3M` ve `zh-en-3M` için `packages/voice/modeller/kws/<model klasörü>/` | O modelin encoder, decoder, joiner ve `tokens.txt` dosyaları; eksik olanların tam adlarını `mcmate doctor` yazar |
| Yerel yazıdan konuşmaya (Python) | `packages/voice/tts/.venv` | `packages/voice/tts/requirements.lock.txt` paketlerinin kurulu olduğu bir sanal ortam |
| Discord ses kanalı için Node.js | — | Node 24.17 ya da yenisi (mcmate'in geri kalanı Node 24 ister) |

`@discordjs/voice` bilerek bir geliştirme sürümüne kilitlidir. Kararlı 0.19.2'de bir DAVE şifre çözme hatası var (içinde insanlar olan bir kanala girmek `DecryptionFailed` ile bitebilir, toparlanma yok) ve düzeltme yalnız geliştirme hattında. Kararlı 1.0 çıkınca mcmate ona geçecek. npm kilitlenen sürümü kullanımdan kaldırılmış (deprecated) diye işaretler ve kurarken uyarı basabilir; bu beklenen bir durumdur.

Yazıdan konuşmaya ortamını kurulum klasöründen oluştur:

```sh
python3 -m venv packages/voice/tts/.venv                  # Windows: py -3 -m venv packages\voice\tts\.venv
packages/voice/tts/.venv/bin/python -m pip install -r packages/voice/tts/requirements.lock.txt --extra-index-url https://download.pytorch.org/whl/cpu
# Windows: packages\voice\tts\.venv\Scripts\python.exe -m pip install -r packages\voice\tts\requirements.lock.txt --extra-index-url https://download.pytorch.org/whl/cpu
```

Kilit dosyası PyTorch'un CPU yapısını sabitler (`torch==...+cpu`). Bu yapı PyPI'da değil PyTorch paket dizininde yayımlanır; bu yüzden komut o dizini `--extra-index-url` ile ekler.

Yazıdan konuşmaya servisi modelini ve önbelleklerini ev dizininde değil `packages/voice/modeller/` altında (`hf/`, `cache/`) tutar.

`mcmate doctor` bunların hepsini model yüklemeden denetler ve parça başına bir satır yazar (aşağıdaki adlar `mcmate doctor --json` çıktısındaki `id` değerleridir):

| Satır | Anlamı |
|---|---|
| voice.stt | Yerel konuşmadan yazıya modeli kurulu ya da hangi klasörde hangi dosyalar eksik. |
| voice.kws | Uyandırma sözcüğü modeli kurulu ya da ne eksik. Ses sağlayıcısı bulut konuşmadan yazıya kullanıyor, uyandırma kipi `kws`, uyandırma modeli eksik ve Discord ses kanalı ayarlıysa uyarı değil hatadır. |
| voice.tts | Python ortamı ve yazıdan konuşmaya betiği var ya da onları oluşturan iki komut. |
| voice.cloud | Bulut sağlayıcıda: anahtarlar ayarlı ve `cloud-free` için onay verilmiş; değilse eksik değişkenlerin adları. |
| node.voice | Node, Discord ses kanalı için eski: Node'u 24.17 ya da üstüne güncelle. Discord yazısı da `channels.discord.voiceChannelId` ister; bu kimliği kaldırmak, `channels.discord.enabled` değerini `false` yapmak gibi, Discord'u yazı dahil tümüyle kapatır. |

`MCMATE_DOCTOR_VOICE_ASSETS=0` dört ses satırını atlar.

Bir şey eksikse ne olur:

- **Konuşmadan yazıya modeli yok:** köprü yine açılır ve yazı kanalları çalışır; bot ses kanalını dinlemez. `MCMATE_STT_REQUIRED=1` eski davranışa döner (köprü kapanır).
- **Bulut sağlayıcı, uyandırma kipi `kws`, uyandırma modeli yok:** bulut sağlayıcı her şeyi dinlemeye **geçirilmez**. Köprü, kuruluysa yerel konuşmadan yazıya modeliyle dinler; değilse ses girişi kapalı kalır. `voice.wake.mode` değeri `text` ya da `both` ise kanaldaki bütün konuşma bulut sağlayıcıya gider; bunu yalnız kanaldaki herkes kabul ediyorsa seç. `MCMATE_VOICE_KWS_FALLBACK=text` eski davranışa döner.
- **Yerel yazıdan konuşmaya hata verirse:** cevap yazıyla gönderilir. Köprü kendiliğinden çevrimiçi `edge-tts` sesine geçmez, çünkü bu, cevap metnini çevrimiçi bir Microsoft servisine gönderir. `MCMATE_TTS_EDGE_FALLBACK=1` bu yedeği açar; yalnız bunu kabul ediyorsan ayarla.
- **Bulut ses** (`voice.provider` `cloud-free` ya da `cloud-paid`): anahtarlar ortamdan (`.env`) gelir, asla `config.json` içinden değil. `voice.cloud.endpoints` içindeki özel adresler `https` kullanmalıdır; düz `http` yalnız loopback adreslerinde kabul edilir (`MCMATE_VOICE_CLOUD_ALLOW_HTTP=1` bunu kaldırır).
- **Dil:** bulut ses `voice.language`, yoksa `language` değerini kullanır (ikisi de yoksa `en`); `voice.cloud.languageCode` ve `voice.cloud.ttsLanguageCode` ikisinin de önüne geçer. 0.1.0'da ses Türkçe önceliklidir: yerel konuşmadan yazıya modeli ve sözlü ses komutları (ses kanalına gel, kanaldan çık, dur) Türkçedir; kısa sabit cevaplar Türkçe ve İngilizce vardır.

Süpervizör sesli cevapları köprüye `POST /say` ile gönderir. Köprü bu isteği yalnız kurulumun yerel olay anahtarı `x-mcmate-event-key` başlığındaysa kabul eder; mcmate'in kendi süreçleri bunu gönderir.

## Servis olarak çalıştır

```sh
npx mcmate service install --dry-run   # önce dosyaları ve komutları göster
npx mcmate service install
npx mcmate service status
npx mcmate service uninstall
```

| Sistem | Ne oluşturulur |
|---|---|
| Windows | `.runtime/service/` içinde bir başlatıcı ve oturum açılışında çalışan kullanıcıya özel bir Görev Zamanlayıcı görevi (`schtasks`). |
| Linux | systemd kullanıcı birimi `~/.config/systemd/user/mcmate.service`; açılışta başlaması için linger açılır. |
| macOS | Başlatma ajanı `~/Library/LaunchAgents/io.github.mcmate.plist` (oturum açılışında çalışır). |

## Bütçeler ve sınırlar

| Ayar | Varsayılan | Neyi sınırlar |
|---|---|---|
| `budgets.player.maxCallsPerHour`, `budgets.player.maxUsdPerHour` | 400 çağrı, para sınırı yok | Oyuncunun saatlik model çağrısı ve maliyeti. Sınırda bot kendi başına hareket etmeyi bırakır; doğrulanmış arkadaşların istekleri bir alt satırdaki sınıra kadar yanıtlanır. |
| `budgets.human.maxCallsPerHour`, `budgets.human.maxUsdPerHour` | oyuncu sınırının 1,5 katı | Arkadaş istekleri dahil saatlik toplam. Bu sınırda her şey saatte yer açılana kadar bekler; isteyen arkadaşa modelsiz kısa bir "kotam doldu" cevabı gider. `MCMATE_HOURLY_HUMAN=0`: oyuncu sınırı her şeyi hemen durdurur (eski davranış). |
| `budgets.dailyUsd`, `budgets.monthlyUsd` | yok | Modeller (oyuncu, danışman, araştırmacı) için günlük ve aylık para; `data/spend-ledger.json` dosyasında `MCMATE_TIMEZONE` gününe ve ayına göre sayılır. Bulut ses bu toplamlara girmez; onun kendi sınırı vardır: `budgets.voiceUsd`. Fiyatı bilinmeyen bir model bu toplamlarda 0 sayılır ve günlük bunu söyler; böyle bir modeli yalnız çağrı sınırları durdurur. Eklenti modunda harici harness'ın kendi model harcaması sayılmaz. |
| `budgets.onLimit` | `pause` | Günlük ya da aylık sınırda ne olacağı: `pause` gün ya da ay değişene kadar yeni tur başlatmaz; `stop` süpervizörü durdurur. |
| `advisor.budgetPerHour`, `advisor.maxUsdPerHour` | `mcmate config` çıktısına bak | Saatlik danışman çağrısı ve danışman maliyeti; üstünde danışman atlanır. |
| `budgets.voiceUsd` | yok | UTC ayı başına bulut ses; kendi defterinde sayılır, yukarıdaki günlük ve aylık toplamlara girmez (bkz. [Ses ayarları](#ses-ayarları)). |
| `playHours` | yok (her zaman) | Yeni bir turun başlayabileceği saatler. Süren tur biter ve bot bağlı kalır; oyun saatleri bir oturum süresi sınırı değildir. |
| `session.maxTurnsPerQuery` | 200 | Bir oyuncu turunun en çok kaç model gidiş gelişi yapabileceği; böylece kontrolden çıkan bir araç çağrısı zinciri sona erer. `0` sınırı kaldırır (süpervizör açılışta uyarı yazar). `MCMATE_PLAYER_MAX_TURNS=0` eski davranışa döner (sınır yok). |

- **Tur sırasında.** Günlük ve aylık bütçeler tur sürerken de denetlenir: her model çağrısının maliyeti liste fiyatından tahmin edilir ve bir sınıra ulaşılınca tur kesilir. Çeviri geçidinin arkasındaki oyuncu, sağlayıcıya giden her çağrıdan önce denetlenir. Harness oyuncusu (OpenCode, Codex CLI) için tur sırasında tahmin yapılmaz: maliyeti tur bitince sayılır, uzun bir turu saatlik çağrı sınırı durdurur. Claude modeli olmayan ve mcmate'in tablosunda liste fiyatı bulunmayan model için de aynısı geçerlidir: tur sırasında tahmin yapılmaz, günlük bunu bir kez yazar (`butce_tahmin_yok`). Sonuç gelmeden biten turun (durdurulan, kesilen, hatayla biten) tahmini deftere yazılır. `MCMATE_BUDGET_MIDTURN=0` yalnız biten turları denetler (eski davranış).
- **Güvenilemeyen defter ücretli turları durdurur.** Günlük ya da aylık bütçe ayarlıyken `data/spend-ledger.json` okunamıyorsa, bozuksa ya da yazılamıyorsa yeni ücretli tur başlamaz. Bozuk dosya `spend-ledger.json.corrupt-<zaman>` adıyla saklanır ve yerine son sağlam kopya (`spend-ledger.json.bak`) geçer; kullanılabilir kopya yoksa dosyayı onar. Dosya yokken kopya okunabiliyorsa toplamlar kopyadan başlar; toplamları sıfırlamak için iki dosyayı birlikte sil. `MCMATE_LEDGER_FAIL_OPEN=1` bozuk dosyayı yeniden boş defter sayar.
- **Kime haber verilir.** Bir sınıra ulaşılınca ortak kanala tutar içermeyen kısa bir metin gider. Tutarları içeren metin yalnız sahibe, Discord özel mesajı olarak gider; bunun için sahibin `people[]` içinde bir Discord kimliği olmalıdır. Özel mesaj bu sürümün ses köprüsünü gerektirir: eski köprü hâlâ çalışıyorsa yalnız kısa metin gider ve günlükte `bildirim_ozel_yok` satırı olur; güncellemeden sonra köprüyü yeniden başlat. `MCMATE_BUDGET_NOTICE_LEGACY=1` tutarı içeren tek metne döner.
- **Ne kadara mal olur.** Geliştirme koşularında ölçtüğümüz saat başı maliyet, token kullanımı ve bellek [Ölçümler](measurements.tr.md) sayfasındadır. Bunlar tek koşulardır, söz değildir.

## Ortam değişkenleri ve eklenti modu sınırları

Eklenti modunda güvenli bölgeleri, oyun saatlerini ve saatlik araç çağrısı sınırını MCP sunucusu uygular. Günlük ve aylık para bütçeleri (`budgets.dailyUsd`, `budgets.monthlyUsd`) orada yalnız danışmanı (`ask_advisor`) sınırlar: mcmate o harcamayı aynı deftere yazar ve sınırda danışmanı durdurur; ama oyuncu modelinin ücretini harness öder, mcmate o maliyeti göremez ve sınırlayamaz. Discord koordinat maskesi (`privacy.coordinates.discord`, varsayılan `true` = izinli) iki modda da çalışır: `false` iken ses köprüsü her Discord yazısında, özel mesajda ve sesli cevapta koordinatları kısa bir işaretle değiştirir; "neredesin" hızlı cevabı konumu söylemez. Kural desen tabanlıdır (oyun sohbetiyle aynı): yazıyla söylenen konum yakalanmaz. Değiştirdikten sonra köprüyü yeniden başlat. <!-- claim: setting=privacy.coordinates.discord standalone=applied plugin=applied -->

Aşağıdaki tablo en çok gerek duyacağın değişkenleri listeler. Bu sürümde değişen bir varsayılanı geri getiren anahtarlar ve güvenliği etkileyen eski anahtarlar [Ortam anahtarları](flags.tr.md) sayfasındadır; o sayfa kodun okuduğu bütün değişkenlerin listesi değildir.

| Değişken | Etkisi |
|---|---|
| `MCMATE_COLAB_STATE_DIR`, `MCMATE_COLAB_SAVE_MIN`, `MCMATE_COLAB_MAX_HOURS`, `MCMATE_COLAB_KEEP` | Colab kipi: durum klasörü, kayıtlar arası dakika (varsayılan 5), bot durana kadar geçen saat (varsayılan 11.5) ve tutulan anlık görüntü sayısı (varsayılan 3). Bkz. [Google Colab](colab.tr.md); Drive'daki anlık görüntüler şifresizdir, önce o sayfanın başındaki uyarıyı oku. |
| `MCMATE_KNOWLEDGE_DIR`, `MCMATE_KNOWLEDGE_OFFLINE`, `MCMATE_JAVA` | Bilgi kütüphanesi: klasörü (varsayılan `data/knowledge`, kurulum klasörüne göreli), `1` = `minecraft_lookup` yalnız yerel kütüphaneden cevap verir ve minecraft.wiki'ye hiç bağlanmaz, ve oyun verisi üreteci için Java programı. Bkz. [Minecraft bilgi kütüphanesi](knowledge.tr.md). |
| `MCMATE_TIMEZONE` | Oyun saatleri ve süpervizörün harcama defterinin günü ve ayı için IANA saat dilimi (varsayılan: sistem dilimi). Ses maliyet defteri bunu kullanmaz: onun ayı UTC ayıdır. |
| `MCMATE_SAFE_ZONES=0` | `safeZones` yok sayılır (eski davranış). |
| `MCMATE_RUNTIME_POLICY=0` | Bağımsız mod: oyun saatleri, bütçeler ve bölgeler çalışma anında uygulanmaz (eski davranış; uyarı yine yazılır). |
| `MCMATE_PROFILE_ONLY=1` | `mcmate setup`'ın kaydettiği sunucu yok sayılır; yalnız `mcp-profiles.json` profili kullanılır. |
| `MCMATE_SETTINGS_SERVER=1` | Yalnız özel düzen: kayıtlı sunucu, açık kaynak düzenindeki gibi uygulanır. |
| `MCMATE_OWNER_IMPLICIT=0` | Sahip `people[]`'e kendiliğinden eklenmez. |
| `MCMATE_GRANT_LIMITS` | mcmate kurar (JSON): `permissions.grant`'tan gelen daraltma (MCP bununla yerleşik `grant_permission` sınırlarını yalnız daraltabilir) ve her zaman `granters`, yani `grantAccess` sahibi kişiler (aşağıdaki "Roller" bölümü). Eklenti modunda `granters` listesi yoksa ya da boşsa kimse izin veremez. |
| `MCMATE_PLAY_HOURS` | mcmate `playHours`'tan (JSON) eklenti modu için kurar. Okunamayan değer kapıyı kapatır: ayar düzeltilene kadar eylem araçları reddedilir (`MCMATE_PLAY_HOURS_INVALID_OPEN=1` bunu yeniden "her zaman açık" sayar). |
| `MCMATE_COORDS_GAME_CHAT` | mcmate `privacy.coordinates.gameChat`'ten kurar (`1` izinli, `0` engelli; kendin verdiğin bir değer yalnız `1`, `true`, `yes` ya da `on` ise koordinata izin verir); sıkı profil oyun sohbetinde koordinatı bir desen filtresiyle engeller (bkz. [Korumaların sınırları](#korumaların-sınırları)). Ayar yazılmamışsa varsayılan, bağımsız modda da eklenti modunda da engellidir. |

### Henüz uygulanmayan ayarlar

Bu ayarlar ayar dosyasında bulunur ve kabul edilir, ama mcmate onları henüz kullanmaz. Biri varsayılandan farklı bir değerdeyse mcmate başlangıçta uyarı basar. Var olan bir ayar dosyası çalışmaya devam etsin diye şemada kalırlar.

| Ayar | Onun yerine ne olur |
|---|---|
| `server.loginPlugin.kind`, `server.loginPlugin.passwordEnv` | MCP sunucusu giriş şifresini yalnız profilindeki `SERVER_LOGIN_PASSWORD_FILE` ile adı verilen dosyadan okur. |
| `logging.retentionDays` | Loglar kendiliğinden silinmez; `mcmate logs --delete --days N` kullan. |
| `notifications` | Bildirim ayarları henüz uygulanmadı. |
| `voice.stt.model` | Ses köprüsü kendi yerleşik konuşmadan yazıya modelini kullanır. |
| `voice.stt.corrections` | Ses köprüsü kendi düzeltmelerini her zaman uygular. |
| `voice.tts.engine`, `voice.tts.url` | Ses köprüsü kendi yerleşik yazıdan konuşmaya servisini kullanır. |
| `plugins` | Dış eklentiler yüklenmez (bkz. [mcmate eklentileri](plugins.tr.md)). |
| `persona` | Bağımsız mod kişiliği oyuncu istemine henüz eklemez; eklenti modu uygular. |

<!-- claim: setting=server.loginPlugin.kind standalone=unapplied plugin=unapplied --> <!-- claim: setting=server.loginPlugin.passwordEnv standalone=unapplied plugin=unapplied --> <!-- claim: setting=logging.retentionDays standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.stt.model standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.stt.corrections standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.tts.engine standalone=unapplied plugin=unapplied --> <!-- claim: setting=voice.tts.url standalone=unapplied plugin=unapplied -->

## Güvenlik ve alt süreçlerin ortamı

mcmate birkaç süreç çalıştırır (süpervizör, ses köprüsü, MCP sunucusu, eklenti modunda olay merkezi, modelin kendi CLI'ı, yazıdan konuşmaya servisi). Her biri ortamın yalnız işinin gerektirdiği kısmını alır.

- **Anahtarlar yalnız onları kullanan sürece gider.** `mcmate start`, `.env` ile kabuk ortamını birleştirir ve süreç başına seçer: süpervizör, bir rolün kullandığı sağlayıcıların API anahtarlarını alır; ses köprüsü yalnız açık kanalların token'larını ve seçili ses sağlayıcısının anahtarlarını alır (`cloud-free` yalnız `voice.cloud.acceptFreeTierDataUse` `true` olduktan sonra); eklenti modunda olay merkezi danışman sağlayıcısının anahtarını alır; MCP sunucusu hiçbir API anahtarı ve sohbet token'ı almaz (gizli değerlerden yalnız mcmate'in kendi yerel olay anahtarlarını alır). Hiçbir rolün göstermediği sağlayıcının anahtarı aktarılmaz.
- **Gizli değere benzeyen adlar varsayılan olarak düşürülür.** Adında `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD` ya da `CREDENTIAL` geçen, `PAT` ya da `KEY` sözcüğünü ayrı bir parça olarak içeren ya da `KEY` ya da `KEYS` ile biten bir değişken, onu kullanan süreç dışında hiçbir alt sürece ulaşmaz. `TOKENS` ve `TOKENIZ...` `TOKEN` sayılmaz; bu yüzden `MAX_THINKING_TOKENS` gibi sınırlar geçer, `MY_TOKENS` gibi bir ad altında sakladığın gizli değer de geçer. Kural yalnız ada bakar: bu parçaların hiçbirini içermeyen bir ad altındaki gizli değer sıradan değişken sayılır. Kendi verdiğin bir adla duran anahtar yalnız ayarlar onu adlandırıyorsa (sağlayıcıda `apiKeyEnv`, kanalda `tokenEnv`) geçer; o zaman da yalnız onu kullanan sürece. Windows'ta adlar büyük/küçük harf ayrımı olmadan karşılaştırılır.
- **Ev sahibi işaretleri silinir.** mcmate'i bir masaüstü uygulamasının, editör eklentisinin ya da uzak oturumun içinden başlatırsan o ev sahibi ortamda işaret değişkenleri bırakır. Bunlar aktarılmaz; böylece modelin CLI'ı ev sahibinin girişine geçemez. Claude alt sürecini başka bir sağlayıcıya ya da girişe geçirecek değişkenler (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` ve bunlara bağlı adlar) da ona aktarılmaz: bot yalnız ayarlarındaki sağlayıcıyı kullanır; onu bu bulut platformları üzerinden çalıştırmak desteklenen bir kurulum değildir.
- **Yalıtılmış Claude ayar klasörü.** API anahtarı, özel `baseUrl` ya da çeviri geçidiyle Claude alt süreci kurulum klasöründeki `.runtime/claude-config` klasörünü kullanır ve kullanıcı profilindeki Claude girişini hiç görmez. İsteğe bağlı Claude abonelik girişinde ise profilin kendi klasörünü kullanır, çünkü giriş oradadır. `MCMATE_CLAUDE_CONFIG_DIR=home` eski davranışa döner; mutlak bir yol başka bir klasör seçer. Güncellemeden sonra API anahtarlı ya da geçitli oyuncunun kayıtlı oturumu ilk açılışta devam etmez, çünkü dökümü yeni klasörde değildir.
- **Gizli değer dosyası.** `.env` yalnız sahibinin okuyabileceği izinle yazılır: Linux ve macOS'ta mod 600; Windows'ta mcmate dosyanın erişim listesini `icacls` ile yalnız geçerli kullanıcıya indirmeyi dener. Bu adım en iyi çabadır: başarısız olursa dosya klasöründen devraldığı izinlerle kalır ve `mcmate setup` sonunda bir uyarı yazar; o zaman dosyayı kendin denetle (`MCMATE_ENV_ACL=0` adımı atlar). Adım çalıştığında listede seninkinin yanında Windows'un kendi `SYSTEM` ve `Administrators` girdileri kalabilir; başka hiçbir hesap erişimini korumaz. `.runtime/` içindeki olay merkezi anahtarı mod 600 ile yazılır; Windows'ta bulunduğu klasörün izinlerine dayanır.
- **"Dur".** Kimliği doğrulanmış bir arkadaşın "dur" demesi süren eylemi model olmadan iptal eder. Ardından bot, o model turu bitene ya da doğrulanmış bir arkadaş yeni bir şey isteyene kadar yeni eylem başlatamaz; çevreye bakma, sohbet, notlar ve iptal eden ya da izin geri alan araçlar çalışmaya devam eder. Selam, kısa bir onay ("tamam", "evet"), yalnız botun adı, ikinci bir "dur" ya da "oyundan çık" böyle bir istek sayılmaz. Kısa cevap ("Durdum." / "Stopped.") `language` ayarına uyar.
- **İzin kilitleri.** Süpervizörün kilitleri (eşya verme, korunan eşyayı zorla atma, sıkı profilin GUI kilidi, inşa alanı sınırı, plan beklenirken inşa) `run_skill`'in kabul ettiği her girdi biçiminde geçerlidir; MCP sunucusunun kabul etmeyeceği biçim reddedilir.
- **Yanlış giriş tuzağı.** Oyuncu API anahtarı, özel `baseUrl` ya da geçitle kuruluyken bir cevap çağrının ücretini bir abonelik girişinin ödediğini gösterirse süpervizör turu keser, kapıyı bütçe sınırındaki gibi kapatır ve sahibe haber verir. Tuzak yalnız oyuncunun cevaplarını izler: danışmanı, araştırmacıyı ve eklenti modundaki danışmanı yukarıdaki iki madde (ev sahibi işaretleri, yalıtılmış ayar klasörü) korur; onlar çalışırken böyle bir denetim yoktur. `MCMATE_IDENTITY_TRAP=0` tuzağı kapatır.
- **Kayıtlı oturumlar.** Kayıtlı oyuncu oturumu yalnız oluşturulduğu bağlamda (sunucu, bot, sahip, sağlayıcı, giriş kipi, sistem istemi) sürdürülür. Böyle bir değişiklikten sonra oyuncu bir kez yeni oturum başlatır. Süpervizör günlüğü nedenini `oturum_devam` satırında yazar (`neden`; değişen alanların adlarıyla, değerleri hiç yazılmaz); kayıt, bağlamın yalnız SHA-256 özetlerini tutar. `MCMATE_SESSION_CONTEXT_CHECK=0` eski kurala döner.
- **Günlükler.** `privacy.persistModelTranscripts` `false` iken süpervizör günlüğü, satır türü başına sabit bir listedeki alanları (kimlikler, kodlar, sayaçlar), tanımadığı satır türlerinde ise yalnız sayıları ve evet/hayır değerlerini tutar; model metni, araç girdileri ve insanların mesajları yazılmaz. `logging.level` `quiet` yalnız üç satır türünü düşürür: modelin kendi metni, araç çağrıları ve araç sonuçları. Botun sohbette söyledikleri, danışman satırları ve bildirimler metinleriyle yazılmaya devam eder; bütün metni günlüğün dışında tutmak için `privacy.persistModelTranscripts` değerini `false` yap. `MCMATE_LOG_FILTER_LEGACY=1` yalnız bilinen metin alanlarını silen eski süzgece döner.
- **Durum ucu.** MCP durum ucu (`GET http://127.0.0.1:47814/status`) botun konumunu, boyutunu, yakındaki oyuncuları, envanteri, hesap adını, can ve açlığını yalnız `x-mcmate-event-key` başlığında olay anahtarı olan isteğe verir (süpervizör ve ses köprüsü gönderir); anahtarsız cevapta yalnız bağlantı, etkinlik, iş ve zaman alanları ile `limited: true` vardır. `/health` anahtar istemez.
- **Windows komut yolları.** `.cmd` ya da `.bat` dosyası üzerinden başlatılması gereken bir harness ya da CLI, yolunda ya da bir argümanında `" % ! & | < > ^` karakterlerinden biri varsa reddedilir. Ayarı programın `.js` ya da `.exe` dosyasına yönelt.

Yukarıdaki korumalardan birini gevşeten anahtarlar ve `MCMATE_CHILD_ENV_LEGACY=1` (her alt süreç yeniden tam ortamı miras alır; tanımlıyken mcmate başlangıçta bir uyarı yazar) varsayılanlarıyla [Ortam anahtarları](flags.tr.md) sayfasında listelenir. Teşhis ve güncellemeden sonraki ilk günler içindir; açık bırakma.

### Korumaların sınırları

- **Gizlilik filtreleri desen tabanlıdır.** Koordinat, oyuncu adı, anahtar ve token filtreleri (oyun sohbeti, notlar, bilgi kütüphanesi, loglar) desenlerle eşleşir. Bilinen biçimleri yakalarlar, mutlak bir engel değildir: alışılmadık bir yazım, kodlama ya da bölme geçebilir. Bir filtreyi atlatma yolu bildirimleri kabul edilir (bkz. [güvenlik politikası](tr/SECURITY.md)).
- **Offline-mode sunucuda oyun içi kimlik yalnız bir addır.** Offline-mode sunucu oyuncunun kim olduğunu denetlemez ve offline-mode oyuncunun UUID'si addan türer. Herkes bir arkadaşın ya da sahibin adıyla girebilir, mcmate farkı ayırt edemez. İzin, eşya ve komut için oyun içi adı değil, Discord ya da sohbet kimliğini (`discordId`, `identities`) kullan.
- **Yerel sunucuda yapı ve kap koruması varsayılan olarak kapalıdır.** Yerel profilde (`127.0.0.1` gibi bir loopback sunucu; profilin adı `local`) yapıların ve kapların koruması, `mcp-profiles.json` içindeki profil ortamına `PROTECTION=1` yazmazsan kapalıdır. Genel sunucular için sıkı profil onu her zaman açar.

### Üretilmiş beceriler için sandbox

Model, var olan becerilerin adımlarından oluşan bir liste döndüren küçük bir planlama fonksiyonu (*üretilmiş beceri*) yazabilir. mcmate bu kodu yalnız yalıtabildiği yerde çalıştırır.

**Bu sandbox, güvenilmeyen kod için bir güvenlik sınırı değildir.** Kullanıcı, ağ, PID ve `/proc` ayrımı sağlar ve zaman sınırında süreç grubunu SIGKILL ile öldürür; ancak ayrı bir kök dosya sistemi yoktur. Yalnız güvenilir kaynaklardan gelen kodu çalıştır.

- **Linux'ta** kod, `unshare` ile yeni bir kullanıcı, ağ ve pid ad alanında başlatılan bir alt süreçte çalışır (süre sınırında bütün grup SIGKILL ile öldürülür; koddaki bir sinyal işleyicisi sınırı aşamaz); yeni bir `/proc`, Node izin modeli (`--permission`, yalnız kendi dosyasını okuma), 64 MB yığın sınırı ve 1,5 saniyelik süre sınırı vardır. Girdisini standart girdiden alır (gözlem; bot nesnesi değil) ve ortam olarak yalnız `PATH` ile `LANG` görür, yani anahtar tutmaz ve ağı yoktur. Kaynak 64 KiB, çıktı 1 MiB, plan 64 adım olabilir. Plan, herhangi bir adım çalışmadan önce kayıtlı becerilere karşı denetlenir.
- **Windows ve macOS'ta, ayrıcalıksız kullanıcı ad alanlarının kapalı olduğu Linux'ta** (AppArmor kısıtlı Ubuntu 24.04, ek yetkisiz Docker, Colab) üretilmiş beceriler kapalıdır: araçlar `GENERATED_SKILLS_UNSUPPORTED` cevabı verir. Bileşik beceriler yine çalışır. Ayrı bir aç/kapat anahtarı yoktur; özellik, başlangıç denetiminin geçtiği yerde açıktır.

Garanti etmedikleri:

- Node izin modeli **kötü niyetli koda karşı bir güvenlik sınırı değildir**; Node belgesi de böyle söyler. Dosya yalıtımı yalnız ona dayanır.
- seccomp filtresi ve ayrı bir dosya sistemi yoktur: izin modelini aşan kod, kullanıcının okuyup yazabildiği her şeyi okuyup yazabilir.
- 64 MB sınırı JavaScript yığınının sınırıdır; sürecin kullanabileceği tüm belleğin değil.

## Güncelleme

### Güncelleme bildirimi

`mcmate start`, `mcmate status` ve `mcmate doctor` son sürümü denetler; seninki eskiyse tek satır yazar.

- Günde en çok bir istek. Cevap `.runtime/update-check.json` dosyasında tutulur; 2 saniyede zaman aşımına uğrar ve çevrim dışıyken hiçbir şey yazılmaz.
- `start` ağı hiç beklemez: tutulanı gösterir ve arka planda yeniler.
- npm ya da npx kurulumu npm kayıt defterine, kaynak kurulumu GitHub'daki son Release'e bakar.
- `MCMATE_NO_UPDATE_CHECK=1` ile (boş, `0`, `false`, `no` ve `off` dışındaki her değer; kurulumun `.env` dosyası da okunur) ya da `NO_UPDATE_NOTIFIER` ile (boş olmayan her değer) kapat. CI'da (`CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `BUILD_NUMBER`, `RUN_ID`, `TF_BUILD`) ve testlerde kendiliğinden kapalıdır. Bkz. [Ortam anahtarları](flags.tr.md#güncelleme-bildirimi).

### `mcmate update`

```sh
mcmate update             # kurulum türünü bulur ve neyin çalıştırılacağını gösterir
mcmate update --yes       # sormadan çalıştırır
mcmate update --json      # yalnız planı ya da sonucu JSON olarak yazar
```

Bot çalışıyorsa `mcmate update` önce `mcmate stop` çalıştırmanı ister ve başka bir şey yapmaz. Yaptığı iş kuruluma bağlıdır:

| Kurulum | `mcmate update` |
|---|---|
| npm, global | Onayından sonra `npm i -g mcmate@latest` çalıştırır (varsayılan cevap Hayır); `--yes` soruyu atlar. Terminal yoksa ve `--yes` verilmediyse yalnız komutu yazar. |
| npm, proje içi (`npm i mcmate`) | Çalıştırmak yerine o klasörde çalıştırılacak `npm i mcmate@latest` komutunu yazar. |
| `npx` | `npx mcmate@latest` önerir. |
| Git checkout'u | `git pull --ff-only` ve `npm run bootstrap` çalıştırır. Yerel değişiklik varsa hiçbir şey çalıştırmaz ve uyarır. |
| Git'siz kaynak klasörü (açılmış arşiv) | Son Release sayfasını gösterir. |

Sonucu `mcmate doctor` ile denetle. Ayarlarına ve verilerine dokunulmaz. Ses artık kurulum betiği gerektirmez; bu yüzden güncelleme için ek bir npm ayarı gerekmez.

### 0.1.0'dan yükseltme

- Güncellemeden önce mcmate'i durdur, sonra yeniden başlat; böylece ses köprüsü, olay merkezi ve MCP sunucusu yeni sürümle çalışır.
- Bir harness eklentisi kullanıyorsan eklentiyi kurduğun yoldan yeniden kur (bkz. [Harness eklentileri](plugins/README.tr.md)); kurulu kopya sen yeniden kurana kadar eski waker'ı kullanır.
- `grant_permission`: `friend` rolü tek başına artık izin verdirmez. İzin verebilecek kişilere `people[].permissions` içinde `grantAccess` ver (sahip her zaman verebilir). İstek Discord'dan, sesle ya da bir sohbet kanalından gelmelidir; bu yüzden eklenti modunda bir kanal köprüsü çalışmalıdır.
- Eski ortam değişkeni adları, eski yerel anahtar başlıkları ve [Ortam anahtarları](flags.tr.md) sayfasında kullanımdan kalkan diye işaretli anahtarlar çalışmaya devam eder ve her biri bir uyarı satırı basar; kaldırılan anahtarlar uyarıyla yok sayılır. Tablolar o sayfada.
- Modelin gördüğü araç adları değişti (`ask_advisor`, `schematic_*`); bu yüzden kayıtlı oyuncu oturumu güncellemeden sonra bir kez yeniden başlar. Oyuncu isteminin kendi kopyasını tutuyorsan (veri klasöründe kendi `CLAUDE.md` dosyan ya da düzenlenmiş `packages/bot/CLAUDE.md`), içindeki araç adlarını değiştir.

## Kaldırma

1. Botu durdur: `mcmate stop`. Servisi kurduysan önce onu kaldır: `mcmate service uninstall`.
2. Paketi kaldır: `npm rm -g mcmate`.
3. npm ayarlarına ve verilerine dokunmaz. Onları da silmek için veri klasörünü sil (önce saklamak istediklerini kopyala: anahtarlarının olduğu `.env`, notlar ve bilgi kütüphanesi burada). `--root` ya da `MCMATE_ROOT` kullandıysan onun yerine o klasörü sil.

```sh
# Windows (PowerShell)
Remove-Item -Recurse -Force "$env:APPDATA\mcmate"

# macOS
rm -rf ~/"Library/Application Support/mcmate"

# Linux
rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/mcmate"
```

Kaynak checkout'u klasörü silinerek kaldırılır.

## Sorun giderme

- `mcmate doctor` kurulumu hiçbir şeyi değiştirmeden denetler; `mcmate status` ve `mcmate logs` neyin çalıştığını gösterir.
- `mcmate help <komut>` bir komutun seçeneklerini listeler. Bilinmeyen komutlara en yakın komut önerilir.
- `mcmate --lang tr <komut>` ya da `MCMATE_LANG=tr` arayüz dilini tek çalıştırma için değiştirir. Bunlar ve ayarlarda `language` yoksa Türkçe bir sistemde de her şey İngilizcedir.
- `npm run vendor:stack` bir arşivi indiremezse yeniden dener, sonra adresi ve nedeni yazar. O dosyayı kendin indir ve `--mcdata-base <dosya>` ile ver (`MCMATE_VENDOR_FETCH_ATTEMPTS` deneme sayısını belirler, 1 ile 10 arası).
- Güncellemeden sonra bir davranış mı değişti? [Ortam anahtarları](flags.tr.md) bu sürümde değişen varsayılanları geri getiren anahtarları listeler.

## Docker (deneysel)

`docker/` klasöründe bir `Dockerfile` ve `compose.yaml` var. İmaj derlemesi Minecraft protokol yığınını yeniden kurar (`npm run vendor:stack`), bağımlılıkları yükler ve bütün paketleri derler. Ses modelleri imaja girmez; kapsayıcının içine konan modeller ve önbellekler kapsayıcı silinince kaybolur.

1. Ana makinede bir kez `mcmate setup` çalıştır ve `config.json` dosyasını `./data/` altına kopyala. Gizli değerleri `.env` dosyasına yaz (bkz. `.env.example`).
2. Minecraft sunucusu aynı makinedeyse `packages/bot/mcp-profiles.json` içinde `127.0.0.1` yerine `host.docker.internal` kullan.
3. Depo kökünden `docker compose -f docker/compose.yaml up -d --build` ile başlat, günlüğü `docker compose -f docker/compose.yaml logs -f` ile izle.

Ayarlar, notlar, Microsoft giriş önbelleği ve günlükler (`data/logs/`, oturum özetleri `data/logs/sessions/` içinde; `MCMATE_SESSION_SUMMARY_DIR` başka bir klasör verir) `./data` içindedir; botun hafıza veritabanı `bot-data` adlı birimdedir. Kapsayıcı 1000 numaralı kullanıcıyla çalışır; bu yüzden Linux'ta `./data` o kullanıcı tarafından yazılabilir olmalıdır. `compose.yaml` kapsayıcıya durması için 3 dakika tanır (`stop_grace_period`); böylece bot önce oyundan güvenle çıkabilir.

Docker kurulumu uçtan uca henüz denenmedi. Geri bildirim memnuniyetle karşılanır.

## Roller: sahip, arkadaşlar, misafirler

Her gönderen `people[]` üzerinden bir kişiyle eşleştirilir: Minecraft adı (oyunda doğrulanmış UUID), `discordId` ve
sohbet kanalları için `identities` (`telegram`, `web`). Eşleşmeyen herkes **misafirdir**. Ne yapabileceğini rol belirler:

| İzin | owner | trusted | friend | guest |
|---|---|---|---|---|
| botla sohbet | evet | evet | evet | evet |
| oyun içi istekler (`command`, `gui`, `give`) | evet | evet | evet | hayır |
| "dur" (modelsiz) ve acil çıkış (`stop`, `quit`) | evet | evet | evet | hayır |
| danışmana sorma (`advisor`) | evet | evet | evet | hayır |
| web araştırması (`research`) | evet | evet | hayır | hayır |
| başkasının yapısı / alan izni (`grantAccess`) | evet | hayır | hayır | hayır |
| ayar, bütçe, model, yönetim komutları (`manage`) | evet | hayır | hayır | hayır |

- `permissions.roles.<rol>` bir satırı değiştirir; `people[].permissions` tek kişiye izin ekler (misafire asla).
- Sahip `owner.minecraftName`'dir; Discord ve sohbet mesajlarının sahip olarak tanınması için sahibi de `people[]`'e
  `role: "owner"` ve `discordId` ile ekle. `mcmate setup` bunu ve her arkadaşın rolünü sorar.
- Misafirin "dur"u bota sohbet olarak gider; hiçbir şeyi iptal etmez.
- `role` değeri `owner`, `trusted` ya da `friend` olmayan kişi (`Guest` ya da `admin` gibi bir yazım hatası da) her yerde
  misafirdir; `role` verilmeyen kişi arkadaştır.
- Yapı ve alan izni (`grant_permission`): izni yalnız kurulumun sahibi ya da sahibin grantAccess verdiği kişi verebilir
  ve yalnız son 5 dakikada Discord'da, sesle ya da bir sohbet kanalında (web paneli de) yazdığı **kendi açık izin
  cümlesiyle**. Bot onay sormaz: izin vermek istediğinde söyle. İzin açan cümleler (bunları kod tanır, model karar
  vermez):
  - "sandığı kullanabilirsin", "eve girebilirsin", "izin veriyorum", "al kullan", "iznin var", "serbestsin"
  - "you can use the chest", "go ahead and take it", "help yourself", "it's yours", "permission granted"

  Başka hiçbir şey izin açmaz: sohbet ("canın kaç?"), selam ("hi there", "selam"), soru ("sandığı kullanabilir
  misin?"), komut ("sandığı aç", "kaz"), "dur" ya da "oyundan çık", oyun içi sohbet ve olumsuzluk taşıyan her cümle
  ("sandığı kullanma", "izin vermiyorum", "don't take it"). İzin cümleyi yazan kişiye, o kanala ve o mesaja bağlanır
  (olay kimliği iznin notuna yazılır); bir cümle tek bir yer içindir (aynı boyutta aynı x,y,z). Cümle botun hatırladığı
  bir yeri anıyorsa (`mark_location`; örneğin "ev" adlı yer varken "evin sandığını kullanabilirsin"), izin o yerde
  olmalıdır (en çok 16 blok uzakta, aynı boyutta). Kural iki modda da aynıdır; bir istemcinin `mcmate mcp` olmadan
  doğrudan başlattığı MCP sunucusunun kişi listesi yoktur ve bu kuralı denetlemez (bkz.
  [MCP istemcileri](mcp-clients.tr.md)).
- Botu durdurmak: sesle, Discord'da, bir sohbet kanalında ya da oyunda **`dur`** (ya da **`stop`**) de; önüne botun adı
  gelebilir. Model kullanılmaz. Kısa bekleme kalıpları ("dur bir dakika", "biraz bekle", "wait a minute", "hold on") ve
  bir eylemi açıkça bırakma ("kazmayı bırak", "stop mining", "stop following me") da durdurur; "sakın durma", "don't
  stop" ve "kazmaya devam et" durdurmaz. Sürdürmek için "devam" (ya da "continue") de.
- Plugin modu aynı kişi listesini kullanır: olay merkezi olayları `owner` / `friend` / `guest` diye işaretler. Yukarıdaki
  tablodan plugin modu `grantAccess` satırını uygular (`mcmate mcp` bu izne sahip kişileri MCP sunucusuna verir); diğer
  satırlar orada uygulanmaz.
