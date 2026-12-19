[English](../../.github/SECURITY.md) | **Türkçe**

# Güvenlik politikası

## Açık bildirme

Güvenlik açıklarını GitHub üzerinden gizli olarak bildir: **Security → Report a vulnerability** (özel açık bildirimi). Herkese açık issue açma.

Bildirime 7 gün içinde dönmeyi, doğrulanan açıklar için 30 gün içinde düzeltme veya önlem yayımlamayı hedefliyoruz.

## Desteklenen sürümler

| Sürüm | Destek |
|---|---|
| en son `0.x` sürümü | evet |
| eski sürümler | hayır |

## Kapsamda

- Oyun içi sohbetten, sesten veya kanal mesajlarından gelen ve botun çalıştırmaması gereken araçları çalıştırmasına yol açan istem enjeksiyonu (ör. alan sınırlarını, izinleri veya bütçeleri aşmak).
- İndirme ve dosya okuma araçları (yol aşımı, güvensiz dosya türleri, indirilen içeriğin çalıştırılması).
- Yerel HTTP API'si (yalnız loopback adresini dinlemeli ve anahtar istemeli).
- Sağlayıcı anahtarlarının ve token'ların saklanması (yalnız yerel yapılandırmada kalmalı, loglarda görünmemeli).
- Gizlilik filtrelerini atlatma yolları (koordinat, oyuncu adı, anahtar, token). Filtreler desen tabanlıdır ve mutlak bir engel değildir; bu yüzden atlatma bildirimleri kabul edilir. Bkz. [Korumaların sınırları](../setup.tr.md#korumaların-sınırları).
- Linux'ta üretilmiş beceri sandbox'ından kaçış: üretilmiş kodun dosya okuması, ağa ulaşması ya da başka süreçlere sinyal göndermesi. Bkz. [Üretilmiş beceriler için sandbox](../setup.tr.md#üretilmiş-beceriler-için-sandbox).

## Kapsam dışında

- Üçüncü taraf Minecraft sunucularının, anticheat eklentilerinin veya model sağlayıcılarının davranışı.
- Saldırganın makineni veya yapılandırma dosyalarını zaten ele geçirmiş olmasını gerektiren durumlar.

## Bilinen sınırlar

Bunlar belgelenmiş davranıştır, gizli kusur değildir. Sertleştirme fikirleri memnuniyetle karşılanır.

- Gizlilik filtreleri desenlerle eşleşir ve yalnız bilinen biçimleri yakalar.
- Node izin modeli, kötü niyetli koda karşı bir güvenlik sınırı değildir (Node'un kendi belgesi de böyle söyler). Üretilmiş beceri sandbox'ında dosya yalıtımı yalnız ona dayanır; seccomp filtresi yoktur.
- Offline-mode bir Minecraft sunucusunda oyun içi kimlik yalnız bir addır ve taklit edilebilir. İzin, eşya ve komut için Discord ya da sohbet kimliğini kullan.
- Yerel profilde, `PROTECTION=1` verilmezse yapı ve kap koruması kapalıdır.
- Google Drive'daki Colab anlık görüntüleri şifresizdir ve giriş token'ları içerir (bkz. [Google Colab](../colab.tr.md)).
