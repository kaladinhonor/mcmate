[English](measurements.md) | **Türkçe**

# Ölçümler

Bu sayfa mcmate geliştirilirken yapılan ölçümleri toplar: görev süresi, token kullanımı ve maliyet, bellek, ses gecikmesi ve hile koruması işaretleri. **Bir kıyas (benchmark) değildir ve yeni bir ölçüm değildir.** Her sayı tek bir geliştirme koşusundan gelir; sayfa onun nerede alındığını ve neyi gösteremediğini söyler. Ölçmediğimiz şeylerin listesi sonda.

## Bu sayıları nasıl okumalı

- **Her biri tek koşu.** Çoğu koşu bir kez yapıldı. Tekrar ve güven aralığı yok. Aynı model çifti bir koşuda bir hedefi 26,8 dakikada bitirdi, başka bir koşuda bitiremedi; yani iki koşu arasındaki birkaç dakikalık fark pek bir şey söylemez.
- **Aynı dünya, farklı şans.** Koşularda aynı dünya ve takvim kullanıldı, ama hayvan ve doğuş şansı koşudan koşuya değişir.
- **Maliyet, API eşdeğeri dolardır.** Abonelikte aynı kullanım bunun yerine kotandan düşer.
- **Ölçekleme tahmindir.** Saat başı sayılar 12 ila 31 dakikalık koşuların çarpılmasıyla bulundu. İstem önbelleği yaklaşık 5 dakika sessizlikten sonra soğur; gerçek bir saat daha fazlaya ya da daha azına mal olabilir.
- **Ses sayıları sentetik konuşmayla alındı**, insan sesiyle değil. Hepsi Türkçe yerel modeller içindir.
- **Bu depodan yeniden üretemezsin.** Ölçüm betikleri ve ham veri, açık depoda bulunmayan geliştirme araçlarıdır.
- **Model adları** kayıtlarımızdaki adlardır ("Haiku 5.5", "Sonnet 5.5", "DeepSeek v4.1 flash").

## Nerede ölçtük

| Seri | Tarih (2026) | Nerede | Ne |
|---|---|---|---|
| A | 16-17 Aralık | Yerel | Üç model düzeniyle görev koşuları, her biri 30 dakika |
| B | 17-18 Aralık | Yerel | Haiku ve Sonnet ile görev koşuları; ses gecikmesi ve doğruluğu |
| C | 18 Aralık | Yerel | Harness eklentileri (Command Code, DeepSeek Harness), her biri 12 dakika |
| D | 18 Aralık | Google Colab ve aynı koşunun yerelde tekrarı | Linux'ta 31 dakikalık oyun, bellek, ses yükleme |

- **Yerel**: tek bir Windows bilgisayar (8 GB RAM, 12 mantıksal çekirdek, GPU yok); yerel bir Paper 26.3 test sunucusu, GrimAC 2.3.74 ve AuthMe, sıkı yerel profil ve oyunda bir arkadaşın botu.
- **Google Colab**: High-RAM çalışma zamanı (8 çekirdek, yaklaşık 50 GB, Ubuntu 24.04, Temurin 25); Paper 26.3 ve GrimAC.

## Görev başarısı ve süre

Senaryo S1: 30 dakika içinde taş alet yap, fırın kur ve 5 yemek pişir; arkadaşlardan 4 istek gelir. Süreler başlangıçtan itibaren dakikadır.

| Koşu | Düzen | Taş alet / fırın / 5 pişmiş | Araç çağrısı (saatte) | Araç hata oranı | Beceri başarısı |
|---|---|---|---|---|---|
| A1 | Haiku 5.5 oyuncu, Sonnet 5.5 danışman; süpervizör | 5,5 / 16,5 / bitmedi (3 pişmiş), 31 dk | 148 (289) | %12,6 | %69 (54'te 37) |
| A2 | DeepSeek v4.1 flash (ücretsiz); OpenCode eklentisi, danışman yok | 2,3 / 4,0 / 6,5, 30 dk | 129 (256) | %14 | %67 (55'te 37) |
| A3 | DeepSeek oyuncu ve danışman; süpervizör, danışman hatalıydı | 3,8 / 5,1 / 8,8 | 173 (338) | %16,1 | %71 (108'de 77) |
| A4 | Aynı, danışman düzeltilmiş | 6,5 / 7,6 / 22,3 | 153 (296) | %18,8 | %67 (92'de 62) |
| A5 | Aynı, ayrıca tempo ayarları (acil kesme, tur sınırı, danışman 90 sn) | 4,1 / 4,3 / 8,3 | 117 (225) | %10,7 | kaydedilmedi |
| B1 | Haiku oyuncu, Sonnet danışman; başka yük yok | 7,3 / 7,3 / 26,8, hedef tamam | kaydedilmedi | kaydedilmedi | kaydedilmedi |
| B2 | Haiku oyuncu, Haiku danışman | 5,8 / 6,1 / bitmedi, hedef tamam değil | kaydedilmedi | kaydedilmedi | kaydedilmedi |
| D1 | Colab (Linux), Haiku ve Sonnet | taş alet 17,5, fırın 19,5, 1 pişmiş; hedef bitmedi (bot göle düştü) | 142 | %10 | iş başarısı 36'da 15 |
| D2 | Yerel (Windows), B1 ile aynı | 7,3 / 7,3 / 26,8 | 135 | %10,2 | iş başarısı 36'da 16 |

Sınırlar:

- A1 ve B1 aynı model çiftidir. A1 hedefi bitirmedi (fırına 16,5 dakika, 3 yemek); B1 bitirdi (26,8 dakika). Bu fark, tek bir koşunun ne kadar değişebileceğini gösterir.
- Ücretsiz DeepSeek modeli yaklaşık 16 dakika sonra kullanım sınırına takıldı (A2 koşusu).
- Çok koşulu ya da çok modelli bir başarı oranı **yok**.

## Token ve maliyet

| Ölçüm | Sayı | Koşu | Nerede |
|---|---|---|---|
| Saatlik maliyet, A1 (oyuncu 0,116 $ + danışman 0,138 $ = 30 dakikada 0,254 $) | saatte yaklaşık 0,50 $; abonelikte 5 saatlik kotada yaklaşık +2,9 puan | Haiku 5.5 + Sonnet 5.5 | Yerel |
| Saatlik maliyet, B1 ve B2 | saatte 0,475 $ ve saatte 0,337 $ (danışman saatte 0,153 $ karşısında saatte 0,014 $) | Haiku + Sonnet, Haiku + Haiku | Yerel |
| Saatlik maliyet, D1 | saatte 0,388 $ (31 dakikada 0,198 $) | Haiku + Sonnet | Colab |
| Kişisel anahtarla yapılan Colab denemelerinin kayıtlı toplamı | 0,267 $ (sınır 5 $) | tüm Colab denemeleri | Colab |
| Token, A1 (girdi / çıktı / önbellek okuma / önbellek yazma) | 438 / 34.660 / 7,57 M / 146 k | 31 dakika | Yerel |
| Token, A2 | 132.516 / 26.255 / 6,51 M / 0 | 30 dakika | Yerel |
| Token, A3 ve A4 (girdi / çıktı / önbellek okuma) | 144.548 / 47.905 / 7,29 M ve 74.276 / 25.865 / 3,96 M | her biri 30 dakika | Yerel |
| Token, Command Code eklentisi | 84 çağrı, 4,66 M girdi / 20,9 k çıktı; `wait_for_events` döngüsü her turda bağlamı yeniden gönderir | 12 dakika, DeepSeek v4.1 flash | Yerel |
| Token, DeepSeek Harness eklentisi | 74,6 k girdi + 1,99 M önbellek okuma / 14,8 k çıktı | 12 dakika, aynı model | Yerel |
| Bir danışman çağrısının maliyeti | yaklaşık 0,013 $ ila 0,014 $; sıcak önbellek 1644 token (önceki bir koşuda 0 ya da 853) | Sonnet 5.5 | Yerel |
| DeepSeek maliyeti (Command Code ve geçit) | ölçülmedi: fiyat dönmüyor, maliyet bilinmiyor sayılır | DeepSeek v4.1 flash | Yerel |

Sınırlar: saatlik değerler 30 dakikalık ya da 12 dakikalık koşuların büyütülmüş hâlidir. 24 saatlik ya da 72 saatlik harcama ölçülmedi.

## Bellek ve CPU

| Ölçüm | Sayı | Nerede |
|---|---|---|
| Ses köprüsü boşta, eski (konuşma modelleri açılışta yüklü) | 520 MB çalışma kümesi, 563 MB özel bellek | Yerel (Windows) |
| Ses köprüsü boşta, tembel yükleme | 59 ila 60 MB çalışma kümesi, 30 MB özel bellek | Yerel (Windows) |
| Uyandırma sözcüğü modeli açıkken ek bellek | +139 MB RSS | Yerel |
| Uyandırma sözcüğü CPU | %7,2 (metin yolu %11,2) | Yerel |
| Linux'ta ses RSS | 87 -> 229 -> 348 MB, tepe 370 MB, boşaltınca 321 MB (Windows: 56 -> 228 / 387, boşaltınca 78 MB); köprü yaklaşık 116 MB | Colab |
| Sunucu bellek tepesi ve yük ortalaması tepesi | 4,2 GB ve 2,22; TPS 20,0; MSPT 3,8 ila 6,2 ms, 31 dakika boyunca | Colab |

Sınırlar: boşaltmadan sonra Linux 321 MB, Windows 78 MB tutuyor; farkı açıklayamadık. 24 saatlik bellek ya da CPU eğrisi **yok**.

## Ses gecikmesi ve doğruluğu

| Ölçüm | Sayı | Nerede |
|---|---|---|
| Konuşmadan yazıya, soğuk / ısınmış | 2659 ms / 194 ms | Yerel, CPU, `seda-v0.2` (Türkçe) |
| Yazıdan konuşmaya ilk ses, soğuk / ısınmış | 5543 ms / 523 ms | Yerel, EMA Lightning (Türkçe) |
| Konuşmadan yazıya + yazıdan konuşmaya, ön ısıtmasız / sesle ön ısıtmalı / ısınmış | 8202 ms / 3594 ms / 717 ms; soğuktan ilk cevap 3,6 ila 8 sn sürer | Yerel |
| Konuşmadan yazıya hata oranı (20 cümle, sentetik) | WER %5,9, CER %1,5; gecikme p50 198 ms, p95 295 ms | Yerel |
| Yazıdan konuşmaya gecikmesi | EMA p50 509 ms; çevrim içi ses (edge) yaklaşık 2,08 sn | Yerel |
| Konuşmadan yazıya ve uyandırma sözcüğü yükleme süresi | 2873 ms ve 3000 ms (Windows 4,7 ila 4,8 sn) | Colab |
| Discord girişi / ses kanalına giriş | 1,4 ila 1,6 sn / yaklaşık 1 sn | Colab |
| Uyandırma sözcüğü: kaçırılan / yanlış tetik (678 olumsuz kayıt) / 10 dakikalık akışta tetik | %8,3 / 0 / 0 (metin yolu: %13,3 / 12 / 4); tetik gecikmesi medyan 0,84 sn, p90 1,62 sn | Yerel, sentetik küme (300 olumlu, 678 olumsuz kayıt, 3 seslendirme sesi) |
| "Bot dur" uyandırma sözcüğü kaçırma | 48'de 16 (metin yolu 48'de 40) | Yerel, sentetik |
| Modelsiz "dur" iptali | 4 ms (A1), 7 ms (Linux ve Windows), 8 ila 31 ms (DeepSeek koşuları), 9 ila 14 ms (Command Code, MCP), 11 ila 56 ms (DeepSeek Harness) | Yerel ve Colab |
| Olaydan ilk eyleme, p50 / p95 | 1,3 / 4,1 sn (A1); 3,4 / 4,4 sn (A2); 3,6 / 40 sn (A5) | Yerel |
| Olaydan köprüdeki cevaba, p50 / p95 | Command Code 7,9 / 65,4 sn; DeepSeek Harness 17,7 / 87,3 sn | Yerel, 12 dakika |
| İlk konuşma, p50 | 91,4 sn (Linux) / 91,6 sn (Windows) | Colab / Yerel |

Sınırlar: bütün uyandırma sözcüğü ve hata oranı sayıları **sentetik konuşmayla** alındı; hiçbiri insan sesiyle doğrulanmadı. Bulut sesi (Gemini, Chirp, ElevenLabs) anahtar olmadığı için atlandı. Yazıdan konuşmaya Colab'da kurulmadı.

## Güvenilirlik ve hile koruması

| Ölçüm | Sayı | Nerede |
|---|---|---|
| GrimAC işareti / atılma / ölüm, Linux'ta 31 dakika | 0 / 0 / 0 | Colab, Haiku + Sonnet |
| Aynısı, B1 | 0 / 0 / 0 | Yerel |
| A1 | TimerLimit x11, atılma yok; bir kısmı tüm test paketinin aynı anda koşmasından olabilir | Yerel |
| DeepSeek koşuları | A3 GroundSpoof x2, Simulation x2; A4 FastBreak x1; A5 PositionBreakA x1, Simulation x2; atılma ve ölüm 0 | Yerel |
| Tam Grim test paketi | 51'in 51'i geçti | Yerel |
| Command Code / DeepSeek Harness, 12 dakika | Grim 1 (PositionPlace) / 0; atılma 0; ölüm 0 | Yerel |

Sınırlar: Grim yalnız yerel bir Paper sunucusunda ve Colab'da ölçüldü; gerçek, kalabalık bir sunucuda hiç ölçülmedi. En uzun koşu yaklaşık 31 dakikaydı.

## Testler

Colab'da temiz bir klonda (Node 24.24.0, root): `vendor:stack` 34 sn, `npm ci --include=dev` 13 sn, derleme 3 sn, `npm test` 70 sn. Sonuçlar (geçen / kalan / atlanan): MCP 556 / 0 / 3, süpervizör 835 / 0 / 11, ses 240 / 0 / 1, araçlar 535 / 0 / 3. Node 26.15.1 ile root olmayan bir kullanıcıda aynı sayılar çıktı. CI, birim ve sözleşme testlerini sahte bileşenlere karşı koşar; canlı bir Minecraft sunucusuna karşı değil.

## Ölçülmeyenler

- 24 saatlik bellek ve CPU eğrisi.
- 72 saat kesintisiz oyun. En uzun koşu yaklaşık 31 dakikaydı.
- Birkaç model ve çok sayıda tekrarla görev başarı oranı.
- Diğer projelerle, örneğin Mindcraft ile, bir karşılaştırma.
- Gerçek, kalabalık bir sunucuda ve GrimAC dışındaki hile koruma eklentilerinde davranış.
- İnsan sesiyle uyandırma sözcüğü ve konuşma tanıma; bulut sesi; Colab'da yazıdan konuşmaya.
- 24 ya da 72 saatlik toplam harcama.
- Fiyat döndürmeyen modellerin maliyeti (örneğin Command Code ya da geçit üzerinden DeepSeek).
- macOS'ta canlı oyun.
