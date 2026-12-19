[English](flags.md) | **Türkçe**

# Ortam anahtarları

0.1.0 sürümü birkaç varsayılanı sıkılaştırdı. Her değişikliğin, eski davranışı geri getiren bir anahtarı vardır; böylece gördüğün bir soruna o değişikliğin yol açıp açmadığını bulabilirsin. Anahtarlar teşhis ve güncellemeden sonraki ilk günler içindir: çoğu kurulumu daha az güvenli yapar, açık bırakma.

Sayfa bu sürümün anahtarlarını ve [sonda](#güvenliği-etkileyen-eski-anahtarlar) izinlere, "dur"a, harcamaya ya da neyin nereye gönderildiğine ilişkin bir denetimi kapatan ya da gevşeten eski anahtarları kapsar. Kodun okuduğu bütün değişkenlerin listesi değildir. Yalnız bir korumayı gevşeten anahtarlar 0.1.0'dan sonra kaldırıldı; [Kaldırılan anahtarlar](#kaldırılan-anahtarlar) bölümünde listelenir. Satırı "Kullanımdan kalkıyor: sonraki sürümde kaldırılacak." ile biten anahtarlar bu sürümde hâlâ çalışır; tanımlı olan her biri için mcmate başlangıçta bir uyarı satırı yazar.

Tablo başka bir yer söylemiyorsa anahtarı kurulumun `.env` dosyasına ya da mcmate'i başlatan kabuğa yaz. "Harness", mcmate eklentisini yükleyen kodlama harness'ının ortamı demektir. Olağan kullanımın parçası olan ayarlar (`MCMATE_ROOT`, `MCMATE_CONFIG`, `MCMATE_TIMEZONE`, ...) [Kurulum](setup.tr.md#ortam-değişkenleri-ve-eklenti-modu-sınırları) sayfasında; eklenti modu ayarları [Harness eklentileri](plugins/README.tr.md#ayarlar) sayfasındadır.

## Anahtarlar ve alt süreçlerin ortamı

Varsayılanın ne yaptığı [Kurulum](setup.tr.md#güvenlik-ve-alt-süreçlerin-ortamı) sayfasında anlatılır.

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_CHILD_ENV_LEGACY=1` | Her alt süreç yalnız rolünün gerektirdiği değişkenleri alır; gizli değere benzeyen adlar düşürülür. | Her alt süreç yeniden bütün ortamı devralır. Ev sahibi işaretleri modelin alt sürecinden yine silinir, MCP sunucusu yine model API anahtarı almaz. Tanımlıyken mcmate başlangıçta bir uyarı satırı yazar. |
| `MCMATE_CLAUDE_CONFIG_DIR=home` | API anahtarı, özel `baseUrl` ya da çeviri geçidiyle Claude alt süreci kurulum klasöründeki `.runtime/claude-config` klasörünü kullanır. | `home`: yeniden kullanıcı profilindeki Claude klasörünü kullanır. Mutlak yol: o klasörü kullanır. Abonelik girişi her zaman profilin klasörünü kullanır. `home` ile, `baseUrl`'i ve Claude girişi olan anahtarsız oyuncu profilin girişini bilerek okur; yanlış giriş tuzağı onu abonelik oyuncusu sayar (`MCMATE_IDENTITY_MODE_LEGACY=1`: tuzak eskisi gibi durdurur). |
| `MCMATE_ENV_ACL=0` | Windows: `.env` yazıldıktan sonra mcmate erişim listesini yalnız geçerli kullanıcıya indirmeyi dener (`icacls`; en iyi çaba, adım başarısız olursa `mcmate setup` uyarır). | Bu adım atlanır. |
| `MCMATE_ENV_ACL_ACCOUNT=env` | Windows: bu erişim listesinin hesabı çalışan süreçten alınır (`whoami`, sonra sistemin kullanıcı kaydı, sonra dosyanın sahibi). | Yalnız `USERNAME` ve `USERDOMAIN` değişkenleri kullanılır (bu adımın ilk biçimi). |

## Dur, kilitler ve oyun kuralları

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_LOCKS_OUTER_ID_STRICT=1` | Dış beceri kimliği ilk adımını yineleyen, en çok 4 adımlı bir `run_skill` toplu işi adım adım denetlenir; dış kimlik ayrı bir çağrı olarak denetlenmez. | Dış kimlik de çağrı olarak denetlenir; bu biçimde yazılmış, eşya veren doğru bir toplu iş reddedilir. Anahtar kilitleri yalnız sıkılaştırır. |
| `MCMATE_GUI_LOCK` | Ayarsız: sıkı sunucu profilinde sandık ve envanter penceresi becerileri, bağımsız modda da eklenti modunda da yalnız doğrulanmış bir arkadaşın yakın zamandaki mesajından sonra çalışır. | `0`: kilit yok. `1`: kilit her profilde. |
| `MCMATE_PLAY_HOURS_INVALID_OPEN=1` | Eklenti modu: okunamayan `playHours` değeri kapıyı kapatır (eylem araçları reddedilir, açılışta hata satırı yazılır). | Bozuk değer yeniden "her zaman açık" sayılır (uyarı yazılır). Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCAI_CHAT_SAFETY_LEGACY=1` | `privacy.coordinates.gameChat` yazılmamışsa oyun sohbetinde koordinat iki modda da engellenir. `MCMATE_COORDS_GAME_CHAT` değeri yalnız `1`, `true`, `yes` ya da `on` ise izin verir. | Eski okuma: eklenti modunda eksik ayar koordinata izin verir; `0` dışındaki her değer de izin verir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_HOURLY_HUMAN=0` | Saatlik oyuncu sınırında yalnız botun kendi etkinliği durur; arkadaş istekleri daha yüksek sınıra kadar sürer. | İlk sınır saat penceresinin kalanında her şeyi durdurur. |
| `MCMATE_RUNTIME_POLICY=0` | Oyun saatleri, günlük ve aylık bütçeler ve güvenli bölgeler çalışma anında uygulanır. | Uygulanmaz (uyarı yine yazılır). |
| `MCAI_SETTLE_REMINDER_LEGACY=1` | Bot durduktan hemen sonra bir ek konum paketi gönderir; böylece sunucu ile bot, botun durduğu konusunda aynı değeri taşır. | Ek paket yok; sonraki konum, vanilla istemcideki gibi saniyede bir yapılan olağan güncellemeyle gider. |

## Bütçeler, oturumlar ve günlükler

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_PLAYER_MAX_TURNS=0` | Bir oyuncu turu `session.maxTurnsPerQuery` model gidiş gelişinden sonra biter (ayarsızsa 200). | Eskisi gibi sınır yok. |
| `MCMATE_BUDGET_MIDTURN=0` | Günlük ve aylık bütçeler tur sürerken de denetlenir (model çağrısı başına tahmini maliyet). | Yalnız biten turlar sayılır. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_BUDGET_BOOK_ESTIMATE=0` | Sonuç gelmeden biten turun (durdurulan, sınırda kesilen, hatayla biten) tahmini maliyeti harcama defterine yazılır. | Tahmin yazılmaz; böyle bir tur defterde iz bırakmaz. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_BUDGET_CHECK_FAIL_OPEN=1` | Tur sırasındaki bütçe denetimi hata verirse tur kesilir ve denetim yeniden çalışana kadar ücretli turlar bekler. | Hata günlüğe yazılır, tur sürer. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_LEDGER_LOCK=0` | Süpervizör ve eklenti modundaki olay merkezi harcama defterini bir kilit dosyası altında yazar. | Kilit dosyası yok. Her yazma yine önce dosyayı yeniden okur, ama aynı anda yazan süreçler (süpervizör ve olay merkezi ya da aynı kurulumda iki süpervizör) birbirinin tutarını kaybedebilir: toplam olduğundan düşük çıkabilir ve bir bütçe aşılabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_LEDGER_BAK_RESTORE=0` | `data/spend-ledger.json` yoksa ve `spend-ledger.json.bak` okunabiliyorsa toplamlar o kopyadan başlar ve sahip `data/spend-ledger.json.hold` dosyasını silene kadar ücretli tur kapalı kalır. | Eksik dosya boş defter sayılır. |
| `MCMATE_BUDGET_NOTICE_LEGACY=1` | Sınır bildiriminin iki metni vardır: ortak kanal için tutarsız kısa metin, sahibe özelden tutarlı metin. | Ortak kanalda tutarı içeren tek metin. |
| `MCMATE_OWNER_DM_CAPS_CHECK=0` | Tutarları içeren sahip metni yalnız `/health` cevabında özel mesaj yeteneğini bildiren ses köprüsüne gönderilir; eski köprüyle ya da cevap yokken yalnız kısa genel metin gider. | Denetim yok: eski köprü sahip metnini ortak kanala yazar. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_HOURLY_FLUSH_LEGACY=1` | Saatlik sınır ayarlıyken saatlik sayaçlar her kayıttan sonra kaydedilir. | 25 kayıtta ya da 60 saniyede bir kaydedilir. |
| `MCMATE_HOURLY_LOAD_LEGACY=1` | Kayıtlı saatlik sayaçlar yalnız her değer negatif olmayan bir sayıysa yüklenir; bozuk içerik günlükte bildirilir. | Dosya denetimsiz yüklenir; bozuk içerik sessizce sıfırdan sayılır. |
| `MCMATE_ADVISOR_LATE_COST_LEGACY=1` | Başarısız olan ya da iptal edilen danışman çağrısının maliyeti, sağlayıcı bildirirse yine kaydedilir. | Yalnız zaman aşımına uğrayan çağrının maliyeti kaydedilir. |
| `MCMATE_PLUGIN_ADVISOR_RESERVE=0` | Eklenti modu: danışmanın maliyeti çağrıdan önce ayrılır, zaman aşımına uğrayan çağrı sayılır. | Ayırma yok; zaman aşımına uğrayan çağrı sayılmaz. |
| `MCMATE_ADVISOR_ROLE_FALLBACK=1` | Danışman rolü çözülemiyorsa (örneğin tanımsız bir sağlayıcı kimliği) hiç danışman çağrısı yapılmaz. | Danışman makinenin varsayılan Claude girişine düşer; bu, farklı ve ücretli bir hesap olabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_IDENTITY_TRAP=0` | Anahtarla kurulu olduğu halde cevapları abonelik girişi gösteren oyuncu durdurulur ve sahibe haber verilir. | Denetim yok. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_IDENTITY_MODE_LEGACY=1` | `baseUrl`'i ve Claude abonelik girişi olan, anahtarsız ve `MCMATE_CLAUDE_CONFIG_DIR=home` ile çalışan oyuncu abonelik oyuncusu sayılır; yanlış giriş tuzağı ona dokunmaz. | `baseUrl`'i olan her oyuncu anahtarlı oyuncu sayılır; bu kurulumda tuzak ilk kota okumasında oyuncuyu durdurur. |
| `MCMATE_SESSION_CONTEXT_CHECK=0` | Kayıtlı oyuncu oturumu yalnız oluşturulduğu bağlamda sürdürülür. | Sürdürme kararı yalnız klasöre, modele ve döküme bakar. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_LOG_FILTER_LEGACY=1` | `privacy.persistModelTranscripts` `false` iken günlük satırları yalnız sabit bir listedeki alanları tutar. | Eski süzgeç: bilinen metin alanları silinir, geri kalan her şey yazılır. |
| `MCMATE_HARNESS_HOOK_THROW=1` | Harness oyuncuları: hata veren bir izin kancası araç çağrısını reddeder. | Hata eskisi gibi istisna olarak yükselir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_NAME_FILE_LEGACY=1` | Botun oyun içi adı önce `data/minecraft-name.txt` dosyasından okunur (`mcmate login` yazar). | Yalnız eski yerler okunur. |
| `MCMATE_NOTES_ROOT_PREFIX=0` | Not klasörünün kendi yolunun sonuyla başlayan bir not yolu (model yolu daha yukarıdan yazmıştır) not klasörünün içindeki yol olarak okunur. | Yol yazıldığı gibi kullanılır. |

## Ses ve sohbet kanalları

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_TTS_EDGE_FALLBACK=1` | Yerel yazıdan konuşmaya hata verirse cevap yazıyla gönderilir. | Servis çevrimiçi `edge-tts` sesine düşer: cevap metni çevrimiçi bir Microsoft servisine gider. |
| `MCMATE_TTS_ACCEPT_ANY=1` | Köprü metni yalnız kendini mcmate'in servisi olarak tanıtan bir yazıdan konuşmaya servisine gönderir. | O adreste `/health` cevaplayan her servis kabul edilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_STT_REQUIRED=1` | Yerel konuşmadan yazıya modeli yoksa köprü ses girişi kapalı olarak açılır. | Model yoksa köprü kapanır. |
| `MCMATE_VOICE_KWS_FALLBACK=text` | Bulut konuşmadan yazıya, `kws` uyandırma kipi ve uyandırma modeli yok: bulut sağlayıcı dinleme için kullanılmaz. | Kanaldaki bütün konuşma, bulut dahil seçili sağlayıcıya gider. |
| `MCMATE_VOICE_BUDGET_RESERVE=0` | Bulut ses çağrısının maliyeti çağrıdan önce ayrılır, belirsiz bitişler sayılır. | Yalnız geçmiş toplam denetlenir; bir çağrı sınırı aşabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_VOICE_CANCEL_COUNTS=0` | İsteği gittikten sonra iptal edilen bulut ses çağrısı tahmini fiyatıyla sayılır. | İptal edilen hiçbir çağrı toplama girmez. |
| `MCMATE_VOICE_LEDGER_PROBE=0` | Sınır ve bulut sağlayıcı varken köprü açılışta ses maliyet defterinin yazılabildiğini sınar. | Arıza ancak ilk bulut çağrısı kaydedilirken görünür. |
| `MCMATE_LEDGER_FAIL_OPEN=1` | Bozuk ya da yazılamayan harcama defteri ya da ses maliyet defteri, bütçe ayarlıyken sınırladığı şeyi (ücretli turlar, eklenti modundaki danışman, bulut ses) durdurur ve `mcmate doctor` çıktısında hatadır. | Bozuk defter boş sayılır ve üstüne yazılır, yazma hataları yok sayılır, `mcmate doctor` yalnız uyarır. |
| `MCMATE_VOICE_CLOUD_ALLOW_HTTP=1` | `voice.cloud.endpoints` adresleri `https` kullanmalıdır (düz `http` yalnız loopback için). | Her adres kabul edilir. |
| `MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS=1` | Bulut ses isteği yönlendirmeyi izlemez: cevap hata sayılır ve o istek yerel modellerle çalışır. | Yönlendirmeler izlenir; anahtar ve ses yeni adrese yeniden gönderilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_BRIDGE_URL_ALLOW_HTTP=1` | `voice.bridge.url` `https` ya da loopback adresinde düz `http` kullanmalıdır; süpervizör `/say` anahtarını başka adrese göndermez. | Her `http` adresi kabul edilir ve anahtar oraya gönderilir. Adresteki kullanıcı adı ya da parola yine reddedilir. |
| `MCMATE_TELEGRAM_SEND_RETRY=0` | Telegram'ın "çok fazla istek" cevabı, Telegram'ın istediği kısa beklemeden sonra bir kez yeniden denenir. | Yeniden deneme yok; cevap başarısız olarak bildirilir. |
| `MCMATE_VOICE_WARM_ON_JOIN=0` | Yerel ses modelleri biri ses kanalına girince yüklenir. | İlk konuşmada yüklenir. |

## Başlatma, durdurma ve komut satırı

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_START_KEEP_BRIDGE=1` | Ön plandaki `mcmate start`, süpervizör çıkınca kendi başlattığı ses köprüsünü durdurur. | Köprü çalışmaya devam eder. |
| `MCMATE_BRIDGE_HEALTH_REQUIRED=0` | Canlı ama henüz `/health` cevabını kendi süreç kimliğiyle vermemiş köprü `starting` olarak bildirilir. | `started` olarak bildirilir; süreç kimliği içermeyen `/health` cevabı da kabul edilir. |
| `MCMATE_STOP_WAIT_UNHEALTHY=0` | `mcmate stop`, `/health` cevabı vermeyen (kapanmakta ya da hâlâ açılmakta olan) süpervizöre tam bekleme süresini tanır. | Böyle bir süpervizör hemen durdurulur. |
| `MCMATE_STOP_GRACE_SEC` | Bekleme; güvenli çıkış, oturum özeti ve oturum sonu kancasının toplamıdır, en az 150 saniye. | Verdiğin saniye sayısı (`20` eski değerdir). |
| `MCMATE_CONFIG_CHECK=warn` | Ayarlar şema denetiminden geçmezse süpervizör başlamaz; dosyayı ve alanı yazar. | Hatalar uyarı olarak yazılır ve süpervizör başlar. |
| `MCMATE_CONFIG_UNVALIDATED=1` | Ayar şeması yüklenemiyorsa `mcmate config set` hiçbir şey yazmaz. | Şema denetimi olmadan yazar ve bir not basar. |
| `MCMATE_DOCTOR_VOICE_NODE_LEGACY=1` | `mcmate doctor` Node 24.17'yi yalnız Discord ses kanalı ayarlıysa ister. | Ayarlarda `voice` bölümü olduğunda her zaman ister. |
| `MCMATE_DOCTOR_VOICE_ASSETS=0` | `mcmate doctor` ses satırlarını yazar (voice.stt, voice.kws, voice.tts, voice.cloud). | Satırlar atlanır. |
| `MCMATE_DOCTOR_LEDGER_WRITE_CHECK=0` | Bütçe ayarlıyken `mcmate doctor` harcama defterinin yazılabildiğini de sınar. | Yalnız defterin okunması denetlenir. |
| `MCMATE_LOGS_DELETE_MCP=0` | `mcmate logs --delete` eski MCP sunucusu günlüklerini de siler. | MCP sunucusunun günlükleri kalır. |
| `MCMATE_SESSION_SUMMARY_DIR` | Oturum özetleri, süpervizör günlüğü `MCMATE_SUPERVISOR_LOG` ile taşınmışsa (kapsayıcı imajı bunu yapar) onun yanına, yoksa varsayılan günlük klasörüne yazılır. | Her düzende, adını verdiğin klasör. |
| `MCMATE_BRIDGE_OWNER_WATCH=0` | Ses köprüsü, uğruna başlatıldığı süpervizör ya da olay merkezi yok olunca kendini kapatır. | Köprü durdurulana kadar çalışır. |
| `MCMATE_MCP_STDIN_PIPE=0` | `mcmate mcp`, MCP sunucusundan girişini kapatarak durmasını ister; böylece bot her sistemde oyundan düzgün çıkar. `MCMATE_MCP_STOP_GRACE_SEC` saniye (varsayılan 10) sonra hâlâ canlı olan sunucu durdurulur. | Eski bağlama: durdurma sinyali hemen iletilir. |
| `MCMATE_MCP_STDIN_EXIT=0` | MCP sunucusu giriş borusu kapanınca kapanır (bot oyundan çıkar); harness'ın gittiğini böyle öğrenir. | Girişin sonu yok sayılır; sunucu durdurulana kadar çalışır. |
| `MCMATE_PLUGIN_BRIDGE_REVIVE=0` | Eklenti modu: olay merkezi çalışıyor ama ses köprüsü yoksa `mcmate plugin service start` köprüyü yeniden başlatır. | Komut `running` cevabını verir ve köprüyü kapalı bırakır. |
| `MCMATE_SIGHUP_SHUTDOWN=0` | SIGHUP (kapanan bir terminal ya da kopan bir uzak oturum) süpervizörün güvenli çıkışını SIGINT ve SIGTERM gibi başlatır. | SIGHUP süpervizörü güvenli çıkış olmadan hemen bitirir. |
| `MCMATE_MS_CACHE_LEGACY=1` | Microsoft hesabı: botun MCP sunucusu `mcmate login`'in yazdığı giriş önbelleğini açar: klasör `MCMATE_MS_CACHE_DIR`, yoksa `server.microsoftLogin.cacheDir`, yoksa `data/ms-cache/` (göreli klasör kurulum klasörüne görelidir), dosya adları `server.username` değerinden, o da yoksa sabit bir varsayılandan. | Eski klasör ve dosya adları; bunlar `mcmate login`'in yazdığı önbelleği bulamayabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_AUTO_MODEL_LEGACY=1` | Anthropic API anahtarı ya da Claude girişi (claude-agent) kullanan bir rolün `model: "auto"` değeri, oyuncu ya da danışman başlamadan bir model kimliğine çevrilir: önbellekteki model listesinin (`mcmate models`) önerisi, yoksa rolün varsayılanı (oyuncu için `claude-haiku-5-5`, danışman için `claude-sonnet-5-5`). Süpervizör logu seçimi yazar. | `auto` olduğu gibi geçer ve Anthropic API onu reddeder. |

## Eklenti modunda olay teslimi

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_WAKER_DEDUPE=0` (harness) | Sınıf 1 eklentisi modele istem göndermeden önce olayı merkezde sahiplenir. | Sahiplenme yok: bir olay modele hem eklentiden hem `wait_for_events` üzerinden ulaşabilir. |
| `MCMATE_WAKER_CLAIM_EPOCH=0` (harness) | Merkeze giden istekler merkezin başlangıç kimliğini taşır; böylece önceki bir başlangıcın olay numaraları karışmaz. | Bu alan olmadan eski istek biçimi. |
| `MCMATE_WAKER_LEASE=0` (harness) | Eklenti kısa bir kira alır, istem gittikten sonra onaylar, vazgeçince olayı bırakır. | Olay, istem gitmeden önce teslim edilmiş sayılır (kira yok, onay yok). |
| `MCMATE_WAKER_RETRY=0` (harness) | Başarısız istem en çok 5 kez yeniden denenir. Sonra eklenti olayı merkezde bırakır (`wait_for_events` teslim edebilir) ve 30 saniyede bir denemeyi sürdürür. | Yeniden deneme ve bırakma yok. |
| `MCMATE_WAKER_GIVE_UP_DROP=1` (harness) | 5 başarısız denemeden sonra eklenti olayı kendi kuyruğunda tutar: 30 saniyede bir ve sıradaki olay gelince bir deneme daha yapar. | Olay beşinci denemeden sonra eklentinin kuyruğundan atılır ve `wait_for_events`'e bırakılır; eklenti olay teslim ederken model onu çağırmadığı için olay teslim edilmeden kalabilir. |
| `MCMATE_HUB_EPOCH_RESET=0` | Merkez, önceki bir başlangıçtan kalma imleçle gelen istemciye hemen baştan başlamasını söyler. | Eski uzun yoklama cevabı; böyle bir istemci bekler. |
| `MCMATE_HUB_IDLE_EXIT_MIN` | Hiçbir eklenti ya da MCP sunucusu 30 dakika boyunca olay istemezse olay merkezi kapanır; başlattığı köprü de kapanır. | Başka bir dakika sayısı; `0` hiçbir zaman (eski davranış). |
| `MCMATE_HUB_CLAIM_REQUIRE_EPOCH=1` | Başlangıç kimliği olmayan sahiplenme kabul edilir (eski eklentiler çalışmaya devam eder). | Sıkı kip: böyle bir sahiplenme kayıt açmaz; eski bir eklenti artık çift teslimi önlemez. |
| `MCMATE_PLUGIN_HUB_LEGACY=1` | MCP sunucusu merkeze başlangıç kimliğini gönderir, sıfırlama cevabına uyar ve başka bir tüketicinin elindeki olayları saklar. | MCP sunucusunun merkez istemcisinin eski istekleri. |
| `MCMATE_WAIT_LEGACY=1` | Sınıf 1 harness'lar turunu bitirir; bir eklenti merkezi yokluyorken `wait_for_events` hemen döner. | `wait_for_events` her zaman bekler ve teslim sahiplenmesi yoktur. |

## Minecraft bilgi kütüphanesi

Kütüphanenin ne olduğu ve nasıl indirildiği: [Minecraft bilgi kütüphanesi](knowledge.tr.md).

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_KNOWLEDGE_OFFLINE=1` | Yerel kütüphanede bir soruya uyan hiçbir şey yoksa `minecraft_lookup` uyan bir minecraft.wiki sayfasını çeker ve saklar. | Araç yalnız yerel kütüphaneden cevap verir ve wiki'ye hiç bağlanmaz; notları çevrim içi çekmenin kapalı olduğunu söyler. `mcmate knowledge update` ve `minecraft_library_add`'e verilen bir wiki adresi yine ağa çıkar. |
| `MCMATE_DOCTOR_KNOWLEDGE=0` | `mcmate doctor` kütüphane satırlarını yazar (`knowledge.game`, `knowledge.wiki`). | Satırlar atlanır. |
| `MCMATE_KNOWLEDGE_DIR` | Kütüphane kurulum klasöründeki `data/knowledge/` klasörüdür. | Verdiğin klasör; göreli yol kurulum klasörüne görelidir. Kurulum klasörünün dışındaki bir klasör Colab anlık görüntülerine girmez. |
| `MCMATE_JAVA` | Oyun verisi üreteci, `--java` başka bir program vermedikçe `PATH`'teki `java`'yı çalıştırır. | `--java` verilmediğinde verdiğin Java programı. |

## Güncelleme bildirimi

`mcmate start`, `mcmate status` ve `mcmate doctor` son sürümü denetler; seninki eskiyse tek satır yazar (bkz. [Güncelleme](setup.tr.md#güncelleme)). Aşağıdaki anahtarlardan biri tanımlıysa, CI'da ya da testte çalışıyorsan otomatik denetim kapanır. `mcmate update` açık bir istektir ve bunları yok sayar.

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_NO_UPDATE_CHECK=1` | Güncelleme bildirimi açıktır: günde en çok bir istek, en çok 2 saniye, çevrim dışıyken sessiz. | Kapalı. Boş, `0`, `false`, `no` ve `off` dışındaki her değer sayılır. Kurulumun `.env` dosyası da okunur. |
| `NO_UPDATE_NOTIFIER` | Güncelleme bildirimi açıktır. | Boş olmayan her değerle kapalı (öteki komut satırı araçlarının kullandığı ad). |

Denetim ayrıca `CI` tanımlıysa (boş değil, `false` ya da `0` değil), `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `BUILD_NUMBER`, `RUN_ID` ya da `TF_BUILD` tanımlıysa ve testlerde (`NODE_TEST_CONTEXT` tanımlı ya da `NODE_ENV=test`) kendiliğinden kapalıdır.

## Kaldırılan anahtarlar

Bu anahtarlar yalnız 0.1.0 sürümünden önceki davranışı geri getiriyordu ve artık okunmuyor. Biri hâlâ tanımlıysa mcmate başlangıçta onun için bir uyarı satırı yazar ve varsayılanı kullanır.

| Anahtar | Artık |
|---|---|
| `MCMATE_STOP_GATE` | Dur kapısı hep açıktır. |
| `MCMATE_STOP_GATE_ANY_MESSAGE_OPENS` | "Dur"dan sonra eylemleri yalnız doğrulanmış bir kişinin yeni isteği geri verir. |
| `MCMATE_STOP_TO_MODEL` | "Dur" her zaman modelsiz işlenir. |
| `MCMATE_STOP_LEGACY` | Süpervizör ortak dur kuralını kullanır. |
| `MCMATE_STOP_WORDS_LEGACY` | Ses köprüsü ortak dur kuralını kullanır. |
| `MCMATE_BRIDGE_STOP_RAW_TEXT` | Köprü süpervizöre yalın "dur" sözünü gönderir. |
| `MCMATE_BRIDGE_STOP_AFTER_COMMANDS` | "Dur" ses ve yazı komutlarından önce denetlenir. |
| `MCMATE_BRIDGE_LEGACY_ORDER` | Köprü "dur"u önce işler. |
| `MCMATE_GAME_COMMAND_TEXT_LEGACY` | Oyun içi istekler oyuncunun kendi mesajından okunur. |
| `MCMATE_STOP_QUEUE` | "Dur", gönderenin kuyruktaki isteklerini düşürür. |
| `MCMATE_STOP_QUEUE_CHAT` | "Dur", sohbet kanalından kuyruğa giren istekleri de düşürür. |
| `MCMATE_BRIDGE_STOP_UNVERIFIED_OK` | Süpervizörün doğrulamadığı bir "dur" başarısız sayılır. |
| `MCMATE_PLUGIN_GUARD_STEPS_LEGACY` | İç içe adımları olan bir `run_skill` çağrısı eylem sayılır. |
| `MCMATE_PERMISSION_WINDOW_LEGACY` | `grant_permission` ve eşya verme yalnız, kendi isteği çalışan model turunun parçası olan ve en çok 5 dakika önce gelmiş doğrulanmış bir kişi adına kabul edilir; selam, "dur" ve "oyundan çık" sayılmaz. |
| `MCAI_PERMISSION_WINDOW_LEGACY` | Eklenti modu: `grant_permission` için izni verenin son 5 dakikada Discord'dan, sesle ya da bir sohbet kanalından istemiş olması gerekir; oyun içi sohbet sayılmaz. |
| `MCMATE_GAME_GRANT_WINDOW` | Oyun içi fısıltı ya da anma `grant_permission` ve eşya verme penceresini hiçbir zaman açmaz. |
| `MCMATE_LOCKS_LEGACY_SHAPES` | İzin kilitleri `run_skill`'in kabul ettiği her girdi biçimini okur. |
| `MCMATE_COMPOSITE_LOCKED_STEPS` | Öğrenilmiş ya da üretilmiş bir bileşik beceri, bir kilidin karar verdiği adımı içeremez. |
| `MCMATE_GUEST_TOOLS_LEGACY` | Yalnız bir misafirin istediği tur yalnız sohbet araçlarını kullanabilir (`permissions.guests` `basic` ise salt okunur durum araçlarını da). |
| `MCMATE_ROLE_GATE_ADVISOR` | Rol izinleri `advisor` ve `research` uygulanır. |
| `MCMATE_APPROVAL_PLAN_BIND` | Onay ya da takip mesajı danışmanın geçerli planına bağlanır; yeni danışman çağrısı başlatmaz. |
| `MCMATE_EVENT_NO_KEY` | Süpervizör `POST /event` ve `POST /shutdown` isteklerini yalnız yerel olay anahtarı `x-mcmate-event-key` başlığındaysa kabul eder. |
| `MCMATE_SAY_REQUIRE_KEY` | Köprü `POST /say` isteğini yalnız yerel olay anahtarı `x-mcmate-event-key` başlığındaysa kabul eder. |
| `MCMATE_START_FULL_ENV` | `mcmate start` süpervizöre yalnız bir rolün kullandığı sağlayıcıların anahtarlarını verir. |
| `MCMATE_BRIDGE_FULL_ENV` | Ses köprüsü yalnız açık kanalların token'larını ve seçilen ses sağlayıcısının anahtarlarını alır. |
| `MCMATE_HUB_FULL_ENV` | Eklenti modu: olay merkezi yalnız danışman sağlayıcısının anahtarını alır. |
| `MCMATE_MCP_ENV_LEGACY` | MCP sunucusu yalnız kendi ayarlarını ve mcmate'in yerel olay anahtarlarını alır. |
| `MCMATE_TTS_FULL_ENV` | Yerel yazıdan konuşmaya süreci yalnız Python ve model önbelleği değişkenlerini alır. |
| `MCMATE_SERVICE_HOOK_FULL_ENV` | Eklentinin servis kancası harness'ın API anahtarlarını mcmate servisine hiçbir zaman geçirmez. |
| `MCMATE_CHILD_HOST_ENV` | Masaüstü uygulamasının, editör eklentisinin ya da uzak oturumun bıraktığı işaretçi değişkenler ve Claude alt sürecini başka bir sağlayıcıya ya da girişe geçirecek değişkenler alt süreçlere hiçbir zaman geçirilmez. |

## Yeniden adlandırılanlar

Bu değişkenlerin artık İngilizce adları var. Eski ad sonraki sürüme kadar çalışmaya devam eder: yalnız eski ad tanımlıysa mcmate başlangıçta onun için bir uyarı satırı yazar ve değerini kullanır. İkisi de tanımlıysa yeni ad geçerlidir. Yerel anahtar başlıkları da aynı biçimde yeniden adlandırıldı: `x-mcai-olay` artık `x-mcmate-event-key`, `x-mcai-iptal` artık `x-mcmate-cancel-key`. Bu sürümde sunucular eski başlığı da kabul eder (bir uyarı satırıyla) ve mcmate ikisini birden gönderir.

| Eski ad | Yeni ad |
|---|---|
| `MCAI_OLAY_ANAHTARI` | `MCMATE_EVENT_KEY` |
| `MCAI_IPTAL_ANAHTARI` | `MCMATE_CANCEL_KEY` |
| `MCAI_OLAY_URL` | `MCMATE_EVENT_URL` |
| `MCAI_LOG_DIR` | `MCMATE_LOG_DIR` |
| `MCAI_STATE_FILE` | `MCMATE_STATE_FILE` |
| `MCAI_OTURUM_ETIKETI` | `MCMATE_SESSION_LABEL` |
| `MCAI_GERCEK_IZIN` | `MCMATE_REAL_SERVER_PERMIT` |
| `MCAI_BAGLANTI_KILIDI` | `MCMATE_CONNECTION_LOCK` |
| `MCAI_GUVENLI_CIKIS` | `MCMATE_SAFE_QUIT` |
| `MCAI_GUVENLI_CIKIS_KAPANIS_SN` | `MCMATE_SAFE_QUIT_CLOSE_SEC` |
| `MCAI_SAVAS_ETIKETI_SN` | `MCMATE_COMBAT_TAG_SEC` |
| `MCAI_KENDI_CIKIS` | `MCMATE_SELF_QUIT` |
| `MCAI_KENDI_CIKIS_BUTCE` | `MCMATE_SELF_QUIT_BUDGET` |
| `MCAI_KENDI_CIKIS_PENCERE_SN` | `MCMATE_SELF_QUIT_WINDOW_SEC` |
| `MCAI_KENDI_CIKIS_KRITIK` | `MCMATE_SELF_QUIT_CRITICAL` |
| `MCAI_KENDI_CIKIS_BEKLE_SN` | `MCMATE_SELF_QUIT_WAIT_SEC` |
| `MCAI_SETBACK_OLAY` | `MCMATE_SETBACK_EVENT` |
| `MCAI_SETBACK_BEKCI` | `MCMATE_SETBACK_GUARD` |
| `MCAI_SETBACK_YOKLAMA` | `MCMATE_SETBACK_POLL` |
| `MCAI_SETBACK_SU_CIKIS` | `MCMATE_SETBACK_WATER_EXIT` |
| `MCAI_SETBACK_SU_REFLEKS_ESKI` | `MCMATE_SETBACK_WATER_REFLEX_LEGACY` |
| `MCAI_SESSIZLIK_SU_DELME` | `MCMATE_LOGIN_QUIET_WATER_ESCAPE` |
| `MCAI_LOOK_DEBUG_HALKA` | `MCMATE_LOOK_DEBUG_RING` |
| `MCAI_LOOK_DEBUG_SENKRON` | `MCMATE_LOOK_DEBUG_SYNC` |
| `MCAI_YEMEK_PISIR` | `MCMATE_FOOD_COOK` |
| `MCAI_YEMEK_ESKI` | `MCMATE_FOOD_LEGACY` |
| `MCAI_SPIDER_ESIK_ESKI` | `MCMATE_SPIDER_THRESHOLD_LEGACY` |
| `MCAI_SOHBET_BASTIRMA_ESKI` | `MCMATE_CHAT_SUPPRESS_LEGACY` |

## Güvenliği etkileyen eski anahtarlar

Bu anahtarlar 0.1.0 sürümünden eskidir. Tablo; kimin bottan ne isteyebileceğine, "dur" ve "oyundan çık" sözlerine, harcamaya ya da neyin nereye gönderildiğine ilişkin bir denetimi kapatan ya da gevşeten eski anahtarları listeler; biri (`MCMATE_PROTECT_MOVE_LEGACY=1`) bir denetimi yalnız sıkılaştırır. Tabloda olmayan eski anahtarlar teşhis, ölçüm ya da ince ayar anahtarlarıdır (konuşma tanıma, danışman, model sağlayıcıları) ya da oyun içi davranış kodundandır (hareket, adil oyun, güvenli çıkış); kaynak kodda anlatılır.

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_EMERGENCY_QUIT=0` | Doğrulanmış bir kişinin "oyundan çık"ı modelsiz işlenir: süren iş iptal edilir ve süpervizör kapanır. | Süpervizör bu sözü aramaz; mesaj modele sıradan bir mesaj olarak gider. |
| `MCMATE_NOTIFY_UNVERIFIED_FRIEND=1` | Oyun içi fısıltı ya da anma, yalnız ad arkadaş listesindeyse ve MCP sunucusu gönderenin kimliğini doğruladıysa arkadaş mesajı olarak iletilir. | Ad tek başına yeter: bir arkadaşın adını kullanan oyuncunun mesajı yazı kanalına ve modele iletilir. Model onu yine güvenilmeyen oyun sohbeti olarak işaretli alır. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_PROTECT_MOVE_LEGACY=1` | Güvenli bölgede (`safeZones`) MCP sunucusu kazmayı, blok koymayı ve etkileşimi reddeder; bölgeye yürümek ve bölgeye bakmak serbesttir. | Bölgedeki bir konumu hedefleyen her eylem reddedilir; yürümek ve bakmak da. Anahtar bölgeyi yalnız sıkılaştırır. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCAI_GRIEF_ESYA=0` | Sıkı sunucu profilinde MCP sunucusu, plan ne derse desin lav, ateş ve patlayıcı kullanmayı ya da koymayı reddeder. | Bu denetim yok. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_REQUIRE_GAME_NAME=0` | Uzak bir sunucuda Microsoft hesabıyla süpervizör, hesabın oyun içi adı bilinene kadar başlamaz (adı `mcmate login` yazar); böylece ad, botun asla kullanmaması gereken hesaplarla karşılaştırılabilir. | Ad bilinmeden başlar; bu karşılaştırma o hesap için yapılamaz. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCAI_SERVER_LOGIN_CHAT_LEGACY=1` | Giriş eklentili bir sunucuda bota `/login` ya da `/register` komutunu yalnız sunucudan gelen satırlar gönderttirir; oyuncu sohbeti atlanır ve botun ilk denemesinden önce gelen "yanlış şifre" satırı yok sayılır. | Her satır sayılır: bir oyuncunun sohbet satırı bota komutu gönderttirebilir ya da "yanlış şifre" metniyle girişi sonlandırabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_GATEWAY_BUDGET_GATE=0` | Çeviri geçidinin arkasındaki oyuncu: saatlik oyuncu sınırları (`budgets.player.maxCallsPerHour`, `budgets.player.maxUsdPerHour`) ile günlük ve aylık bütçeler sağlayıcıya giden her çağrıdan önce denetlenir. | Geçit her çağrıyı denetimsiz geçirir. Süpervizörün kendi sayımı kalır: saatlik sınır her model cevabından sonra, bütçeler tur bitince. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_HOURLY_MIDTURN=0` | Saatlik oyuncu sınırı tur sürerken de, her model cevabından sonra denetlenir; her şeyi durduran sınırda süren tur kesilir. | Sınır yalnız tur bitince denetlenir; tek bir uzun tur sınırı aşabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_PLUGIN_BUDGET_LEGACY=1` | Eklenti modu: `wait_for_events` ve `plugin_status` çağrıları saatlik araç çağrısı sınırından ayrı sayılır; bekleyen model eylem hakkını tüketmez. | Her pasif çağrı yeniden saatlik sınıra sayılır; bekleyen model kendi sonraki eylemini kilitleyebilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_RESEARCH_DNS_FAIL_OPEN=1` | Araştırmacının web isteği, alan adı çözülemezse, boş çözülürse ya da 3 saniye içinde çözülmezse reddedilir. | Böyle bir adres bu denetimde artık reddedilmez (yerel ya da özel adrese çözülen ad yine reddedilir). Geç çözülen bir ad o zaman yerel bir adrese ulaşabilir: yalnız teşhis için. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_GROUP_VOICE_ANYONE=1` | Bir sohbet kanalının grup sohbetinde ses notu yalnız göndereni ayarlardaki bir kişiyse (`people[].identities`) yazıya çevrilir; diğer üyelerin ses notları düşürülür. | Her üyenin ses notu konuşmadan yazıya gider. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_TELEGRAM_CAPTURE_NO_CODE=1` | Telegram ayarlarında `ownerCapture` açıkken ve izinli kullanıcı henüz yokken bot yalnız `/start` ile birlikte tek kullanımlık kodu gönderen hesabı bağlar. Kod `MCMATE_TELEGRAM_CAPTURE_CODE` değeridir; o yoksa terminale yazılan rastgele bir koddur. | Kod yok: bota `/start` gönderen ilk hesap bağlanır ve ardından bota yazabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_TELEGRAM_API_BASE` | Ayarsız: Telegram kanalı `https://api.telegram.org` ile konuşur. | Bir URL: her Bot API isteği onun yerine o adrese gider ve her istek bot token'ını taşır. Yalnız `https` kabul edilir, ya da loopback adresinde `http`. Testler ve yerel bir vekil sunucu içindir. |
| `MCMATE_KEEP_NEWLINES=1` | Sohbet kanalından gelen mesajdaki satır sonları boşluğa çevrilir; böylece bir mesaj, başka bir gönderenin satırı gibi görünen bir satır içeremez. | Satır sonları korunur. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_REPLY_FALLBACK_DISCORD=1` | Sohbet kanalından gelen isteğin cevabı o sohbete döner. Kanal çalışmıyorsa, ya da isteğin süresi dolmuşsa ve cevap bir sohbet adı vermiyorsa cevap reddedilir. | Eski davranış: böyle bir cevap Discord'a düşer; özel bir sohbet için yazılmış metin ortak kanala yazılabilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |
| `MCMATE_WINDOW_EXTEND=1` | Uyandırma kelimesinden sonra bir kişinin konuşması sabit bir süre bota yönelik sayılır; bu pencere içindeki konuşma pencereyi uzatmaz. | Pencere içindeki her cümle pencereyi yeniden başlatır; ses kanalındaki kişiler arasındaki bir konuşma modele gitmeye devam edebilir. Kullanımdan kalkıyor: sonraki sürümde kaldırılacak. |

## Katkıcılar için araçlar

| Anahtar | Varsayılan | Anahtarla |
|---|---|---|
| `MCMATE_LEAK_GATE_WALK=1` | `tools/leak-gate.mjs` git'in bildiği dosyaları okur. | Onun yerine klasörü yürür (yok sayılan dosyalar da okunur). |
| `MCMATE_LEAK_GATE_NO_COMPOUND=1` | `tools/leak-gate.mjs` bileşik bir ada atanmış gizli değerleri (ortam biçimli satır, tırnaklı alan) ve bearer başlıklarını da bildirir. | Bu iki kural kapanır; sağlayıcı anahtarı kalıpları açık kalır. |
| `MCMATE_LEAK_GATE_EXT_ONLY=1` | Sızıntı kapısı, uzantısı listesinde olmayan küçük metin dosyalarını da okur. | Yalnız listedeki uzantıları taşıyan dosyalar okunur. |
| `MCMATE_REF_GATE_NO_MOVED=1` | `tools/ref-gate.mjs`, adı değişmeden taşınmış bir paket klasörüne kökten yapılan başvuruları bildirir. | Bu kural kapanır. |
| `MCMATE_VENDOR_FETCH_ATTEMPTS` | `npm run vendor:stack` her arşiv indirmesini 3 kez dener. | `1` ile `10` arası deneme (`1` = yeniden deneme yok). |
