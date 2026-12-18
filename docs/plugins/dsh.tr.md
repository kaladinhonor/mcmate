[English](dsh.md) | **Türkçe**

# DeepSeek Harness (DSH) içinde mcmate

**Plugin modunda DeepSeek modelleri için önerilen harness.** Command Code desteklenen alternatiftir ([Command Code](commandcode.tr.md)). Plugin `@deepseek-ai/dsh@0.3.0-rc.4` ile yazıldı ve sınandı; kabul edilen aralık `>=0.3.0-rc.4 <0.4.0`. Plugin'i kurmak için PATH'te `pnpm` gerekir.

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`, MIT) Cordis eklentilerinden kurulur. mcmate bir DSH **paketi** (bundle) verir (`dist/plugin/dsh/`): mcmate olaylarında oturumu uyandıran bir Cordis eklentisi, DSH'nin kendi MCP istemcisiyle mcmate MCP sunucusu ve mcmate skill'leri. DSH mcmate için **1. sınıf** bir ortamdır: sohbet, ses ve oyun olayları model turlarını kendiliğinden başlatır; modelin `wait_for_events` ile yoklaması gerekmez.

> **Sürüm adayı.** `@deepseek-ai/dsh 0.3.0-rc.4` (npm `next` etiketi) ile yazıldı ve denendi. DSH bir geliştirici önizlemesidir ve uyumluluğu bozan değişiklikler geleceğini söyler; paket `engines.dsh: ">=0.3.0-rc.4 <0.4.0"` bildirir, yani başka bir ara sürümde DSH paketi yüklemez. Yalnız `0.3.0-rc.4` sınandı: daha yeni bir `0.3.x` yapısı kabul edilir ama doğrulanmamıştır; mcmate her DSH güncellemesinde plugin imzalarını yeniden denetler. `mcmate plugin install --harness dsh`, `dsh --version` çıktısını okur ve kurulu DSH aralığın dışındaysa uyarır. Yeni bir DSH bozarsa ACP yolunu (`dsh acp`) kullanın ya da bize bildirin.

## Kurulum

Gerekenler: Node.js `^24.22.3 || >=26.13.1` (DSH'nin kendi aralığı), kabul edilen aralıkta, tercihen sınanan sürümde kurulu DSH (`npm install -g @deepseek-ai/dsh@0.3.0-rc.4`; aynı yapı npm `next` etiketidir), **PATH'te pnpm** (`dsh plugin` profil klasöründe pnpm çalıştırır; `npm install -g pnpm`) ve ayarları yapılmış bir mcmate kurulumu (`mcmate setup`).

```sh
mcmate plugin install --harness dsh          # dist/plugin/dsh'i üretir ve şunu çalıştırır: dsh plugin --profile web add <klasör>
mcmate plugin install --harness dsh --dry-run   # yalnız komutu yazar
dsh web                                      # mcmate yüklü Web arayüzü
```

- `MCMATE_DSH_PROFILE=<ad>` başka bir profile kurar (ör. `sdk` ya da kendi profiliniz); sonra `dsh --profile <ad>` ile açılır.
- `MCMATE_DSH_BIN=<@deepseek-ai/dsh/lib/bin.js yolu>` CLI'yi gösterir. Verilmezse kurucu PATH'teki npm genel kurulumunu arar ve `node <bin.js>` çalıştırır (kabuk yok; Windows'ta boşluklu yollar sorun olmaz).
- Elle: `mcmate plugin build --harness dsh`, ardından `dsh plugin --profile web add <mcmate>/dist/plugin/dsh`. `dsh --profile web --dump-config` çıktısında `# == dsh-mcmate` katmanı görünür. Kaldırma: `dsh plugin --profile web remove dsh-mcmate`.

Klasör kopyalanmaz, bağlanır: mcmate'i güncelledikten sonra yeniden üretin (`mcmate plugin build --harness dsh`). Her DSH eklentisi gibi paketin kodu DSH içinde kum havuzu olmadan çalışır.

## Paketin içi

| Parça | DSH nasıl yükler |
|---|---|
| `package.json` | `dsh.bundle.patch: ./cordis.patch.yml`, `engines.dsh` |
| `cordis.patch.yml` | iki satırlı tek `insert`: `mcmate` (eklenti, `./index.js`) ve `mcmate-mcp` (`@deepseek-ai/dsh-mcp-client`, stdio, `mcmate mcp`, `MCMATE_HARNESS=dsh`, `MCMATE_HARNESS_CLASS=1`, `toolCallTimeoutMs: 120000`; böylece yedek yoldaki `wait_for_events` beklemesi DSH'nin 60 sn varsayılanına takılmaz) |
| `index.js`, `waker-core.js` | Cordis eklentisi ve mcmate'in ortak olay -> tur kuralları |
| `skills/` | DSH skill kayıt defterine eklenen `mcmate-companion`, `mcmate-play`; `/mcmate-start`, `/mcmate-stop`, `/mcmate-status` yalnız kullanıcının çağırdığı skill'lerdir (mesajın başına yazın) |

MCP araçları `mcp__mcmate__<araç>` adıyla görünür. DSH, MCP alt süreçlerinden adında `KEY`, `PASSWORD`, `SECRET` ya da `TOKEN` geçen (ve tüm `DSH_*`) ortam değişkenlerini siler; mcmate MCP sunucusunun bunlara ihtiyacı yok (model anahtarları DSH'de kalır).

## Olaylar modele nasıl ulaşır

Eklenti mcmate arka plan hizmetini (olay merkezi) başlatır ve olaylarını okur. Olay başına (OpenCode eklentisiyle aynı kurallar, `plugin/shared/waker-core.js`):

| Olay | DSH çağrısı |
|---|---|
| herhangi biri, oturum boşta | `agent.followup(mesaj)`: yeni tur |
| tur sürerken sıradan mesaj | sıraya girer; `agent/status` `idle` olunca tek followup olarak gider |
| tur sürerken acil (ses, tehlike, öncelik `now`) | `agent.steer(mesaj)`: süren tur bir sonraki adımda okur, hiçbir şey kesilmez |
| düşük öncelikli oyun bağlamı (`later`) | `agent.inject(mesaj)`: tur açmadan model bağlamı; sonraki istekle gider |
| doğrulanmış sahibin ya da arkadaşın "dur"u (ses, Discord, sohbet) | `agent.cancel({ kind: 'user' })` süren turu keser, ardından kısa bir followup modele bildirir. MCP sunucusu botu kendisi durdurur (aynı merkezi okur) ve bir arkadaş "devam" diyene kadar eylem araçlarını reddeder; onun "stopped" bildirimi ikinci bir tur açmaz. Oyun sohbetine yazılan "dur"u MCP sunucusu işler ve bildirimi iletir. |

Bütçe ve harcama bildirimleri OpenCode'daki gibi gelir: `plugin_status` saatlik araç/eylem/danışman bütçelerini gösterir, reddedilen çağrılar bütçe kodlarını döndürür, oturum sonundaki özet merkezden olay olarak gelir (tur açmadan eklenir).

**Hangi oturum.** Eklenti seçeneği `session`: `auto` (varsayılan) = en son bir mcmate MCP aracını çağıran ya da `/mcmate-start` çalıştıran oturum; yoksa "mcmate" başlıklı en yeni oturum; yoksa "mcmate" başlıklı yeni bir oturum (Web profili; eklentinin `cwd` klasöründe, varsayılan DSH'nin başladığı klasör). `dedicated` = hep "mcmate" oturumu (`/mcmate-start` o anki oturumu bu oturum yapar). Başka bir değer = o oturum kimliği. İlgisiz oturumlara asla istem gönderilmez. Web oturum denetleyicisi olmayan profiller (`sdk`, `acp`) oturum açamaz: önce bir oturumda `/mcmate-start` (ya da herhangi bir mcmate aracı) çalıştırın; olaylar o zamana kadar sırada bekler.

## Seçenekler

`mcmate` satırını profilinizin `cordis.patch.yml` dosyasından (`$DSH_HOME/profiles/<profil>/cordis.patch.yml`) ezin. Yama `config`'in tamamını değiştirir; gereken her anahtarı yeniden yazın:

```yaml
- id: mcmate
  config:
    session: dedicated        # auto | dedicated | <oturum kimliği>
    cwd: /yeni/mcmate/oturumlari/icin/klasor
    startService: true        # false: olay merkezi başka yerde başlatılıyor
    deliverEvents: true       # false: uyandırma yok, model wait_for_events ile yoklar
    eventPort: 47811          # ya da hubUrl: http://127.0.0.1:47811
    debug: false              # true: iletim sorunları stderr'e
```

MCP sunucusuna ek ayar geçmek için (ör. `MCMATE_CONFIG`) `mcmate-mcp` satırını aynı yolla ezin; `command`, `args` ve `env` değerlerini üretilen `cordis.patch.yml`'den kopyalayın.

## Model

Her DSH model yolu çalışır. DeepSeek: **Settings → Models** içinde giriş yapın ya da DeepSeek API anahtarı girin. OpenAI uyumlu bir ağ geçidi özel sağlayıcıdır (Settings → Models → Add model provider → Custom model API, ya da profil yamasında):

```yaml
- id: llm-pi-ai
  config:
    providers:
      my-gateway:
        apiKeyEnv: MY_GATEWAY_API_KEY      # DSH'nin ortamından okunur, buraya asla yazılmaz
        api: openai-completions
        baseURL: https://gateway.example/v1
        compat: { maxTokensField: max_tokens }
        models:
          - id: deepseek-v4-flash
```

## Araştırma

Model DSH'nin kendi web araçlarını kullanır (mcmate web kodu yok): `web_fetch` hazır gelir (yalnız herkese açık HTTP(S)); `web_search` bir arama sağlayıcısı ister: DeepSeek hesabıyla giriş ya da `DEEPSEEK_API_KEY` (DeepSeek Search API) veya **Settings → Web search** içinde seçilen başka bir sağlayıcı. Sağlayıcı yoksa model uydurmak yerine arayamadığını söyler. `plugin_status` bunu `research` olarak gösterir (`MCMATE_HARNESS=dsh`).

## Doğrulananlar

2026-12-18, Windows'ta `@deepseek-ai/dsh 0.3.0-rc.4`, OpenAI uyumlu ağ geçidi üzerinden DeepSeek V4.1 Flash, gerçek olay merkezi ve gerçek `mcmate mcp` (oyun bağlantısı yok):

- `dsh --profile sdk` (JSON-RPC): boştaki oturumda bir merkez olayı yaklaşık 0,3 sn'de tur başlattı; `say_to_friends` kanal köprüsüne ulaştı; `later` olayı tur açmadı ve sonraki istekle modele ulaştı; `wait_for_events` sürerken gelen acil ses mesajı aynı tura yönlendirildi (steer); bir arkadaşın "dur"u süren turu hemen bitirdi (`aborted`, neden `user`) ve ardından durma istemi geldi; MCP sunucusunun kendi durma bildirimi merkeze ulaştı; skill kataloğunda `mcmate-companion` ve `mcmate-play` vardı, `/mcmate-status` `connection_status` ve `plugin_status` çalıştırdı. Araç hatası 0.
- Hiç oturum açık değilken `dsh --profile web`: eklenti "mcmate" başlıklı tek bir oturum açtı, uyandırdı ve sonraki olayda aynısını kullandı.

## Bilinen sınırlar

- Sürüm adayı API'si: `followup`, `steer`, `inject`, `cancel` ve olay adları kurulu DSH kaynağından okundu, değişebilir.
- `dsh headless "<görev>"` tek görevi yanıtlayıp çıkar; sonradan uyandırılamaz. `dsh web` (ya da kendi istemcinizden `dsh --profile sdk`) kullanın.
- Canlı ajanı olmayan oturumlar Web oturum denetleyicisiyle sürdürülür; diğer profillerde eklenti yalnız süreçte açık olan oturumlara ulaşır.
- Steer edilen mesaj modele bir sonraki adım sınırında ulaşır: uzun bir araç çağrısı sürerken (ör. `wait_for_events`) o çağrıyı bekler (MCP sunucusu da aynı olayda `wait_for_events`'i erken döndürür). Sınıf 1'de model beklemek yerine turu bitirir; eklenti merkezi yokladığı sürece `wait_for_events` hemen döner. Bir olay modele bir kez ulaşır: ya istem olarak ya da `wait_for_events` ile.
- Henüz doğrulanmadı: Minecraft sunucusuyla canlı oyun oturumu (sıradaki adım).
