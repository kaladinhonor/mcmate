// @ts-check
// Görev 22 C: bulut sağlayıcıları için ortak HTTP yardımcıları — zaman aşımı, hata sınıfı, anahtar gizleme, WAV sarma.
// Anahtar değerleri hiçbir hata metnine / loga girmez: hata metinleri `gizle()` ile süzülür ve anahtarlar yalnız istek
// başlığında (x-goog-api-key / xi-api-key) gider, URL'ye yazılmaz.
import { wavAyristir, yenidenOrnekle, s16ToFloat, wavYaz } from '../audio-pcm.js';

export class BulutHatasi extends Error {
  /** @param {'zaman-asimi'|'http'|'ag'|'bicim'|'anahtar'|'iptal'|'yonlendirme'} kod */
  constructor(kod, mesaj, { durum = null, agKodu = null, gonderildi = null } = {}) {
    super(mesaj);
    this.name = 'BulutHatasi';
    this.kod = kod;
    this.durum = durum;
    /** Low-level network error code (ECONNREFUSED, ENOTFOUND, ...) for `ag` errors; never contains request data. */
    this.agKodu = agKodu;
    /** For `iptal`: false when the call was cancelled before anything was sent, true when the request had left. */
    this.gonderildi = gonderildi;
  }
}

/** Metindeki anahtar değerlerini ***'a çevirir (en az 6 karakterlik değerler). */
export function gizle(metin, anahtarlar = []) {
  let s = String(metin ?? '');
  for (const k of anahtarlar) if (typeof k === 'string' && k.length >= 6) s = s.split(k).join('***');
  return s;
}

/**
 * Task 26 (B9b, redirects): a cloud voice request carries the API key header and the audio. fetch follows redirects
 * by default and resends both to the new address (307/308 also resend the body), so a redirect could move them to
 * another origin, or from https to plain http. Redirects are therefore not followed: a 3xx answer is an error
 * (`yonlendirme`) and the arm falls back to local voice. Old behaviour: MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS=1.
 */
export const yonlendirmeIzle = (env = process.env) => env?.MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS === '1';

/**
 * fetch + zaman aşımı + dış iptal sinyali. Başarısız durum kodu BulutHatasi('http') olur (gövdenin ilk 200 karakteri, süzülmüş).
 * Redirects are refused (see `yonlendirmeIzle`). A cancel is reported with `gonderildi`: false when the signal was
 * already aborted (nothing was sent), true when the request had been handed to fetch.
 * @returns {Promise<Response>}
 */
export async function istek(fetchFn, url, init, { zamanAsimiMs, signal, anahtarlar = [], ad = 'bulut', env = process.env }) {
  if (signal?.aborted) throw new BulutHatasi('iptal', `${ad}: iptal edildi`, { gonderildi: false });
  const sinyaller = [AbortSignal.timeout(zamanAsimiMs)];
  if (signal) sinyaller.push(signal);
  const birlesik = AbortSignal.any(sinyaller);
  const izle = yonlendirmeIzle(env);
  let r;
  try {
    r = await fetchFn(url, { ...init, ...(izle ? {} : { redirect: 'manual' }), signal: birlesik });
  } catch (e) {
    if (signal?.aborted) throw new BulutHatasi('iptal', `${ad}: iptal edildi`, { gonderildi: true });
    if (birlesik.aborted || e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new BulutHatasi('zaman-asimi', `${ad}: ${zamanAsimiMs} ms içinde yanıt yok`);
    const agKodu = typeof (e?.cause?.code ?? e?.code) === 'string' ? (e?.cause?.code ?? e?.code) : null;
    throw new BulutHatasi('ag', `${ad}: ağ hatası (${gizle(e?.cause?.code ?? e?.code ?? e?.message, anahtarlar)})`, { agKodu });
  }
  // `manual` hands the 3xx answer back instead of following it (an injected fetch that ignores the option is caught
  // by the same check). The Location value is not echoed: it may carry credentials.
  if (!izle && (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400))) {
    try { await r.body?.cancel(); } catch { /* */ }
    throw new BulutHatasi('yonlendirme', `${ad}: redirect refused (HTTP ${r.status || '3xx'}); the key and the audio are not sent to another address. Point voice.cloud.endpoints at the final URL`, { durum: r.status || null });
  }
  if (!r.ok) {
    let govde = '';
    try { govde = (await r.text()).slice(0, 200); } catch { /* */ }
    throw new BulutHatasi('http', `${ad}: HTTP ${r.status}${govde ? ` ${gizle(govde, anahtarlar).replace(/\s+/g, ' ')}` : ''}`, { durum: r.status });
  }
  return r;
}

/** s16le mono ham PCM -> WAV Buffer. */
export function pcmWav(pcm, sampleRate) {
  const b = Buffer.alloc(44 + pcm.length);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + pcm.length, 4); b.write('WAVE', 8, 'ascii'); b.write('fmt ', 12, 'ascii');
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36, 'ascii');
  b.writeUInt32LE(pcm.length, 40);
  Buffer.from(pcm.buffer ?? pcm, pcm.byteOffset ?? 0, pcm.length).copy(b, 44);
  return b;
}

/** Köprünün beklediği biçim: 48 kHz mono 16-bit WAV. Başka oran/kanal gelirse dönüştürür. */
export function wav48kMono(buf) {
  const w = wavAyristir(buf);
  if (w.sampleRate === 48000 && w.channels === 1) return buf;
  return wavYaz(yenidenOrnekle(s16ToFloat(w.pcm, w.channels), w.sampleRate, 48000), 48000);
}

/** Float32 16 kHz mono -> WAV (bulut STT girdisi). */
export const sesWav16k = (f32) => wavYaz(f32, 16000);

/** Kimlik başlığı: `{ [ad]: deger }` (anahtar değeri günlüğe yazılmaz; `istek` hatalarda `gizle` ile maskeler). */
export const kimlikBasligi = (ad, deger) => ({ [ad]: deger });

/**
 * Task 26 (B9b): a cloud voice endpoint carries the API key in a request header and the speech itself, so it must be
 * https. Plain http is accepted only for loopback (local test servers and proxies). Returns null when the base URL is
 * acceptable, otherwise a short reason (the URL is not echoed: it may hold credentials).
 * Old behaviour (any URL): MCMATE_VOICE_CLOUD_ALLOW_HTTP=1.
 */
export function tabanKusuru(taban, env = process.env) {
  let u;
  try { u = new URL(String(taban)); } catch { return 'not a valid URL'; }
  if (u.username || u.password) return 'credentials in the URL are not allowed';
  if (u.protocol === 'https:') return null;
  if (u.protocol !== 'http:') return `unsupported scheme ${u.protocol}`;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)) return null;
  if (env?.MCMATE_VOICE_CLOUD_ALLOW_HTTP === '1') return null;
  return 'plain http is only allowed for loopback addresses (use https)';
}
