[English](../../.github/CONTRIBUTING.md) | **Türkçe**

# Katkıda bulunma

Yardımın için teşekkürler. Bu proje, seninle birlikte Minecraft: Java Edition oynayan bir yapay zekâ arkadaşıdır. Resmî bir Minecraft ürünü değildir; Mojang veya Microsoft tarafından onaylanmamıştır ve onlarla ilişkili değildir.

## Başlamadan önce

- Büyük değişiklikler için önce bir issue aç; yaklaşım üzerinde anlaşalım.
- Katkı için Minecraft sunucusu, Minecraft hesabı veya model API anahtarı **gerekmez**. Bütün testler sahte sağlayıcılarla çevrimdışı çalışır.
- Botu yalnız izin aldığın sunucularda çalıştır. Anticheat atlatma, yağma (griefing) veya hesap paylaşımı özelliği ekleyen PR'lar kabul edilmez.

## Geliştirme ortamı

```sh
npm run bootstrap      # vendor:stack (sabitlenmiş protokol yığını kaynaktan), sonra npm ci --include=dev ve npm run build
npm test
```

Node.js 24 veya üstü gerekir. Windows, Linux ve macOS desteklenir; CI Windows ve Linux'ta çalışır.

## Pull request'ler

- Her PR küçük ve tek konulu olsun. Her davranış değişikliği için test ekle veya güncelle.
- `npm test`, `node tools/leak-gate.mjs`, `node tools/docs-i18n-check.mjs` ve `node tools/ref-gate.mjs` geçmeli. Başvuru kapısı her içe aktarmanın, betiğin, iş akışı adımının ve belge bağlantısının var olan bir dosyayı gösterdiğini denetler; gerekçeli istisna `.leak-gate/ref-gate-allow.json` dosyasına yazılır.
- Temiz klonda `npm test` öncesinde `npm run build` çalıştır. `MCMATE_TEST_REQUIRE_BUILD=1` (CI bunu verir) iken eksik derleme testleri atlamak yerine hata verir.
- `CHANGELOG.md` içinde `Unreleased` altına bir satır ekle.
- Her commit'i imzala (Developer Certificate of Origin): `git commit -s`. İmzalayarak değişikliği senin yazdığını ya da proje lisansıyla gönderme hakkın olduğunu beyan edersin (bkz. https://developercertificate.org/).
- `vendor-patches/` değiştiren PR'lar `needs-lab-run` etiketi alır: birleştirmeden önce bir bakımcı test sunucusunda dener.

## Adlandırma ve dil

- Komutlar, alt komutlar, bayraklar, araç adları, yapılandırma anahtarları ve ortam değişkenleri yalnız İngilizcedir. Çevrilmiş takma ad yoktur.
- Kod, tanımlayıcılar ve yorumlar İngilizcedir.
- Kullanıcıya görünen metin (yardım, mesajlar, kurulum soruları, araç açıklamaları) `locales/<dil>.json` üzerinden gelir; koda gömülmez.

## Belge çevirileri

- Her belge İngilizce (`X.md`) ve Türkçe (`X.tr.md`) olarak yan yana durur. İlk satır dil seçicidir. İstisna: `.github/` içindeki topluluk dosyaları (`CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`); Türkçeleri `docs/tr/` altındadır.
- Bir dili değiştirirsen öbürünü aynı PR'da güncelle.
- Çeviremiyorsan öbür dosyanın en üstüne `<!-- i18n: outdated -->` ekle ve `needs-translation` etiketi iste; bakımcı çeviriyi bir sonraki sürümden önce tamamlar.
- Çeviri gerekmeyenler: lisans dosyaları, `CHANGELOG.md`, `docs/adr/`, `.github/` şablonları, `plugin/skills/` içindeki beceri dosyaları (varsayılanlar `tools/docs-i18n-check.mjs` içinde, ek girdiler `docs/i18n.json` içinde).

## Gizlilik

Token, anahtar, sunucu adresi, oyuncu adı, Discord kimliği, yerel yol veya log commit'leme. `tools/leak-gate.mjs` çoğunu engeller; issue'ya eklediğin loglardan da bu verileri çıkar.

## Yapay zekâ yardımıyla yazılmış katkılar

Yapay zekâ yardımıyla yazılmış kod kabul edilir. Sorumluluğu sende: oku, test et ve açıklayabilecek durumda ol.

## Eklentiler

Sağlayıcılar, kanallar, ses motorları ve beceriler birer eklentidir. Manifest, sözleşme testleri ve `mcmate create plugin` için [docs/plugins.tr.md](../plugins.tr.md) belgesine bak.
