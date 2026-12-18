// Görev 25 B: kanalda insan varken uyandırma modelleri sıcak kalsın.
// G22 tembel kipinde KWS ses kanalındaki ilk sözde, STT ise yalnız KWS tetiğinden sonra yükleniyordu: ikisi de soğukken
// "<botun adı> ..." -> metin ~7,4 sn (notlar/g22/V-SES.md §5). KanalIsitici bunu kanal varlığına bağlar:
//  - Botun ses kanalına (bot ve diğer botlar hariç) bir insan girince (sayı artınca) uyandırma kaynakları (KWS kipinde
//    KWS + STT, text kipinde yalnız STT) arka planda hemen yüklenmeye başlar; ilk söz beklenmez.
//  - Kanalda biri konuşmaya başlayınca (insan sesi) kaynaklar "kullanıldı" sayılır; boşaltılmışlarsa hepsi birlikte
//    (paralel) yeniden ısınır. Böylece `voice.idleUnloadMin` "kanalda kimse konuşmadı" süresi olur: insanlar kendi
//    aralarında konuşurken STT de boşalmaz.
//  - Kanal boşalınca (insan 0 / bot kanalda değil) `bosKanalBosaltMs` (vars. 60 sn, en çok idle süresi) beklenir; bu
//    sürede kimse dönmezse ve kaynak kanal boşaldıktan sonra başka bir yoldan (ör. Telegram sesli notu) kullanılmadıysa
//    hemen boşaltılır. Giriş/çıkış dalgalanması bu bekleme ile süzülür. Kullanımdaki kaynak (açık cümle) boşaltılmaz; ona
//    olağan boşta zamanlayıcısı bakar.
//  - Kanalda insan varken kimse `voice.idleUnloadMin` boyunca konuşmazsa olağan boşta zamanlayıcısı boşaltır (RAM);
//    sonraki ilk sözde hepsi paralel ısınır.
// TTS bu sınıfın dışında: KWS tetiğinde ısınır (G22, korunur).
// Eski davranış (G22 tembel kip aynen): MCMATE_VOICE_WARM_ON_JOIN=0. Eager kipte (MCMATE_VOICE_EAGER=1 ya da
// voice.idleUnloadMin: 0) modeller zaten hep yüklü: sınıf kapalı.

export const BOS_KANAL_BOSALT_MS = 60_000;
const KULLANIM_PAYI_MS = 5_000;

/**
 * Isıtma açık mı: eager kipte gereksiz (hep yüklü), MCMATE_VOICE_WARM_ON_JOIN=0 eski G22 davranışı.
 * @param {{eager: boolean}} bellek  settings.js voiceMemoryMode() sonucu
 */
export function kanalIsitmaAcikMi(bellek, env = process.env) {
  if (bellek?.eager) return false;
  return String(env?.MCMATE_VOICE_WARM_ON_JOIN ?? '').trim() !== '0';
}

/** Kanal boşalınca boşaltma beklemesi: 60 sn, boşta süresinden uzun olmaz (kısa idle ayarında idle süresi). */
export function bosKanalBekleme(idleMs, varsayilan = BOS_KANAL_BOSALT_MS) {
  return idleMs > 0 ? Math.min(varsayilan, idleMs) : varsayilan;
}

/**
 * Ses kanalındaki insan sayısı: botun kendisi ve bot hesapları (müzik botu vb.) sayılmaz.
 * @param {Iterable<{id: string, channelId: string|null, member?: {user?: {bot?: boolean}}}>} durumlar  VoiceState'ler
 */
export function insanSay(durumlar, kanalId, botId) {
  if (!kanalId) return 0;
  let n = 0;
  for (const v of durumlar ?? []) if (v?.channelId === kanalId && v.id !== botId && !v.member?.user?.bot) n++;
  return n;
}

/**
 * "Bir saniye" (soğuk başlangıç sesi) ertelensin mi: ısıtma açıkken STT zaten yükleniyorsa (insan girince başladı) tetikte
 * hemen çalma; BIR_SANIYE_ERTELEME_MS sonra hâlâ hazır değilse çal. STT hiç yüklenmiyorsa (uyku) ya da ısıtma kapalıysa
 * G22 davranışı: hemen çal.
 */
export const BIR_SANIYE_ERTELEME_MS = 1000;
export function birSaniyeErtele({ acik, sttDurum }) {
  return !!acik && sttDurum === 'yukleniyor';
}

export class KanalIsitici {
  /**
   * @param {object} o
   * @param {() => Array<import('./lazy.js').TembelKaynak|null>} o.kaynaklar  güncel uyandırma kaynakları (null atlanır)
   * @param {boolean} [o.acik]
   * @param {number} [o.bosKanalBosaltMs]
   */
  constructor({ kaynaklar, acik = true, bosKanalBosaltMs = BOS_KANAL_BOSALT_MS, simdi = () => Date.now(), zaman = { setTimeout, clearTimeout }, log = () => {}, uyar = () => {} }) {
    Object.assign(this, { _kaynaklar: kaynaklar, acik, bosKanalBosaltMs, simdi, zaman, log, uyar });
    this.insan = 0;
    this._bosZ = null;
    this._bosT = 0;
    this.sayac = { isitma: 0, konusmaIsitma: 0, bosKanalBosaltma: 0 };
  }

  kaynaklar() {
    try { return (this._kaynaklar() ?? []).filter(Boolean); } catch (e) { this.uyar(`ısıtma kaynakları: ${e?.message ?? e}`); return []; }
  }

  _bosIptal() { if (this._bosZ) { this.zaman.clearTimeout(this._bosZ); this._bosZ = null; } }

  /**
   * Botun kanalındaki insan sayısı değişti (ses durumu olayı, kanala giriş/çıkış). n: sayı; null = bilinmiyor (yok sayılır).
   * Bot kanalda değilse çağıran 0 verir.
   */
  insanDegisti(n) {
    if (!this.acik || n === null || n === undefined || !Number.isFinite(n)) return;
    const onceki = this.insan;
    this.insan = Math.max(0, n);
    if (this.insan > 0) {
      this._bosIptal();
      if (this.insan > onceki) this._isit(`kanala insan girdi (${onceki} -> ${this.insan})`, 'isitma');
      return;
    }
    // Yalnız insan -> boş geçişinde: kanal dışı kullanım (Telegram sesli notu) olağan boşta süresine tabi kalır.
    if (onceki > 0) this._bosPlanla();
  }

  /** Kanalda bir insan konuşmaya başladı (cümle başı): kaynaklar kullanılmış sayılır; boşaltılmışlarsa birlikte ısınır. */
  konusmaBasladi() {
    if (!this.acik) return;
    const uyuyan = [];
    for (const k of this.kaynaklar()) {
      if (k.hazirMi) k.dokun();
      else if (k.durum === 'uyku') uyuyan.push(k);
    }
    if (uyuyan.length) {
      this.sayac.konusmaIsitma++;
      this.log(`kanalda konuşma: ${uyuyan.map((k) => k.ad).join(' + ')} birlikte ısınıyor`);
      for (const k of uyuyan) k.isit();
    }
  }

  _isit(neden, sayacAd) {
    const ks = this.kaynaklar();
    const isinacak = ks.filter((k) => !k.hazirMi);
    for (const k of ks) k.isit(); // hazırsa yalnız kullanım işareti
    if (isinacak.length) {
      this.sayac[sayacAd]++;
      this.log(`${neden}: ${isinacak.map((k) => k.ad).join(' + ')} arka planda ısınıyor`);
    }
  }

  _bosPlanla() {
    if (this._bosZ) return;
    const ks = this.kaynaklar().filter((k) => k.durum !== 'uyku' && k.bosSureMs > 0);
    if (!ks.length) return;
    const ms = this.bosKanalBosaltMs;
    this._bosT = this.simdi();
    this._bosZ = this.zaman.setTimeout(() => { this._bosZ = null; this._bosKanalBosalt().catch((e) => this.uyar(`boş kanal boşaltma: ${e?.message ?? e}`)); }, ms);
    this._bosZ?.unref?.();
  }

  async _bosKanalBosalt() {
    if (this.insan > 0) return;
    const giden = [];
    for (const k of this.kaynaklar()) {
      if (k.durum === 'uyku' || !(k.bosSureMs > 0) || k.mesgul > 0) continue;
      // Kanal boşaldıktan sonra başka yoldan kullanıldı (Telegram sesli notu vb.): olağan boşta zamanlayıcısına kalır.
      // (5 sn pay: çıkış anında biten son cümle kullanımı saymaz.)
      if (k.sonKullanim > this._bosT + KULLANIM_PAYI_MS) continue;
      giden.push(k);
    }
    if (!giden.length) return;
    this.sayac.bosKanalBosaltma++;
    this.log(`ses kanalında ${Math.round(this.bosKanalBosaltMs / 1000)} sn insan yok: ${giden.map((k) => k.ad).join(' + ')} bellekten çıkarılıyor`);
    for (const k of giden) await k.bosalt();
  }

  durum() {
    return { acik: this.acik, insan: this.insan, bosKanalSayac: !!this._bosZ, bosKanalBosaltSn: Math.round(this.bosKanalBosaltMs / 1000), ...this.sayac };
  }

  kapat() { this._bosIptal(); }
}
