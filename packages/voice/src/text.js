// @ts-check
// Türkçe metin normalizasyonu, uyandırma kelimesi algısı, Levenshtein tabanlı CER/WER.

/** Türkçe küçük harf + noktalama temizliği. ı/i ayrımı korunur (gösterim için). */
export function kucukHarf(metin) {
  return String(metin ?? '').toLocaleLowerCase('tr-TR');
}

/**
 * Karşılaştırma için katı normalizasyon:
 * - Türkçe küçük harf (İ->i, I->ı)
 * - ı->i, ö->o, ü->u, ş->s, ç->c, ğ->g, â/î/û -> a/i/u  (STT ve yazım farklarına dayanıklı)
 * - kesme işareti silinir (bot'a -> bota), diğer noktalama boşluk olur
 * - çoklu boşluk tek boşluk
 */
export function katla(metin) {
  return kucukHarf(metin)
    .normalize('NFC')
    .replace(/\p{Cf}/gu, '') // yumuşak tire, sıfır genişlikli karakterler
    .replace(/[’‘'`´]/g, '')
    .replace(/ı/g, 'i').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ş/g, 's')
    .replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/â/g, 'a').replace(/î/g, 'i').replace(/û/g, 'u')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // kalan birleşik aksanlar (i̇ vb.)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** WER/CER için normalizasyon: küçük harf, noktalama yok, Türkçe harfler korunur. */
export function degerlendirmeNormal(metin) {
  return kucukHarf(metin)
    .normalize('NFC')
    .replace(/[’‘'`´]/g, '')
    .replace(/â/g, 'a').replace(/î/g, 'i').replace(/û/g, 'u')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function levenshtein(a, b) {
  const n = a.length, m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  let onceki = new Array(m + 1);
  let simdi = new Array(m + 1);
  for (let j = 0; j <= m; j++) onceki[j] = j;
  for (let i = 1; i <= n; i++) {
    simdi[0] = i;
    for (let j = 1; j <= m; j++) {
      const maliyet = a[i - 1] === b[j - 1] ? 0 : 1;
      simdi[j] = Math.min(onceki[j] + 1, simdi[j - 1] + 1, onceki[j - 1] + maliyet);
    }
    [onceki, simdi] = [simdi, onceki];
  }
  return onceki[m];
}

/** {cer, wer, refKelime, refKarakter, kelimeHata, karakterHata} */
export function hataOranlari(referans, hipotez) {
  const r = degerlendirmeNormal(referans);
  const h = degerlendirmeNormal(hipotez);
  const rk = r ? r.split(' ') : [];
  const hk = h ? h.split(' ') : [];
  const kelimeHata = levenshtein(rk, hk);
  const rc = [...r.replace(/ /g, '')];
  const hc = [...h.replace(/ /g, '')];
  const karakterHata = levenshtein(rc, hc);
  return {
    wer: rk.length ? kelimeHata / rk.length : (hk.length ? 1 : 0),
    cer: rc.length ? karakterHata / rc.length : (hc.length ? 1 : 0),
    refKelime: rk.length,
    refKarakter: rc.length,
    kelimeHata,
    karakterHata,
  };
}

// Uyandırma kelimesinden sonra gelebilecek Türkçe ekler (katlanmış biçimde: ı->i, ü->u ...).
const EKLER = [
  '', 'a', 'e', 'u', 'i', 'ya', 'ye', 'yu', 'yi',
  'um', 'im', 'umuz', 'imiz', 'un', 'in', 'unuz', 'iniz',
  'la', 'le', 'yla', 'yle', 'da', 'de', 'ta', 'te', 'dan', 'den', 'tan', 'ten',
  'nun', 'nin', 'yun', 'yin', 'cum', 'cim', 'cugum', 'cigim', 'cuk', 'cik',
  'lar', 'ler', 'lari', 'leri', 'cu', 'ci', 'mu', 'mi',
];

/** Katlanmış bir kelimenin, katlanmış uyandırma kelimesinin ek almış hâli olup olmadığı. */
function ekliEsles(kelime, uyandirma) {
  if (!kelime.startsWith(uyandirma)) return false;
  return EKLER.includes(kelime.slice(uyandirma.length));
}

// ---- Yanlış pozitif kuralları (A07-2 / A09-7). Kelime listesi (bot/ayarlar.json) DEĞİŞMEZ (KARARLAR.md:84). ----
// Eski davranış için: MCMATE_WAKE_LEGACY=1 (yalnız karşılaştırma/geri dönüş).
const ESKI = process.env.MCMATE_WAKE_LEGACY === '1';

/** Bulanık (1 harf) eşleşmenin uygulanacağı en kısa uyandırma kelimesi. Kısa kelimelerde tolerans kapalı. */
export const BULANIK_EN_AZ = 7;

/**
 * Bulanık ya da ekli eşleşmede asla uyandırma sayılmayan yaygın Türkçe/oyun kelimeleri (katlanmış).
 * Bir uyandırma kelimesinin kendisiyle birebir aynıysa yine eşleşir (kullanıcı bilerek listeye koymuş).
 */
export const RET_LISTESI = new Set([
  'kaldi', 'kaldin', 'kaldim', 'kaldik', 'kaldiniz', 'kaldilar', 'kaldir', 'kaldirin', 'kaldirim',
  'kalan', 'kalanin', 'kalanim', 'kalandin', 'kalandim', 'kaladim', 'kaladik', 'kaladan', 'kalade', 'kalkin', 'kalbin',
  'aladin', 'alaadin', 'aladdin', 'baladin', 'paladin', 'saladin', 'halledin', 'galatin',
]);

/** Bulanık eşleşmeden hemen sonra gelirse eşleşmeyi bozan soru eki ("kaldın mı", "<ad> mi" bulanıksa). */
const SORU_EKI = new Set(['mi', 'mu']);
/** Yapışık hitap önekleri: "hey<ad>" (ör. "heybotum"). */
const HITAP_ONEK = ['hey', 'ey', 'hay'];

// Kısa uyandırma kelimeleri (≤5 harf: "bot", "botum") Minecraft Türkçesinde çizme ve sandal anlamına da gelir.
/** Hitap ekleri: bot, botum, botcuğum... (bağlam kuralı uygulanmaz). */
const HITAP_EKI = new Set(['', 'um', 'im', 'umuz', 'imiz', 'cum', 'cim', 'cugum', 'cigim', 'cuk', 'cik']);
/** Çoğul ekler: "botlar/botları" neredeyse her zaman çizme; kısa kelimede eşleşmez. */
const COGUL_EKI = new Set(['lar', 'ler', 'lari', 'leri']);
/** Önündeki sıfat çizme/sandal anlamı verir: "demir botu", "deri bot". */
const MALZEME = new Set([
  'deri', 'demir', 'elmas', 'altin', 'zincir', 'netherite', 'netherit', 'neterit', 'neterite', 'nezerit',
  'tahta', 'mese', 'hus', 'ladin', 'akasya', 'kiraz', 'bambu', 'buyulu', 'zirh',
]);
/** Cümlede geçerse ekli kısa kelime (bota, botu, botla...) sandal/çizme sayılır: "bota binip", "botu suya koy". */
const TEKNE_CIZME = new Set([
  'bin', 'binip', 'binelim', 'binin', 'binsene', 'bindim', 'bindik', 'binerek', 'binince', 'binmek', 'binmeden',
  'suya', 'suda', 'sudan', 'ada', 'adaya', 'gol', 'gole', 'golde', 'karsiya', 'karsi', 'kiyiya', 'indim', 'indik', 'inelim', 'inip',
  'giy', 'giyin', 'giydin', 'giydim', 'giyelim', 'giysene', 'giymek', 'cikar', 'tamir', 'zirh', 'zirhi', 'cizme', 'cizmeler',
]);
const TEKNE_CIZME_ONEK = ['nehr', 'nehir', 'deniz', 'buyu', 'tamir', 'kurek'];

function tekneCizmeBaglami(tokenlar) {
  return tokenlar.some((t) => TEKNE_CIZME.has(t) || TEKNE_CIZME_ONEK.some((o) => t.startsWith(o)));
}

const bulanikMi = (t, u) => Math.abs(t.length - u.length) <= 1 && levenshtein(t, u) <= 1;

/**
 * tokenlar[i] tek kelimelik (katlanmış) uyandırma kelimesi u ile eşleşiyor mu? uyandirmaBul ve uyandirmaCikar aynı kuralı kullanır.
 * @param {{tekne?: boolean}} onbellek  cümle düzeyi bağlam (bir kez hesaplanır)
 */
function tokenEslesir(tokenlar, i, u, onbellek) {
  const t = tokenlar[i];
  if (ESKI) return t === u || ekliEsles(t, u) || (u.length >= 5 && bulanikMi(t, u));
  if (t === u) return u.length > 5 || !(i > 0 && MALZEME.has(tokenlar[i - 1]));
  if (RET_LISTESI.has(t)) return false;
  if (ekliEsles(t, u)) {
    if (u.length > 5) return true;
    const ek = t.slice(u.length);
    if (COGUL_EKI.has(ek)) return false;
    if (i > 0 && MALZEME.has(tokenlar[i - 1])) return false;
    if (!HITAP_EKI.has(ek)) {
      onbellek.tekne ??= tekneCizmeBaglami(tokenlar);
      if (onbellek.tekne) return false;
    }
    return true;
  }
  if (u.length < BULANIK_EN_AZ) return false;
  for (const o of HITAP_ONEK) {
    if (t.length > o.length + 3 && t.startsWith(o)) {
      const r = t.slice(o.length);
      if (!RET_LISTESI.has(r) && (r === u || ekliEsles(r, u) || bulanikMi(r, u))) return true;
    }
  }
  if (!bulanikMi(t, u)) return false;
  if (SORU_EKI.has(tokenlar[i + 1])) return false;
  return true;
}

/**
 * Metinde uyandırma kelimesi var mı?
 * - Büyük/küçük harf, ı/i, ş/s vb. farkları yok sayılır; kesme işareti (bot'a) desteklenir.
 * - Tek kelimelik uyandırma: kelime ya da ek almış hâli (bota, botum, botcuğum...).
 * - 7+ harfli uyandırma kelimelerinde 1 harflik STT hatasına izin verilir (bulanık); "hey" yapışık hitap da tanınır.
 * - Yanlış pozitif kuralları: yaygın kelime ret listesi (kaldın, kalanın, aladin...), bulanık eşleşmeden sonra soru eki,
 *   kısa kelimede (bot) çoğul ek, malzeme sıfatı (demir botu) ve ekli biçimde sandal/çizme bağlamı (bota binip).
 * - Çok kelimeli uyandırma ifadeleri metin içinde ardışık aranır.
 * @returns {string|null} eşleşen uyandırma kelimesi ya da null
 */
export function uyandirmaBul(metin, kelimeler) {
  const k = katla(metin);
  if (!k) return null;
  const tokenlar = k.split(' ');
  const onbellek = {};
  for (const ham of kelimeler ?? []) {
    const u = katla(ham);
    if (!u) continue;
    if (u.includes(' ')) {
      if ((' ' + k + ' ').includes(' ' + u + ' ')) return ham;
      continue;
    }
    for (let i = 0; i < tokenlar.length; i++) {
      if (tokenEslesir(tokenlar, i, u, onbellek)) return ham;
    }
  }
  return null;
}

/**
 * Uzun metni sınırda keser: önce cümle sonu, sonra virgül, sonra kelime sınırı. Kesilirse "…" ekler.
 */
export function kisalt(metin, sinir = 300) {
  const m = String(metin ?? '').replace(/\s+/g, ' ').trim();
  if (m.length <= sinir) return m;
  const parca = m.slice(0, sinir);
  const enAz = Math.floor(sinir * 0.5);
  const cumle = Math.max(parca.lastIndexOf('. '), parca.lastIndexOf('! '), parca.lastIndexOf('? '));
  if (cumle >= enAz) return parca.slice(0, cumle + 1);
  const virgul = Math.max(parca.lastIndexOf(', '), parca.lastIndexOf('; '));
  if (virgul >= enAz) return parca.slice(0, virgul) + '…';
  const bosluk = parca.lastIndexOf(' ');
  return (bosluk >= enAz ? parca.slice(0, bosluk) : parca.slice(0, sinir - 1)) + '…';
}

/**
 * Katlanmış metinden uyandırma kelimelerini (uyandirmaBul ile aynı kurallarla eşleşen) çıkarır.
 * Hızlı cevap niyet eşleştirmesi ve komut ayrıştırma için kalan metni döner (katlanmış: ı->i, ş->s ...).
 */
export function uyandirmaCikar(metin, kelimeler) {
  let k = ' ' + katla(metin) + ' ';
  const tekler = [];
  for (const ham of kelimeler ?? []) {
    const u = katla(ham);
    if (!u) continue;
    if (u.includes(' ')) k = k.split(' ' + u + ' ').join(' ');
    else tekler.push(u);
  }
  const tokenlar = k.trim().split(' ').filter(Boolean);
  const onbellek = {};
  return tokenlar.filter((_t, i) => !tekler.some((u) => tokenEslesir(tokenlar, i, u, onbellek))).join(' ');
}

// ---- STT düzeltme sözlüğü (KARARLAR.md:80): sesçe benzer yazım -> doğru terim. Hotword'den sonra kalan hatalar için. ----
// Anahtarlar katlanmış (ı->i, ş->s ...). Yalnız tam kelime ya da ek almış hâli değişir; ek kesme işaretiyle korunur.
// Kısa ve Türkçe'de anlamı olan kelimeler (ör. "üstse", "sahidin") bilerek eklenmedi.
export const STT_DUZELTME = {
  netherite: ['neterite', 'neterit', 'netarit', 'nederit', 'nezerit', 'netherit', 'netirayt', 'nedirayt', 'neterayt'],
  redstone: ['restone', 'redston', 'retston', 'redstin', 'restin', 'retstone', 'redstoun'],
  creeper: ['griper', 'kriper', 'kripir', 'kreeper', 'screapar', 'skriper', 'creepir', 'kriipir', 'kirper'],
  enderman: ['endirmen', 'endirman', 'endermen', 'endirmin'],
};
// Kişi adlarının yazımları kodda değil ayarlarda: people[].sttAliases (settings.js sttCorrections) → sttDuzelt(metin, ek).
const haritaYap = (sozluk) => new Map(Object.entries(sozluk).flatMap(([dogru, yanlislar]) => yanlislar.map((y) => [katla(String(y)).replace(/ /g, ''), dogru])));
const DUZELTME_HARITA = haritaYap(STT_DUZELTME);
const ekHaritalar = new WeakMap();
/** STT_DUZELTME + ek sözlük ({doğru: [yanlışlar]}); aynı ek nesnesi için önbellekli. */
function duzeltmeHaritasi(ek) {
  if (!ek || typeof ek !== 'object' || !Object.keys(ek).length) return DUZELTME_HARITA;
  let h = ekHaritalar.get(ek);
  if (!h) {
    h = new Map([...haritaYap(ek), ...DUZELTME_HARITA]);
    ekHaritalar.set(ek, h);
  }
  return h;
}
const DUZELTME_EKLERI = new Set(['a', 'e', 'ya', 'ye', 'i', 'u', 'yi', 'yu', 'in', 'un', 'nin', 'nun', 'yla', 'yle', 'la', 'le', 'da', 'de', 'ta', 'te', 'dan', 'den', 'tan', 'ten', 'lar', 'ler', 'lari', 'leri', 'mi', 'mu']);

/**
 * STT metnindeki bilinen sesçe yanlış yazımları düzeltir. Değişiklik yoksa aynı metni döndürür.
 * ek: kişi adları sözlüğü ({MC adı: [yazımlar]}, ayarların people[].sttAliases listesinden).
 */
export function sttDuzelt(metin, ek) {
  const m = String(metin ?? '');
  if (process.env.MCMATE_STT_CORRECTION === '0') return m;
  const harita = duzeltmeHaritasi(ek);
  return m.split(/(\s+)/).map((parca) => {
    if (!parca.trim()) return parca;
    const on = parca.match(/^[^\p{L}\p{N}]*/u)[0];
    const son = parca.match(/[^\p{L}\p{N}]*$/u)[0];
    const govde = parca.slice(on.length, parca.length - son.length);
    const k = katla(govde).replace(/ /g, '');
    if (!k) return parca;
    let dogru = harita.get(k);
    if (dogru) return on + dogru + son;
    for (let n = 1; n <= 4 && n < k.length; n++) {
      dogru = harita.get(k.slice(0, -n));
      if (dogru && DUZELTME_EKLERI.has(k.slice(-n))) return on + dogru + "'" + govde.slice(govde.length - n) + son;
    }
    return parca;
  }).join('');
}
