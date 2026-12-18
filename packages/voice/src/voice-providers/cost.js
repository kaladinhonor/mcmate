// Görev 22 C: aylık bulut ses maliyet defteri (`.runtime/voice-cost.json`, ay anahtarlı, UTC ayı) ve fiyat varsayılanları.
// The month key is the UTC calendar month (not MCMATE_TIMEZONE): the voice cap resets at 00:00 UTC on the 1st.
// Fiyatlar TEK YERDE (aşağıdaki VARSAYILAN_FIYAT); `voice.cloud.pricing` ile geçersiz kılınır. Kaynaklar (erişim 2026-12-18'de
// görev metninden alındı; resmî fiyat sayfaları ayrıca doğrulanmadı, ayardan düzeltilebilir):
//   ElevenLabs Scribe v2 STT   0,20 $/saat            https://elevenlabs.io/pricing/api
//   ElevenLabs Flash v2.5 TTS  0,04 $/1000 karakter   https://elevenlabs.io/pricing/api
//   Google Cloud TTS Chirp 3 HD  ayda 1M karakter ücretsiz, sonrası 30 $/1M karakter   https://cloud.google.com/text-to-speech/pricing
//   Gemini 3.5 Flash-Lite ses girdisi  0,30 $/1M token   https://ai.google.dev/gemini-api/docs/pricing
//     Ses token'ı: Gemini belgesi sesi ~32 token/sn sayar (https://ai.google.dev/gemini-api/docs/audio); yanıtta
//     usageMetadata.promptTokenCount varsa o kullanılır, yoksa saniye × 32 tahmini. (Ücretsiz katmanda gerçek ücret 0 olabilir;
//     defter yine de ücretli fiyattan sayar = tutucu üst sınır.)
import { readFileSync, statSync } from 'node:fs';
import { atomicWriteFileSync } from '../atomic-write.js';

export const VARSAYILAN_FIYAT = Object.freeze({
  elevenlabsSttUsdPerHour: 0.20,
  elevenlabsTtsUsdPer1kChars: 0.04,
  googleTtsFreeCharsPerMonth: 1_000_000,
  googleTtsUsdPerMillionChars: 30,
  geminiAudioUsdPerMillionTokens: 0.30,
  geminiAudioTokensPerSecond: 32,
});

export function fiyatlar(ayar) {
  const out = { ...VARSAYILAN_FIYAT };
  for (const k of Object.keys(out)) {
    const v = ayar?.[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}

export const ayAnahtari = (ms) => new Date(ms).toISOString().slice(0, 7);

/** Bir kalem için artış maliyeti ($). `once`: o ayın bu kalemdeki önceki toplamı {karakter, saniye, tokenSayisi}. */
export function maliyet(kalem, kul, once, f) {
  switch (kalem) {
    case 'elevenlabs-stt': return ((kul.saniye ?? 0) / 3600) * f.elevenlabsSttUsdPerHour;
    case 'elevenlabs-tts': return ((kul.karakter ?? 0) / 1000) * f.elevenlabsTtsUsdPer1kChars;
    case 'google-tts': {
      const a = once.karakter ?? 0, b = a + (kul.karakter ?? 0), ucretsiz = f.googleTtsFreeCharsPerMonth;
      return ((Math.max(0, b - ucretsiz) - Math.max(0, a - ucretsiz)) / 1e6) * f.googleTtsUsdPerMillionChars;
    }
    case 'gemini-stt': {
      const tokenSayisi = kul.tokenSayisi ?? (kul.saniye ?? 0) * f.geminiAudioTokensPerSecond;
      return (tokenSayisi / 1e6) * f.geminiAudioUsdPerMillionTokens;
    }
    default: return 0;
  }
}

const sayiMi = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const KALEM_ALANLARI = ['saniye', 'karakter', 'tokenSayisi', 'cagri', 'usd', 'belirsiz'];

/**
 * Task 26 (Y07): shape check of a ledger read from disk. Returns null when it can be trusted, otherwise a short reason.
 * A string where a number belongs never reaches the cap comparison, a negative total never fills it and a missing
 * total turns it into NaN: each of those used to switch the monthly cap off silently.
 */
export function defterKusuru(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'not an object';
  if (!j.aylar || typeof j.aylar !== 'object' || Array.isArray(j.aylar)) return 'no month table';
  for (const [ay, m] of Object.entries(j.aylar)) {
    if (!/^\d{4}-\d{2}$/.test(ay)) return `bad month key ${ay.slice(0, 20)}`;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return `month ${ay} is not an object`;
    if (!sayiMi(m.usd)) return `month ${ay} has no valid total`;
    if (!m.kalemler || typeof m.kalemler !== 'object' || Array.isArray(m.kalemler)) return `month ${ay} has no item table`;
    for (const [ad, k] of Object.entries(m.kalemler)) {
      if (!k || typeof k !== 'object' || Array.isArray(k)) return `item ${ad.slice(0, 30)} is not an object`;
      for (const a of KALEM_ALANLARI) if (k[a] !== undefined && !sayiMi(k[a])) return `item ${ad.slice(0, 30)} has an invalid ${a}`;
    }
  }
  return null;
}

/**
 * @param {{yol: string|null, saat?: () => number, fiyat?: object, env?: object, uyar?: (m: string) => void, okuFn?: Function, yazFn?: Function}} o
 *   yol null: yalnız bellekte.
 *
 * Task 26 (Y07, fail closed): a ledger that exists but cannot be read or trusted (anything but "file not found") sets
 * `hata()`; the provider then stops cloud calls while a monthly cap is configured, and the file is left untouched so a
 * restart cannot silently start from zero. A write that fails (after the atomic write's retries) sets the same fault
 * until a later write succeeds. Old behaviour (broken ledger counts as empty, write errors ignored):
 * MCMATE_LEDGER_FAIL_OPEN=1.
 *
 * Task 26 (Y09): `ayir()` reserves the known cost of a call before it is sent; `ayrilan()` is the sum of open
 * reservations, so parallel calls cannot each pass the cap check on the same old total.
 *
 * Görev 29 (Z01): while the hold marker `<yol>.hold` exists (its content does not matter; written by the Colab
 * snapshot save/restore when the total could not be carried over safely) `hata()` reports 'held', so cloud calls stay
 * off while a monthly cap is set. Looked up on every `hata()` call: deleting the marker resumes cloud voice without a
 * restart. Spending is still recorded. MCMATE_LEDGER_FAIL_OPEN=1 ignores the marker.
 */
export function defterAc({ yol, saat = Date.now, fiyat = VARSAYILAN_FIYAT, env = process.env, uyar = () => {}, okuFn = readFileSync, yazFn = atomicWriteFileSync, durumFn = statSync } = {}) {
  const acikKal = env?.MCMATE_LEDGER_FAIL_OPEN === '1';
  /** Z01: the hold marker's fault text, or null. Only "not there" frees the ledger. */
  const tutma = () => {
    if (!yol || acikKal) return null;
    try { durumFn(`${yol}.hold`); } catch (e) { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null; }
    return `held (${String(yol).split(/[\\/]/).pop()}.hold exists: check this month's voice spend against the provider dashboards, fix the ledger if needed, then delete the .hold file)`;
  };
  let veri = { aylar: {} };
  let okumaHatasi = null, yazmaHatasi = null, yazmaUyarildi = false, sonYazmaDenemesi = 0;
  if (yol) {
    let ham = null;
    try { ham = okuFn(yol, 'utf8'); } catch (e) {
      if (e?.code !== 'ENOENT') okumaHatasi = `cannot read (${e?.code ?? e?.name ?? 'error'})`;
    }
    if (ham !== null) {
      try {
        const j = JSON.parse(String(ham).replace(/^﻿/, ''));
        const kusur = defterKusuru(j);
        if (kusur) okumaHatasi = `invalid content (${kusur})`; else veri = j;
      } catch { okumaHatasi = 'invalid JSON'; }
    }
    if (okumaHatasi && acikKal) okumaHatasi = null;
    if (okumaHatasi) uyar(`voice cost ledger ${yol}: ${okumaHatasi}. While a monthly voice cap is set, cloud voice calls stay off (local voice is used). Fix or delete the file and restart the bridge (deleting resets this month's total); MCMATE_LEDGER_FAIL_OPEN=1 restores the old behaviour.`);
  }
  const ay = () => (veri.aylar[ayAnahtari(saat())] ??= { usd: 0, kalemler: {} });
  const yaz = () => {
    if (!yol || okumaHatasi) return; // an untrusted file is never overwritten
    sonYazmaDenemesi = saat();
    try {
      const anahtarlar = Object.keys(veri.aylar).sort();
      for (const k of anahtarlar.slice(0, -12)) delete veri.aylar[k];
      yazFn(yol, JSON.stringify(veri, null, 2));
      yazmaHatasi = null; yazmaUyarildi = false;
    } catch (e) {
      if (acikKal) return;
      yazmaHatasi = `cannot write (${e?.code ?? e?.name ?? 'error'})`;
      if (!yazmaUyarildi) { yazmaUyarildi = true; uyar(`voice cost ledger ${yol}: ${yazmaHatasi}. The total would be lost on restart, so cloud voice calls stay off while a monthly voice cap is set; they resume when the file can be written again.`); }
    }
  };
  const kaydet = (kalem, kul, { belirsiz = false } = {}) => {
    const m = ay();
    const k = (m.kalemler[kalem] ??= { saniye: 0, karakter: 0, tokenSayisi: 0, cagri: 0, usd: 0 });
    const usd = maliyet(kalem, kul, k, fiyat);
    k.saniye = (k.saniye ?? 0) + (kul.saniye ?? 0); k.karakter = (k.karakter ?? 0) + (kul.karakter ?? 0);
    k.tokenSayisi = (k.tokenSayisi ?? 0) + (kul.tokenSayisi ?? 0); k.cagri = (k.cagri ?? 0) + 1;
    if (belirsiz) k.belirsiz = (k.belirsiz ?? 0) + 1;
    k.usd = (k.usd ?? 0) + usd; m.usd += usd;
    yaz();
    return usd;
  };
  const ayrilanlar = new Set();
  return {
    /** Kullanımı işler; artış maliyetini ($) döner. */
    kaydet: (kalem, kul) => kaydet(kalem, kul),
    /** Estimated cost ($) of a call, without recording anything. */
    tahmin: (kalem, kul) => maliyet(kalem, kul, ay().kalemler[kalem] ?? {}, fiyat),
    /**
     * Reserves the estimated cost of a call. Exactly one of the returned functions takes effect:
     * kesinlestir(actual) records the real usage, belirsiz() records the estimate as spent (the request went out and
     * the outcome is unknown), birak() releases it (the provider refused the request).
     */
    ayir(kalem, kul) {
      const r = { usd: maliyet(kalem, kul, ay().kalemler[kalem] ?? {}, fiyat) };
      ayrilanlar.add(r);
      const kapat = () => ayrilanlar.delete(r);
      return {
        usd: r.usd,
        kesinlestir: (gercek) => (kapat() ? kaydet(kalem, gercek ?? kul) : 0),
        belirsiz: () => (kapat() ? kaydet(kalem, kul, { belirsiz: true }) : 0),
        birak: () => { kapat(); },
      };
    },
    ayrilan: () => { let t = 0; for (const r of ayrilanlar) t += r.usd; return t; },
    usd: () => ay().usd,
    ay: () => ayAnahtari(saat()),
    kalemler: () => ({ ...ay().kalemler }),
    /**
     * Write probe for the start of a provider that enforces a cap: rewrites the ledger as it was read (an absent file
     * becomes an empty ledger), so a path that can never be written is known BEFORE the first cloud call instead of
     * after it. Does nothing for a memory-only ledger, an untrusted file (never overwritten) or MCMATE_LEDGER_FAIL_OPEN=1.
     * Returns the fault or null.
     */
    sina() {
      if (!yol || okumaHatasi || acikKal) return okumaHatasi;
      yaz();
      return yazmaHatasi;
    },
    /** Ledger fault (read, hold marker or write), or null. A pending write fault is retried at most every 30 s. */
    hata() {
      if (yazmaHatasi && saat() - sonYazmaDenemesi >= 30_000) yaz();
      return okumaHatasi ?? tutma() ?? yazmaHatasi;
    },
  };
}
