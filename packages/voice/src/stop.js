// @ts-check
// Modelsiz "dur" tanıma (Görev 7 Ö3). Başvuru kopyası: aynı kural dört yerde ikiz olarak durur ve hepsi
// ses/test/stop-corpus.json ile sınanır (tools/test/g31-dur-stop-rule.test.mjs: sözcük listeleri aynı metin, korpus
// kararı aynı): supervisor/src/status.ts durIstegiMi, minecraft-agent-mcp/src/plugin-mode-events.ts isStopRequest,
// plugin/shared/waker-core.js isStop. Birini değiştiren dördünü değiştirir.
// Yalnız açık ve kısa durdurma sözü: uyandırma kelimesi (ekli biçimleri) ve dolgu (tamam, lütfen, hemen...) önde ya da
// arkada olabilir; geri kalan her kelime bir durdurma sözü olmalı. "dur bakalım ne var", "durum ne", "orada dur",
// "ağacı kes" DUR DEĞİL.
// Görev 20 A41(2): durdur, vazgeç, cancel, abort, "please stop", "stop it" de dur. Görev 31: eklenti kipinin
// İngilizce sözleri (halt, freeze, "stop playing") ortak kurala girdi; eski sözlük bayrağı (MCMATE_STOP_WORDS_LEGACY)
// kaldırıldı, tanımlı olsa da yok sayılır. 0.1.0 eklenti kipinin kısa İngilizce biçimleri de dur: dolgu now, ok, okay,
// right, just, that, pls, no ("stop now", "ok stop", "stop that"); ardışık aynı dur sözü teke iner ("STOP STOP STOP STOP").
// Nesne alan cümle dur değil ("stop following me", "stop doing that"): o bir oyun isteğidir, modele gider.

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
const DUR_DOLGU = ['hey', 'ey', 'ya', 'yahu', 'abi', 'kanka', 'lan', 'be', 'tamam', 'lutfen', 'hemen', 'artik', 'simdi', 'hadi', 'oglum', 'dostum'];
/** Yalnız dur sözünün yanında atlanan İngilizce dolgu ("please stop", "stop it", "stop playing"); tek başına dur değil. */
const DUR_DOLGU_EK = ['please', 'it', 'playing', 'now', 'ok', 'okay', 'right', 'just', 'that', 'pls', 'no'];
const DUR_SOZ = /^(?:dur+|dursana|durun|durunuz|durdur|durdurun|stop|halt|freeze|iptal|birak|yeter|kes|vazgec|cancel|abort)$/;
const DOLGU = new Set([...DUR_DOLGU, ...DUR_DOLGU_EK]);
// Görev 33 (D03): explicit action cancels and short waits are stops too. A short wait: stop/wait words with only a
// duration ("dur bir dakika", "biraz bekle", "wait a minute", "hold on"). An action cancel: a Turkish verbal noun of a
// known action before bırak/kes/durdur/vazgeç ("kazmayı bırak", "ağaç kesmeyi bırak", "kazmaktan vazgeç"), or
// stop/quit before an English -ing verb ("stop mining", "stop following me"). Still not a stop: "sakın durma",
// "don't stop", "kazmayı bırakma", "elmayı bırak", "beni bekle", "kazmayı bırak ve gel".
const BEKLE_SOZ = /^(?:bekle|bekleyin|beklesene|wait)$/;
const SURE_SOZ = /^(?:bir|bi|biraz|birazcik|dakika|dakka|saniye|sn|a|one|minute|min|sec|second|moment|bit)$/;
const TUT_SOZ = /^(?:hold|hang)$/;
const EYLEM_ISIM = /^(?:kaz|kes|kir|yap|kos|saldir|topla|ara|yuru|zipla|avla|savas|dovus|oyna|yik|boz|kovala|et|gez|dolas|tasi|koy|izle|ilerle|yuz|tirman|vur|ye|ic)(?:mayi|meyi|maktan|mekten)$/;
const EYLEM_BIRAK = /^(?:birak|birakin|kes|durdur|durdurun|vazgec)$/;
const GERUND = /^[a-z]{2,}ing$/;
const GERUND_DEGIL = /^(?:thing|nothing|something|anything|everything|king|ring|wing|spring|string|sing|swing|bring|sting|ceiling|morning|evening|ping)$/;

/**
 * @param {readonly string[]} kalan
 * The words left after names and filler: a plain stop, a short wait or an explicit action cancel (Görev 33 D03).
 */
function durKalaniMi (kalan) {
  if (!kalan.length || kalan.length > 4) return false;
  if (kalan.length <= 3 && kalan.every((t) => DUR_SOZ.test(t))) return true;
  let cekirdek = 0;
  let bekleme = true;
  for (let i = 0; i < kalan.length; i++) {
    const t = kalan[i];
    if (DUR_SOZ.test(t) || BEKLE_SOZ.test(t)) { cekirdek++; continue }
    if (TUT_SOZ.test(t) && (kalan[i + 1] === 'on' || kalan[i + 1] === 'up')) { cekirdek++; i++; continue }
    if (SURE_SOZ.test(t)) continue;
    bekleme = false;
    break;
  }
  if (bekleme && cekirdek > 0) return true;
  if (kalan.length >= 2 && EYLEM_BIRAK.test(kalan[kalan.length - 1]) && EYLEM_ISIM.test(kalan[kalan.length - 2])) return true;
  return kalan.length >= 2 && (kalan[0] === 'stop' || kalan[0] === 'quit') && GERUND.test(kalan[1]) && !GERUND_DEGIL.test(kalan[1]);
}

/**
 * @param {string} metin
 * @param {string[]} [adlar] uyandırma adları (botun adı, ayarlardaki uyandırma kelimeleri ve varyantları; ekli biçimler de sayılır)
 */
export function durIstegiMi(metin, adlar = []) {
  // Ardışık aynı dur sözü teke iner ("STOP STOP STOP STOP", "dur dur dur dur"), uzunluk sınırından önce.
  const tok = durKatla(metin).filter((t, i, a) => !(i > 0 && t === a[i - 1] && DUR_SOZ.test(t)));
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
  // Dolgu yalnız atlanır: en az bir gerçek dur sözü şart ("it", "please" tek başına dur değil).
  return durKalaniMi(kalan);
}
