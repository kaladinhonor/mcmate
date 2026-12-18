// Modelsiz "dur" tanıma (Görev 7 Ö3). supervisor/src/status.ts durIstegiMi ile AYNI kural; ikisi de
// ses/test/stop-corpus.json ile test edilir. Yalnız açık ve kısa durdurma sözü: uyandırma kelimesi (ekli biçimleri)
// ve dolgu (tamam, lütfen, hemen...) önde ya da arkada olabilir; geri kalan her kelime bir durdurma sözü olmalı.
// "dur bakalım ne var", "durum ne", "orada dur" DUR DEĞİL.

function durKatla(metin) {
  return String(metin ?? '')
    .toLocaleLowerCase('tr-TR')
    .replace(/[ıİ]/g, 'i').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

const DUR_BOT = /^bot(?:um|a|cum|cugum|cigim)?$/;
/** Ad sonrası ekler: <ad>im, <ad>cim, <ad>e ... */
const AD_EKI = /^(?:im|cim|cigim|e|a|i|in|um|ya|ye|yi)$/;

/** Katlanmış uyandırma adları (çok kelimeliler önce). supervisor/src/status.ts durAdKaliplari ile aynı. */
export function durAdKaliplari(adlar) {
  return adlar.map((a) => durKatla(a)).filter((p) => p.join('').length >= 3).sort((x, y) => y.length - x.length);
}

function adEslesir(tok, i, kaliplar) {
  const t = tok[i];
  for (const k of kaliplar) {
    if (k.length > 1) { if (k.every((p, j) => tok[i + j] === p)) return k.length; continue; }
    if (t === k[0] || (t.startsWith(k[0]) && AD_EKI.test(t.slice(k[0].length)))) return 1;
  }
  return 0;
}
const DUR_DOLGU = new Set(['hey', 'ey', 'ya', 'yahu', 'abi', 'kanka', 'lan', 'be', 'tamam', 'lutfen', 'hemen', 'artik', 'simdi', 'hadi', 'oglum', 'dostum']);
const DUR_SOZ = /^(?:dur+|dursana|durun|durunuz|stop|iptal|birak|yeter|kes)$/;
// Görev 20 A41(2): kaçırılan yaygın sözler (durdur, vazgeç, cancel, abort, "please stop", "stop it"). Köprü bu sözleri
// süpervizöre kanonik "dur" olarak iletir (request-flow.js), süpervizör sözlüğü geride kalsa da iptal eder.
// Eski sözlük: MCMATE_STOP_WORDS_LEGACY=1.
const DUR_SOZ_YENI = /^(?:dur+|dursana|durun|durunuz|durdur|durdurun|stop|iptal|birak|yeter|kes|vazgec|cancel|abort)$/;
const DUR_DOLGU_YENI = new Set([...DUR_DOLGU, 'please', 'it']);

/**
 * @param {string} metin
 * @param {string[]} [adlar] uyandırma adları (botun adı, ayarlardaki uyandırma kelimeleri ve varyantları; ekli biçimler de sayılır)
 */
export function durIstegiMi(metin, adlar = [], env = process.env) {
  const eski = env?.MCMATE_STOP_WORDS_LEGACY === '1';
  const SOZ = eski ? DUR_SOZ : DUR_SOZ_YENI;
  const DOLGU = eski ? DUR_DOLGU : DUR_DOLGU_YENI;
  const tok = durKatla(metin);
  if (!tok.length || tok.length > 7) return false;
  const kaliplar = durAdKaliplari(adlar);
  const kalan = [];
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i];
    const n = adEslesir(tok, i, kaliplar);
    if (n) { i += n - 1; continue; }
    if (DUR_BOT.test(t) || DOLGU.has(t)) continue;
    if (t === 'et' && kalan[kalan.length - 1] === 'iptal') continue;
    kalan.push(t);
  }
  // "it"/"please" tek başına dur değildir: en az bir gerçek dur sözü şart (DOLGU yalnız atlanır).
  return kalan.length > 0 && kalan.length <= 3 && kalan.every((t) => SOZ.test(t));
}
