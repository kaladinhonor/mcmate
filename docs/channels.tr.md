[English](channels.md) | **Türkçe**

# Sohbet kanalları

Bot insanlarla **kanallar** üzerinden konuşur. Discord varsayılan kanaldır ve canlı sesi olan tek kanaldır. İki kanal daha hazır gelir ve **varsayılan olarak kapalıdır**:

| Kanal | Yazı | Ses notu | Canlı ses | Özel mesaj | Grup | Gerekenler |
|---|---|---|---|---|---|---|
| Discord (varsayılan) | var | yok | var | yok | var | bot token'ı, sunucu ve kanal kimlikleri |
| Telegram | var | gelen (deneysel) | yok | var | var (isteğe bağlı) | BotFather'dan bot token'ı |
| Yerel web paneli | var | yok | yok | var | yok | hiçbir şey (her açılışta yerel anahtar) |

Bütün kanallar ses köprüsü sürecinde (`packages/voice`) çalışır ve onun ses motorlarını paylaşır. Süpervizör kanalları bilmez: olayları `POST /event` ile alır, cevabı `POST /say` ile gönderir. Hiçbir kanal public URL istemez ve hiçbiri yeni bağımlılık eklemez.

## Yapılandırma

İstediğiniz kanalları `config.json` içinde `channels` altına ekleyin. Gizli değerler bu dosyaya hiç yazılmaz; Telegram token'ını `tokenEnv` alanında adı verilen ortam değişkeninden okur.

```json
{
  "channels": {
    "discord": { "enabled": true },
    "telegram": { "enabled": true, "tokenEnv": "MCMATE_TELEGRAM_TOKEN", "allowedUsers": [], "groups": [], "ownerCapture": false },
    "web": { "enabled": true, "host": "127.0.0.1", "port": 47815 }
  },
  "people": [
    { "minecraftName": "Steve", "role": "owner", "identities": { "telegram": "123456789", "web": "panel" } }
  ]
}
```

- `channels.discord.enabled: false` köprüyü Discord olmadan açar (yalnız Telegram ya da web paneli).
- `mcmate start` ses köprüsünü de başlatır, `mcmate stop` durdurur. Kanal ayarlarını değiştirdikten sonra `mcmate stop` ve ardından `mcmate start` çalıştırın.

## Kimlik ve izinler

Bir kişinin kim olduğu yalnız `people[].identities.<kanal>` alanındaki tam eşleşmeden çıkar (Discord eski `discordId` alanını da kabul eder). Görünen ad kimlik için hiç kullanılmaz. Eşleşmeyen herkes **misafirdir**: mesajı bota misafir etiketiyle gider ve "dur" demesi süren işi iptal etmez. Süpervizör kimliği yeniden denetler, köprüye güvenmez.

Web panelinin kimliği `web:panel`dir. Kimsede `identities.web` yoksa panel, rolü `owner` olan kişi sayılır; çünkü panel anahtarını yalnız köprü konsolunu okuyabilen kişi görür.

## Telegram

1. [@BotFather](https://t.me/BotFather) ile bir bot oluşturun (`/newbot`) ve token'ı kopyalayın.
2. Token'ı bir ortam değişkenine koyun, örneğin `MCMATE_TELEGRAM_TOKEN`. Asla `config.json` içine yapıştırmayın.
3. Telegram kullanıcı kimliğinizi `people[].identities.telegram` ya da `channels.telegram.allowedUsers` alanına ekleyin. Bilmiyorsanız bir kez `ownerCapture: true` yapın ve ses köprüsünü bir terminalde başlatın: köprü tek kullanımlık bir kod yazdırır. Botunuza `/start <kod>` yazın; bot kimliğinizi cevap olarak yazar. Sonra kimliği ayarlarınıza ekleyip `ownerCapture` ayarını yeniden kapatın. Köprü bir terminalde çalışmıyorsa kod gösterilmez: kendi kodunuzu (6-64 harf, rakam, `-` ya da `_`) `MCMATE_TELEGRAM_CAPTURE_CODE` değişkenine yazın ve `/start` komutunu o kodla gönderin. Kodsuz `/start` kimseyi bağlamaz.
4. `channels.telegram.enabled: true` yapın ve yeniden başlatın.

Davranış:

- Bot `getUpdates` uzun yoklaması kullanır. Bot kapalıyken gönderilen mesajlar açılışta atlanır.
- İzinli olmayan kullanıcıların özel mesajları sessizce atılır (yalnız sayılır).
- Grup sohbetleri yalnız `groups` listesindeyse ve bota hitap edilmişse (mention ya da bota cevap) kullanılır.
- Cevap, mesajın geldiği sohbete döner. Sesli cevaplar yazıya düşer. Telegram "çok fazla istek" cevabı verirse köprü Telegram'ın istediği birkaç saniyeyi bekler ve bir kez daha dener.
- Gelen ses notları köprünün konuşmadan yazıya motoruyla çevrilir (deneysel). 60 saniyeden uzun notlar reddedilir.
- Token hiçbir logda, hata mesajında ya da sağlık çıktısında görünmez. Aynı token'ı iki süreç yoklarsa sağlık çıktısı "another instance is polling this bot token" der.

## Yerel web paneli

`channels.web.enabled: true` yapın ve mcmate'i yeniden başlatın (`mcmate stop`, sonra `mcmate start`; köprüyü de başlatır). Açılışta tek satır yazılır:

```text
Web panel: http://127.0.0.1:47815/#k=mcmate_panel_...
```

Bu adresi aynı bilgisayardaki bir tarayıcıda açın. Panelde durum (süpervizör ve kanallar), bir sohbet kutusu ve Discord'da "dur" demekle aynı modelsiz durdurma yolunu kullanan bir **Stop** düğmesi vardır.

Güvenlik:

- Yalnız loopback adresinde dinler (`127.0.0.1`, `localhost` ya da `::1`); başka her `host` değeri reddedilir.
- İsteklerin `Host` başlığı loopback olmalı, tarayıcı istekleri de panelin kendi `Origin` değerinden gelmelidir.
- Her açılışta yeni rastgele bir anahtar üretilir. Anahtar URL fragment'inde (`#k=`) durur; tarayıcılar bu kısmı sunucuya hiç göndermez. Sayfa anahtarı bir kez `HttpOnly`, `SameSite=Strict` bir çerezle değiştirir ve adres çubuğundan siler. Betikler bunun yerine `Authorization: Bearer <anahtar>` gönderebilir. Anahtarlar sabit sürede karşılaştırılır.
- Cevaplar sıkı bir Content Security Policy (satır içi betik yok) ve `no-store` taşır.
- Anahtar yalnız terminale yazılır. Köprü çıktısı bir log dosyasına gidiyorsa anahtar yazılmaz; adresi bir dosyada almak için `MCMATE_WEB_PANEL_URL_FILE` değişkenine bir dosya yolu verin.
- Adresi açabilen herkes sahip yetkisiyle davranır. Paylaşılan bir bilgisayarda adresi gizli tutun.

## Cevaplar yolunu nasıl bulur

Her sohbet mesajı bir istek kimliği alır. Süpervizör bu kimliği zaten `/say` ile geri verir; köprü de cevabı mesajın geldiği kanala ve sohbete gönderir. Bir `/say` açık bir `replyTo` da taşıyabilir (örneğin `telegram:123456789` ya da `web:panel`). İkisi de yoksa cevap eskisi gibi Discord'a gider; Discord kapalıysa (`channels.discord.enabled: false`) web paneli çalışıyorsa panele gider, hiçbir yazı kanalı çalışmıyorsa düşürülür ve günlüğe yazılır.

Köprü `POST /say` isteğini yalnız kurulumun yerel olay anahtarı `x-mcmate-event-key` başlığındaysa kabul eder; süpervizör ve eklenti modundaki olay merkezi bunu gönderir. Bu anahtar istekle birlikte gittiği için `voice.bridge.url` bir `https` adresi ya da loopback adresinde düz `http` olmalıdır; köprü başka bir makinedeyse `https` kullan (`MCMATE_BRIDGE_URL_ALLOW_HTTP=1` her `http` adresini kabul eder, eski davranış). `dmUserId` taşıyan bir `/say` yalnız o Discord kullanıcısına özel mesaj olarak gider; cevap `ozel` (gönderildi) ya da `ozel_basarisiz` (gönderilemedi; örneğin kullanıcı özel mesaj kabul etmiyor) durumunu bildirir.

## Kanal ekleme

Bir kanal, `packages/voice/src/channels/` içinde `registerChannel(manifest, create)` ile kaydedilen bir manifest ve bir fabrikadır:

```js
registerChannel(
  { id: 'example', apiVersion: 1, name: { en: 'Example' },
    capabilities: { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false },
    secrets: ['tokenEnv'] },
  (config, deps) => ({
    id: 'example',
    capabilities: { text: true, voiceNotes: false, liveVoice: false, dm: true, groups: false },
    async start(ctx) { /* her mesajda: ctx.emit({ channel, route, userRef: 'example:<id>', text, isDirect, replyTo: 'example:<sohbet>' }) */ },
    async stop() {},
    async send(target, msg) { return { ok: true, durum: 'yazildi' } },
    health() { return { ok: true } },
  }),
)
```

`test/channel-contract.test.mjs` dosyasına kanal için bir fixture ekleyin; ortak sözleşme testi açılış/kapanışı, gönderimi, ses için yazıya düşmeyi, olay biçimini ve gizli değerlerin loglara hiç girmediğini denetler.
