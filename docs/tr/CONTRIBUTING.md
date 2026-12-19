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

Node.js 24 veya üstü gerekir. Windows, Linux ve macOS desteklenir; CI üçünde de çalışır (Node 24 ve 26).

```sh
npm run lint            # ESLint, yalnız JavaScript (.js .mjs .cjs); TypeScript'i derleyici denetler
npm run test:coverage   # npm test ile aynı testler, bir kez, kapsama tablosu (Node 26) ve .cache/coverage/lcov.info ile
```

CI lint adımını ve kapsama raporunu yalnız Linux + Node 26 işinde çalıştırır; kapsama bir rapordur, eşik değildir.

## Pull request'ler

- Her PR küçük ve tek konulu olsun. Her davranış değişikliği için test ekle veya güncelle.
- `npm test`, `npm run lint`, `node tools/leak-gate.mjs`, `node tools/docs-i18n-check.mjs`, `node tools/ref-gate.mjs` ve `node tools/hygiene-gate.mjs` geçmeli. Hijyen kapısı kaynaklarda (testler ve vendor yamaları hariç) `@ts-ignore` benzeri yönergeleri, TODO/FIXME/HACK/XXX işaretlerini, `eval(`, `new Function(` ve `innerHTML` benzeri alıcıları reddeder; gerekçeli istisna `.leak-gate/hygiene-allow.txt` dosyasına yazılır. Başvuru kapısı her içe aktarmanın, betiğin, iş akışı adımının ve belge bağlantısının var olan bir dosyayı gösterdiğini denetler; gerekçeli istisna `.leak-gate/ref-gate-allow.json` dosyasına yazılır.
- Temiz klonda `npm test` öncesinde `npm run build` çalıştır. `MCMATE_TEST_REQUIRE_BUILD=1` (CI bunu verir) iken eksik derleme testleri atlamak yerine hata verir.
- `CHANGELOG.md` içinde `Unreleased` altına bir satır ekle.
- Her commit'i imzala (Developer Certificate of Origin): `git commit -s`. İmzalayarak değişikliği senin yazdığını ya da proje lisansıyla gönderme hakkın olduğunu beyan edersin (bkz. https://developercertificate.org/).
- `vendor-patches/` değiştiren PR'lar `needs-lab-run` etiketi alır: birleştirmeden önce bir bakımcı test sunucusunda dener.

## Atlanan testler

`npm test` birkaç atlanan test yazdırır. Her birinin nedeni testin içindedir; hiçbiri bir hatayı saklamaz.

| Testler | Ne zaman atlanır | Neden |
|---|---|---|
| Üretilmiş becerilerin sandbox entegrasyonu (`core-learning-memory.test.ts`, `g31-sandbox-linux.test.ts`) | Ayrıcalıksız kullanıcı ad alanı olmayan Linux (Ubuntu 24.04 bunları AppArmor ile kısıtlar); Windows ve macOS'ta her zaman | Sandbox ayrıcalıksız kullanıcı ad alanı (`unshare`) ister. CI Ubuntu'da kısıtı kaldırır (`sysctl kernel.apparmor_restrict_unprivileged_userns=0`), testler orada koşar; CI Linux'ta `MCMATE_TEST_REQUIRE_SANDBOX=1` koyar: orada çalışmayan sandbox testleri atlamaz, düşer. |
| Yalnız Windows testleri (ACL, `.cmd` sarmalayıcılar, `cmd.exe` ve `icacls` süreç testleri) | Linux ve macOS | Windows davranışını denetlerler. |
| `g26-identity-sdk.test.ts` profil girişi testleri | macOS | Sahte giriş macOS Keychain'i kullanamaz. |
| `g27-sighup.test.ts` | Windows | Windows SIGHUP iletemez. |
| `physics-golden.test.ts` içindeki özgün üst kaynak dosyasıyla karşılaştırma | her yerde | Özgün dosya açık kaynak düzeninde yayımlanmaz. |
| Özel geliştirme ağacındaki dosyaları okuyan testler (özel ayarlar, başlatıcılar, özel köprü) | her yerde | Bu dosyalar yalnız özel ağaçta bulunur. |
| `stt-hints.test.mjs` | her yerde | Depoda olmayan bir konuşma modeli dosyası ister. |
| Derlenmiş çıktı isteyen testler | CI'da asla | `MCMATE_TEST_REQUIRE_BUILD=1` iken eksik derleme atlama değil hatadır. |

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
