// mc-ai Discord ses köprüsü (bot hesabı; selfbot YOK).
// Ses kanalını dinler -> kişi başı opus çöz -> 16k mono -> enerji tabanlı cümle sonu -> yerel STT ->
// uyandırma kelimesi / konuşma penceresi -> "tamam, bakıyorum" + POST 47811/event.
// 127.0.0.1:47812 -> POST /say (TTS 47813 -> ses kanalı, isteğe göre yazılı kanal), GET /health.
//
// Ses kanalına giriş/çıkış (KARARLAR.md): açılışta kanala girilmez; doğrulanmış arkadaş yazıyla "gel/sese gel" deyince
// yazanın ses kanalına (seste değilse ayardaki kanala) girilir; kanalda insan kalmayınca ~30 sn sonra ve
// "sesten çık" ile çıkılır (src/voice-channel.js, src/voice-command.js). Sesten çıkmak oyundan çıkmak değildir.
//
// Kullanım: node src/bridge.js [--kayit] [--discordsuz] [--sese-gir] [--stt seda-v0.2]
//   --kayit      : (debug) cümle seslerini ses/kayitlar/ altına WAV olarak yazar. Varsayılan KAPALI.
//   --discordsuz : Discord'a bağlanmadan yalnız STT + HTTP API (yerel deneme).
//   --sese-gir   : açılışta ayardaki ses kanalına gir (eski davranış; ayar: acilistaSeseGir).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { ayarlariYukle, birincilUyandirma, ikincilUyandirma, tokenOku, sorulariYaz, soruMetni, SES_KOK, SES_VERI, MCAI_KOK, botAdiVaryantlari } from './config.js';
import { SttMotoru, modelYollari, MODELLER, MODEL_KOK } from './stt.js';
import { SttIsci } from './stt-client.js';
import { TembelStt } from './lazy.js';
import { TtsYonetici, venvPython, ttsBetigi } from './tts-manager.js';
import { voiceReadiness, sttStartupPlan } from './model-files.js';
import { feedbackTextsFor } from './feedback-text.js';
import { yerelSaglayici } from './voice-providers/local.js';
import { saglayiciKur, saglayiciPlani } from './voice-providers/index.js';
import { KwsIsci, TembelKws } from './kws-client.js';
import { KWS_MODELLER, VARSAYILAN_KWS_MODELI, anahtarDosyasiYaz, anahtarIfadeleri, kwsAdlari, kwsModelVarMi } from './kws.js';
import { SesKapisi, wakeModu, KwsDevre, kwsYedekKipi, recogniserWithoutSpotter } from './wake-gate.js';
import { KanalIsitici, kanalIsitmaAcikMi, bosKanalBekleme, insanSay, birSaniyeErtele, BIR_SANIYE_ERTELEME_MS } from './presence-warm.js';
import { ipucuKelimeleri, kisilerdenAdlar, hotwordDosyasiYaz } from './hints.js';
import { sttDuzelt } from './text.js';
import { settingsOf, sttCorrections, peopleHints, sttHints, voiceMemoryMode, wakeSettings, voiceLanguage, voiceProvider } from './settings.js';
import { CumleBolucu, stereo48kTo16kMono, wavYaz } from './audio-pcm.js';
import { KonusmaPenceresi, karar, sozKarari, olayGonder, olayAnahtari } from './event.js';
import { SoylemeKuyrugu, wavToDiscordPcm, oynaticidaCal, pcmSureMs } from './speak.js';
import { apiSunucusu, DM_USER_ID, BRIDGE_CAPS } from './http-api.js';
import { hizliCevapDene, cevabiKuyrugaAl, niyetBul } from './quick-reply.js';
import { discordTextFilter, discordCoordinatesAllowed } from './coords.js';
import { istekIsle, yeniIstekId, zamanSatiri } from './request-flow.js';
import { kimlikBul } from './discord-identity.js';
import { SesKanali } from './voice-channel.js';
import { SesKomutlari } from './voice-command.js';
import { uyandirmaCikar } from './text.js';
import { buildGateway, discordEnabled } from './channels/index.js';
import { createDiscordAdapter } from './channels/discord.js';
import { transcribeOggOpus } from './channels/voice-note.js';

const arg = new Set(process.argv.slice(2));
const argDeger = (ad) => { const i = process.argv.indexOf(ad); return i > 0 ? process.argv[i + 1] : undefined; };
const KAYIT = arg.has('--kayit');
const DISCORDSUZ = arg.has('--discordsuz');
const ACILISTA_SESE_GIR = arg.has('--sese-gir');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), '[ses]', ...a);
const uyar = (...a) => console.error(new Date().toISOString().slice(11, 19), '[ses] HATA:', ...a);

// A05-9: beklenmeyen hata -> logla ve çık (belirsiz durumda sürdürmek riskli; yeniden başlatmayı bekçi yapar).
let cikiliyor = false;
function olumculHata(tur, e) {
  if (cikiliyor) return;
  cikiliyor = true;
  uyar(`${tur}: ${e?.stack ?? e?.message ?? e}`);
  setTimeout(() => process.exit(1), 200).unref();
}
process.on('uncaughtException', (e) => olumculHata('yakalanmamış hata', e));
process.on('unhandledRejection', (e) => olumculHata('yakalanmamış Promise reddi', e));

const ayarlar = ayarlariYukle();
if (argDeger('--stt')) ayarlar.sttModeli = argDeger('--stt');
if (argDeger('--supervisor-url')) ayarlar.supervisorUrl = argDeger('--supervisor-url'); // test: sahte alıcı
if (argDeger('--api-port')) ayarlar.apiPort = Number(argDeger('--api-port')); // test: boş port
if (argDeger('--tts-url')) ayarlar.ttsUrl = argDeger('--tts-url'); // test/ölçüm: ayrı TTS portu

// Task 14 item 2: channels.discord.enabled === false → bridge runs without Discord (Telegram / web panel only).
const DISCORD_AKTIF = !DISCORDSUZ && discordEnabled(settingsOf(ayarlar));

// ---- 1) Token ve ID kontrolü (STT'yi yüklemeden önce: hızlı ve net hata) ----
let token = null;
if (DISCORD_AKTIF) {
  token = tokenOku(ayarlar);
  const eksikId = ['guildId', 'sesKanaliId', 'yaziKanaliId'].filter((k) => !/^\d{15,22}$/.test(String(ayarlar[k] || '')));
  if (!token || eksikId.length) {
    if (!token) uyar(`Discord bot token'ı yok: ${settingsOf(ayarlar)?.channels?.discord?.tokenEnv || 'DISCORD_TOKEN'} ortam değişkeni boş ve ${ayarlar.tokenYolu} dosyasında DISCORD_TOKEN=... satırı bulunamadı.`);
    // Task 26 (B17a): name the files of this install (resolved root), not a fixed private path.
    // (H2: the settings file that is really in use; a legacy private install without one has its own file under SES_KOK.)
    if (eksikId.length) uyar(`Discord kimlikleri eksik/geçersiz: ${eksikId.join(', ')} (${ayarlar.settingsFile ?? path.join(MCAI_KOK, 'config.json')} içinde channels.discord.*${ayarlar.settingsFile ? '' : `; eski özel kurulumda ${SES_KOK} altındaki ayar dosyası`})`);
    const sAyar = settingsOf(ayarlar);
    const tokenEnvAdi = sAyar?.channels?.discord?.tokenEnv;
    const yazildi = sorulariYaz(ayarlar, soruMetni({
      kok: MCAI_KOK, sesKok: SES_KOK, tokenYolu: ayarlar.tokenYolu, settingsFile: ayarlar.settingsFile ?? null,
      tokenEnv: typeof tokenEnvAdi === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnvAdi.trim()) ? tokenEnvAdi.trim() : 'DISCORD_TOKEN',
      provider: voiceProvider(sAyar), bulutStt: saglayiciPlani({ ayar: sAyar }).bulutStt, wakeMod: wakeModu(sAyar), dil: voiceLanguage(sAyar),
    }));
    uyar(`Gerekenler ${ayarlar.sorularYolu} dosyasına ${yazildi ? 'yazıldı' : 'zaten yazılı'}. Köprü kapanıyor.`);
    process.exit(2);
  }
}

// ---- 2) STT ----
/** A07-1: hotword dosyasını üret (ayarlar.sttIpuclari + arkadaş adları + botun adı varyantları). Hata olursa ipucusuz devam. */
function ipucuDosyasi() {
  if (ayarlar.sttIpucu === false || process.env.MCMATE_STT_HINT === '0') return null;
  try {
    const y = modelYollari(ayarlar.sttModeli);
    if (!y) return null;
    const s = settingsOf(ayarlar);
    const kelimeler = ipucuKelimeleri({
      temel: [...(ayarlar.sttIpuclari ?? []), ...sttHints(s)],
      arkadaslar: [...(ayarlar.kisilerYolu ? kisilerdenAdlar(ayarlar.kisilerYolu) : []), ...peopleHints(s)],
      botAdlari: botAdiVaryantlari(ayarlar),
    });
    const r = hotwordDosyasiYaz({ kelimeler, tokensYolu: y.tokens, hedefYol: y.hotwords });
    log(`STT ipucu listesi: ${kelimeler.length} kelime, ${r.satirlar.length} satır${r.atlanan.length ? `, tokenlanamayan ${r.atlanan.length}` : ''}`);
    return r.yol;
  } catch (e) {
    uyar(`STT ipucu listesi üretilemedi (ipucusuz devam): ${e.message}`);
    return null;
  }
}

// Görev 22 A: bellek kipi. Varsayılan tembel: STT, KWS ve TTS ilk ihtiyaçta yüklenir, voice.idleUnloadMin (vars. 10) dk
// kullanılmazsa bellekten çıkar. Eski (açılışta yükle, hiç kapatma): MCMATE_VOICE_EAGER=1 ya da voice.idleUnloadMin: 0.
const BELLEK = voiceMemoryMode(settingsOf(ayarlar));
// Görev 22 C: voice.provider (vars. local). Bulut STT seçiliyse yerel STT modeli açılışta yüklenmez/denetlenmez (yedek için tembel yüklenir).
const SAGLAYICI_PLANI = saglayiciPlani({ ayar: settingsOf(ayarlar) });
// Görev 20 A31(1): Discord kapalıyken (Telegram / web paneli) STT modeli hemen yüklenmez; model yoksa köprü yine açılır.
// Yalnız Telegram sesli notu gelince tembel yüklenir (yüklenemezse o not boş çıkar). Eski (hep hemen yükle): MCMATE_STT_EAGER=1.
// (Task 26: the decision lives in model-files.js sttStartupPlan, see STT_PLAN below.)
// A07-3: STT varsayılan olarak worker_threads içinde (ana olay döngüsü ve ses çalma tıkanmasın). Eski yol: MCMATE_STT_WORKER=0
const STT_ISCI = ayarlar.sttIsci !== false && process.env.MCMATE_STT_WORKER !== '0';
/** Bir STT motoru açar (işçi hazır olunca çözülür). */
async function sttOlustur() {
  const t0 = performance.now();
  const sttSecenek = { model: ayarlar.sttModeli, threads: ayarlar.sttThreads, hotwordsFile: ipucuDosyasi(), hotwordsScore: ayarlar.sttIpucuSkoru };
  let m;
  if (STT_ISCI) {
    m = new SttIsci({ motor: sttSecenek, log, uyar });
    try { await m.hazir(); } catch (e) { uyar(`STT yüklenemedi: ${e.message}`); await m.kapat().catch(() => {}); throw e; }
  } else {
    m = new SttMotoru(sttSecenek);
  }
  log(`STT hazır: ${m.ad}${m.ipucu ? ` + ipucu (skor ${m.ipucu.skor})` : ''}${STT_ISCI ? ' [worker]' : ' [ana iş parçacığı]'} (${Math.round(performance.now() - t0)} ms, ${m.tanim.lisans})`);
  return m;
}
// Ana iş parçacığı yolunda (MCMATE_STT_WORKER=0) yerel bellek bırakılamaz: boşta kapatma yok.
const stt = new TembelStt({ olustur: sttOlustur, bosSureMs: STT_ISCI ? BELLEK.idleMs : 0, log, uyar });
/** Model dosyaları diskte mi (tembel kipte açılışta yüklemeden denetlenir; eski "STT yüklenemedi -> çık" davranışı). */
function sttDosyalariVar() {
  const m = MODELLER[ayarlar.sttModeli];
  if (!m) return false;
  return [m.encoder, m.decoder, m.joiner, m.tokens].every((f) => existsSync(path.join(MODEL_KOK, m.klasor, f)));
}
// Task 26 (Y15): what is installed for local voice (same helper `mcmate doctor` uses; pure file checks).
const HAZIRLIK = voiceReadiness(settingsOf(ayarlar), MCAI_KOK, { voiceDir: SES_KOK, dataDir: SES_VERI, sttModel: ayarlar.sttModeli });
/**
 * Task 26 (Y15): reason why listening to the voice channel is off, or null. A missing local STT model used to stop the
 * whole bridge (exit 4), and with it the Discord TEXT channel, on every fresh install. Now only voice input is off:
 * text channels, /say and TTS keep working and the reason is in the log and in /health (`voiceInput`).
 * Old behaviour (exit 4): MCMATE_STT_REQUIRED=1.
 */
let SES_GIRISI_KAPALI = null;
// MCMATE_STT_EAGER=1 is itself an old-behaviour switch ("always load at start, exit when it cannot"): it keeps exit 4.
const STT_PLAN = sttStartupPlan({ discordActive: DISCORD_AKTIF, cloudStt: SAGLAYICI_PLANI.bulutStt, eagerMemory: BELLEK.eager, filesPresent: sttDosyalariVar() });
const STT_ZORUNLU = STT_PLAN.required;
function sesGirisiniKapat(neden) {
  if (STT_ZORUNLU) { uyar(`${neden}; köprü kapanıyor (MCMATE_STT_REQUIRED=1 / MCMATE_STT_EAGER=1).`); process.exit(4); }
  SES_GIRISI_KAPALI = neden;
  uyar(`SES GİRİŞİ KAPALI: ${neden}. Yazı kanalları ve /say çalışmaya devam ediyor; ses kanalındaki konuşma dinlenmeyecek. `
    + `Model dosyalarını kurup köprüyü yeniden başlatın (denetim: mcmate doctor).`);
}
if (STT_PLAN.action === 'load') {
  try { await stt.hazir(); } catch (e) {
    if (STT_ZORUNLU) process.exit(4);
    if (!sttDosyalariVar()) sesGirisiniKapat(`STT model dosyaları yok (${ayarlar.sttModeli}; beklenen yer: ${HAZIRLIK.stt.path || path.join(MODEL_KOK, String(ayarlar.sttModeli))})`);
    else uyar(`STT açılışta yüklenemedi (${e?.message ?? e}); ilk sözde yeniden denenecek.`);
  }
} else if (STT_PLAN.action === 'exit' || STT_PLAN.action === 'voice-off') {
  sesGirisiniKapat(`STT model dosyaları yok (${ayarlar.sttModeli}; beklenen yer: ${HAZIRLIK.stt.path || path.join(MODEL_KOK, String(ayarlar.sttModeli))})`);
}
if (KAYIT) {
  mkdirSync(path.join(SES_VERI, 'kayitlar'), { recursive: true });
  log(`UYARI: --kayit açık, cümle sesleri ${path.join(SES_VERI, 'kayitlar')} altına yazılacak (yalnız debug).`);
}

// ---- 3) TTS (Görev 22 A: köprü yönetir) ve önbellekli kısa sesler ----
// Köprü TTS sürecini (ses/tts/sunucu.py) ilk ihtiyaçta kendisi açar, boşta kapatır; adreste zaten çalışan TTS'e
// dokunmaz. Eski (yalnız adresteki TTS'i kullan, hiç açma): MCMATE_VOICE_TTS_MANAGE=0.
const TTS_URL = new URL(ayarlar.ttsUrl);
/**
 * Görev 30: the TTS script keeps its model caches beside itself (tts/server.py: HF_HOME / XDG_CACHE_HOME default to
 * <voice package>/modeller/...). A packaged install moves them to the voice data folder; a value set in the
 * environment still wins (the script only sets defaults). Nothing is added in a checkout.
 */
function ttsModelOrtami() {
  if (SES_VERI === SES_KOK) return {};
  const out = {};
  if (!process.env.HF_HOME) out.HF_HOME = path.join(SES_VERI, 'modeller', 'hf');
  if (!process.env.XDG_CACHE_HOME) out.XDG_CACHE_HOME = path.join(SES_VERI, 'modeller', 'cache');
  return out;
}
const TTS_YONET = process.env.MCMATE_VOICE_TTS_MANAGE !== '0' && ['127.0.0.1', 'localhost'].includes(TTS_URL.hostname);
const tts = new TtsYonetici({
  url: ayarlar.ttsUrl,
  yonet: TTS_YONET,
  bosSureMs: BELLEK.idleMs,
  // Görev 30: the Python environment, its log and the model caches are user data (SES_VERI: the package in a checkout,
  // <root>/data/voice when packaged); the script and the working folder stay in the package.
  python: venvPython(path.join(SES_VERI, 'tts', '.venv')),
  // Task 26 (B2): tts/server.py in the open-source tree, tts/sunucu.py in the private one.
  argumanlar: ['-I', ttsBetigi(SES_KOK), '--threads', '2', '--port', String(TTS_URL.port || 47813), '--ebeveyn-pid', String(process.pid)],
  cwd: path.join(SES_KOK, 'tts'),
  env: { HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '2', PYTHONUNBUFFERED: '1', ...ttsModelOrtami() },
  logYolu: path.join(SES_VERI, 'tts', 'tts.log'),
  hazirOlunca: () => { sesleriHazirla().catch(() => {}); },
  log, uyar,
});
setInterval(() => { tts.yokla().catch(() => {}); }, 30000).unref();
/** Görev 22 C: köprünün STT/TTS çağrıları tek sağlayıcı nesnesinin arkasında (voice-providers/local.js arayüzü). */
const saglayici = saglayiciKur({ ayar: settingsOf(ayarlar), yerel: yerelSaglayici({ stt, tts }), ipuclari: () => peopleHints(settingsOf(ayarlar)), log, uyar });

// Task 26 (B17b): the fixed short answers follow the configured language (feedback-text.js); the cached WAV is per language.
const GERI_BILDIRIM = feedbackTextsFor(settingsOf(ayarlar));
// Görev 31 (C5): privacy.coordinates.discord false → every text this bridge sends to Discord (text channel, private
// message, command answer, speech) has its coordinates masked (coords.js). Read at start, like the other settings.
const discordMetni = discordTextFilter(settingsOf(ayarlar));
const SESLER = {
  onay: { yol: path.join(SES_VERI, 'sesler', ...GERI_BILDIRIM.ackFile.split('/')), metin: GERI_BILDIRIM.ack, pcm: null },
  // Görev 22 A: soğuk başlangıçta (STT/TTS yükleniyor) kısa geri bildirim.
  birSaniye: { yol: path.join(SES_VERI, 'sesler', ...GERI_BILDIRIM.waitFile.split('/')), metin: GERI_BILDIRIM.wait, pcm: null },
};
/** Diskteki önbellekli sesleri oku; eksikse ve `uret` ise TTS ile bir kez üret. */
async function sesleriHazirla({ uret = true } = {}) {
  for (const [ad, x] of Object.entries(SESLER)) {
    if (x.pcm) continue;
    try {
      if (!existsSync(x.yol)) {
        if (!uret) continue;
        const wav = await saglayici.tts(x.metin);
        if (saglayici.id !== 'local') { x.pcm = wavToDiscordPcm(wav); continue; } // bulut sesi ortak yerel önbelleğe yazılmaz (yalnız bellek)
        mkdirSync(path.dirname(x.yol), { recursive: true });
        writeFileSync(x.yol, wav);
        log(`${ad} sesi üretildi: sesler/${path.basename(x.yol)}`);
      }
      x.pcm = wavToDiscordPcm(readFileSync(x.yol));
    } catch (e) {
      uyar(`${ad} sesi hazırlanamadı (TTS kapalı olabilir): ${e.message}`);
    }
  }
}
// A31(1): sesler yalnız Discord ses kanalı için. Eski kip: TTS açılışta (gerekirse üretir). Tembel kip: diskte olanlar
// okunur, eksikler TTS ilk kez açılınca üretilir (açılışta TTS yüklenmez).
if (BELLEK.eager) tts.hazirla(); // eski kip: TTS açılışta (başlatıcı zaten açtıysa dış TTS olarak kullanılır)
if (DISCORD_AKTIF) await sesleriHazirla({ uret: BELLEK.eager });

// ---- 4) Discord ----
let client = null, voice = null, prism = null;
/** @type {SesKanali|null} */
let kanal = null;
const sesBagli = () => !!kanal?.bagli && !!kanal?.oynatici;
const pencere = new KonusmaPenceresi({ sureSn: ayarlar.konusmaPenceresiSn });
const sonOnay = new Map();
// Alım sayaçları (yalnız sayı; ses/metin içeriği tutulmaz). /health -> alim
const alim = { paket: 0, konusmaci: new Set(), cumle: 0, bota: 0, uyandirma: 0, yalnizAd: 0, alimHatasi: 0, decryptionFailed: 0, kwsZorla: 0 };

async function sesCal(pcm) {
  if (!sesBagli()) throw new Error('ses bağlantısı yok');
  const oynatici = kanal.oynatici;
  const { createAudioResource, StreamType, AudioPlayerStatus } = voice;
  const kaynak = createAudioResource(new PassThrough().end(pcm), { inputType: StreamType.Raw });
  // Görev 20 A31(5): oynatıcı Idle'a hiç dönmezse ses süresi + 10 sn sonra durdurulur (söyleme kuyruğu kilitlenmez).
  return oynaticidaCal(oynatici, kaynak, { idle: AudioPlayerStatus.Idle, sureMs: pcmSureMs(pcm) + 10_000 });
}

/** Onay sesi ("tamam, bakıyorum"); çaldıysa true. */
function onayCal(userId) {
  const onayPcm = SESLER.onay.pcm;
  if (!onayPcm || !sesBagli()) return false;
  if (kanal.oynatici.state.status !== voice.AudioPlayerStatus.Idle) return false; // bot zaten konuşuyor
  const t = Date.now();
  if (t - (sonOnay.get(userId) ?? 0) < ayarlar.onaySesiBeklemeSn * 1000) return false;
  sonOnay.set(userId, t);
  sesCal(onayPcm).catch(() => {});
  return true;
}

/**
 * Görev 22 A: soğuk başlangıç geri bildirimi. STT/TTS yükleniyorsa (beklenen gecikme > ~1,5 sn) önbellekli kısa
 * "bir saniye" sesi; bot konuşmuyorsa ve son 15 sn içinde çalınmadıysa. Eski (hiç çalma): MCMATE_VOICE_WAIT_CUE=0.
 */
let sonBirSaniye = 0;
const alim0 = { birSaniye: 0 };
function birSaniyeCal(neden) {
  if (process.env.MCMATE_VOICE_WAIT_CUE === '0') return false;
  const pcm = SESLER.birSaniye.pcm;
  if (!pcm || !sesBagli()) return false;
  if (kanal.oynatici.state.status !== voice.AudioPlayerStatus.Idle) return false;
  const t = Date.now();
  if (t - sonBirSaniye < 15_000) return false;
  sonBirSaniye = t;
  alim0.birSaniye++;
  log(`soğuk başlangıç: "bir saniye" (${neden})`);
  sesCal(pcm).catch(() => {});
  return true;
}

/** Ö11: uçtan uca zaman damgası satırı (yalnız kimlik, adım, epoch ms; metin yok). */
const zaman = (id, adim, ek = {}, t = Date.now()) => { if (id) log(zamanSatiri(id, adim, ek, t)); };

async function yaziGonder(text) {
  if (!client) throw new Error('Discord yok');
  const kanal = await client.channels.fetch(ayarlar.yaziKanaliId);
  await kanal.send({ content: discordMetni(text), allowedMentions: { parse: [] } });
}

/**
 * Task 26 (Y10): private message to one Discord user (e.g. the budget notice with the amount goes to the owner only).
 * Never falls back to the shared channel: the caller decides what to do when it fails.
 */
async function ozelMesajGonder(userId, text) {
  if (!client) throw new Error('Discord yok');
  if (!DM_USER_ID.test(String(userId))) throw new Error('geçersiz kullanıcı kimliği');
  const kisi = await client.users.fetch(String(userId));
  await kisi.send({ content: discordMetni(String(text)).slice(0, 2000), allowedMentions: { parse: [] } });
}

const kuyruk = new SoylemeKuyrugu({
  ttsAl: (text) => { if (!saglayici.hazirMi.tts) birSaniyeCal('tts'); return saglayici.tts(discordMetni(text)); },
  // A07-6: bot sesli cevap verince açık konuşma pencereleri bir kez yenilenir (onay sesi saymaz)
  sesCal: async (pcm) => { await sesCal(pcm); pencere.botKonustu(); },
  yaziGonder,
  sesBagli,
  maxKarakter: ayarlar.maxSayKarakter,
  log,
  // Ö11: çalma başlangıcı istek kimliğiyle; §10-5 hatalar logda (yanıt /say?bekle=1 ile süpervizöre döner)
  olay: (adim, is, ek) => {
    if (adim === 'cal_basla') zaman(is.istekId, 'cal_basla');
    else if (adim !== 'yazildi') uyar(`/say ${adim}${ek?.hata ? ': ' + ek.hata : ''}`);
  },
});

/** A06-1: kimlik Discord ID'den; eşleşmeyen herkes "misafir" (görünen ad yalnız bilgi, displayName alanında). */
async function kimlik(userId) {
  const k = kimlikBul(ayarlar, userId);
  if (k.arkadas) return k;
  let ad = null;
  try {
    const guild = client.guilds.cache.get(ayarlar.guildId);
    const uye = guild.members.cache.get(userId) ?? await guild.members.fetch(userId);
    ad = uye.displayName || uye.user.username;
  } catch {
    ad = client?.users.cache.get(userId)?.username ?? null;
  }
  return kimlikBul(ayarlar, userId, ad);
}

/** Uyandıran kelimeler (Görev 7 md.7: bot/botum hariç). */
function kelimeListesi() {
  const k = [...birincilUyandirma(ayarlar)];
  if (client?.user?.username) k.push(client.user.username);
  return k;
}
/** İkincil (bot/botum): uyandırmaz, yalnız ayıklanır ve "bot dur" istisnası. */
const ikinciller = () => ikincilUyandirma(ayarlar);
/** Ayıklama (komut, hızlı cevap, dur) için tüm hitap kelimeleri. */
const tumKelimeler = () => [...kelimeListesi(), ...ikinciller()];

/** Modelsiz hızlı cevap (A6). Cevaplandıysa true; değilse normal yol (süpervizör). */
async function hizliCevapla(metin, kaynak, arkadas) {
  if (!ayarlar.hizliCevap || !arkadas) return false; // A06-1: misafire konum/durum yok
  // Görev 31: the event key unlocks position/inventory/health on the MCP /status (C6); the position answer follows
  // privacy.coordinates.discord (C5).
  const c = await hizliCevapDene(metin, {
    kelimeler: tumKelimeler(), durumUrl: ayarlar.durumUrl, zamanAsimiMs: ayarlar.durumZamanAsimiMs, arkadas,
    anahtar: olayAnahtari(), coordsDiscord: discordCoordinatesAllowed(settingsOf(ayarlar)), dil: voiceLanguage(settingsOf(ayarlar)),
  });
  if (!c) return false;
  cevabiKuyrugaAl(kuyruk, c, kaynak);
  log(`[hızlı] ${c.niyetler.join('+')} modelsiz cevaplandı (${c.ms} ms, ${kaynak})`);
  return true;
}

/** istekIsle bağımlılıkları (ses ve yazı ortak). */
function akisBagimliliklari() {
  const kelimeler = tumKelimeler();
  return {
    kelimeler, komutlar, uyandirmaCikar,
    hizliNiyet: (m) => !!ayarlar.hizliCevap && !!niyetBul(m, kelimeler),
    hizliCevapla, onayCal,
    olayGonder: (govde) => olayGonder(ayarlar.supervisorUrl, govde),
    log, uyar, zaman,
  };
}

async function transkriptIsle(userId, hamMetin, gecikmeMs, sozSonu = Date.now(), kws = null) {
  const metin = ayarlar.sttDuzeltme === false ? hamMetin : sttDuzelt(hamMetin, sttCorrections(settingsOf(ayarlar)));
  // Görev 22 B: KWS botun adını duyduysa STT adı yanlış yazsa da uyandırma sayılır (event.js kwsKarar).
  const { k, yol } = sozKarari(metin, { userId, kelimeler: kelimeListesi(), tumKelimeler: tumKelimeler(), pencere, ikincil: ikinciller(), kws });
  alim.cumle++; if (k.yonelik) alim.bota++; if (k.neden === 'uyandirma') alim.uyandirma++; if (k.kwsZorla) alim.kwsZorla++;
  log(`[stt] ${userId.slice(-4)}: ${metin.length} karakter, ${gecikmeMs} ms, bota=${k.yonelik ? k.neden : 'hayır'}${kws ? ` kws=${kws.tur}` : ''}`);
  if (yol === 'yok') return;
  saglayici.isit({ stt: false, tts: true }); // G22 A: cevap TTS ister; model düşünürken ısınsın
  if (yol === 'yalnizAd') {
    // A07-6: yalnız botun adı denildi: onay sesi + pencere açık; modele boş olay gitmez, istek sonraki sözde gelir
    alim.yalnizAd++;
    onayCal(userId);
    return;
  }
  // Ö11: söz sonu ve STT bitişi bu isteğin kimliğiyle (yalnız bota yönelik sözler)
  const istekId = yeniIstekId();
  zaman(istekId, 'soz_sonu', {}, sozSonu);
  zaman(istekId, 'stt_bitti', { sttMs: gecikmeMs });
  const kim = await kimlik(userId);
  // A07-5 komutlar, Ö3 modelsiz dur, hızlı cevap, onay sesi + olay: src/request-flow.js
  await istekIsle({ kaynak: 'ses', metin, userId, kim, neden: k.neden, istekId }, akisBagimliliklari());
}

const dinlenen = new Map(); // userId -> {bolucu, kapi, kayit}
/** Kapı sayaçları /health için: açık kapılar + kapanmış kapıların toplamı (kapı her konuşma akışında yeniden açılır). */
const kapilar = new Set();
const kapiKapanan = { cumle: 0, stt: 0, kwsAtlanan: 0, kwsTetik: 0, kwsYokAtlanan: 0, kwsYokYerel: 0, kwsYokBulut: 0 };
const kapiSayac = () => {
  const t = { ...kapiKapanan };
  for (const k of kapilar) for (const a of Object.keys(t)) t[a] += k.sayac[a];
  return t;
};
function kapiBirak(k) {
  if (!kapilar.delete(k)) return;
  for (const a of Object.keys(kapiKapanan)) kapiKapanan[a] += k.sayac[a];
}

// ---- Görev 22 B: uyandırma kipi (voice.wake.mode: kws | text | both; ortam MCMATE_WAKE_MODE) ----
const WAKE_AYAR = wakeSettings(settingsOf(ayarlar));
const WAKE = { mod: wakeModu(settingsOf(ayarlar)), model: WAKE_AYAR.model ?? VARSAYILAN_KWS_MODELI };
let kws = null;
let kwsKullan = false;
// Task 26 (Y06): a spotter that fails to load at run time is retried a bounded number of times instead of being
// switched off for the rest of the process; while it is out, cloud speech-to-text stays closed (kapiOlustur).
const kwsDevre = new KwsDevre();
const KWS_YEDEK = kwsYedekKipi();
let kwsHatasi = null;
/** KWS anahtar listesi: botun adı varyantları (+ addan belirgin farklı uyandırma kelimeleri, kws.js kwsAdlari); ikincil + "dur". */
function kwsAnahtarlari() {
  return anahtarIfadeleri({ adlar: kwsAdlari(botAdiVaryantlari(ayarlar), kelimeListesi()), ikinciller: ikinciller() });
}
if (WAKE.mod !== 'text') {
  try {
    if (!KWS_MODELLER[WAKE.model]) throw new Error(`bilinmeyen KWS modeli ${WAKE.model}`);
    if (!kwsModelVarMi(WAKE.model)) throw new Error(`KWS model dosyaları yok (${WAKE.model}; beklenen yer: ${HAZIRLIK.kws.path || path.join(SES_VERI, 'modeller')})`);
    const ilk = anahtarDosyasiYaz({ model: WAKE.model, ifadeler: kwsAnahtarlari(), skor: WAKE_AYAR.score ?? undefined, esik: WAKE_AYAR.threshold ?? undefined });
    log(`KWS (${WAKE.mod}): ${WAKE.model}, ${ilk.satirlar.length} anahtar satırı${ilk.atlanan.length ? `, tokenlanamayan ${ilk.atlanan.length}` : ''} (lisans: ${KWS_MODELLER[WAKE.model].lisans})`);
    kws = new TembelKws({
      bosSureMs: BELLEK.idleMs,
      log, uyar,
      olustur: (onCikis) => {
        const r = anahtarDosyasiYaz({ model: WAKE.model, ifadeler: kwsAnahtarlari(), skor: WAKE_AYAR.score ?? undefined, esik: WAKE_AYAR.threshold ?? undefined });
        const k = new KwsIsci({ motor: { model: WAKE.model, anahtarDosyasi: r.yol, ...(WAKE_AYAR.score !== null ? { skor: WAKE_AYAR.score } : {}), ...(WAKE_AYAR.threshold !== null ? { esik: WAKE_AYAR.threshold } : {}) }, onCikis, log, uyar });
        k.hazir().then(() => { kwsDevre.basari(); kwsHatasi = null; }, (e) => {
          const ms = kwsDevre.hata(e?.message);
          kwsHatasi = `KWS yüklenemedi: ${String(e?.message ?? e).slice(0, 200)}`;
          uyar(`${kwsHatasi}; ${ms === null ? 'yeniden deneme hakkı bitti, köprü yeniden başlatılana kadar KWS kapalı' : `${Math.round(ms / 1000)} sn sonra yeniden denenecek`}. `
            + `Bu sırada ${kwsYokAciklama()}.`);
        });
        return k;
      },
    });
    kwsKullan = true;
    if (BELLEK.eager && DISCORD_AKTIF) kws.isit();
  } catch (e) {
    kwsKullan = false;
    kwsHatasi = `KWS kullanılamıyor (${e.message})`;
    uyar(`${kwsHatasi}; ${kwsYokAciklama()}.`);
  }
}
/** Y06: what the bridge does while wake mode is kws/both but the spotter is unavailable (for the log and /health). */
function kwsYokAciklama() {
  if (WAKE.mod === 'both') return 'uyandırma yalnız STT metninde aranıyor (both kipi: tüm konuşma seçili tanıyıcıya gider)';
  if (!saglayici.bulutStt) return 'uyandırma metin tabanlı (yerel STT) çalışıyor';
  if (KWS_YEDEK === 'text') return 'MCMATE_VOICE_KWS_FALLBACK=text: TÜM konuşma bulut STT sağlayıcısına gidiyor (eski davranış)';
  return sttDosyalariVar()
    ? 'bulut STT sürekli dinlemeye AÇILMADI: uyandırma sözcüğü yerel STT ile aranıyor, bulut yalnız uyandıktan sonraki konuşma penceresinde kullanılıyor'
    : 'bulut STT sürekli dinlemeye AÇILMADI ve yerel STT modeli de yok: ses girişi kapalı (yazı kanalları çalışıyor). Tüm konuşmayı bilerek buluta göndermek için voice.wake.mode: "text" ya da "both" seçin';
}
// Y06: wake mode kws + cloud speech-to-text + no spotter and no local recogniser: nothing may listen.
if (DISCORD_AKTIF && !SES_GIRISI_KAPALI && WAKE.mod === 'kws' && !kwsKullan && saglayici.bulutStt && KWS_YEDEK !== 'text' && !sttDosyalariVar()) {
  sesGirisiniKapat(`uyandırma modeli (KWS, ${WAKE.model}) ve yerel STT modeli yok; bulut STT sürekli dinlemeye açılmaz`);
}

// ---- Görev 25 B: kanalda insan varken uyandırma modelleri sıcak (src/presence-warm.js) ----
// İnsan botun ses kanalına girince KWS + STT (text kipinde yalnız STT) arka planda ısınır; kanalda konuşma oldukça sıcak
// kalır; kanal boşalınca ~60 sn sonra boşalır. Bulut STT seçiliyse yerel STT ısıtılmaz (yalnız yedek). TTS KWS tetiğinde
// ısınır (G22). Eski (G22 tembel kip aynen): MCMATE_VOICE_WARM_ON_JOIN=0. Eager kipte zaten hep yüklü.
const isitici = new KanalIsitici({
  acik: DISCORD_AKTIF && kanalIsitmaAcikMi(BELLEK),
  kaynaklar: () => [kwsKullan ? kws?.kaynak : null, SAGLAYICI_PLANI.bulutStt ? null : stt.kaynak],
  bosKanalBosaltMs: bosKanalBekleme(BELLEK.idleMs),
  log, uyar,
});
if (DISCORD_AKTIF && !BELLEK.eager) log(`kanal ısıtma: ${isitici.acik ? `açık (insan girince ${kwsKullan ? 'KWS + ' : ''}STT ısınır)` : 'kapalı (MCMATE_VOICE_WARM_ON_JOIN=0: ilk sözde yükle)'}`);
/** Botun bulunduğu ses kanalındaki insan sayısı; bot kanalda değilse 0, bilinmiyorsa null. */
const botKanalindakiInsan = () => (kanal?.baglanti && kanal?.kanalId ? kanaldakiInsan(kanal.kanalId) : 0);
/** Konuşan bir insan mı (diğer botların sesi kanalı sıcak tutmaz). */
const insanMi = (userId) => !client?.users?.cache?.get(userId)?.bot;

/**
 * Görev 22 B: KWS tetiği (cümle sürerken ya da sonunda). STT soğuksa "bir saniye"; STT ve TTS ön ısıtma.
 */
function uyandiOnIsit(userId, tetik) {
  if (!saglayici.hazirMi.stt && tetik?.tur === 'ad') {
    // G25 B: kanal ısıtması STT'yi zaten yüklüyorsa "bir saniye" yalnız 1 sn içinde hazır olmazsa (gerçekten soğuksa) çalar.
    if (birSaniyeErtele({ acik: isitici.acik, sttDurum: stt.kaynak.durum })) setTimeout(() => { if (!saglayici.hazirMi.stt) birSaniyeCal('stt'); }, BIR_SANIYE_ERTELEME_MS).unref();
    else birSaniyeCal('stt');
  }
  saglayici.isit({ stt: true, tts: true });
}

/**
 * Y06: recogniser for a sentence that starts while the spotter is unavailable (mode kws, window closed). Local
 * speech-to-text keeps today's behaviour (text wake on this machine). With a cloud recogniser the sentence may only go
 * to the LOCAL recogniser (or nowhere); MCMATE_VOICE_KWS_FALLBACK=text restores the old "everything to the provider".
 */
function kwsYokStt() {
  // The choice itself is the pure function in wake-gate.js (tested there); this only supplies the live state.
  return recogniserWithoutSpotter({ provider: saglayici, fallback: KWS_YEDEK, localSttAvailable: sttDosyalariVar() });
}
/** Spotter usable right now (configured, loaded or loadable, not in a retry back-off). */
const kwsSimdi = () => (kwsKullan && kwsDevre.kullanilabilir ? kws : null);

/** Kişi başı uyandırma kapısı (wake-gate.js); KWS yokken Y06 kuralı: bulut STT sürekli dinlemez. */
function kapiOlustur(userId) {
  return new SesKapisi({
    mod: WAKE.mod,
    stt: saglayici,
    kws: kwsSimdi,
    kwsYokStt,
    pencereAcik: () => pencere.icinde(userId),
    sonuc: (metin, ek) => transkriptIsle(userId, metin, ek.ms, ek.sozSonu, ek.kws),
    uyandi: (t) => uyandiOnIsit(userId, t),
    uyar,
  });
}

function dinle(baglanti, userId) {
  if (SES_GIRISI_KAPALI) return; // Y15 / Y06: voice input is off (no recogniser may hear the channel)
  if (dinlenen.has(userId) || userId === client.user.id) return;
  const { EndBehaviorType } = voice;
  const durum = { kayit: null, ornekDurum: { artik: [] } };
  durum.kapi = kapiOlustur(userId);
  kapilar.add(durum.kapi);
  durum.bolucu = new CumleBolucu({
    esik: ayarlar.enerjiEsigi,
    sessizlikMs: ayarlar.enerjiSessizlikMs,
    enAzKonusmaMs: ayarlar.enAzKonusmaMs,
    onBaslangic: () => { if (insanMi(userId)) isitici.konusmaBasladi(); durum.kapi.baslangic(); durum.kayit = KAYIT ? [] : null; },
    onParca: (f) => { durum.kapi.parca(f); durum.kayit?.push(f); },
    onBitis: ({ gecerli }) => {
      const kayit = durum.kayit; durum.kayit = null;
      if (kayit && gecerli) {
        const n = kayit.reduce((a, b) => a + b.length, 0);
        const birlesik = new Float32Array(n); let p = 0;
        for (const c of kayit) { birlesik.set(c, p); p += c.length; }
        try { writeFileSync(path.join(SES_VERI, 'kayitlar', `${Date.now()}-${userId}.wav`), wavYaz(birlesik, 16000)); } catch { /* */ }
      }
      durum.kapi.bitis({ gecerli }).catch((e) => uyar('transkript işleme:', e.message));
    },
  });
  const akim = baglanti.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: ayarlar.discordSessizlikMs } });
  const cozucu = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
  dinlenen.set(userId, durum);
  durum.kapat = () => kapat();
  const kapat = () => {
    if (!dinlenen.has(userId)) return;
    dinlenen.delete(userId);
    durum.bolucu.bitir();
    cozucu.destroy();
    kapiBirak(durum.kapi);
  };
  akim.on('data', () => { alim.paket++; alim.konusmaci.add(userId); });
  akim.on('error', (e) => { alim.alimHatasi++; if (/DecryptionFailed/i.test(String(e?.message))) alim.decryptionFailed++; uyar(`alım hatası (${userId.slice(-4)}): ${e.message}`); kapat(); });
  cozucu.on('error', (e) => { uyar(`opus çözme hatası: ${e.message}`); });
  cozucu.on('data', (pcm) => durum.bolucu.besle(stereo48kTo16kMono(pcm, durum.ornekDurum)));
  akim.on('end', kapat);
  akim.on('close', kapat);
  akim.pipe(cozucu);
}

/** Ses bağlantısı kapanınca kişi başı alım akışlarını kapat. */
function dinlemeyiBirak() {
  for (const d of [...dinlenen.values()]) d.kapat?.();
  dinlenen.clear();
}

/** Komut cevabı: sesli istekte TTS (bekle: çalınması bitene kadar), yazılı istekte aynı kanala yazı. */
async function komutCevapla(kaynak, metin, { bekle = false, baglam } = {}) {
  try {
    if (kaynak === 'yazi' && baglam?.channel) {
      await baglam.channel.send({ content: discordMetni(metin), allowedMentions: { parse: [] } });
      return;
    }
    kuyruk.ekle({ text: metin, channel: 'voice' });
    if (bekle) await Promise.race([kuyruk.bosalinca(), new Promise((r) => setTimeout(r, 8000))]);
  } catch (e) { uyar('komut cevabı:', e.message); }
}

/** @type {SesKomutlari|null} */
let komutlar = null;

async function discordBaslat() {
  const djs = await import('discord.js');
  voice = await import('@discordjs/voice');
  prism = (await import('prism-media')).default;
  const { Client, GatewayIntentBits, Events } = djs;
  const temel = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages];

  kanal = new SesKanali({
    voice, istemci: () => client, guildId: ayarlar.guildId, varsayilanKanalId: ayarlar.sesKanaliId,
    insanSayisi: (id) => kanaldakiInsan(id),
    baglantiKur: (b) => { b.receiver.speaking.on('start', (userId) => dinle(b, userId)); isitici.insanDegisti(botKanalindakiInsan()); },
    baglantiBitti: () => { dinlemeyiBirak(); isitici.insanDegisti(0); },
    bosBeklemeMs: (ayarlar.bosKanalCikisSn ?? 30) * 1000,
    log, uyar,
  });
  komutlar = new SesKomutlari({ kanal, cevapla: komutCevapla, log, metinler: { leavingVoice: GERI_BILDIRIM.leavingVoice, leaveWhich: GERI_BILDIRIM.leaveWhich } });

  const kur = (intents) => {
    const c = new Client({ intents });
    c.once(Events.ClientReady, async () => {
      log(`Discord'a bağlanıldı: ${c.user.tag}`);
      if (ACILISTA_SESE_GIR || ayarlar.acilistaSeseGir === true) await kanal.gel(ayarlar.sesKanaliId, 'açılış ayarı');
      else log('ses kanalına girilmedi; yazı kanalında "sese gel" bekleniyor (KARARLAR.md)');
    });
    c.on(Events.VoiceStateUpdate, (eski, yeni) => {
      try { kanal.sesDurumuDegisti(eski, yeni); } catch (e) { uyar('ses durumu:', e.message); }
      try { isitici.insanDegisti(botKanalindakiInsan()); } catch (e) { uyar('kanal ısıtma:', e.message); }
    });
    c.on(Events.MessageCreate, async (m) => {
      try {
        if (m.author.bot || m.guildId !== ayarlar.guildId) return;
        const mention = m.mentions.users.has(c.user.id);
        const kanalUygun = m.channelId === ayarlar.yaziKanaliId;
        const cevapBekleniyor = komutlar?.bekliyorMu(m.author.id) && (kanalUygun || mention);
        if (!mention && !kanalUygun) return;
        const metin = m.content.replace(/<@!?\d+>/g, ' ').replace(/\s+/g, ' ').trim();
        const k = mention ? { yonelik: true, neden: 'mention' } : cevapBekleniyor ? { yonelik: true, neden: 'cevap' } : karar(metin, m.author.id, kelimeListesi(), null, ikinciller());
        if (!k.yonelik || !metin) return;
        const kim = kimlikBul(ayarlar, m.author.id, m.member?.displayName ?? m.author.username);
        // A07-5 "gel / sese gel" / "sesten çık" / belirsiz "çık", Ö3 modelsiz dur, hızlı cevap, olay: src/request-flow.js
        const r = await istekIsle({
          kaynak: 'yazi', metin, userId: m.author.id, kim, neden: k.neden,
          komutEk: { kisininKanali: m.guild?.voiceStates?.cache?.get(m.author.id)?.channelId ?? null, baglam: m },
        }, akisBagimliliklari());
        if (r.yol === 'olay') log(`[yazı] ${m.author.id.slice(-4)}: ${metin.length} karakter -> olay ${r.ok ? 'gönderildi' : 'GÖNDERİLEMEDİ'}`);
      } catch (e) { uyar('mesaj işleme:', e.message); }
    });
    c.on(Events.Error, (e) => uyar('discord:', e.message));
    return c;
  };

  client = kur([...temel, GatewayIntentBits.MessageContent]);
  try {
    await client.login(token);
  } catch (e) {
    if (/disallowed intents/i.test(String(e?.message))) {
      uyar('Message Content intent Developer Portal\'da kapalı; yalnız mention\'lı yazılı mesajlar okunacak.');
      try { client.destroy(); } catch { /* */ }
      client = kur(temel);
      await client.login(token);
    } else {
      throw new Error(`Discord girişi başarısız: ${e?.code || e?.name || 'hata'}`); // token içeriği yazdırılmaz
    }
  }
}

/** Ses kanalındaki insan sayısı (bot hariç); bilinmiyorsa null. kanalId yoksa botun bulunduğu (ya da ayardaki) kanal. */
function kanaldakiInsan(kanalId) {
  try {
    const hedef = kanalId ?? kanal?.kanalId ?? ayarlar.sesKanaliId;
    const g = client?.guilds.cache.get(ayarlar.guildId);
    if (!g) return null;
    return insanSay(g.voiceStates.cache.values(), hedef, client.user.id);
  } catch { return null; }
}

// ---- 4b) Chat channels (Task 14 item 2): Telegram / local web panel; off unless enabled in config.json ----
const { gateway: kanallar, enabled: sohbetKanallari } = buildGateway({
  settings: () => settingsOf(ayarlar),
  flow: () => ({ kelimeler: tumKelimeler(), olayGonder: (govde) => olayGonder(ayarlar.supervisorUrl, govde), zaman }),
  supervisorUrl: ayarlar.supervisorUrl,
  status: () => ({ stt: stt.ad ?? null, tts: tts.motorMetni, discord: discordKanal.health() }),
  // G22: tembel STT akışı yükleme bitene kadar tamponlar (Telegram sesli notu modeli ilk kez yükleyebilir)
  transcribe: async (audio) => transcribeOggOpus(audio, { stt: saglayici }),
  log,
  warn: uyar,
});
const discordKanal = createDiscordAdapter({}, {
  start: discordBaslat,
  stop: () => { try { client?.destroy(); } catch { /* */ } },
  sendText: yaziGonder,
  health: () => ({ voiceConnected: sesBagli() }),
});

// ---- 5a) Owner watch (Task 26, class 8b) ----
// The bridge is started detached (`mcmate start`, `mcmate plugin service start`) and used to outlive the process it
// serves (the supervisor or the plugin event hub): the speech models, the TTS process and the Discord voice connection
// stayed up with nobody left to answer. The starter names the owner:
//   --supervisor-pid <pid>        / MCMATE_SUPERVISOR_PID        a fixed process id
//   --supervisor-pid-file <file>  / MCMATE_SUPERVISOR_PID_FILE   a file holding the pid (a later start rewrites it,
//                                                                so a bridge that is reused follows the new owner)
// The owner is polled every 15 s (MCMATE_SUPERVISOR_WATCH_MS). A fixed pid that is gone closes the bridge at once; with
// a pid file two polls in a row must find no live owner (a restart replaces the pid between two polls). The bridge then
// closes the normal way (kapan: leaves the voice channel, stops TTS/STT). No owner named, or a pid file that is missing
// or unreadable = no watch (the behaviour before this fix). MCMATE_BRIDGE_OWNER_WATCH=0 turns the watch off.
const sahip = (() => {
  const kapali = process.env.MCMATE_BRIDGE_OWNER_WATCH === '0';
  const dosya = argDeger('--supervisor-pid-file') ?? process.env.MCMATE_SUPERVISOR_PID_FILE ?? null;
  const sabit = Number(argDeger('--supervisor-pid') ?? process.env.MCMATE_SUPERVISOR_PID);
  const sabitPid = Number.isInteger(sabit) && sabit > 0 ? sabit : null;
  const ham = Number(process.env.MCMATE_SUPERVISOR_WATCH_MS);
  const aralikMs = Number.isFinite(ham) && ham >= 50 ? Math.floor(ham) : 15_000;
  const izleniyor = !kapali && !!(dosya || sabitPid);
  let kacirilan = 0, sonPid = null, sonCanli = null;
  const canli = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
  /** Current owner pid, or null when it is not known (no watch for this poll). */
  const oku = () => {
    if (!dosya) return sabitPid;
    try {
      const n = Number(readFileSync(dosya, 'utf8').trim());
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch { return null; }
  };
  /** One poll; true when the bridge must close. */
  const yokla = () => {
    const pid = oku();
    sonPid = pid;
    if (pid === null) { sonCanli = null; kacirilan = 0; return false; }
    sonCanli = canli(pid);
    if (sonCanli) { kacirilan = 0; return false; }
    kacirilan++;
    return kacirilan >= (dosya ? 2 : 1);
  };
  return { izleniyor, aralikMs, dosya, yokla, durum: () => ({ pid: sonPid, alive: sonCanli, source: dosya ? 'file' : 'pid' }) };
})();

// ---- 5) HTTP API ----
const sunucu = apiSunucusu({
  kuyruk,
  saglik: () => ({
    // Task 26 (C34): the starter compares this with the pid it spawned (another listener on the port is not "ready").
    pid: process.pid,
    // Contract with the supervisor's owner notice: "say-dm" = POST /say honours dmUserId (private message only).
    caps: [...BRIDGE_CAPS],
    ...(sahip.izleniyor ? { owner: sahip.durum() } : {}),
    voiceConnected: sesBagli(), ses: kanal?.durum() ?? null, stt: stt.ad ?? null, sttIsci: stt.durum(), tts: tts.motorMetni, kuyruk: kuyruk.uzunluk, say: kuyruk.sayac,
    // Görev 22: tembel yükleme durumu (uyku | yukleniyor | hazir), uyandırma kipi ve KWS sayaçları
    sttDurum: stt.kaynak.durum, ttsDurum: tts.durum(), bellek: { eager: BELLEK.eager, idleUnloadMin: BELLEK.idleMs / 60000 },
    provider: saglayici.saglik(),
    wake: {
      mod: WAKE.mod, kws: kwsKullan ? { model: WAKE.model, ...kws.durum(), devre: kwsDevre.durum() } : null, ...kapiSayac(),
      // Task 26 (Y06): why the spotter is not in use and what listens instead
      ...(WAKE.mod !== 'text' && (!kwsKullan || !kwsDevre.kullanilabilir) ? { error: kwsHatasi ?? 'KWS kullanılamıyor', fallback: kwsYokAciklama() } : {}),
    },
    // Task 26 (Y15): is the voice channel being listened to
    voiceInput: { ok: !SES_GIRISI_KAPALI, ...(SES_GIRISI_KAPALI ? { reason: SES_GIRISI_KAPALI } : {}) },
    isitma: isitici.durum(),
    alim: { paket: alim.paket, konusmaci: alim.konusmaci.size, cumle: alim.cumle, bota: alim.bota, uyandirma: alim.uyandirma, yalnizAd: alim.yalnizAd, alimHatasi: alim.alimHatasi, decryptionFailed: alim.decryptionFailed, kwsZorla: alim.kwsZorla, birSaniye: alim0.birSaniye },
    kanaldakiInsan: kanaldakiInsan(),
    ...(sohbetKanallari.length ? { channels: kanallar.health() } : {}),
  }),
  log,
  zaman,
  channels: sohbetKanallari.length ? kanallar : null,
  // Görev 20 A14(2): /say anahtarı süpervizörün olay anahtarı (her istekte güncel dosyadan).
  // Task 26 (A14a): the key header is REQUIRED (the supervisor's say tool and the plugin hub send it).
  anahtar: () => olayAnahtari(),
  anahtarZorunlu: () => true,
  // Task 26 (Y10): `dmUserId` in the /say body -> private Discord message to that user only.
  ozelMesaj: DISCORD_AKTIF ? ozelMesajGonder : null,
  // Görev 37 B2: Discord off → a /say that answers no chat request goes to the web panel (when it runs), not dropped.
  discordAcik: () => DISCORD_AKTIF,
});
sunucu.listen(ayarlar.apiPort, '127.0.0.1', () => log(`API: http://127.0.0.1:${ayarlar.apiPort} (pid ${process.pid})`));

if (DISCORD_AKTIF) {
  discordKanal.start().catch((e) => { uyar(e.message); process.exit(3); });
} else if (DISCORDSUZ) {
  log('--discordsuz: Discord bağlantısı yok; /say web paneline (açıksa) gider, yoksa yalnız kuyruğa alınır, ses/yazı gönderilemez.');
} else {
  log('channels.discord.enabled = false: Discord is off; chat channels only (messages that answer no request go to the web panel when it runs).');
}
if (sohbetKanallari.length) {
  kanallar.startAll().then((r) => {
    for (const [id, x] of Object.entries(r)) if (x.ok) log(`channel ${id} started`); else uyar(`channel ${id} did not start: ${x.error}`);
  });
}

const kapan = () => {
  log('kapanıyor');
  try { kanal?.cik('kapanış'); } catch { /* */ }
  try { client?.destroy(); } catch { /* */ }
  kanallar.stopAll().catch(() => {});
  saglayici.kapat().catch(() => {});
  try { kws?.kapat().catch(() => {}); } catch { /* */ }
  isitici.kapat();
  sunucu.close();
  setTimeout(() => process.exit(0), 300).unref();
};
if (sahip.izleniyor) {
  log(`sahip izleme: ${sahip.dosya ? `pid dosyası ${sahip.dosya}` : `pid ${sahip.durum().pid ?? argDeger('--supervisor-pid') ?? process.env.MCMATE_SUPERVISOR_PID}`}, ${sahip.aralikMs} ms aralık (kapatmak için MCMATE_BRIDGE_OWNER_WATCH=0)`);
  const sahipZamanlayici = setInterval(() => {
    if (cikiliyor || !sahip.yokla()) return;
    clearInterval(sahipZamanlayici);
    uyar(`sahip süreç (pid ${sahip.durum().pid}) artık çalışmıyor; köprü kapanıyor (süpervizör / olay merkezi olmadan çalışmaz).`);
    kapan();
  }, sahip.aralikMs);
  sahipZamanlayici.unref();
}
// G22 A: köprü hangi yoldan çıkarsa çıksın kendi açtığı TTS sürecini kapat (yetim 47813 kalmasın).
process.on('exit', () => { try { tts.kapatSenkron(); } catch { /* */ } });
process.on('SIGINT', kapan);
process.on('SIGTERM', kapan);
// Test koşucusu IPC ile düzgün kapatabilsin (Windows'ta SIGTERM zorla öldürür; ses kanalından çıkış atlanır).
process.on('message', (m) => { if (m === 'kapan') kapan(); });
