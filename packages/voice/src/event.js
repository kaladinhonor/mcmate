// Uyandırma/konuşma penceresi kararı ve süpervizöre olay gönderimi.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { uyandirmaBul, uyandirmaCikar } from './text.js';
import { durIstegiMi } from './stop.js';
import { rootDir } from './settings.js';

/** Kurulum kökü (A1: MCMATE_ROOT > MCAI_KOK > depo kökü arama; settings.js rootDir). */
const KOK = rootDir();
/** Ö10: /event anahtar başlığı (süpervizör http-api.ts OLAY_BASLIK). Görev 31: bir sürüm eski adı ESKI_OLAY_BASLIK da gönderilir. */
export const OLAY_BASLIK = 'x-mcmate-event-key'; export const ESKI_OLAY_BASLIK = 'x-mcai-olay';
const ANAHTAR_KALIP = /^[A-Za-z0-9_-]{24,128}$/;

/**
 * Olay anahtarının arandığı dosyalar: `<kök>/.runtime/olay-anahtari`, ardından eski OSS yeri
 * `<kök>/packages/.runtime/olay-anahtari` (A1 öncesi süpervizör/hub OSS'te kök yerine packages/ altına yazıyordu;
 * bir sürüm boyunca okunur).
 */
export function anahtarAdaylari(kok = KOK) {
  return [path.join(kok, '.runtime', 'olay-anahtari'), path.join(kok, 'packages', '.runtime', 'olay-anahtari')];
}

/**
 * Ö10: süpervizörün (ya da eklenti hub'ının) olay anahtarı. Aday dosyalardan geçerli olanların EN YENİSİ (süpervizör
 * her açılışta yazar; bayat bir eski dosya seçilmez), yoksa MCMATE_EVENT_KEY (eski adı MCAI_OLAY_ANAHTARI). `dosya` verilirse yalnız o dosya.
 * Anahtar loglanmaz.
 */
export function olayAnahtari({ env = process.env, kok = KOK, dosya } = {}) {
  let en = null;
  for (const f of dosya ? [dosya] : anahtarAdaylari(kok)) {
    try {
      const a = readFileSync(f, 'utf8').trim();
      if (!ANAHTAR_KALIP.test(a)) continue;
      const t = statSync(f).mtimeMs;
      if (!en || t > en.t) en = { a, t };
    } catch { /* dosya yok */ }
  }
  if (en) return en.a;
  const e = (env.MCMATE_EVENT_KEY ?? env.MCAI_OLAY_ANAHTARI)?.trim();
  return e && ANAHTAR_KALIP.test(e) ? e : null;
}

/**
 * Kişi başı "botla konuşuyor" penceresi (A07-6, KARARLAR: ayrıntılı pencere yönetimi yok).
 * Pencere yalnız uyandırma kelimesiyle açılır ve o andan itibaren sabit süre (20 sn) sürer; pencere içindeki
 * sözler pencereyi UZATMAZ (arkadaşlar arası sohbet sınırsızca modele akmasın). Bot sesli cevap verince
 * o an açık olan pencereler bir kez yenilenir (botKonustu), böylece kişi cevaba karşılık verebilir.
 */
export class KonusmaPenceresi {
  constructor({ sureSn = 20, simdi = () => Date.now() } = {}) {
    this.sureMs = sureSn * 1000;
    this.simdi = simdi;
    this.son = new Map(); // userId -> ms
  }
  icinde(userId) {
    const t = this.son.get(userId);
    return t !== undefined && this.simdi() - t <= this.sureMs;
  }
  yenile(userId) {
    this.son.set(userId, this.simdi());
  }
  /** Bot konuştu: açık pencereleri şimdiden itibaren yeniden başlat; kapanmışları temizle. */
  botKonustu() {
    for (const id of [...this.son.keys()]) {
      if (this.icinde(id)) this.yenile(id); else this.son.delete(id);
    }
  }
}

/**
 * Bir transkriptin bota yönelik olup olmadığına karar verir.
 * @returns {{yonelik: boolean, neden: 'uyandirma'|'pencere'|null, kelime: string|null}}
 */
export function karar(metin, userId, kelimeler, pencere, ikincil = []) {
  if (!metin || !metin.trim()) return { yonelik: false, neden: null, kelime: null };
  const kelime = uyandirmaBul(metin, kelimeler);
  if (kelime) {
    pencere?.yenile(userId);
    return { yonelik: true, neden: 'uyandirma', kelime };
  }
  // Görev 7 md.7: ikincil kelime (bot/botum) tek başına uyandırmaz; yalnız kısa "bot dur" (modelsiz dur) istisna.
  // Pencere açılmaz (bot'lu sohbet sürmesin).
  if (ikincil.length) {
    const ik = uyandirmaBul(metin, ikincil);
    if (ik && durIstegiMi(metin, ikincil)) return { yonelik: true, neden: 'uyandirma', kelime: ik };
  }
  if (pencere?.icinde(userId)) {
    if (process.env.MCMATE_WINDOW_EXTEND === '1') pencere.yenile(userId); // eski davranış (yalnız geri dönüş için)
    return { yonelik: true, neden: 'pencere', kelime: null };
  }
  return { yonelik: false, neden: null, kelime: null };
}

/**
 * Görev 22 B: KWS bilgisiyle karar. KWS botun adını duyduysa (`kws.tur === 'ad'`) STT metni adı yanlış yazsa da söz
 * uyandırmadır (pencere açılır/yenilenir). "bot dur" tetiği (`tur === 'dur'`) zorlamaz: metin yine `karar` ile (modelsiz
 * dur kuralı) değerlendirilir. kws yoksa `karar` ile aynı.
 * Ek alanlar: kwsZorla (karar KWS sayesinde verildi), yalnizAd (KWS adı duydu, metinde ad yok ve en çok 1 kelime var:
 * STT'nin adı yanlış yazdığı "yalnız ad" sözü -> onay sesi, modele gitmez).
 */
export function kwsKarar(metin, userId, kelimeler, pencere, ikincil = [], kws = null) {
  const k = karar(metin, userId, kelimeler, pencere, ikincil);
  if (kws?.tur !== 'ad' || !metin?.trim()) return k;
  if (k.yonelik && k.neden === 'uyandirma') return k;
  pencere?.yenile(userId);
  const kalan = uyandirmaCikar(metin, kelimeler).split(' ').filter((t) => t && !HITAP_DOLGU.has(t));
  return { yonelik: true, neden: 'uyandirma', kelime: null, kwsZorla: true, yalnizAd: kalan.length <= 1 };
}

/**
 * Bir sözün yolu (bridge.js transkriptIsle; birim testli): 'yok' (bota değil), 'yalnizAd' (A07-6: yalnız ad -> onay sesi,
 * modele gitmez), 'istek' (request-flow istekIsle). k: kwsKarar sonucu.
 * @param {string} metin
 * @param {{userId: string, kelimeler: string[], tumKelimeler: string[], pencere?: KonusmaPenceresi|null, ikincil?: string[], kws?: {tur: string}|null}} o
 */
export function sozKarari(metin, { userId, kelimeler, tumKelimeler, pencere = null, ikincil = [], kws = null }) {
  const k = kwsKarar(metin, userId, kelimeler, pencere, ikincil, kws);
  if (!k.yonelik) return { k, yol: 'yok' };
  if (k.neden === 'uyandirma' && (yalnizUyandirma(metin, tumKelimeler) || k.yalnizAd)) return { k, yol: 'yalnizAd' };
  return { k, yol: 'istek' };
}

/** Hitapta tek başına anlam taşımayan dolgu kelimeleri (katlanmış). */
const HITAP_DOLGU = new Set(['hey', 'ey', 'hay', 'ya', 'yahu', 'abi', 'kanka', 'lan', 'dostum', 'oglum', 'hocam', 'bakalim']);

/**
 * A07-6: söz yalnız uyandırma kelimesinden (ve "hey" gibi dolgudan) mı ibaret? ("<ad>." / "hey <ad>")
 * Öyleyse modele olay gönderilmez; yalnız onay sesi çalınır ve pencere açılır, asıl istek sonraki sözde gelir.
 */
export function yalnizUyandirma(metin, kelimeler) {
  const kalan = uyandirmaCikar(metin, kelimeler);
  return kalan.split(' ').filter((t) => t && !HITAP_DOLGU.has(t)).length === 0;
}

/**
 * ARAYUZLER.md: POST /event gövdesi.
 * Sözleşme (A06-1): her olay discordId taşır; user yalnız kisiler.json eşleşmesinde arkadaşın MC adıdır,
 * değilse "misafir" ve görünen ad ayrı displayName alanındadır (discord-identity.js).
 * kaynak (A07-4): "stt" (sesten yazıya, hata olabilir) | "yazi". neden: "uyandirma" | "pencere" | "mention".
 */
export function olayGovdesi({ source, user, discordId, text, priority = 'now', displayName, kaynak, neden }) {
  if (source !== 'discord_voice' && source !== 'discord_text') throw new Error(`geçersiz source: ${source}`);
  if (!/^\d{5,25}$/.test(String(discordId ?? ''))) throw new Error('discordId zorunlu (A06-1)');
  const g = { source, user: String(user), discordId: String(discordId), text: String(text), priority };
  if (displayName) g.displayName = String(displayName);
  if (kaynak) g.kaynak = String(kaynak);
  if (neden) g.neden = String(neden);
  return g;
}

/** Channel id rule (supervisor event-queue.ts CHANNEL_ID, channels/registry.js). */
export const CHANNEL_ID = /^[a-z][a-z0-9_-]{1,23}$/;
/** Max replyTo size in bytes (supervisor MAX_REPLY_TO). */
export const MAX_REPLY_TO = 256;

/**
 * Task 14 item 2: POST /event body for a non-Discord chat channel (source "chat").
 * Identity is decided by the supervisor from `userRef` (exact people[].identities match); `user` is informational.
 */
export function chatEventBody({ channel, userRef, route, replyTo, user, displayName, text, priority = 'next', kaynak, neden }) {
  if (typeof channel !== 'string' || !CHANNEL_ID.test(channel) || channel === 'discord') throw new Error(`invalid channel: ${channel}`);
  if (typeof userRef !== 'string' || !userRef.startsWith(channel + ':') || !/^[a-z][a-z0-9_-]{1,23}:\S{1,128}$/.test(userRef)) throw new Error('invalid userRef');
  const g = { source: 'chat', channel, userRef, user: String(user ?? 'misafir'), text: String(text), priority };
  if (route) g.route = String(route);
  if (replyTo !== undefined) {
    if (typeof replyTo !== 'string' || !replyTo || Buffer.byteLength(replyTo, 'utf8') > MAX_REPLY_TO) throw new Error('invalid replyTo');
    g.replyTo = replyTo;
  }
  if (displayName) g.displayName = String(displayName);
  if (kaynak) g.kaynak = String(kaynak);
  if (neden) g.neden = String(neden);
  return g;
}

/** Süpervizöre gönderir. Ağ hatasında atmaz; {ok:false} döner. */
export async function olayGonder(url, govde, { zamanAsimiMs = 3000, fetchFn = fetch, anahtar = olayAnahtari() } = {}) {
  try {
    const r = await fetchFn(url.replace(/\/$/, '') + '/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(anahtar ? { [OLAY_BASLIK]: anahtar, [ESKI_OLAY_BASLIK]: anahtar } : {}) },
      body: JSON.stringify(govde),
      signal: AbortSignal.timeout(zamanAsimiMs),
    });
    let veri = null;
    try { veri = await r.json(); } catch { /* gövdesiz */ }
    return { ok: r.status === 202 || r.ok, status: r.status, veri };
  } catch (e) {
    return { ok: false, status: 0, hata: e?.name || 'hata' };
  }
}
