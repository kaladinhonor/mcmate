// Görev 22 B: kişi başı cümle kapısı — hangi cümle STT'ye gider? (bridge.js dinle() bunu CumleBolucu'ya bağlar)
//   text : her cümle STT'ye (G21 ve öncesi davranış; uyandırma STT metninde aranır).
//   kws  : her cümle KWS'ye; STT yalnız (a) açık konuşma penceresindeki cümleler ve (b) KWS'nin botun adını ya da
//          "bot dur"u duyduğu cümleler için çalışır. (b)'de cümle başından beri tamponlanan ses de STT'ye verilir (adın
//          öncesi kaybolmaz); tetik cümle sürerken gelirse STT o anda başlar, sonda gelirse cümle bitince.
//   both : her cümle STT'ye ve KWS'ye; KWS tetiği STT metni adı kaçırsa da uyandırır (birleşim).
// Sonuç geri çağrısı: sonuc(metin, {ms, sozSonu, kws: {tur:'ad'|'dur', etiket}|null}).
import { etiketCoz } from './kws.js';

export const WAKE_MODLARI = ['kws', 'text', 'both'];
/**
 * G22 ölçümüne göre varsayılan (notlar/g22/V-SES.md): seda-v0.2 KWS kipi sentetik derlemde hedefi tuttu (kaçırma %8,3,
 * 678 olumsuzda 0 yanlış tetik, 10 dk olumsuz akışta 0; metin yolu: %13,3 / 12 / 4). KWS yüklenemezse köprü 'text'e düşer.
 * Eski davranış: voice.wake.mode: "text" ya da MCMATE_WAKE_MODE=text.
 */
export const VARSAYILAN_WAKE_MODU = 'kws';

/**
 * voice.wake.mode (ayar) ve MCMATE_WAKE_MODE (ortam, öncelikli) -> geçerli mod.
 * Geçersiz değer -> varsayılan.
 */
export function wakeModu(s, env = process.env) {
  const e = String(env?.MCMATE_WAKE_MODE ?? '').trim().toLowerCase();
  if (WAKE_MODLARI.includes(e)) return e;
  const m = String(s?.voice?.wake?.mode ?? '').trim().toLowerCase();
  return WAKE_MODLARI.includes(m) ? m : VARSAYILAN_WAKE_MODU;
}

/**
 * Task 26 (Y06): what happens when wake mode is `kws` but the local keyword spotter is unavailable (model missing,
 * load error). `safe` (default): a cloud recogniser never hears continuous speech; the bridge falls back to the local
 * recogniser for the wake word, or drops the sentence when there is none. `text`: the behaviour before Task 26 (every
 * sentence goes to the selected recogniser, cloud included). Environment: MCMATE_VOICE_KWS_FALLBACK=text.
 */
export function kwsYedekKipi(env = process.env) {
  return String(env?.MCMATE_VOICE_KWS_FALLBACK ?? '').trim().toLowerCase() === 'text' ? 'text' : 'safe';
}

/**
 * Task 26 (Y06): the recogniser for a sentence that starts while wake mode is `kws`, the spotter is unavailable and
 * nobody is talking to the bot. Pure; the bridge passes this to SesKapisi as `kwsYokStt`.
 *   - the selected recogniser is local: it is used (text wake on this machine, as before)
 *   - it is a cloud recogniser: only the LOCAL one may hear the sentence (`yerelAkis`), or nothing when the local
 *     model is not installed (null: the gate drops the sentence)
 *   - `fallback` 'text' (MCMATE_VOICE_KWS_FALLBACK=text): the selected recogniser, cloud included (before Task 26)
 * @param {{provider: {bulutStt?: boolean, akis: Function, yerelAkis?: Function}, fallback?: 'safe'|'text', localSttAvailable?: boolean}} o
 * @returns {{akis: Function}|null}
 */
export function recogniserWithoutSpotter({ provider, fallback = 'safe', localSttAvailable = false }) {
  if (!provider?.bulutStt || fallback === 'text') return provider;
  return localSttAvailable ? { akis: () => provider.yerelAkis() } : null;
}

/**
 * Task 26 (Y06): bounded retry for a keyword spotter that failed to load at run time. One failure used to switch the
 * bridge to text wake for the rest of the process (and with a cloud recogniser that meant continuous cloud
 * recognition). Now a failure only takes the spotter out for a back-off period; while it is out the gate uses its
 * "no KWS" path. After `enCok` failed attempts it stays out until the bridge restarts.
 */
export class KwsDevre {
  constructor({ merdivenMs = [30_000, 120_000, 600_000], enCok = 5, simdi = () => Date.now() } = {}) {
    Object.assign(this, { merdivenMs, enCok, simdi });
    this.hataSayisi = 0;
    this.sonrakiDeneme = 0;
    this.sonHata = null;
  }

  /** Spotter may be used (or retried) now. */
  get kullanilabilir() { return !this.tukendi && this.simdi() >= this.sonrakiDeneme; }
  get tukendi() { return this.hataSayisi >= this.enCok; }

  /** Registers a load failure. Returns the back-off in ms, or null when retries are exhausted. */
  hata(mesaj) {
    if (this.hataSayisi > 0 && this.simdi() < this.sonrakiDeneme) return this.sonrakiDeneme - this.simdi(); // already backing off
    this.hataSayisi++;
    this.sonHata = String(mesaj ?? '').slice(0, 200);
    if (this.tukendi) return null;
    const ms = this.merdivenMs[Math.min(this.hataSayisi - 1, this.merdivenMs.length - 1)];
    this.sonrakiDeneme = this.simdi() + ms;
    return ms;
  }

  basari() { this.hataSayisi = 0; this.sonrakiDeneme = 0; this.sonHata = null; }

  durum() {
    return { kullanilabilir: this.kullanilabilir, hata: this.hataSayisi, tukendi: this.tukendi, sonHata: this.sonHata, yenidenDenemeMs: this.kullanilabilir ? 0 : this.tukendi ? null : Math.max(0, this.sonrakiDeneme - this.simdi()) };
  }
}

/** Tetik listesinden en güçlüsü: 'ad' > 'dur'. */
function enIyiTetik(etiketler) {
  let sec = null;
  for (const e of etiketler ?? []) {
    const c = etiketCoz(e);
    if (!sec || (sec.tur === 'dur' && c.tur === 'ad')) sec = { ...c, etiket: e };
  }
  return sec;
}

export class SesKapisi {
  /**
   * @param {object} o
   * @param {'kws'|'text'|'both'} o.mod
   * @param {{akis: () => {besle: Function, bitir: () => Promise<string>|string, iptal?: Function}}} o.stt
   * @param {{akis: (onTetik: Function) => {besle: Function, son: () => Promise<string[]>, iptal: Function}}|null} o.kws
   * @param {() => boolean} o.pencereAcik      cümle başında bu kişinin konuşma penceresi açık mı
   * @param {(metin: string, ek: object) => any} o.sonuc
   * @param {(tetik: object) => void} [o.uyandi]  KWS tetiği (ön ısıtma, "bir saniye")
   * @param {number} [o.enCokTamponSn]
   * @param {() => ({akis: Function}|null)} [o.kwsYokStt]  Task 26 (Y06): recogniser for a sentence that starts with the
   *   window closed while mode is `kws` and the spotter is unavailable. Returns a recogniser that is allowed to hear
   *   continuous speech (the local one), or null: the sentence is dropped. Not given: `stt` is used (the behaviour
   *   before Task 26; only safe when `stt` is local).
   */
  constructor({ mod = 'text', stt, kws = null, pencereAcik = () => false, sonuc, uyandi = () => {}, uyar = () => {}, enCokTamponSn = 20, simdi = () => Date.now(), kwsYokStt }) {
    Object.assign(this, { mod, stt, kws, pencereAcik, sonuc, uyandi, uyar, simdi, kwsYokStt });
    this.enCokTampon = enCokTamponSn * 16000;
    this.c = null; // süren cümle
    // kwsYokYerel: sentences heard by a local recogniser because the spotter was unavailable; kwsYokBulut: the same
    // sentences sent to a CLOUD recogniser (only with MCMATE_VOICE_KWS_FALLBACK=text); kwsYokAtlanan: dropped.
    this.sayac = { cumle: 0, stt: 0, kwsAtlanan: 0, kwsTetik: 0, kwsYokAtlanan: 0, kwsYokYerel: 0, kwsYokBulut: 0 };
  }

  /** KWS nesnesi (ayarda fonksiyon da olabilir: köprü KWS yüklenemezse null döndürüp metin kipine düşer). */
  _kws() { return this.mod === 'text' ? null : (typeof this.kws === 'function' ? this.kws() : this.kws) ?? null; }
  get kwsAktif() { return !!this._kws(); }

  baslangic() {
    if (this.c) this._iptal(this.c);
    const c = { stt: null, kws: null, tampon: [], tamponOrnek: 0, tetik: null, bitti: false };
    this.c = c;
    this.sayac.cumle++;
    const kws = this._kws();
    if (kws) c.kws = kws.akis((etiket) => this._tetik(c, etiket));
    const pencere = this.pencereAcik();
    if (!kws && this.mod === 'kws' && !pencere && typeof this.kwsYokStt === 'function') {
      // Y06: no spotter and nobody is talking to the bot. The selected recogniser (possibly a cloud one) must not hear
      // this sentence; only a recogniser the caller explicitly allows for continuous speech may.
      const yedek = this.kwsYokStt();
      if (!yedek) { c.atla = true; this.sayac.kwsYokAtlanan++; return; }
      c.stt = yedek.akis();
      if (yedek.bulutStt === true) this.sayac.kwsYokBulut++; else this.sayac.kwsYokYerel++;
      return;
    }
    const dogrudan = !kws || this.mod === 'both' || pencere;
    if (dogrudan) c.stt = this.stt.akis();
  }

  parca(f) {
    const c = this.c;
    if (!c) return;
    if (c.atla) return; // Y06: dropped sentence, audio is not kept
    c.kws?.besle(f);
    if (c.stt) { c.stt.besle(f); return; }
    if (c.tamponOrnek + f.length > this.enCokTampon) { // aşırı uzun cümle: en eski ses düşer
      const at = c.tampon.shift();
      c.tamponOrnek -= at?.length ?? 0;
    }
    c.tampon.push(Float32Array.from(f));
    c.tamponOrnek += f.length;
  }

  _tetik(c, etiket) {
    if (c.bitti && c.tetik) return;
    const yeni = enIyiTetik([etiket]);
    if (!c.tetik || (c.tetik.tur === 'dur' && yeni.tur === 'ad')) c.tetik = yeni;
    this.sayac.kwsTetik++;
    try { this.uyandi(c.tetik); } catch (e) { this.uyar(`uyandırma ön ısıtma: ${e?.message ?? e}`); }
    if (!c.bitti && !c.stt) this._sttBaslat(c);
  }

  _sttBaslat(c) {
    c.stt = this.stt.akis();
    for (const f of c.tampon) c.stt.besle(f);
    c.tampon = []; c.tamponOrnek = 0;
  }

  _iptal(c) {
    c.bitti = true;
    try { c.stt?.iptal?.(); } catch { /* */ }
    try { c.kws?.iptal(); } catch { /* */ }
    c.tampon = [];
  }

  /** Cümle sonu. gecerli=false (çok kısa ses) -> atılır. Dönüş: işlem bitince çözülen Promise. */
  async bitis({ gecerli = true } = {}) {
    const c = this.c;
    this.c = null;
    if (!c) return;
    const sozSonu = this.simdi();
    if (!gecerli || c.atla) { this._iptal(c); return; }
    c.bitti = true;
    const kwsSon = c.kws ? Promise.resolve(c.kws.son()).catch(() => []) : Promise.resolve([]);
    let metinSoz = null;
    let ms = 0;
    const sttBitir = () => { const t = performance.now(); return Promise.resolve(c.stt.bitir()).then((m) => { ms = Math.round(performance.now() - t); return m; }); };
    if (c.stt) {
      metinSoz = sttBitir();
    } else {
      // KWS kipi, pencere kapalı: cümle sonundaki son tetikleri bekle; ad duyulmadıysa STT hiç çalışmaz.
      const son = await kwsSon;
      const tetik = c.tetik ?? enIyiTetik(son);
      if (!tetik) { this.sayac.kwsAtlanan++; c.tampon = []; return; }
      if (!c.tetik) {
        c.tetik = tetik;
        this.sayac.kwsTetik++;
        try { this.uyandi(tetik); } catch { /* */ }
      }
      this._sttBaslat(c);
      metinSoz = sttBitir();
    }
    this.sayac.stt++;
    const [metin, son] = await Promise.all([metinSoz.catch(() => ''), kwsSon]);
    const tetik = c.tetik ?? enIyiTetik(son);
    if (!metin) return;
    return this.sonuc(metin, { ms, sozSonu, kws: tetik ? { tur: tetik.tur, etiket: tetik.etiket } : null });
  }

  /** Akış kapandı (kişi kanaldan çıktı vb.). */
  kapat() { if (this.c) { this._iptal(this.c); this.c = null; } }
}
