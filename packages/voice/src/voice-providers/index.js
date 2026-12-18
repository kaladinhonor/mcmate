// Görev 22 C: ses sağlayıcısı seçimi. Arayüz local.js ile aynı (id, stt, akis, tts, isit, hazirMi, durum, kapat) + saglik().
//   local       : yerel STT/TTS (bugünkü davranış, varsayılan).
//   cloud-free  : STT Gemini Flash-Lite, TTS Google Cloud Chirp 3 HD. YALNIZ voice.cloud.acceptFreeTierDataUse === true ise.
//   cloud-paid  : ElevenLabs (Scribe STT + Flash TTS). Anahtar yoksa açılışta açık hata (provider.error), yerel yedekle açılır.
// Her bulut çağrısı zaman aşımlıdır; hata/zaman aşımı/bütçe dolu → yerel yedek (ilk hatada tek uyarı satırı, sayaç /health'te).
import path from 'node:path';
import { akisTampondan } from './local.js';
import { defterAc, fiyatlar } from './cost.js';
import { geminiStt, GEMINI_STT_MODEL, GEMINI_TABAN } from './gemini-stt.js';
import { googleTts, GOOGLE_TTS_SES, GOOGLE_TTS_TABAN } from './google-tts.js';
import { elevenlabsStt, elevenlabsTts, ELEVENLABS_SES_VARSAYILAN, ELEVENLABS_STT_MODEL, ELEVENLABS_TTS_MODEL, ELEVENLABS_TABAN } from './elevenlabs.js';
import { tabanKusuru } from './http.js';
import { voiceBudgetUsd, voiceCloud, voiceProvider, voiceLanguageCodes, rootDir } from '../settings.js';

export const ANAHTAR_ENV = { gemini: 'GEMINI_API_KEY', googleTts: 'GOOGLE_TTS_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY' };

export const UCRETSIZ_KATMAN_UYARISI =
  'cloud-free reddedildi: ücretsiz Gemini katmanında gönderilen içerik (ses) Google tarafından ürün geliştirmede kullanılabilir. '
  + 'Ses kanalındaki arkadaşlar bu konuda bilgilendirilmeli. Kabul ediyorsanız voice.cloud.acceptFreeTierDataUse: true yapın; '
  + 'şimdilik yerel sağlayıcı kullanılıyor.';

const sayi = (v, vars) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : vars);
const metin = (v, vars) => (typeof v === 'string' && v.trim() ? v.trim() : vars);

/**
 * Saf: hangi kol bulutta çalışacak. Anahtar DEĞERİ döndürülmez, yalnız var/yok.
 * @returns {{kip: string, bulutStt: boolean, bulutTts: boolean, hata: string|null, anahtarlar: object}}
 */
export function saglayiciPlani({ ayar, env = process.env, kok }) {
  const kip = voiceProvider(ayar);
  const cloud = voiceCloud(ayar);
  const var_ = (ad) => typeof env?.[ad] === 'string' && env[ad].trim().length > 0;
  const anahtarlar = { [ANAHTAR_ENV.gemini]: var_(ANAHTAR_ENV.gemini), [ANAHTAR_ENV.googleTts]: var_(ANAHTAR_ENV.googleTts), [ANAHTAR_ENV.elevenlabs]: var_(ANAHTAR_ENV.elevenlabs) };
  if (kip === 'local') return { kip, bulutStt: false, bulutTts: false, hata: null, anahtarlar };
  if (kip === 'cloud-free') {
    if (cloud.acceptFreeTierDataUse !== true) return { kip, bulutStt: false, bulutTts: false, hata: UCRETSIZ_KATMAN_UYARISI, anahtarlar };
    const eksik = [!anahtarlar[ANAHTAR_ENV.gemini] && `${ANAHTAR_ENV.gemini} (STT)`, !anahtarlar[ANAHTAR_ENV.googleTts] && `${ANAHTAR_ENV.googleTts} (TTS)`].filter(Boolean);
    return { kip, bulutStt: anahtarlar[ANAHTAR_ENV.gemini], bulutTts: anahtarlar[ANAHTAR_ENV.googleTts], hata: eksik.length ? `cloud-free: anahtar yok: ${eksik.join(', ')}; o kol yerel çalışıyor` : null, anahtarlar };
  }
  if (!anahtarlar[ANAHTAR_ENV.elevenlabs]) {
    // Task 26 (B17a): name the real file of this install (the bridge is started with that env file) instead of a fixed private path.
    const k = kok ?? rootDir(env);
    return { kip, bulutStt: false, bulutTts: false, hata: `cloud-paid: ${ANAHTAR_ENV.elevenlabs} yok (ortam ya da ${path.join(k, '.env')} / ${path.join(k, 'gizli', 'ses.env')}); yerel sağlayıcı kullanılıyor`, anahtarlar };
  }
  return { kip, bulutStt: true, bulutTts: true, hata: null, anahtarlar };
}

/**
 * @param {object} o
 * @param {object} o.ayar        ayarlar nesnesi (config.json içeriği)
 * @param {object} o.yerel       yerelSaglayici(...) nesnesi (yedek)
 * @param {object} [o.env]
 * @param {typeof fetch} [o.fetchFn]
 * @param {() => number} [o.saat]
 * @param {string|null} [o.defterYolu]  vars. <kök>/.runtime/voice-cost.json; null: yalnız bellek
 * @param {() => string[]} [o.ipuclari]  STT için özel ad ipuçları (Gemini istemine eklenir)
 */
export function saglayiciKur({ ayar, yerel, env = process.env, fetchFn = fetch, saat = Date.now, defterYolu, ipuclari = () => [], log = () => {}, uyar = () => {} }) {
  const plan = { ...saglayiciPlani({ ayar, env }) };
  const cloud = voiceCloud(ayar);
  const butce = voiceBudgetUsd(ayar);
  const f = fiyatlar(cloud.pricing);
  const defter = defterAc({ yol: defterYolu === undefined ? path.join(rootDir(env), '.runtime', 'voice-cost.json') : defterYolu, saat, fiyat: f, env, uyar });
  const zam = { stt: sayi(cloud.timeouts?.sttMs, 8000), tts: sayi(cloud.timeouts?.ttsMs, 10000) };
  // Task 26 (B9a): language defaults follow the configured language (voice.language > language); explicit
  // voice.cloud.languageCode / ttsLanguageCode still win.
  const dilKod = voiceLanguageCodes(ayar);
  const dil = metin(cloud.languageCode, dilKod.code);
  const ep = cloud.endpoints ?? {};
  const secilen = plan.kip === 'cloud-free' ? 'google' : plan.kip === 'cloud-paid' ? 'elevenlabs' : null;

  // Task 26 (B9b): an endpoint override must be https (http only for loopback); otherwise that arm stays local and the
  // reason is reported like a missing key. The key and the audio never leave over plain http.
  const tabanHatalari = [];
  const taban = (ad, deger, vars) => {
    const t = metin(deger, vars);
    const kusur = tabanKusuru(t, env);
    if (!kusur) return t;
    tabanHatalari.push(`voice.cloud.endpoints.${ad}: ${kusur}`);
    return null;
  };

  let sttKol = null, ttsKol = null; // { fn, kalem, ad, tahmin }
  if (plan.bulutStt && secilen === 'google') {
    const t = taban('gemini', ep.gemini, GEMINI_TABAN);
    if (t) {
      const fn = geminiStt({ anahtar: env[ANAHTAR_ENV.gemini].trim(), model: metin(cloud.sttModel, GEMINI_STT_MODEL), taban: t, fetchFn, zamanAsimiMs: zam.stt, dil: dilKod.name });
      sttKol = { ad: 'Gemini STT', kalem: 'gemini-stt', tahmin: (f32) => ({ saniye: f32.length / 16000 }), fn: async (f32, o) => { const r = await fn(f32, { ...o, ipuclari: ipuclari() }); return { deger: r.metin, kul: { saniye: f32.length / 16000, tokenSayisi: r.tokenSayisi ?? undefined } }; } };
    }
  } else if (plan.bulutStt && secilen === 'elevenlabs') {
    const t = taban('elevenlabs', ep.elevenlabs, ELEVENLABS_TABAN);
    if (t) {
      const fn = elevenlabsStt({ anahtar: env[ANAHTAR_ENV.elevenlabs].trim(), model: metin(cloud.elevenlabsSttModel, ELEVENLABS_STT_MODEL), dil, taban: t, fetchFn, zamanAsimiMs: zam.stt });
      sttKol = { ad: 'ElevenLabs STT', kalem: 'elevenlabs-stt', tahmin: (f32) => ({ saniye: f32.length / 16000 }), fn: async (f32, o) => { const r = await fn(f32, o); return { deger: r.metin, kul: { saniye: f32.length / 16000 } }; } };
    }
  }
  if (plan.bulutTts && secilen === 'google') {
    const t = taban('googleTts', ep.googleTts, GOOGLE_TTS_TABAN);
    if (t) {
      const fn = googleTts({ anahtar: env[ANAHTAR_ENV.googleTts].trim(), ses: metin(cloud.ttsVoice, GOOGLE_TTS_SES), dilKodu: metin(cloud.ttsLanguageCode, dilKod.locale), taban: t, fetchFn, zamanAsimiMs: zam.tts });
      ttsKol = { ad: 'Google TTS', kalem: 'google-tts', tahmin: (m) => ({ karakter: [...String(m)].length }), fn: async (m, o) => { const r = await fn(m, o); return { deger: r.wav, kul: { karakter: r.karakter } }; } };
    }
  } else if (plan.bulutTts && secilen === 'elevenlabs') {
    const t = taban('elevenlabs', ep.elevenlabs, ELEVENLABS_TABAN);
    if (t) {
      const fn = elevenlabsTts({ anahtar: env[ANAHTAR_ENV.elevenlabs].trim(), sesId: metin(cloud.elevenlabsVoiceId, ELEVENLABS_SES_VARSAYILAN), model: metin(cloud.elevenlabsTtsModel, ELEVENLABS_TTS_MODEL), dil, cikti: metin(cloud.elevenlabsOutputFormat, 'pcm_48000'), taban: t, fetchFn, zamanAsimiMs: zam.tts });
      ttsKol = { ad: 'ElevenLabs TTS', kalem: 'elevenlabs-tts', tahmin: (m) => ({ karakter: [...String(m)].length }), fn: async (m, o) => { const r = await fn(m, o); return { deger: r.wav, kul: { karakter: r.karakter } }; } };
    }
  }
  if (tabanHatalari.length) {
    const benzersiz = [...new Set(tabanHatalari)];
    plan.hata = [plan.hata, `${benzersiz.join('; ')}; that part runs locally (MCMATE_VOICE_CLOUD_ALLOW_HTTP=1 allows plain http)`].filter(Boolean).join(' | ');
    plan.bulutStt = !!sttKol; plan.bulutTts = !!ttsKol;
  }

  // Task 26 (Y07): with a cap and a cloud arm, find out now whether the ledger can be written (before: the first
  // cloud call of every start went out and only its write revealed the fault). Only then: a local-only bridge or one
  // without a cap never touches the file here. Old behaviour: MCMATE_VOICE_LEDGER_PROBE=0.
  if (butce != null && (sttKol || ttsKol) && env?.MCMATE_VOICE_LEDGER_PROBE !== '0') defter.sina();

  if (plan.hata) uyar(`ses sağlayıcısı (${plan.kip}): ${plan.hata}`);
  else if (sttKol || ttsKol) log(`ses sağlayıcısı: ${plan.kip} (STT ${sttKol ? 'bulut' : 'yerel'}, TTS ${ttsKol ? 'bulut' : 'yerel'})${butce ? `, aylık sınır ${butce} $` : ''}`);

  const sayac = { stt: { bulut: 0, yedek: 0, hata: 0, belirsiz: 0 }, tts: { bulut: 0, yedek: 0, hata: 0, belirsiz: 0 }, butceYedek: 0, defterYedek: 0 };
  let sonHata = null, butceNotu = false, defterNotu = false;
  const uyarildi = { stt: false, tts: false };
  const butceDoldu = () => butce != null && defter.usd() >= butce;
  // Task 26 (Y09): reserve the known cost before the call. Old behaviour (check the past total only): MCMATE_VOICE_BUDGET_RESERVE=0.
  const AYIR = env?.MCMATE_VOICE_BUDGET_RESERVE !== '0';
  /** Network errors where the request certainly never reached the provider (nothing can have been billed). */
  const BAGLANMADI = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
  /** After a failed call: was the request possibly processed (and billed) by the provider? */
  const belirsizMi = (e) => e?.kod === 'zaman-asimi' || e?.kod === 'bicim' || (e?.kod === 'http' && (e.durum ?? 0) >= 500)
    || (e?.kod === 'ag' && !BAGLANMADI.has(e.agKodu)) || e?.kod === undefined;
  // Task 26 (Y09, cancel path): a call cancelled AFTER its request left may still be processed and billed by the
  // provider, so its estimate is recorded like a timeout. Only a cancel that is known to have happened before anything
  // was sent (`gonderildi === false`) is released. Old behaviour (every cancel released): MCMATE_VOICE_CANCEL_COUNTS=0.
  const IPTAL_SAYILIR = env?.MCMATE_VOICE_CANCEL_COUNTS !== '0';

  /** Bulut kolu dener; hata/zaman aşımı/bütçe → yerel yedek. */
  async function kol(ad, bulut, yerelFn, bos, girdi, opt) {
    if (!bulut) return yerelFn();
    // Task 26 (Y07): a ledger that cannot be read or written cannot enforce the cap: with a cap set, cloud calls stop.
    const defterHatasi = butce != null ? defter.hata() : null;
    if (defterHatasi) {
      sayac.defterYedek++; sayac[ad].yedek++;
      if (!defterNotu) { defterNotu = true; uyar(`ses maliyet defteri kullanılamıyor (${defterHatasi}); aylık sınır (${butce} $) denetlenemediği için bulut çağrıları durdu, yerel yedek kullanılıyor.`); }
      return yerelFn();
    }
    const tahmin = bulut.tahmin ? bulut.tahmin(girdi) : {};
    const sigmaz = AYIR && butce != null && defter.usd() + defter.ayrilan() + defter.tahmin(bulut.kalem, tahmin) > butce;
    if (butceDoldu() || sigmaz) {
      sayac.butceYedek++; sayac[ad].yedek++;
      if (!butceNotu) { butceNotu = true; uyar(`aylık ses bütçesi doldu (${defter.usd().toFixed(4)} / ${butce} $, ay ${defter.ay()}); bulut çağrıları durdu, yerel yedek kullanılıyor.`); }
      return yerelFn();
    }
    const ayrim = AYIR ? defter.ayir(bulut.kalem, tahmin) : null;
    try {
      const r = await bulut.fn(girdi, opt);
      sayac[ad].bulut++;
      uyarildi[ad] = false;
      if (ayrim) ayrim.kesinlestir(r.kul); else defter.kaydet(bulut.kalem, r.kul);
      return r.deger;
    } catch (e) {
      if (e?.kod === 'iptal') {
        if (ayrim) { if (IPTAL_SAYILIR && e.gonderildi !== false) { ayrim.belirsiz(); sayac[ad].belirsiz++; } else ayrim.birak(); }
        if (ad === 'stt') return bos;
        throw e;
      }
      // The request may have been processed although no answer came back (timeout, 5xx, broken response): count the
      // estimate as spent, otherwise a provider that bills such calls would never fill the cap. A refused request
      // (4xx) or a connection that was never made is released.
      if (ayrim) { if (belirsizMi(e)) { ayrim.belirsiz(); sayac[ad].belirsiz++; } else ayrim.birak(); }
      sayac[ad].hata++; sayac[ad].yedek++;
      sonHata = { kol: ad, kod: e?.kod ?? 'bilinmiyor', mesaj: String(e?.message ?? e).slice(0, 300), zaman: new Date(saat()).toISOString() };
      if (!uyarildi[ad]) { uyarildi[ad] = true; uyar(`${bulut.ad} başarısız (${sonHata.mesaj}); yerel yedeğe düşüldü.`); }
      return yerelFn();
    }
  }

  const stt = (f32, opt = {}) => kol('stt', sttKol, () => yerel.stt(f32, opt), '', f32, opt);
  return {
    id: sttKol || ttsKol ? plan.kip : 'local',
    stt,
    akis: () => (sttKol ? akisTampondan(stt) : yerel.akis()),
    /** Task 26 (Y06): is speech-to-text a cloud arm, and a stream that is guaranteed to stay on this machine. */
    bulutStt: !!sttKol,
    yerelAkis: () => yerel.akis(),
    tts: (text, opt = {}) => kol('tts', ttsKol, () => yerel.tts(text, opt), null, text, opt),
    isit({ stt: s = true, tts: t = true } = {}) { yerel.isit({ stt: s && !sttKol, tts: t && !ttsKol }); },
    get hazirMi() { const y = yerel.hazirMi; return { stt: sttKol ? true : y.stt, tts: ttsKol ? true : y.tts }; },
    durum: () => yerel.durum(),
    saglik: () => ({
      kip: plan.kip, id: sttKol || ttsKol ? plan.kip : 'local',
      stt: sttKol ? 'bulut' : 'yerel', tts: ttsKol ? 'bulut' : 'yerel',
      error: plan.hata,
      anahtarVar: plan.anahtarlar,
      yedek: { stt: sayac.stt.yedek, tts: sayac.tts.yedek, butce: sayac.butceYedek, defter: sayac.defterYedek },
      bulut: { stt: sayac.stt.bulut, tts: sayac.tts.bulut, sttHata: sayac.stt.hata, ttsHata: sayac.tts.hata, sttBelirsiz: sayac.stt.belirsiz, ttsBelirsiz: sayac.tts.belirsiz },
      sonHata,
      maliyet: { ay: defter.ay(), usd: Number(defter.usd().toFixed(6)), butceUsd: butce, doldu: butceDoldu(), kalemler: defter.kalemler(), ayrilanUsd: Number(defter.ayrilan().toFixed(6)), defterHatasi: defter.hata() },
    }),
    kapat: () => yerel.kapat(),
  };
}
