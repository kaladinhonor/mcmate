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
- Sağlayıcı anahtarlarının ve token'ların saklanması (yalnız yerel yapılandırmada kalmalı, loglarda hiç görünmemeli).

## Kapsam dışında

- Üçüncü taraf Minecraft sunucularının, anticheat eklentilerinin veya model sağlayıcılarının davranışı.
- Saldırganın makineni veya yapılandırma dosyalarını zaten ele geçirmiş olmasını gerektiren durumlar.
