[English](knowledge.md) | **Türkçe**

# Minecraft bilgi kütüphanesi

Bot Minecraft sorularını (bir mob ne düşürür, bir blok hangi kazmayı ister, iksir nasıl yapılır) her seferinde web'de aramak yerine kendi bilgisayarındaki bir kütüphaneden cevaplar. Kütüphanenin iki parçası vardır:

- Sunucunun Minecraft sürümüne ait **oyun verisi**: tarifler, ganimet tabloları, etiketler, ilerlemeler, biyomlar, yapılar ve blok ile kayıt raporları. Mojang'ın kendi veri üretecinden gelir; üreteç senin bilgisayarında çalışır.
- **minecraft.wiki sayfaları**: kurulumda indirilen temel paket ve bir soru ilk kez gerektirdiğinde çekilen başka sayfalar.

Bunların hiçbiri bu deponun ya da paketlerin parçası değildir: mcmate hepsini senin makinende indirir ya da üretir. Kütüphanede cevap yoksa bot tahmin yürütmek yerine bunu söyler; o zaman eskisi gibi web'e bakabilir ve doğrulanmış bir bilgiyi kütüphaneye ekleyebilir.

## Neler indirilir

### Oyun verisi

`mcmate knowledge update` (ve `mcmate setup`) oyun verisini iki yoldan biriyle alır. Yolu `--game` seçer; varsayılan `auto`'dur.

1. **Resmî sunucu jar'ından** (`--game jar`). mcmate Mojang'ın sürüm bildirimini (`piston-meta.mojang.com`) okur, sürümün vanilla sunucu jar'ını orada yazan adresten indirir, sürüm bilgisinin ve jar'ın SHA-1 sağlamalarını denetler ve jar'ın yerleşik veri üretecini (`--reports --server`) geçici bir klasörde çalıştırır. Jar ve üretecin çıktısı sonra silinir; kütüphaneye yalnız tutulan JSON dosyaları kopyalanır. Üreteç, sürüm bilgisinin istediği kadar yeni bir Java ister (`javaVersion`; 26.x için Java 25). mcmate `PATH`'teki `java`'yı ya da `--java` veya `MCMATE_JAVA` ile verilen programı çalıştırır. Java süreci yalnız sistem değişkenlerini (yollar, geçici klasörler, dil ayarı) alır; API anahtarlarını ve mcmate ayarlarını asla almaz.
2. **Topluluk yansısı misode/mcmeta'dan** (`--game mcmeta`). Aynı üreteç çıktısı, [misode/mcmeta](https://github.com/misode/mcmeta) deposunda yayımlandığı hâliyle: `<version>-data-json` ve `<version>-summary` etiketleri, GitHub'dan arşiv olarak indirilir.

`auto` ile mcmate önce sunucu jar'ını dener. Bu yol bilinmeyen sürüm dışında herhangi bir nedenle başarısız olursa (Java yok, Java çok eski, üreteç başarısız, bir indirme başarısız) nedenini söyler ve misode/mcmeta'yı kullanır. Mojang'ın bildiriminde olmayan bir sürüm bilinmeyen sürüm olarak bildirilir (`GAME_UNKNOWN_VERSION`) ve onun için hiçbir şey kurulmaz; mcmate onun yerine başka bir sürümün verisini asla koymaz. `--game skip` oyun verisine dokunmaz.

Hangi sürüm: `--version`, yoksa `mcmate setup`'ın kaydettiği sunucu sürümü (`server.version`, boş ya da `auto` değilse), yoksa `26.3`; o zaman mcmate bu sürümü kullandığını söyleyen bir satır yazar. O sürümün oyun verisi zaten kuruluysa güncelleme onu korur (bir sürümün verisi değişmez) ve bunu söyler; `--force` onu yeni üretilmiş bir kopyayla değiştirir. Başka sürümler kalır.

### Wiki sayfaları

Temel paket, koddaki 212 sayfa başlığından oluşan bir listedir (mekanikler, mob'lar, bloklar, eşyalar, köylüler, büyüleme, iksirler, Nether ve End, redstone ve hayatta kalma rehberleri). Depoda yalnız başlıklar durur; her sayfanın metni minecraft.wiki'den senin bilgisayarına indirilir. Her sayfa HTML görünümünden Markdown'a çevrilir.

`mcmate knowledge update` bir temel sayfayı yalnız wiki onu son indirmeden sonra değiştirmişse indirir: mcmate her sayfanın son değişikliğini wiki'nin site haritasından (sitemap) okur ve değişmeyen sayfaları atlar. `--force` bütün temel sayfaları ve site haritasını yeniden indirir. Bunun dışında site haritası, saklanan kopya 7 günden eskiyse yeniden okunur. İhtiyaç anında çekilen sayfalar temel paketin parçası değildir: güncelleme onları çekildikleri revizyonda bırakır.

## Nerede saklanır

Kütüphane kurulum klasöründeki `data/knowledge/` klasörüdür. `MCMATE_KNOWLEDGE_DIR` başka bir klasör verir; göreli yol kurulum klasörüne görelidir.

| Yol | İçerik |
|---|---|
| `wiki/` | Her wiki sayfası için bir Markdown dosyası. |
| `notes/` | Botun web'de bulduğu bilgiler (bkz. [Araçlar](#araçlar)). |
| `index.sqlite` | `wiki/` ve `notes/` için arama dizini. |
| `game/<version>/` | JSON olarak oyun verisi (`data/minecraft/...`, `reports/...`), onun `manifest.json` dosyası (kaynak, zaman, dosya sayısı) ve bir arama dizini `index.sqlite`. |
| `wiki-pack.json`, `sitemap.json` | Hangi temel sayfanın ne zaman indirildiği ve her sayfanın son değişikliğiyle wiki'nin sayfa listesi. |

Dosya adları: `wiki/` ve `notes/` içindeki adlar sayfa başlığından gelir. İki farklı başlık aynı dosya adına düşerse ikincisinin adına kısa bir özet (hash; başlığın özeti) eklenir. Windows aygıt adları (`CON` vb.) `_` önekiyle yazılır.

Kütüphane yalnız senin tuttuğun yerde durur: kurulum klasöründe (ya da `MCMATE_KNOWLEDGE_DIR`'in verdiği klasörde) ve Colab kipinde Google Drive'ındaki anlık görüntüde. `MCMATE_KNOWLEDGE_DIR` ile kurulum klasörünün dışına taşınmış bir kütüphane anlık görüntüye girmez. mcmate kütüphaneyi hiçbir sunucuya yüklemez; yalnız ona indirir.

Oyun verisinin kaynağı JSON olarak kalır. Arama dizinleri dosyalardan kurulur: Markdown dosyalarının dizini kütüphane her açıldığında dosyalardan güncellenir, açılamazsa sıfırdan yeniden kurulur. Kütüphane kendine ait bir veritabanıdır; botun hafıza veritabanı değildir.

Arama SQLite tam metin aramasıdır (FTS5), sıralama BM25'tir. Sayfalar bölümlere ayrılır; bir sonuç bütün sayfa değil, bir bölümdür. Oyunda pek işe yaramayan bölümler (örneğin History, Gallery ve References) Markdown dosyasında kalır ama aranmaz. Bir `links` tablosu sayfalar arası bağlantıları tutar; böylece bir sonuç ilgili sayfaları (bağlantılar ve geri bağlantılar) gösterebilir. Gömme (embedding) ve anlamsal arama yoktur.

## Kurulum ve güncelleme

`mcmate setup` sonunda indirilecekler listesini yazar ve indirir:

```
İndirilecekler:
  - Minecraft bilgi paketi (oyun verisi + ~200 wiki sayfası), yaklaşık 1-3 dakika. Atlamak için: --skip-knowledge
```

`mcmate setup --skip-knowledge` indirmeyi atlar; sonra `mcmate knowledge update` çalıştır. Başarısız bir indirme bildirilir ve kurulum yine biter: bot kütüphane olmadan oynar, `mcmate knowledge update` yeniden dener. MCP paketi henüz derlenmemişse kurulum bunu söyler ve hiçbir şey indirmez.

```sh
mcmate knowledge update [--version V] [--game auto|jar|mcmeta|skip] [--skip-wiki] [--java PATH] [--force] [--json]
mcmate knowledge status [--json]
```

Alt komutsuz `mcmate knowledge`, `status` demektir.

| Bayrak | Anlamı |
|---|---|
| `--version V` | Oyun verisinin Minecraft sürümü (varsayılan: bkz. [Oyun verisi](#oyun-verisi)). |
| `--game MODE` | `auto`, `jar`, `mcmeta` ya da `skip` (bkz. [Oyun verisi](#oyun-verisi)). |
| `--skip-wiki` | Wiki sayfalarına dokunma. |
| `--java PATH` | Veri üreteci için Java programı. |
| `--force` | Hiçbir şey değişmemiş olsa da oyun verisini yeniden üret, her temel wiki sayfasını ve site haritasını yeniden indir. Bu bayrak olmadan oyun verisi zaten kurulu olan bir sürüm korunur (bir sürümün oyun verisi değişmez). |
| `--json` | Sonuç JSON olarak. |

`update`, herhangi bir parça (oyun verisi, site haritası ya da tek bir sayfa) başarısız olursa 1 çıkış koduyla biter; çıktı her hatayı adıyla yazar. `status` yalnız dosyaları okur ve ağa çıkmaz: kütüphane klasörü, kurulu her sürümün oyun verisi kaynağı ve yaşıyla, wiki sayfası ve web notu sayısı ve temel paketin yaşı. Bozuk bir oyun verisi sürümü ve daha önce yarıda kalmış bir güncelleme de listelenir; bozuk sürüm varken `status` 1 çıkış koduyla biter.

## mcmate doctor denetimleri

`mcmate doctor` kütüphanenin dosyalarını okur (ağa çıkmaz) ve iki satır yazar:

- `knowledge.game`: kurulumun kaydettiği sunucu sürümünün (yoksa `26.3`) oyun verisi: kaynak, dosya sayısı ve yaş.
- `knowledge.wiki`: wiki sayfası ve web notu sayısı ve temel paketin yaşı.

O parça yoksa ya da 90 günden eskiyse satır uyarıdır ve o zaman düzelten komutu (`mcmate knowledge update`) söyler. Bunlar yalnız uyarıdır; `mcmate start` bunlar yüzünden başlamayı reddetmez. `MCMATE_DOCTOR_KNOWLEDGE=0` iki satırı da atlar.

## Araçlar

MCP sunucusunun kütüphane için iki aracı vardır; `knowledge_obtain` da onun oyun verisini kullanır. Aracın açıklaması ve botun talimatları, Minecraft bilgisi için hafızadan cevap vermeden ya da web'de aramadan önce `minecraft_lookup`'ı kullanmasını söyler.

### minecraft_lookup

Bir soruyu kütüphaneden cevaplar. Girdi: `query` (İngilizce oyun terimleriyle soru) ya da `page` (tam wiki başlığı), okumaya devam etmek için isteğe bağlı `section` ve `offset`; `version` (varsayılan: bağlı sunucunun sürümü); `online` (varsayılan `true`; `false` = yalnız yerel kütüphane); `maxChars` (karakter olarak cevap metni, oyun bilgileri ve wiki bölümleri birlikte; varsayılan 3000, 500 ile 12000 arası; kaynak, notlar ve ana hat bunun dışındadır).

1. Sorudaki oyun kimliklerini o sürümün oyun verisinde arar ve kısa bilgi satırları döndürür: tarifler, düşenler, kazma aracı, etiketler.
2. Wiki sayfalarında ve web notlarında arar ve en çok 3 bölüm döndürür. Her bölüm sayfasını, bölüm adını, kaynak adresini, revizyonunu ve lisansını taşır. Uzun bir bölüm kesilir ve sonuç nereden devam edileceğini söyler.
3. Yerelde hiçbir şey iyi eşleşmezse ya da soru wiki sayfaları adlandırıyorsa (bir oyun kimliği ya da site haritasının başlık listesinden bir başlık) ve bunların hiçbiri saklı değilse, bunlardan bir wiki sayfasını çeker, saklar ve yeniden arar. Çevrim dışıyken bunun yerine eksik sayfayı `notes` içinde adlandırır. Kütüphanede olmayan bir `page` de aynı yolla çekilir.

Sonuçtaki `notes` listesi neyin eksik olduğunu ya da neyin ters gittiğini söyler; örneğin o sürüm için oyun verisi yok, wiki'ye ulaşılamıyor ya da hiçbir şey bulunamadı. Hiçbir şey bulunamazsa sonuç modele tahmin yürütmek yerine bilmediğini söylemesini söyler.

### minecraft_library_add

Botun web'de bulduğu doğrulanmış bir oyun bilgisini saklar; böylece sonraki arama onu web'e çıkmadan bulur. Girdi: `title`, `summary`, `url` (`https` olmalı) ve sayfa bir lisans belirtiyorsa `license`.

- Bir minecraft.wiki sayfa adresi (`https://minecraft.wiki/w/...`) o sayfanın tamamını revizyonu ve lisansıyla `wiki/` içine saklar; ihtiyaç anında çekilen bir sayfa gibi.
- Başka her adreste yalnız özet (en çok 1200 karaktere kısaltılır) ve bağlantı `notes/` içinde bir not olarak tutulur. Lisans verilen lisanstır, verilmemişse `unknown (summary and link only)`.

`minecraft_library_add`, bilinen bir oyuncunun (sahip, arkadaşlar, bot, sunucudakiler) adını ya da koordinat içeren notu reddeder; kaydedilen kaynak bağlantısında sorgu ve parça kısmı tutulmaz. Bu ad ve koordinat denetimi desen tabanlıdır: bilinen biçimleri yakalar, mutlak bir engel değildir. Üç sayı, önünde bir konum kelimesi (at, coords), parantez ya da oyuncu adı biçiminde bir kelime varsa ya da artan sırada değilse koordinat sayılır; binlik ayraçlı sayılar (29,999,984) ve dört ya da daha fazla sayılık listeler oyun bilgisidir.

### knowledge_obtain ve ganimet

`knowledge_obtain` üretim planını yine minecraft-data ile yapar. O sürümün oyun verisi kuruluysa `loot` alanını da döndürür: bir blok için kazma aracının seviyesi ve ne düşürdüğü (ipeksi dokunuş ve servet ile); bir mob için ne düşürdüğü (yağma ile, oyuncu öldürdüğünde); bir eşya için onu üreten ganimet tabloları ve etiketleri. Oyun verisi yoksa `loot` kullanılamadığını söyler ve `mcmate knowledge update` komutunu verir. Bot henüz bir sunucuya girmemişse plan boş bir envanterle yapılır ve bu söylenir.

## Çevrim dışı

Aramalar internet olmadan da kütüphanede ne varsa onunla çalışır. Bir wiki sayfası çekilemediğinde sonuç bunu `notes` içinde söyler (örneğin: minecraft.wiki'ye ulaşılamıyor, yalnız yerel kütüphaneden cevaplandı). MCP sunucusunun ortamında `MCMATE_KNOWLEDGE_OFFLINE=1` varken `minecraft_lookup` wiki'ye hiç bağlanmaz ve notları çevrim içi çekmenin kapalı olduğunu söyler. Bu anahtar senin başlattığın `mcmate knowledge update` komutuna ve `minecraft_library_add`'e verilen bir minecraft.wiki adresine uygulanmaz.

## Obsidian'da aç

Kütüphane klasörü Obsidian uyumlu bir kasadır (vault): `data/knowledge/` klasörünü **Open folder as vault** ile aç. Her sayfa YAML ön bilgisi (front matter) olan bir Markdown dosyasıdır; sayfalar arası bağlantılar `[[wikilinks]]` biçimindedir, böylece bağlantılar ve geri bağlantılar çalışır. Ön bilgi anahtarları şunlardır: `title`, `kind` (`wiki` ya da `web-note`), `source`, `revision`, `fetched`, `license`, `license_url`, `minecraft_version` ve `aliases` (sayfanın başka adları, örneğin bir yönlendirmenin başlığı). Boş anahtarlar yazılmaz. Örnek (değerler uydurmadır):

```yaml
---
title: "Example page"
kind: "wiki"
source: "https://minecraft.wiki/w/Example_page"
revision: 1234567
fetched: "2026-12-18T12:00:00.000Z"
license: "CC BY-NC-SA 3.0"
license_url: "https://creativecommons.org/licenses/by-nc-sa/3.0/"
minecraft_version: "26.3"
---
```

Ön bilginin ve başlığın altında her wiki sayfasında kaynağını, revizyonunu ve lisansını söyleyen bir satır vardır. `notes/` ya da `wiki/` içine kendin eklediğin Markdown dosyaları da aranır; dizin onları en geç MCP sunucusu yeniden başladığında alır. Bir temel sayfa, wiki onu değiştirdiğinde üzerine yazılır; kendi notlarını ayrı dosyalarda tut.

## Google Colab

[Colab kipinde](colab.tr.md) kütüphane her anlık görüntünün parçasıdır; böylece yeni bir çalışma zamanı onu yeniden indirmez. Kurulum klasörünün dışındaki bir kütüphane (`MCMATE_KNOWLEDGE_DIR`) kaydedilmez.

## Ortam değişkenleri

| Değişken | Etkisi |
|---|---|
| `MCMATE_KNOWLEDGE_DIR` | Kütüphane klasörü (varsayılan `data/knowledge`; kurulum klasörüne göreli). |
| `MCMATE_KNOWLEDGE_OFFLINE=1` | `minecraft_lookup` minecraft.wiki'ye hiç bağlanmaz (bkz. [Çevrim dışı](#çevrim-dışı)). |
| `MCMATE_DOCTOR_KNOWLEDGE=0` | `mcmate doctor` kütüphaneyle ilgili iki satırını atlar. |
| `MCMATE_JAVA` | `--java` verilmediğinde veri üreteci için Java programı. |
| `MINECRAFT_VERSION` | MCP sunucusunun oyun sürümü (bkz. [MCP istemcileri](mcp-clients.tr.md)). Araçlar bot bir sunucuya girene kadar bu sürümün oyun verisini (verilmemişse ya da `auto` ise `26.3`), sonra sunucunun sürümünü kullanır. `mcmate knowledge update` bunu okumaz. |

## mcmate minecraft.wiki'ye nasıl davranır

minecraft.wiki'nin `robots.txt` dosyası MediaWiki API'sini (`api.php`) ve `?action=` adreslerini bütün kullanıcı ajanlarına yasaklar. Bu yüzden mcmate'in wiki istemcisi yalnız izin verileni okur: olağan sayfa görünümünü (`/w/<Title>`) ve her sayfayı son değişikliğiyle birkaç istekte listeleyen site haritasını (`/images/sitemaps/`).

- İstekler teker teker gider, asla paralel gitmez; aralarında sabit bir bekleme yoktur.
- Her istek `mcmate/<version> (+https://github.com/kaladinhonor/mcmate)` User-Agent'ını taşır ve gzip kabul eder.
- `429` ya da `5xx` (örneğin `503`) cevabı en çok 3 kez yeniden denenir; wiki `Retry-After` ile bir bekleme isterse o kadar, istemezse 2, 4 ve 8 saniye beklenir. Wiki 60 saniyeden uzun bir bekleme isterse mcmate durur.
- Bir ret (`403` ya da bir doğrulama sayfası) yeniden denenmez. Wiki reddederse, ulaşılamazsa ya da hızı sınırlamayı sürdürürse güncelleme hemen durur; denemediği sayfalar başarısız sayılır.

## Lisanslar ve gizlilik

- **Oyun verisi** senin bilgisayarında, Mojang'dan [Minecraft EULA](https://www.minecraft.net/en-us/eula) koşullarıyla indirdiğin sunucu jar'ından üretilir; misode/mcmeta aynı üretilmiş veriyi yayımlar. mcmate ikisini de yeniden dağıtmaz.
- **Wiki metni** minecraft.wiki tarafından [CC BY-NC-SA 3.0](https://creativecommons.org/licenses/by-nc-sa/3.0/) lisansıyla verilir: onu yalnız ticari olmayan amaçla kullanabilirsin, kaynağı belirtmelisin ve ondan türetilmiş bir şeyi paylaşırsan aynı lisansla paylaş. Metin yalnız senin bilgisayarında ve Colab kipinde Drive'daki anlık görüntüde saklanır. Her sayfa kaynak adresini, revizyonunu, lisansını ve alındığı zamanı korur; sonuçlar bunları gösterir.
- **Web notları** kısa bir özet ve bağlantı tutar, çünkü başka sitelerin lisansı çoğunlukla bilinmez.
- MCP paketinin bağımlılığı **minecraft-data** (MIT), `knowledge_obtain`'in üretim planlarını yine sağlar.

Bkz. [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), J bölümü. `data/` klasörü `.gitignore` içindedir.

Kütüphane yalnız oyun bilgisi tutar. mcmate oraya sohbet, hafıza, ayar ya da seninle ilgili başka bir veri yazmaz; botun hafızası ve notları başka yerdedir. `minecraft_library_add`'in açıklaması modele yalnız okuduğu bir kaynaktan oyun bilgisi saklamasını, asla sohbet, oyuncu adı, koordinat ya da insanlarla ilgili bir şey saklamamasını söyler; araç, metninde oyuncu adı ya da koordinat geçen bir notu kendisi reddeder ve kaynak bağlantısında sorgu ya da parça tutulmaz. Aracın denetimleri desendir, mutlak bir engel değildir. İstekler yalnız Mojang'a, GitHub'a (misode/mcmeta) ve minecraft.wiki'ye gider ve her web isteğinin taşıdığından fazla bir bilgini taşımaz.

## Sorun giderme

Bir oyun verisi dizini bozulursa aramalar onu yerel JSON dosyalarından yeniden kurar ve bunu `notes` içinde söyler; o zamana kadar cevaplar wiki'den gelir. `mcmate knowledge status` bozuk sürümü adlandırır, `mcmate knowledge update` onu indirmeden yeniden kurar. `status` dizinin derinindeki bozulmayı da bulur (SQLite hızlı denetimi); `--force` yalnız veriyi baştan üretmek için gerekir.

Yarıda kesilen bir güncelleme önceki oyun verisini `game/<version>.old-<sayı>` içinde bırakır; bir sonraki bilgi komutu onu yerine koyar. Bir saatten eski böyle bir klasör, o numarayla bir süreç çalışsa bile kurtarılır.

Wiki dizini başka bir program tarafından açık tutuluyorsa silinmez; arama `KNOWLEDGE_INDEX_BUSY` hatası verir. Diğer mcmate işlemini kapatıp yeniden dene.

## Silme

mcmate'i durdur ve kütüphane klasörünü sil (`data/knowledge/` ya da `MCMATE_KNOWLEDGE_DIR`'in verdiği klasör). Başka hiçbir şey ona bağlı değildir: aramalar o zaman oyun verisinin kurulu olmadığını bildirir (wiki sayfaları ihtiyaç anında yeniden çekilir) ve `mcmate knowledge update` onu yeniden indirir. Tek bir sayfayı atmak için dosyasını sil; dizin dosyaları izler.
