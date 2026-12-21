[English](colab.md) | **Türkçe**

# Google Colab (*deneysel*)

> **Drive'daki anlık görüntüler şifresizdir.** Arşivlerde Microsoft giriş önbelleği ve abonelik girişleri (token'lar), model transkriptleri, hafıza ve notlar düz dosya olarak durur. Drive klasörünü açabilen herkes bunları okuyabilir ve botun hesaplarıyla giriş yapabilir. Yalnız kişisel, özel bir Drive klasörü kullan ya da durumu [`mcmate colab remote`](#kendi-cihazından-sür) ile kendi cihazında tut (Drive gerekmez). **Paylaşılan bir Drive klasöründe ya da paylaşılan sürücüde oturum önbelleğini** (Microsoft giriş önbelleğini ve abonelik girişlerini; ikisi de token içerir) **taşıma**: klasör paylaşılıyorsa önbelleği anlık görüntülerin dışında tut (`MCMATE_MS_CACHE_DIR`, `MCMATE_SECRETS_FILE`; bkz. [Anlık görüntünün içeriği](#anlık-görüntünün-içeriği)) ve her yeni çalışma zamanında yeniden giriş yap. Klasörü gizli tut ([ayrıntı](#google-drive-üzerindeki-durum-klasörü)).

Colab kipi mcmate'i bir Google Colab not defterinde (notebook) çalıştırır. Colab çalışma zamanı (runtime), diski çalışma zamanı bitince silinen bir Linux makinesidir. Bu yüzden mcmate çalışma zamanının yerel diskinde çalışır ve durumunu arşivler (*anlık görüntüler*, snapshot) hâlinde bir durum klasörüne, normalde Google Drive'ına kaydeder. Sonraki çalıştırma en yeni geçerli anlık görüntüyü geri yükler; bot ayarları, hafızası, notları, harcama defteri, Microsoft girişi ve kayıtlı oyuncu oturumuyla devam eder.

Colab kipi kişisel kullanım ve mcmate'i denemek içindir; 7/24 barındırma değildir. Colab bir çalışma zamanını her an bitirebilir (bkz. [Colab sınırları](#colab-sınırları)); mcmate o zaman en çok son kayıttan bu yana olanları kaybeder. `mcmate colab run` açık kaynak düzenini, yani bu deponun bir klonunu ister.

**Google Drive gerçek bir Colab makinesinde denendi, ama yalnız kısmen.** 19 Aralık 2026'da gerçek bir Colab makinesinde v0.1.0'ın `colab-state.mjs` dosyası Drive'daki bir test klasörüne iki anlık görüntü yazdı (330 ve 286 ms) ve durumu boş bir klasöre geri yükledi (144 ms). Geri yüklenen 3 dosyanın üçü de, 3 MB'lık bir not dahil, SHA-256 ile aslıyla birebir aynıydı. `drive.flush_and_unmount()` 8,4 sn sürdü; dosyaların Drive'a ulaştığı Drive API'den de görüldü. Önceki denemeler: kaydet, durdur, yeni makine ve geri yükle mantığı (durum klasörü bir makineden ötekine elle taşındı) ve Linux'ta canlı bir oyun. Denenmeyenler: notebook'tan tam bir bot oturumu, uzun süreli FUSE davranışı ve insan sesini alma. Drive erişimi geçicidir ve tek bir makineye aittir: her yeni Colab makinesi onayı tek tıkla yeniden ister.

## Notebook nasıl açılır

Notebook [colab/mcmate.ipynb](../colab/mcmate.ipynb) dosyasıdır. Colab'da GitHub'dan aç (**File > Open notebook > GitHub**, depo adresini gir) ya da dosyayı yükle. Tek bir form hücresi vardır. Hücre her çalıştığında:

1. `/content/node` içine sabitlenmiş bir Node.js LTS sürümü kurar; arşiv açılmadan önce nodejs.org'daki `SHASUMS256.txt` ile denetlenir;
2. `REPO_URL` deposunu `REF` noktasında `/content/mcmate` içine klonlar; orada var olan bir klon olduğu gibi korunur (pull yapılmaz; temiz klon için klasörü sil);
3. `STATE_DIR` `/content/drive/` altındaysa Google Drive'ı bağlar (Colab erişim onayını her yeni makinede tek tıkla ister; bkz. [Google Drive üzerindeki durum klasörü](#google-drive-üzerindeki-durum-klasörü));
4. anahtarları okur (bkz. [Anahtarlar](#anahtarlar));
5. ilk çalıştırma için bir cevap dosyası yazar: `/content/mcmate-answers.json`, içinde anahtar yoktur;
6. `node tools/cli.mjs colab run` komutunu ön planda `--state-dir`, `--save-min`, `--max-hours`, `--answers`, `--stdin-guard` ve `SERVER_OWNER_ALLOWS_BOT` işaretliyse `--real` ile çalıştırır;
7. sonunda Google Drive'ı boşaltıp ayırır (`drive.flush_and_unmount()`), böylece son anlık görüntü Drive'a ulaşır; Drive bağlıysa `Google Drive flushed and unmounted` satırını (yerel bir `STATE_DIR` ile bu satır çıkmaz; boşaltma hata verirse onun yerine bir `WARNING` satırı çıkar) ve ardından `finished` satırını yazar.

| Alan | Varsayılan | Anlamı |
|---|---|---|
| `REPO_URL`, `REF` | bu depo, `main` | Neyin klonlanacağı. |
| `STATE_DIR` | `/content/drive/MyDrive/mcmate` | Durum klasörü. |
| `LANG` | `en` | `en` ya da `tr`; `MCMATE_LANG` değerini kurar. |
| `TIMEZONE` | boş | IANA saat dilimi, `MCMATE_TIMEZONE` değerini kurar (bkz. [Saat dilimi](#saat-dilimi)). |
| `SAVE_MIN` | `5` | Kayıtlar arası dakika (`--save-min`). |
| `MAX_HOURS` | `11.5` | Bot kendiliğinden durana kadar geçecek saat (`--max-hours`). |
| `SERVER_HOST`, `SERVER_PORT`, `SERVER_AUTH` | boş (`127.0.0.1`), `25565`, `microsoft` | Minecraft sunucusu. Yalnız ilk çalıştırmada. |
| `SERVER_OWNER_ALLOWS_BOT` | kapalı | Yalnız bu çalışma zamanında olmayan ve sahibi bota izin veren bir sunucu için işaretle: ilk çalıştırma sunucu sahibinin iznini kaydeder, her çalıştırma `--real` ekler. |
| `OWNER_MINECRAFT_NAME` | boş | Senin Minecraft adın. Yalnız ilk çalıştırmada. |
| `MONTHLY_BUDGET_USD` | `0` | API anahtarının aylık USD harcama sınırı (`budgets.monthlyUsd`); `0` = sınır yok. Sınır varken mcmate harcama defterini (`data/spend-ledger.json`) tutar; defter durumla birlikte kaydedilip geri yüklendiği için ay toplamı yeni bir çalışma ortamında sıfırdan başlamaz. Yalnız ilk çalıştırmada. |

"Yalnız ilk çalıştırmada" şu demek: ne çalışma zamanında ne de geri yüklenen anlık görüntüde bir ayar dosyası yokken. İlk çalıştırma yalnız `anthropic` sağlayıcısını kurar; formda başka sağlayıcılar ya da Discord sunucu ve kanal kimlikleri için alan yoktur. Bir ayarı sonradan değiştirmek için notebook'un durumu zaten geri yüklediği bir çalışma zamanında `/content/mcmate` içinde `node tools/cli.mjs config set <anahtar> <değer>` çalıştır, sonra `node tools/cli.mjs colab save --state-dir <STATE_DIR>` ile kaydet (bkz. [Kurulum](setup.tr.md#ayarları-sonra-değiştir)).

## Anahtarlar

Anahtarları Colab'ın **Secrets** panelinde (soldaki anahtar simgesi) ekle ve her biri için **Notebook access** anahtarını aç: `ANTHROPIC_API_KEY` (zorunlu) ve `DISCORD_TOKEN` (isteğe bağlı). Notebook her anahtarı, aşağıdakilerden onu bulduğu ilk yerden alır:

1. Colab Secrets (`google.colab.userdata`). Olmayan bir gizli değer, notebook erişimi kapalı bir gizli değer ve zaman aşımına uğrayan bir okuma ayrı satırlarla bildirilir. Secrets yalnız notebook Colab web sayfasında çalışırken okunabilir ([userdata.py](https://github.com/googlecolab/colabtools/blob/main/google/colab/userdata.py)).
2. Notebook'un ortamı.
3. Durum klasöründeki bir `.env` dosyası (`STATE_DIR/.env`, `NAME=value` satırları). Notebook o zaman bir uyarı yazar: bu dosya Google Drive'da düz metindir. Colab Secrets daha güvenlidir.

Değer yalnız bot sürecinin ortamına girer, notebook'un kendi Python ortamına girmez; bu yüzden diğer hücreler ve onların başlattığı programlar (örneğin `git`) onu görmez. Hücre bittikten sonra değeri tutan bir Python değişkeni de kalmaz. Notebook bir anahtarın nereden geldiğini yazar, değerini asla yazmaz. `ANTHROPIC_API_KEY` yoksa hücre durur. `.env` dosyası hiçbir zaman anlık görüntüye girmez.

## Google Drive üzerindeki durum klasörü

`STATE_DIR` içinde `MANIFEST.json` (anlık görüntülerin listesi), `MANIFEST.json.bak` (son sağlam manifestin kopyası) ve her kayıt için bir `snap-NNNNNN.tar.gz` arşivi bulunan `snapshots/` klasörü durur.

Canlı dosyalar Drive'da tutulmaz. Google Drive, yazımları yerel bir önbellekte tutup arka planda yükleyen bir FUSE dosya sistemi olarak bağlanır ([drive.py](https://github.com/googlecolab/colabtools/blob/main/google/colab/drive.py)). [Colab SSS](https://research.google.com/colaboratory/faq.html) bir işlem kesilirse aktarılmakta olan verinin kaybolabileceği, çok sayıda küçük okuma ve yazmanın Drive kotalarına takıldığı (`Input/output error`) konusunda uyarır ve veriyi arşiv olarak kopyalamayı önerir. mcmate'in hafıza veritabanı (WAL kipinde SQLite) ve kilit dosyaları yerel bir dosya sistemi ister. Bu yüzden bot çalışma zamanının diskinde çalışır, Drive'a yalnız bütün arşivler gider. Bir kayıt arşivi geçici bir adla yazar, yeni bir ada taşır (var olan bir anlık görüntünün üzerine asla yazılmaz) ve `MANIFEST.json` dosyasını en son yazar: kayıt ancak manifest yazılınca sayılır. Manifestte her arşivin SHA-256 sağlama toplamı, her arşivde de içindeki her dosyanın sağlama toplamı vardır.

`STATE_DIR` `/content/drive/` altında değilse notebook Drive'ı bağlamaz ve durumun çalışma zamanı bitince kaybolacağını söyler. Drive bağlanamazsa hücre durur: bot kaydedecek bir yer olmadan çalışmaz. `mcmate colab run` da durum klasörüne yazamazsa durur (çıkış kodu 1); bunu klasörü oluşturup bir deneme dosyası yazarak, taşıyarak ve silerek dener.

Arşiv şifreli bir kasa değildir: Drive klasörünü açabilen herkes içindeki her şeyi okuyabilir. Durum klasörü arşivlerin içinde düz dosyalar olarak botun hafızasını, notlarını ve transkriptlerini, harcama defterini ve ayarlarını, Microsoft giriş önbelleğini ve abonelik girişlerini (ikisi de token içerir), ses maliyet defterini ve bilgi notlarını tutar. Drive'daki dosya izinlerine güvenme; koruma Google hesabındır. Klasörü gizli tut.

Bir durum klasörünü aynı anda tek bir çalışma zamanından kullan. Kilit yoktur: son kayıt kazanır. Son iki kayıt periyodu içinde klasöre başka bir oturum kaydettiyse kayıt bir uyarı (`foreignSession`) verir.

## Komutlar

```sh
mcmate colab run     --state-dir DIR [--save-min N] [--max-hours H] [--answers FILE] [--keep N]
                     [--no-restore | --force-restore] [--no-build] [--real] [--reset-connection] [--stdin-guard]
mcmate colab save    --state-dir DIR [--keep N] [--json]
mcmate colab restore --state-dir DIR [--force-restore] [--json]
mcmate colab status  --state-dir DIR [--json]
```

Notebook bunları `/content/mcmate` içinde `node tools/cli.mjs colab ...` olarak çalıştırır. Bayrak ortam değişkenine, ortam değişkeni varsayılana üstün gelir. Aralık dışı bir değer, alt komutun almadığı bir bayrak, `--no-restore` ile `--force-restore` birlikte ya da hiç durum klasörü verilmemesi kullanım hatasıdır (çıkış kodu 2); yanlış bir değer asla varsayılana düşmez.

| Bayrak | Alt komutlar | Anlamı |
|---|---|---|
| `--state-dir DIR` | run, save, restore, status | Durum klasörü. |
| `--save-min N` | run | Periyodik kayıtlar arası dakika. |
| `--max-hours H` | run | Süpervizör bu kadar saat sonra durur (`mcmate start`'a tam dakika olarak `--duration-min` diye geçer); `0` = sınır yok. |
| `--answers FILE` | run | Geri yüklemeden sonra ayar dosyası yoksa kurulum için cevap dosyası. Var olan bir ayar dosyası asla değiştirilmez. |
| `--keep N` | run, save | Durum klasöründe tutulan anlık görüntü sayısı; eskiler manifest yazıldıktan sonra silinir. |
| `--no-restore` | run | Geri yüklemeyi atla. |
| `--force-restore` | run, restore | Yerel dosyalar durum klasöründeki en yeniden daha eski bir anlık görüntüden gelse de geri yükle (bkz. [Geri yükleme](#geri-yükleme)). |
| `--no-build` | run | Derleme yapma; süpervizör derlenmemişse çıkış kodu 1. |
| `--real` | run | `mcmate start`'a geçer: bu makinede olmayan bir sunucu için, sunucu sahibinin izniyle birlikte gerekir (bkz. [Kurulum](setup.tr.md#sorular)). |
| `--reset-connection` | run, remote start | Kaydedilmiş kalıcı bağlantı durdurmasını (ör. sunucunun doğrulama atmasından sonraki `stopped_verification`) geri yüklemeden sonra, bot başlamadan önce temizler; `mcmate start --reset-connection` gibi. Bu durdurma durumla birlikte kaydedildiği için bayrak olmadan sonraki her başlatma bağlanmayı reddeder. Nedeni giderdikten sonra kullan. |
| `--stdin-guard` | run | Standart girdinin bitmesi botu SIGTERM gibi durdurur. Notebook bu girdiyi açık tutar; böylece notebook'un çekirdeği (kernel) bitince bot güvenle durur. |
| `--json` | save, restore, status | Sonuç standart çıktıda JSON olarak. |

| Değişken | Bayrak | Varsayılan | İzin verilen değerler |
|---|---|---|---|
| `MCMATE_COLAB_STATE_DIR` | `--state-dir` | yok (zorunlu) | bir klasör |
| `MCMATE_COLAB_SAVE_MIN` | `--save-min` | `5` | `1` ile `60` arası tam sayı |
| `MCMATE_COLAB_MAX_HOURS` | `--max-hours` | `11.5` | `0` ile `24` arası, ondalık olabilir; `0` = sınır yok |
| `MCMATE_COLAB_KEEP` | `--keep` | `3` | `2` ile `10` arası tam sayı |

### colab run

Adımlar, bu sırayla:

1. Durum klasörüne yazılabildiğini (yazılamıyorsa çıkış kodu 1) ve bu kurulumun bir süpervizörünün çalışmadığını denetler.
2. `MCMATE_TIMEZONE` kurulu değilse uyarır.
3. Süpervizör derlenmemişse derler: `npm run vendor:stack`, `npm ci --include=dev`, `npm run build`.
4. Geri yükler (bkz. [Geri yükleme](#geri-yükleme)). Yarıda kalan bir geri yükleme çalıştırmayı çıkış kodu 1 ile bitirir; geçerli anlık görüntü yoksa bir iletiyle temiz başlanır; daha önce bir harcama sınırı tanımlanmışsa bu geçerli değildir (bkz. [Geri yükleme](#geri-yükleme)).
5. Ayar dosyası yoksa kurulumu `--answers` ile çalıştırır; cevap dosyası verilmediyse çıkış kodu 2 ile biter.
6. Microsoft hesabında (`server.auth` değeri `microsoft`) giriş önbelleği yoksa cihaz kodu girişini başlatır (bkz. [Microsoft girişi](#microsoft-girişi)) ve hemen ardından kaydeder.
7. Süpervizörü `mcmate start` gibi ön planda başlatır ve her `--save-min` dakikada bir kaydeder. Başarısız bir kayıt yazdırılır ve sayılır; botu durdurmaz. Art arda üçüncü başarısız kayıttan başlayarak her başarısızlık ayrıca bir `WARNING` satırı yazar.
8. Süpervizör, nedeni ne olursa olsun bitince bir kez daha kaydeder ve bir özet satırı yazar.

Çıkış kodu süpervizörünkidir; son kayıt başarısız olduysa ve süpervizör 0 ile bittiyse 1'dir.

SIGINT ve SIGTERM süpervizöre gider; süpervizör oyundan çıkar ve güvenli çıkışını yapar. SIGHUP ve `--stdin-guard` ile standart girdinin bitmesi SIGTERM ile aynı işi yapar. İkinci bir kesme son kaydı bölmez. Derleme, geri yükleme ya da Microsoft girişi sırasında, süpervizör çalışmadan önce gelen bir sinyal komutu kayıt yapmadan bitirir.

### colab save, restore ve status

- `save` şimdi bir anlık görüntü yazar. Başarısız olursa çıkış kodu 1.
- `restore` botu başlatmadan geri yükler; bu kurulumun süpervizörü çalışırken reddeder. Durum klasöründe anlık görüntü olup hiçbiri geçerli değilse ya da geri yükleme yarıda kalırsa çıkış kodu 1.
- `status` durum klasörüne yazılıp yazılamadığını, manifesti (en yeni anlık görüntü, zaman, saat dilimi), anlık görüntüleri ve yerel dosyaların hangi anlık görüntüden geldiğini gösterir. Durum klasörünü oluşturmaz.

## Anlık görüntünün içeriği

Yollar kurulum klasörüne görelidir.

- Geri gelen `config.local.json` ilk başlatmada kullanılır; `MCMATE_CONFIG` ve genel ayar dosyası seçeneği (bkz. [Kurulum](setup.tr.md)) her zaman önce gelir. Bu yolla verilen dosya Drive yedeğine yalnız kurulum klasörünün içindeyse girer.
- Ayarlar: `config.json` ve `config.local.json` ya da kurulum klasörünün içindeyse yalnız `MCMATE_CONFIG` ile verilen dosya; `memory.notesDir` ya da `memory.localNotesDir` ile verilen bir not klasörü; yalnız kurulum klasörünün içindeki göreli bir yolsa kaydedilir (adında `~`, `:` ya da `$` geçen klasörler kabul edilmez). Geri yüklemede hangi not klasörünün geri yazılacağı yeni makinedeki ayardan değil, arşivdeki ayardan okunur.
- `data/spend-ledger.json` ve `data/spend-ledger.json.bak`.
- `data/notes/`, `data/minecraft-name.txt` ve Microsoft giriş önbelleği `data/ms-cache/`.
- MCP hafıza veritabanının klasörü (`packages/bot/mcp-profiles.json` başkasını söylemiyorsa `packages/bot/data/`). Bir SQLite veritabanı açıkken kopyalanmaz: salt okunur bir bağlantıyla tutarlı bir kopyası alınır.
- Oyuncunun transkriptleri (`.runtime/claude-config/projects/`) ve oyuncu oturumunu sürdürebilmesi için kayıtlı oturum `.runtime/player-session.json`. `privacy.persistModelTranscripts` değeri `false` iken hiçbir transkript (`.jsonl`) anlık görüntüye alınmaz; `true` iken eskiler dahil hepsi kopyalanır. Bunu `false` yapmadan önce alınmış anlık görüntüler, yeni anlık görüntüler onların yerini alana kadar transkriptleri tutmaya devam eder (en yeni 3 anlık görüntü saklanır, bkz. `--keep`). Ayar dosyası okunamazsa transkript alınmaz.
- Ses maliyet defteri `.runtime/voice-cost.json` ve abonelik girişleri `secrets/subscriptions.json`.
- Minecraft bilgi kütüphanesi `data/knowledge/` (bkz. [Minecraft bilgi kütüphanesi](knowledge.tr.md)); böylece yeni bir çalışma zamanı onu yeniden indirmez. `MCMATE_KNOWLEDGE_DIR` ile kurulum klasörünün dışına taşınmış bir kütüphane kaydedilmez.

Anlık görüntüye hiç girmeyenler: `.env` dosyaları, kilit, geçici ve yarım dosyalar, SQLite yan dosyaları (`-wal`, `-shm`, `-journal`), bozuk kopyalar (`*.corrupt-*`), yerel olay anahtarı, günlük klasörleri, modeller, `node_modules`, derleme çıktısı ve `.runtime/` altındaki geri kalan her şey. Başka bir yere taşınmış giriş önbelleği, Claude ayar klasörü ya da gizli değer dosyası (`MCMATE_MS_CACHE_DIR`, `server.microsoftLogin.cacheDir`, `MCMATE_CLAUDE_CONFIG_DIR`, `MCMATE_SECRETS_FILE`) da kaydedilmez.

Ayrıştırılamayan bir JSON dosyası (örneğin yarım yazılmış) sağlam bir kopyanın yerine asla geçmez: önceki anlık görüntüdeki sürüm korunur ya da dosya dışarıda kalır; iki durumda da uyarı verilir. Harcama defterinde ya da kayıtlı oyuncu oturumunda bir okuma hatası kaydı başarısız yapar; böylece önceki anlık görüntü en yeni olarak kalır.

## Geri yükleme

`colab run` botu başlatmadan önce geri yükler; `colab restore` yalnız bunu yapar.

- Yerel işaret `.runtime/colab-state.json`, yerel dosyaların en son geri yüklendiği ya da kaydedildiği anlık görüntüyü tutar. İşaret durum klasörünün en yeni anlık görüntüsünü ya da daha yenisini gösteriyorsa (hücre aynı çalışma zamanında yeniden çalıştırıldıysa) hiçbir şey geri yüklenmez. Durum klasöründe daha yeni bir anlık görüntü varsa da hiçbir şey geri yüklenmez ve bir uyarı (`stateDirAhead`) `--force-restore` bayrağını gösterir.
- Adaylar, en yeniden başlayarak: `MANIFEST.json` içinde listelenen anlık görüntüler, sonra `snapshots/` içinde manifestin en yenisinden daha yeni olmayan diğer arşivler. Bundan daha yeni bir arşiv (manifest yazılmadan önce yarıda kalan bir kayıttan) kullanılmaz. Her aday manifestteki arşiv sağlama toplamına ve içindeki her dosyanın sağlama toplamına göre denetlenir. Tutmayan anlık görüntü atlanır ve bildirilir, asla silinmez ya da yeniden adlandırılmaz; bir öncekine geçilir.
- `MANIFEST.json` yoksa ya da kullanılamıyorsa `MANIFEST.json.bak` kullanılır; o da kullanılamıyorsa `snapshots/` içindeki arşivler en yüksek numaradan geriye doğru denenir.
- Geçerli anlık görüntü yoksa bot bir iletiyle temiz başlar (`colab restore` çıkış kodu 1 ile biter). Tüm anlık görüntüler bozuksa ve daha önce bir harcama sınırı tanımlanmışsa `colab run` temiz başlamaz: durur ve ne yapılacağını söyler. Bilerek temiz başlamak için `--no-restore` kullan. Sınır günlük ya da aylık olabilir, ya da bilinmiyor olabilir (manifest söylemiyor); komut çıkış kodu 1 ile biter. Durum klasörünün sağlam bir kopyasını da geri koyabilirsin. Temiz başlangıçta harcama 0'dan sayılır ve yeni kayıtlar bozuk anlık görüntülerin yerini alır; önce klasörü kopyala.
- Geri yükleme ancak her dosya geri yazılınca tamamlanmış sayılır. Bir dosya yazılamazsa geri yükleme bitmiş olarak işaretlenmez. `mcmate colab restore` komutunu yeniden çalıştır: eksik dosyalar aynı anlık görüntüden tamamlanır. O zamana kadar bot başlamaz; `mcmate colab restore --state-dir <dir>` komutunu `--force-restore` olmadan çalıştırmak da onu tamamlar. Eksik dosyalar olmadan bilerek devam etmek için `mcmate colab run --no-restore` çalıştır; boş bir durum klasörü de yarım kalan geri yüklemeyi bitirir.
- Bozuk harcama defteri: kayıt sırasında harcama defteri ya da ses maliyet defteri bozuksa anlık görüntüye bir engel dosyası (`data/spend-ledger.json.hold` ya da `.runtime/voice-cost.json.hold`) girer. Geri yükleme bir yedeğe (`.bak`) ya da daha eski bir anlık görüntüye döndüğünde de aynı engel dosyası yazılır. Engel dosyasının etkisi: `data/spend-ledger.json.hold` varken ve bir harcama sınırı tanımlıysa süpervizör ücretli tur başlatmaz (bot oynamaz; `onLimit: stop` ise durur) ve `mcmate doctor` hata verir; `.runtime/voice-cost.json.hold` bulut sesi kapatır. Gerçek harcamayı sağlayıcının panosundan doğrula, gerekirse defteri düzelt, sonra `.hold` dosyasını sil. `mcmate doctor` nedeni gösterir, yalnız harcama defteri için. Colab'da kurulum klasörü `/content/mcmate` (notebook'un `APP_DIR` değeri). Gerçek harcamayı doğruladıktan sonra bir kod hücresinde `!rm -f /content/mcmate/data/spend-ledger.json.hold` çalıştır (ses defteri için aynı şekilde `.runtime/voice-cost.json.hold`), sonra bot hücresini yeniden çalıştır.
- Yalnız bir kaydın üretebileceği yollar yazılır, her biri geçici bir dosya ve yeniden adlandırma ile. İçeriği farklı olan yerel bir dosya önce `.runtime/colab-pre-restore-<time>/` altına taşınır; geri yüklenen bir SQLite veritabanının eski `-wal`, `-shm` ve `-journal` dosyaları da oraya taşınır. Yalnız yerelde olan dosyalar silinmez. Transkriptler önce, oyuncu oturum kaydı en son yazılır.

## Saat dilimi

Harcama defterinin günü ve ayı `MCMATE_TIMEZONE` değerine uyar; manifest kayıt anındaki değeri tutar. `colab run` değer kurulu değilse uyarır, geri yükleme de kayıttakinden farklıysa uyarır. Formdaki `TIMEZONE` alanına IANA saat dilimini yaz (örneğin `Europe/Berlin`) ve her çalıştırmada aynı tut. `MCMATE_TIMEZONE` olmadan elle yapılan `colab save` en yeni kaydın saat dilimini korur.

## Microsoft girişi

`SERVER_AUTH` `microsoft` iken ilk çalıştırma hücre çıktısına tek seferlik bir kod ve bir Microsoft adresi yazar. Adresi herhangi bir cihazda aç, kodu gir ve botun hesabıyla giriş yap. `colab run` girişten hemen sonra bir anlık görüntü kaydeder; böylece giriş önbelleği (`data/ms-cache/`) bir sonraki çalışma zamanında geri gelir ve önbellek geçerli oldukça kod yeniden sorulmaz. Önbellek token içerir ve Drive'daki anlık görüntülerin parçasıdır. Microsoft hesabında önbellek dosyalarını `server.username` adlandırır: onu değiştirmek yeni bir giriş ister.

## Güvenli durdurma

Hücrenin durdurma düğmesine bir kez bas. Notebook `mcmate colab run` sürecine SIGTERM gönderir, o da bunu süpervizöre iletir: bot oyundan çıkar, süpervizör biter ve `colab run` son anlık görüntüyü yazar. Notebook bunun için en çok 300 saniye bekler; ikinci bir basış beklemeyi bölmez. Süreç 300 saniye sonra hâlâ çalışıyorsa notebook onu öldürür ve son periyodik anlık görüntü en yeni olarak kalır. Ardından notebook Google Drive'ı boşaltıp ayırır ve `finished` yazar. Drive bağlıysa sayfayı kapatmadan ya da çalışma zamanını bitirmeden önce `Google Drive flushed and unmounted` satırını bekle.

`MAX_HOURS` dolunca bot aynı yoldan, son kayıt dahil durur. Yeni bir oturum için hücreyi yeniden çalıştır. Notebook'un çekirdeği biterse botun girdisi kapanır ve `--stdin-guard` botu aynı yoldan durdurur.

## Kendi cihazından sür

`mcmate colab remote start|status|save|stop`, botu cihazının Colab CLI ile açtığı bir Colab makinesinde çalıştırır. Botun durumu (hafıza, notlar, harcama defteri, oturumlar, ayarlar) cihazında, normal bir durum klasöründe kalır: varsayılan `<install>/data/colab-remote`, ya da `--state-dir` veya `MCMATE_COLAB_STATE_DIR` ile verdiğin klasör. Google Drive gerekmez.

### Notebook kipiyle karşılaştırma

| | Notebook kipi | Kendi cihazından |
|---|---|---|
| Nereden çalışır | tarayıcındaki Colab notebook'u | cihazındaki `mcmate colab remote` |
| Durum nerede | bir durum klasörü, normalde Google Drive'da | cihazındaki bir durum klasörü |
| Google Drive gerekir mi | normalde evet | hayır |
| Anahtarlar | Colab Secrets (ya da durum klasöründeki `.env`) | cihazının ortamı ya da kurulumun `.env` dosyası |
| Açık kalması gereken | tarayıcı sekmesi | cihaz, açık ve çevrimiçi |
| Kayıtlar | her `SAVE_MIN` dakikada, her biri tam bir arşiv | her `--interval` sürede, yalnız değişen dosyalar gider |

### Gereksinimler

- Python ve Colab CLI: `pip install google-colab-cli`.
- Windows'ta WSL'e değil Windows'a (PowerShell ya da cmd) kur: WSL içindeki bir `colab` Windows yollarını göremez. mcmate önce bütün `PATH` klasörlerinde `colab.exe` (ya da `.com`) arar, yalnız hiçbiri yoksa bir `colab.cmd` ya da `colab.bat` kullanır; böylece `PATH`'te daha önde duran bir sarmalayıcı `colab.cmd` (ör. colab'ı WSL içinde çalıştıran) pip'in kurduğu `colab.exe`'yi gölgelemez. Dosyayı kendin seçmek için `MCMATE_COLAB_CLI`'yi tam yoluna ya da uzantılı adına ayarla; olduğu gibi kullanılır.
- Bir kez giriş yap: `colab sessions` tarayıcıda girişi açar.
- Cihazında Node.js (mcmate'in kendisi için gerekenle aynı).
- Kurulmuş bir mcmate: ayarlar `mcmate setup` ile ya da ilk başlatmada `--answers FILE` ile.
- Ayarların istediği API anahtarları, ortamda ya da kurulumun `.env` dosyasında.

### Komutlar

```sh
mcmate colab remote start --interval 5m
mcmate colab remote start --high-mem --session NAME
mcmate colab remote start --source git --repo URL --ref REF
mcmate colab remote start --answers FILE --real --max-hours 8 --foreground --keep 3
mcmate colab remote status
mcmate colab remote save
mcmate colab remote stop
mcmate colab remote stop --force
```

`start` tek bir standart CPU makinesi açar; yüksek RAM'li makine yalnız `--high-mem` ile (Colab Pro ister). Sonra:

1. bu kurulumun kodunu yükler (varsayılan, `--source package`) ya da git deposunu klonlar (`--source git`). Yükleme, açık bir kod dosyası listesidir ve veri klasöründen değil, çalışan mcmate'in klasöründen alınır. Kaynak deposu (source checkout) kaynaklarını gönderir, makine bunları derler. Bir npm kurulumu (`npm i -g mcmate`) kurulu, önceden derlenmiş paketini gönderir (paketlenmiş modüller dahil); makine diğer bağımlılıkları kurar ve derleme yapmaz. Ayarlar, answers dosyaları, notlar, `.env` dosyaları ve kullanıcı verisi hiçbir zaman içinde olmaz. Kod eksikse `start` makine açılmadan durur (çıkış kodu 2). 4 MiB'tan büyük bir dosya (kod, anlık görüntü) 4 MiB'lık parçalar halinde yüklenir, her parça kendi başına yeniden denenir, kod için ilerleme satırı görünür; makine parçaları birleştirir, cihazında hesaplanan SHA-256'yı denetler ve parçaları siler;
2. Node.js'i kurar (sağlama toplamı doğrulanır) ve kaynak deposunda derler; bu birkaç dakika sürer;
3. durum klasöründeki en yeni geçerli anlık görüntüyü yükler. İlk başlatmada (durum klasöründe henüz anlık görüntü yokken) mcmate bot boş başlamasın diye önce bu kurulumun kendi durumundan 1 numaralı anlık görüntüyü yapar ve onu yükler: Microsoft giriş önbelleği (`data/ms-cache/`), notlar ve `data/` altındaki geri kalanlar (harcama defteri ve bilgi notları da), ses maliyet defteri, abonelik girişleri ve ayarlar (`--answers` ile değil). Dosyalarını yalnız okur, cihazında hiçbir şey değişmez; `start` neyi aldığını türüne göre sayar, içeriği asla yazmaz. Hafıza veritabanı ve dökümler alınmaz: makine onları başka bir yolda tutar. mcmate onu yalnız bu başlatmaya ait bir klasörde hazırlar ve durum klasörüne ancak başlatmanın tamamı başarılı olunca koyar; makine açılmadan önce ya da sonra başarısız olan bir başlatma durum klasörünü olduğu gibi bırakır, sonraki başlatma ilk anlık görüntüyü güncel durumundan yeniden yapar. Bir durum klasörü için aynı anda tek `start` çalışır; ikincisi hiçbir şeyi değiştirmeden reddedilir. `start` bu ilk anlık görüntünün boyutunu gösterir. Anlık görüntü makinede 0600 izniyle birleştirilir, makinenin durum klasörü 0700'dür;
4. botu makinede arka planda başlatır. Makine kurulur kurulmaz ve bot başlamadan önce mcmate orada MCP sunucusunun kendi yama denetimini çalıştırır (paketlenen Minecraft kitaplıklarının anti-cheat yamaları, `vendor-patches.json`'daki her dosya gerçekten çözüldüğü yerde); eksik ya da yamasız bir dosya başlatmayı dosya ve durumuyla durdurur, makine kapatılır. npm kurulumundan makineye giden kod, npm'in mcmate içine paketlediği her paketi taşır: paketlenen modülleri ve kurulumun içindeki tüm bağımlılıklarını; aralarında Minecraft 26.3 kitaplıkları da var (`minecraft-data`, `minecraft-protocol`, `mineflayer`, `prismarine-chunk`, `prismarine-physics`); bunlar npm kayıt defteriyle aynı sürüm numaralı özel kopyalardır. Makinenin kendi npm kurulumundan sonra mcmate bu kitaplıkları yüklenen kopyalarla karşılaştırır (içerik özetleri) ve Minecraft 26.3'ü onlarla yükler; npm'in değiştirdiği bir kitaplık ya da yüklenmeyen 26.3 başlatmayı bot başlamadan durdurur, makine kapatılır. Bundan önce makine, yüklenen anlık görüntüyü tam olarak kabul etmelidir: numarasını ve dosya listesini. Orada olan ama okunamayan bir anlık görüntü başlatmayı durdurur ve bot başlamaz. Bu, hiç anlık görüntünün olmadığı ilk başlatmadan farklıdır.
5. Microsoft hesabıyla (`server.auth` `microsoft` iken): botun makinedeki girişini en çok 2 dakika izler (günlüğün serbest metnini değil, botun Microsoft girişinin bu başlatma için yazdığı durum dosyasını). Bot yine de cihaz koduyla giriş istiyorsa (giriş önbelleği yok ya da süresi dolmuş), `start` Microsoft bağlantısını ve kodu terminaline yazar ve girişi en çok 15 dakika bekler. O sürede bitmezse girişin henüz bitmediğini söyler, bağlantıyı yeniden verir ve bot beklemeyi sürdürürken devam eder; `status` bağlantıyı ve kodu gösterir. Makinede başarısız olan bir giriş ya da bu sırada duran bot başlatmayı 1 koduyla durdurur ve makineyi kapatır. Başarısız bir başlatma makinenin kapandığını oturum listesinde doğrulayamazsa bunu oturum adıyla söyler (`colab stop -s <oturum>` kapatır).
6. botun oyunda olmasını en çok 3 dakika bekler; bunu makinedeki `/health`'ten okur (`mcp.connected`, `mcp.connectionState`, `sorunlar`). `start` botun oyunda olduğunu yalnız MCP sunucusu bağlı dediğinde söyler. Duran bir Minecraft bağlantısı (`stopped_*` durumu, ör. `stopped_patches_missing`) kendiliğinden düzelmez: `start` onu adıyla yazar, 1 ile çıkar ve makineyi kapatır. Kalıcı bir durdurma (ör. `stopped_verification` ya da `stopped_banned`) kayıtlı durumda kalır, bu yüzden nedeni giderdikten sonra `mcmate colab remote start --reset-connection` çalıştır; diğer durdurmalar (ör. `stopped_queue_timeout` ya da `stopped_reconnect_limit`) sonraki başlatmayı engellemez (giriş bütçesi yine geçerlidir), bu yüzden `start` bu ipucunu yalnız kalıcı olanlar için gösterir. Süre içinde ikisi de olmazsa (ya da Microsoft girişi hâlâ bekliyorsa) `start` bağlantıyı doğrulayamadığını söyler ve makineyi açık bırakır.

`--answers FILE` ile dosya yalnız kurulum alanlarıyla yeniden oluşturulur. İçine yazılmış anahtar değerleri (`providers[].apiKey`, `discord.token`) çıkarılır ve diğer anahtarlar gibi gider (RAM dosyası, bkz. [Anahtarlar ve gizlilik](#anahtarlar-ve-gizlilik)). Yeniden oluşturulan dosya `stop` sırasında makineden silinir.

Ardından cihazında arka planda bir eşitleme döngüsü çalışır. Günlüğü `<state>/remote/sync.log` dosyasıdır. `--foreground` ile döngü terminalinde kalır ve Ctrl+C güvenle durdurur. `--session` Colab oturumuna ad verir (varsayılan `mcmate`). `status` makineyi, botu, döngüyü ve en yeni anlık görüntüyü, bot bir giriş beklerken de Microsoft bağlantısını ve kodu gösterir. `save` durumu şimdi cihazına kopyalar. Makine meşgul kalırsa `save` hiçbir şeyin kaydedilmediğini bildirir ve 1 koduyla çıkar. `stop` botu güvenle durdurur, son kopyayı alır, makinedeki gizli değerleri siler ve makineyi kapatır.

`stop` makineyi ancak bot durduğunda ve son kopya doğrulandığında kapatır. Bu, ya makinenin dosya listesiyle cihazda geri okunan yeni bir anlık görüntüdür, ya da dosya listesi cihazdaki en yeni anlık görüntüyle aynı olan bir "değişiklik yok" sonucudur. Makine meşgulken ya da hâlâ geri yüklerken `stop` yeniden dener. Aksi halde makine açık kalır, çıkış kodu 1 olur ve mcmate nasıl düzelteceğini söyler: `save` çalıştır, sonra `stop`'u yeniden çalıştır. `stop --force` makineyi yine de kapatır. Cihazın hangi anlık görüntüyü tuttuğunu ve makinedeki sonraki değişikliklerin kaybolacağını söyler; çıkış kodu yine 1'dir.

### Kayıt nasıl çalışır

- Kayıt artımlıdır. mcmate her dosyanın sağlama toplamını karşılaştırır; yalnız değişen dosyalar gider.
- Cihazın birleştirilmiş, tam bir kopya tutar. Her kopya kendi başına geri yüklenen ve doğrulanan normal bir anlık görüntüdür. Cihaz 3 nesil tutar (`--keep N` bunu değiştirir).
- Hiçbir şey değişmediyse kopya alınmaz.
- Cihaz bir kopyayı yalnız kendi en yeni anlık görüntüsünün üzerine kurulmuşsa kabul eder. Yolda bir onay kaybolduysa sonraki kopya tam kopya olur. Daha eski hiçbir şey en yeni anlık görüntü olmaz.
- Harcama defteri ve notlar değiştikten hemen sonra kopyalanır: döngü bunları makinede bekler. Defter ya da not değişikliği ancak cihaz onayladıktan sonra kopyalanmış sayılır; o zamana kadar yeniden denenir.
- Her durum klasörü için aynı anda tek kopya çalışır, terminaller arasında da. Başka bir terminalden gelen `save` ya da `stop` sırasını bekler ve her istek kendi yanıtını alır. Bir kopya sürerken vadesi gelen periyot atlanır ve sayılır.
- Varsayılan periyot 5 dakikadır. `--interval` ile ayarla, örneğin `--interval 1m`; izin verilen aralık 30 saniyeden 60 dakikaya.

Bir test çalıştırmasından, yalnız örnek olarak sayılar: birkaç dosyası değişen bir kopya yaklaşık 0,5 ile 1 KB idi ve baştan sona yaklaşık 10 sn sürdü; çoğu Colab CLI gidiş gelişleriydi. Değişiklik olmayan bir denetim yaklaşık 4 ile 7 sn sürdü. Tutarlı SQLite kopyası yaklaşık 0,3 ile 1,3 sn sürdü ve botu durdurmaz.

### Anahtarlar ve gizlilik

- Yalnız ayarların istediği anahtar adları gönderilir: sağlayıcı API anahtarları, etkin bir `channels.discord`'un Discord token'ı ve giriş eklentisinin parolası. Makinenin RAM'ine (`/dev/shm`) yüklenen bir dosyayla gider. Makine, bot dosyayı okur okumaz onu siler. Anahtarlar hiçbir zaman bir komut satırında ya da günlükte yer almaz.
- Microsoft giriş önbelleği durumun parçası olduğu için anlık görüntünün içinde taşınır. İlk başlatmada bu kurulumdan gelir (bkz. 3. adım); burada zaten yaptığın bir giriş kullanılır. İçeriği hiçbir zaman yazdırılmaz, günlüğe ya da komut satırına girmez.
- `stop` ile makine gizli değerleri ve giriş önbelleğini siler, sonra makine silinir.
- Cihazındaki durum klasörü token'ları düz dosyalarda tutar. Gizli tut.

### Bir şey ters giderse

- Colab CLI yok ya da giriş yapılmamış: mcmate bunu söyler ve ne çalıştıracağını yazar.
- Hesabın aynı anda açık makine sınırına ulaştı: mcmate bunu söyler. Açmadığı bir makineyi asla durdurmaz ya da ona dokunmaz. Yalnız kendi oturumunun adını verir ve `--all` kullanmaz.
- Bağlantı koptu: en yeni geçerli anlık görüntü cihazında kalır, çünkü başarısız bir kopya hiçbir şey yazmaz. Bağlantısını yitiren Colab CLI çağrıları yeniden denenir. Durdurulduktan sonra bile bitmeyen bir Colab CLI çağrısından, ek bir sınırdan sonra vazgeçilir ve belirsiz olarak bildirilir.
- Bozuk bir anlık görüntü, notebook kipiyle aynı `.hold` ve geri dönüş kurallarına uyar (bkz. [Geri yükleme](#geri-yükleme)).
- Makine yüklenen kaydı geri yüklemeyi bitirmeden kopya alınmaz. Harcama defterini (`.hold` dosyası olmadan) düşürecek bir kopya reddedilir. Cihazdaki en yeni anlık görüntünün dosyalarının yarısından fazlasını yerine yenisini koymadan çıkaran bir kopya da reddedilir (yeni liste yarısından kısa kalır). Bu, tam kopya için de ve her boyutta geçerlidir: örneğin 8 dosyadan 6'sını çıkarmak reddedilir, 4'ünü çıkarmak olağan bir kopyadır, adı değişen bir klasör de olağan bir kopyadır. En yeni geçerli anlık görüntü kalır. İkisi de yarım geri yüklenmiş bir makineden korur.
- Makine kaybolursa: döngü durur ve son geçerli anlık görüntü korunur.
- Yarıda başarısız olan bir başlatma, açtığı makineyi kapatır.
- Bozulmadan ulaşmayan bir yükleme (bir parçanın ya da birleşmiş dosyanın SHA-256'sı farklı) başlatmayı dosyanın adını veren bir iletiyle durdurur; parçalar makinede silinir ve makine kapatılır. `start`'ı yeniden çalıştır.

### Bu kipin sınırları

- Bot çalışırken cihaz açık ve çevrimiçi kalmalı.
- Her kopya birkaç Colab CLI gidiş gelişine mal olur. Her biri saniyeler sürer, bazen yavaştır.
- İlk başlatma en yeni anlık görüntüyü yükler. Testte bilgi kütüphanesiyle birlikte yaklaşık 8 MB idi.
- Colab oturum sınırları geçerlidir (yaklaşık 12 saat) ve makine açıkken işlem birimleri harcanır.
- `--source git` yalnız bu kipi içeren yayımlanmış bir sürümle çalışır.
- `stop` çalıştırmalı ya da makineyi Colab'da kapatmalısın. Cihaz kapanırsa makine, Colab bitirene kadar çalışmaya devam eder; bot `--max-hours` dolunca durur.

## Colab sınırları

[Colab SSS](https://research.google.com/colaboratory/faq.html) şunları söyler:

- Notebook'lar, kullanılabilirliğe ve kullanım alışkanlıklarına bağlı olarak en çok 12 saat çalışır; Colab Pro+ yeterli işlem birimiyle 24 saate kadar kesintisiz çalışmayı destekler. `MAX_HOURS` varsayılanının 11.5 olmasının nedeni budur: bot 12 saat sınırından önce durur ve kaydeder.
- Çalışma zamanları boşta kalınca zaman aşımına uğrar ve Colab boşta kalma süresini yayımlamaz. Boşta kalma zaman aşımı yalnız kod çalışması bittiğinde işler; bu yüzden notebook botu çalışan hücrenin içinde tutar. Tarayıcı kapalıyken çalışma (arka plan yürütme) yalnız Colab Pro+ gibi bazı ücretli planlarda vardır; aksi hâlde sayfayı açık tut.
- Bir çalışma zamanı işlem birimlerin bitince de biter ve sanal makinelerin Colab'ın uyguladığı bir en uzun ömrü vardır.
- SSS bir çalışma zamanı silinmeden önce gelen bir sinyal ya da uyarı belgelemez; kalan süreyi okumanın belgelenmiş bir yolu da yoktur. mcmate bunun için periyodik kayıtlarına güvenir.
- Bütün yönetilen çalışma zamanlarında yasak olanlar arasında etkileşimli hesaplamayla ilgisi olmayan web hizmetleri ve uzak vekil sunuculara (proxy) bağlanmak vardır. Colab'da başka oyuncular için Minecraft sunucusu barındırma ve botu vekil sunucu üzerinden değil doğrudan bağla.
- Yaklaşık on binden fazla öğe içeren bir klasörde Drive işlemleri zaman aşımına uğrayabilir. mcmate durum klasöründe yalnız `--keep` kadar anlık görüntü tutar.

## Bilinen kısıtlar

- **Kapanış sinyali garanti değildir.** Colab bir çalışma zamanını uyarısız bitirirse mcmate'in kaydetme fırsatı olmaz. En çok son periyodik kayıttan (`SAVE_MIN`) bu yana olanları kaybedersin.
- **Microsoft girişi** ilk çalıştırmada ve önbellek her kaybolduğunda bir cihaz kodu girmeni ister.
- **Colab'da konuşma modeli:** Discord sesi açıksa `colab run`, bot başlamadan önce yerel konuşma modelini (seda-v0.2, yaklaşık 73 MB, boyutu ve sha256'sı denetlenir) makinede, makinenin ses köprüsünün kullandığı klasöre indirir. Anlık görüntüler model klasörlerini hiç taşımaz. İndirme başarısız olursa bot yerel sesli giriş olmadan başlar; yazılı sohbet çalışır.
- **Colab'da ses yalnız kısmen denendi.** Bir Colab çalışma zamanındaki denemede bot Discord ses kanalına girdi ve yazı gönderdi; birinin konuşmasını duyması denenmedi.
- **Discord** ayarlarda sunucu ve kanal kimliklerini ister (`channels.discord.guildId`, `channels.discord.voiceChannelId`, `channels.discord.textChannelId`); form bunları sormaz, bu yüzden yalnız `DISCORD_TOKEN` ile Discord kapalı kalır.
- **Üretilmiş beceri yok.** Üretilmiş beceriler bir Linux kum havuzunda (`unshare` ile yeni kullanıcı, ağ ve pid ad alanları) çalışır; Colab çalışma zamanı buna root olarak bile izin vermez. Bot bileşik becerileri yine öğrenebilir.
- **Google Drive yalnız kısmen denendi.** Baştaki nota bak. Denenmeyenler: notebook'tan tam bir bot oturumu, uzun süreli FUSE davranışı ve insan sesi. Drive erişimi makine başına verilir: notebook Drive'ı yeni bir Colab makinesinde bağladığında onayı tek tıkla yeniden verirsin.
- **Anlık görüntüler büyür.** `privacy.persistModelTranscripts` değeri `false` değilse her anlık görüntü oyuncunun bütün transkriptlerini içerir.
- **Drive'da giriş verisi.** Anlık görüntüler token'ları düz dosyalarda tutar (bkz. [Google Drive üzerindeki durum klasörü](#google-drive-üzerindeki-durum-klasörü)).
