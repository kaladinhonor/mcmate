[English](plugins.md) | **Türkçe**

# Eklentiler

Sağlayıcılar, sohbet kanalları, ses motorları ve beceri paketleri birer eklentidir. Çoğu ekleme hiç kod gerektirmez: OpenAI uyumlu bir sağlayıcı, bir sunucu profili ya da yeni bir dil yalnızca veridir.

## Eklenti nedir

Eklenti, bir **manifest** ve bir **üretici** (`create(config)`) dışa aktaran bir ES modülüdür. Çekirdek onu türünün kayıt defterine ekler ve ayarlarından örnekler üretir.

| Tür | Ekler | Üretici döndürür |
|---|---|---|
| `provider` | Yeni protokollü bir model sağlayıcısı | `listModels()` ve `complete()` (sağlayıcılar yalnız `complete()` sunar; oyuncu döngüsü Claude Agent SDK'dır, bu yüzden manifestler `startAgent: false` bildirir) |
| `channel` | Bir sohbet kanalı (Discord, Telegram, web paneli, ...) | `capabilities`, `start(ctx)`, `stop()`, `send(target, { text })`, olaylar `ctx.emit(olay)` ile ([kanallar](channels.tr.md)) |
| `stt` | Konuşmadan yazıya motoru | `transcribe({ samples, sampleRate, language })` |
| `tts` | Yazıdan konuşmaya motoru | `synthesize({ text, language })` |
| `skills` | Oyun içi beceri paketi | `skills: [{ name, description, inputSchema, run }]` |

Eklentiler senin yetkilerinle yerel kod çalıştırır; yalnız güvendiğin eklentileri kur. Oyun içi sınırları (izinler, güvenli bölgeler, bütçeler, "dur") beceri kodunun dışında, çekirdek uygular; 0.1.0 dış beceri paketi yüklemediği için bu yalnız yerleşik becerilerle sınandı. Harness eklenti modunda güvenli bölgeleri, oyun saatlerini ve araç çağrısı sınırını MCP sunucusu uygular; günlük ve aylık para bütçeleri orada yalnız danışmanı sınırlar, Discord koordinat maskesi (`privacy.coordinates.discord`) ise iki modda da ses köprüsünde uygulanır (bkz. [kurulum](setup.tr.md#ortam-değişkenleri-ve-eklenti-modu-sınırları)). <!-- claim: setting=privacy.coordinates.discord standalone=applied plugin=applied -->

## Manifest

```js
export const manifest = {
  id: 'my-channel',          // kendi türü içinde benzersiz
  kind: 'channel',           // provider | channel | stt | tts | skills
  apiVersion: 1,             // eklentinin hedeflediği eklenti API sürümü
  stability: 'experimental', // stable | experimental | deprecated
  capabilities: { text: true, voice: false },
  setup: [],                 // `mcmate setup`'ın bu eklenti için soracağı sorular
  secrets: ['MY_CHANNEL_TOKEN'], // ortam değişkeni ADLARI, asla değerler
  permissions: [],
}
```

## API sürümü

`apiVersion` bir tam sayıdır. Çekirdek kendi sürümü ve bir önceki sürüm için yazılmış eklentileri kabul eder; diğerleri kayıt sırasında açık bir mesajla reddedilir. Kullanımdan kalkan parçalar bir minor sürüm boyunca uyarıyla çalışır, sonraki major sürümde kaldırılır. Değişiklik günlüğünde ayrı bir "Plugin API" bölümü vardır.

## Kayıt defteri ve yükleme

- Her türün tek bir kayıt defteri vardır. Kayıt; manifest `id`'sini, `kind`'ın kayıt defteriyle eşleştiğini, `apiVersion`'ı ve kimliğin boş olduğunu denetler.
- **0.1.0 harici eklenti yüklemez.** Yerleşik sağlayıcıları, kanalları ve ses motorlarını çekirdek kaydeder; çalışma anında bir paket ya da klasör yükleyen ayar yoktur (`config.json` içindeki `plugins` listesi yok sayılır, `mcmate doctor` bunun için uyarır). Ayarlardan üçüncü taraf kod yüklemek önce gözden geçirilmiş bir izin modeli ister; bu yüzden 0.1.0'a alınmadı.
- Bugün eklenti eklemek için onu bu depoya katkı olarak gönder: aşağıdaki üreteç modül biçimini ve bir sözleşme testini verir, çekme isteği onu yerleşik olanların yanına kaydeder.

## Eklenti oluştur

```sh
npx mcmate create plugin --kind channel --name my-channel
npx mcmate create plugin --kind provider --name my-provider --dir ../mcmate-plugin-my-provider
npx mcmate create plugin --kind tts --name my-voice --dry-run   # yalnız dosyaları yazdır
```

Üreteç bağımlılıksız bir paket yazar:

| Dosya | İçerik |
|---|---|
| `package.json` | `mcmate-plugin-<ad>`, ES modülü; `npm test` sözleşme testini çalıştırır |
| `index.mjs` | manifest + türünün gerektirdiği üyelerle `create()` |
| `test/contract.test.mjs` | sözleşme testi taslağı (`node:test`, ağ yok) |
| `README.md` | sonraki adımlar (0.1.0 harici eklenti yüklemez: çekme isteğiyle katkı olarak gönder) |

## Sözleşme testleri

Sözleşme testi çekirdeğin denetlediklerini denetler: manifest `id`, `kind` ve `apiVersion`; `create()`'in türünün gerektirdiği üyeleri döndürmesi; `secrets`'ın değer değil değişken adı olması. Eklenti klasöründe `npm test` (ya da `node --test test/`) ile çalıştır.

Davranış ekledikçe taslağa aynı biçimde test ekle: yalnız sahte sunucular, asla ağ yok.

## Kodsuz sağlayıcı ekleme

OpenAI uyumlu bir sağlayıcı eklenti gerektirmez. Onu taban URL'si ve anahtarı tutan değişkenin adıyla ayarlara ekle:

```sh
npx mcmate config set providers.my-endpoint '{"kind":"custom","adapter":"openai-compatible","baseUrl":"https://llm.example.com/v1","apiKeyEnv":"MY_ENDPOINT_KEY"}'
npx mcmate models refresh --provider my-endpoint
```

Herkesle paylaşmak için bir sağlayıcı ön ayarı olarak katkıda bulun; bkz. [Sağlayıcılar ve modeller](providers.tr.md).
