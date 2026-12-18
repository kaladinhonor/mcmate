// Ses kanalı komutları (A07-5): "sese gel", "sesten çık" ve belirsiz "çık" (KARARLAR.md:51-65).
// Girdi: uyandırma kelimesi çıkarılmış, katlanmış metin (uyandirmaCikar çıktısı: ı->i, ç->c ...).
// - 'gel'           : ses kanalına gir. Yazıda tek başına "gel" de yeter (KARARLAR: ana yol yazı). Seste yalnız açık "sese gel".
// - 'cik'           : ses kanalından çık ("sesten çık", "sesten çıkalım", "ses kanalından çık").
// - 'cik-belirsiz'  : tek başına "çık", "çıkalım", "hadi çıkalım": sorulur ("Sesten mi, oyundan mı, dışarı mı?").
//                     Belirsiz ifadeyle asla oyundan çıkılmaz; köprü oyundan çıkışı hiç yapmaz.
// - null            : komut değil (oyundan çık, evden çık, buraya gel... normal yoldan modele gider).

const DOLGU = new Set(['hadi', 'haydi', 'hey', 'ey', 'ya', 'yahu', 'lutfen', 'artik', 'abi', 'kanka', 'bir', 'de', 'da', 'sen', 'hemen', 'simdi', 'bakalim', 'dostum']);
const SES_YER = /\b(sese|sesliye|sesli kanala|ses kanalina|sesli sohbete|voice a|voicea|voice)\b/;
const SES_GEL_FIIL = /\b(gel|gelsene|gelir misin|gelebilir misin|gelin|gir|girsene|girer misin|katil|katilsana|baglan)\b/;
const SES_CIK = /\b(sesten|sesliden|sesli kanaldan|ses kanalindan|sesli sohbetten|voiceden|kanaldan)\s+(cik|cikalim|cikar misin|cikabilirsin|cikabilir misin|cikin|ayril|ayrilalim|ayrilir misin)\b/;
const OYUN_CIKIS = /\b(oyundan|oyunu|sunucudan|serverdan|cikis yap)\b/;
const YALIN_GEL = new Set(['gel', 'gelsene', 'gelir misin', 'gelebilir misin', 'gel buraya sese']);
const YALIN_CIK = new Set(['cik', 'cikalim', 'cikar misin', 'cikabilirsin', 'cikabilir misin', 'cikin']);

function sade(metin) {
  return String(metin ?? '').split(' ').filter((t) => t && !DOLGU.has(t)).join(' ');
}

/**
 * @param {string} kalan  uyandirmaCikar çıktısı (katlanmış)
 * @param {'ses'|'yazi'} kaynak
 * @returns {'gel'|'cik'|'cik-belirsiz'|null}
 */
export function sesKomutu(kalan, kaynak = 'yazi') {
  const k = String(kalan ?? '').trim();
  if (!k) return null;
  if (OYUN_CIKIS.test(k)) return null; // oyundan çıkma ayrı karar; model ve kuralları
  if (SES_CIK.test(k)) return 'cik';
  if (SES_YER.test(k) && SES_GEL_FIIL.test(k)) return 'gel';
  const s = sade(k);
  if (kaynak === 'yazi' && YALIN_GEL.has(s)) return 'gel';
  if (YALIN_CIK.has(s)) return 'cik-belirsiz';
  return null;
}

export const BELIRSIZ_SORU = 'Sesten mi, oyundan mı, dışarı mı?';

/** Belirsiz "çık" sorusuna verilen cevap ses kanalından çıkmak mı? ("sesten", "ses", "sesten çık") */
export function sestenCevabiMi(kalan) {
  const s = sade(kalan);
  if (OYUN_CIKIS.test(s)) return false;
  return /^(sesten|ses|sesliden|ses kanalindan|sesli kanaldan|kanaldan)( (cik|cikalim|cikar misin))?$/.test(s);
}

/**
 * Komutları ses kanalı yöneticisine uygular. Yalnız doğrulanmış arkadaş (kisiler.json Discord ID eşleşmesi) komut verebilir;
 * misafirin "sese gel/çık" sözü normal yoldan (misafir olarak) modele gider.
 */
export class SesKomutlari {
  /**
   * @param {object} o
   * @param {import('./voice-channel.js').SesKanali} o.kanal
   * @param {(kaynak: 'ses'|'yazi', metin: string, secenek?: {bekle?: boolean, baglam?: any}) => Promise<void>} o.cevapla
   */
  /** `metinler` (Task 26 B17b): fixed answers by language (feedback-text.js); default: the original Turkish wording. */
  constructor({ kanal, cevapla, beklemeMs = 30000, simdi = () => Date.now(), log = () => {}, metinler = {} }) {
    Object.assign(this, { kanal, cevapla, beklemeMs, simdi, log });
    this.metinler = { leavingVoice: 'Tamam, sesten çıkıyorum.', leaveWhich: BELIRSIZ_SORU, ...metinler };
    this.belirsiz = new Map(); // userId -> {t, metin}
  }

  /** Görev 20 A41(1): bekleyen belirsiz "çık" sorusunu kapat (ör. kişi bu arada "dur" dedi). */
  iptal(userId) {
    return this.belirsiz.delete(userId);
  }

  /** Kişiye belirsiz "çık" sorusu sorulmuş ve cevap bekleniyor mu? */
  bekliyorMu(userId) {
    const b = this.belirsiz.get(userId);
    if (b && this.simdi() - b.t <= this.beklemeMs) return true;
    if (b) this.belirsiz.delete(userId);
    return false;
  }

  /**
   * @param {{userId: string, arkadas: boolean, kalan: string, hamMetin: string, kaynak: 'ses'|'yazi', kisininKanali?: string|null, baglam?: any}} g
   * @returns {Promise<{islendi: boolean, komut?: string, metin?: string}>}  islendi: modele gönderme; metin: modele bu metni gönder
   */
  async isle({ userId, arkadas, kalan, hamMetin, kaynak, kisininKanali = null, baglam }) {
    if (!arkadas) return { islendi: false };
    const cevap = (m, s = {}) => this.cevapla(kaynak, m, { ...s, baglam });
    if (this.bekliyorMu(userId)) {
      const b = this.belirsiz.get(userId);
      this.belirsiz.delete(userId);
      if (sestenCevabiMi(kalan)) {
        await cevap(this.metinler.leavingVoice, { bekle: true });
        this.kanal.cik(`belirsiz çık sorusuna cevap (${kaynak})`);
        return { islendi: true, komut: 'cik' };
      }
      // Oyundan/dışarı vb.: model karar verir (KARARLAR: belirsiz ifadeyle asla oyundan çıkılmaz)
      return { islendi: false, metin: `${b.metin} (soru: "${this.metinler.leaveWhich}" cevap: "${hamMetin}")` };
    }
    const komut = sesKomutu(kalan, kaynak);
    if (komut === 'gel') {
      if (kaynak === 'ses') { await cevap('Buradayım.'); return { islendi: true, komut }; }
      const r = await this.kanal.gel(kisininKanali, 'yazı isteği');
      await cevap(r.durum === 'zaten' ? 'Zaten sesteyim.' : r.ok ? 'Sese geldim.' : 'Ses kanalına giremedim, biraz sonra yeniden deneyeceğim.');
      return { islendi: true, komut };
    }
    if (komut === 'cik') {
      if (!this.kanal.baglanti && !this.kanal.hedefKanalId) { await cevap('Zaten seste değilim.'); return { islendi: true, komut }; }
      await cevap(this.metinler.leavingVoice, { bekle: true });
      this.kanal.cik(`${kaynak === 'ses' ? 'sesli' : 'yazılı'} istek`);
      return { islendi: true, komut };
    }
    if (komut === 'cik-belirsiz') {
      this.belirsiz.set(userId, { t: this.simdi(), metin: hamMetin });
      await cevap(this.metinler.leaveWhich);
      return { islendi: true, komut };
    }
    return { islendi: false };
  }
}
