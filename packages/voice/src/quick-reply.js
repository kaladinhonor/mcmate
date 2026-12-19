// Modelsiz hızlı cevaplar (A6 tüketici). Uyandırma sonrası cümle basit bir durum sorusuysa
// ("neredesin", "ne yapıyorsun", "envanterinde ne var", "canın kaç", "açlığın"), köprü modeli çağırmadan
// MCP'nin salt-okuma durum ucundan (GET 127.0.0.1:47814/status) kısa Türkçe cevap üretir.
// Uç kapalıysa/hatalıysa null döner; çağıran normal yola (süpervizör /event) düşer.
// Koordinat Discord'a (ses + yazılı kanal) söylenebilir; oyun içi sohbete ASLA gitmez (köprünün oyuna yolu yok).
// Görev 31 (C5): privacy.coordinates.discord false ise "neredesin" cevabı konumu söylemez, kısa bir ret verir
// (dil ayarına göre). Görev 31 (C6): MCP konum, envanter, can, açlık alanlarını yalnız olay anahtarlı isteğe verir;
// istek x-mcmate-event-key başlığını taşır.
import { uyandirmaCikar } from './text.js';

/** Görev 31 (C5): konum Discord'da paylaşılmıyorsa sabit cevap; dil feedback-text.js gibi (bilinmeyen dil → İngilizce). */
export const KONUM_PAYLASILMIYOR = Object.freeze({
  tr: 'Konumumu Discord\'da paylaşmıyorum.',
  en: 'I do not share my position on Discord.',
});
export const konumPaylasilmiyor = (dil) => KONUM_PAYLASILMIYOR[String(dil ?? '').trim().toLowerCase().split(/[-_]/)[0]] ?? KONUM_PAYLASILMIYOR.en;

// Anlamı değiştirmeyen dolgu kelimeleri (katlanmış biçim).
const DOLGU = new Set([
  'hey', 'ey', 'ya', 'yaa', 'abi', 'abicim', 'kanka', 'lan', 'peki', 'simdi', 'su', 'an', 'acaba', 'bakalim',
  'bana', 'soruyorum', 'soyle', 'soylesene', 'soyler', 'bi', 'sen', 'siz', 'hadi', 'oglum', 'dostum', 'sey',
]);

// Katlanmış (ı->i, ş->s, ç->c, ğ->g, ö->o, ü->u), dolgusu atılmış parça TAMAMEN eşleşmeli.
const NIYETLER = [
  ['konum', /^(ner(e)?de(sin|siniz|yiz)?|nerelerdesin|konum(un)?( ne(dir)?| nedir| nerede)?|koordinat(in|larin|lar)?( ne(dir)?| nedir| kac)?|hangi (koordinat|konum)(ta|da)(sin)?)$/],
  ['eylem', /^(ne (is )?yap(iyorsun|iyosun|iyon|ion|maktasin|tin|iyorsunuz)|napiyorsun|napiyosun|napiyon|napion|naptin|ne(yle| ile) mesgulsun|mesgul ?musun)$/],
  ['envanter', /^(envanter(in|ini|inde|ine)?( ne(ler)? var| ne(dir)?| neler)?|(cantanda|ustunde|uzerinde) ne(ler)? var|neyin var|nelerin var|ne(ler)? tasiyorsun|esyalarin( ne(ler)?)?)$/],
  ['can', /^(canin( kac| ne durumda| ne kadar| nasil| ne)?|can(in)? kac|kac can(in)? (var|kaldi)|sagligin( kac| nasil| ne durumda)?)$/],
  ['aclik', /^(acligin( kac| ne durumda| nasil| ne)?|aclik( kac| durumun| durumu)?|ac ?misin|karnin ac ?mi|tok ?musun)$/],
  ['durum', /^(durumun( ne| nasil| ne durumda)?|nasilsin|iyi ?misin)$/],
];

/**
 * Cümle yalnız (en çok 3) basit durum sorusundan oluşuyorsa niyet listesi, değilse null.
 * "neredesin, buraya gel" gibi ek istek içeren cümleler null (modele gider).
 */
export function niyetBul(metin, uyandirmaKelimeleri = []) {
  const kalan = (' ' + uyandirmaCikar(metin, uyandirmaKelimeleri) + ' ').replace(/ soyler misin /g, ' ').trim()
    .split(' ')
    .filter((t) => t && !DOLGU.has(t))
    .join(' ');
  if (!kalan) return null;
  const parcalar = kalan.split(/ ve | ile /).map((p) => p.trim()).filter(Boolean);
  if (!parcalar.length || parcalar.length > 3) return null;
  const niyetler = [];
  for (const p of parcalar) {
    const n = NIYETLER.find(([, re]) => re.test(p));
    if (!n) return null;
    const ekle = n[0] === 'durum' ? ['can', 'aclik'] : [n[0]];
    for (const x of ekle) if (!niyetler.includes(x)) niyetler.push(x);
  }
  return niyetler;
}

/**
 * GET <durumUrl>/status → nesne ya da null (kapalı, zaman aşımı, HTTP hatası, bozuk JSON).
 * anahtar: olay anahtarı (x-mcmate-event-key); yoksa MCP yalnız hassas olmayan alanları verir (konum/envanter/can yok).
 */
export async function durumAl(durumUrl, { zamanAsimiMs = 700, fetchFn = fetch, anahtar } = {}) {
  try {
    // Görev 31: bir sürüm iki başlık adı (bir sürüm eski MCP de anahtarı tanısın).
    const headers = anahtar ? { 'x-mcmate-event-key': anahtar, 'x-mcai-olay': anahtar } : {};
    const r = await fetchFn(durumUrl.replace(/\/$/, '') + '/status', { headers, signal: AbortSignal.timeout(zamanAsimiMs) });
    if (!r.ok) return null;
    const v = await r.json();
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const BOYUT = { overworld: 'Dünya', the_nether: 'Nether', nether: 'Nether', the_end: 'End', end: 'End' };
const boyutAdi = (d) => {
  const k = String(d ?? '').replace(/^minecraft:/, '');
  return BOYUT[k] ?? (k || 'bilinmeyen boyut');
};
const sayi = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const okunur = (s) => String(s).replace(/^minecraft:/, '').replace(/[_.]+/g, ' ').trim();

function esyaMetni(e) {
  if (typeof e === 'string') return okunur(e);
  if (!e || typeof e !== 'object') return null;
  const ad = e.displayName ?? e.name ?? e.item ?? e.id;
  if (!ad) return null;
  const n = sayi(e.count ?? e.adet ?? e.amount);
  return n !== null && n !== 1 ? `${n} ${okunur(ad)}` : okunur(ad);
}

function eylemMetni(a) {
  if (a == null) return null;
  if (typeof a === 'string') return /^(idle|none|bos|boşta|)$/i.test(a.trim()) ? null : okunur(a);
  if (typeof a === 'object') {
    const v = a.label ?? a.description ?? a.skillId ?? a.skill ?? a.name ?? a.kind ?? a.type;
    return v ? eylemMetni(String(v)) : null;
  }
  return null;
}

/**
 * Durumdan Türkçe cevap. {ses, yazi}: ses kısa (TTS), yazı tam (Discord yazılı kanal).
 * En çok 6 eşya sesle söylenir; tamamı yazıya.
 * coordsDiscord false (privacy.coordinates.discord): konum niyetine koordinat yerine `dil` dilinde kısa ret.
 */
export function cevapUret(niyetler, d, { coordsDiscord = true, dil = 'tr' } = {}) {
  if (!d || d.connected === false) {
    const m = 'Şu an oyunda değilim.';
    return { ses: m, yazi: m };
  }
  const ses = [];
  const yazi = [];
  for (const n of niyetler) {
    if (n === 'konum' && coordsDiscord === false) {
      const m = konumPaylasilmiyor(dil);
      ses.push(m);
      yazi.push(m);
    } else if (n === 'konum') {
      const p = d.position ?? {};
      const [x, y, z] = [sayi(p.x), sayi(p.y), sayi(p.z)].map((v) => (v === null ? null : Math.round(v)));
      if (x === null || y === null || z === null) {
        ses.push('Konumumu şu an okuyamadım.');
        yazi.push('Konum: okunamadı.');
      } else {
        ses.push(`${boyutAdi(d.dimension)}, X ${x}, Y ${y}, Z ${z} civarındayım.`);
        yazi.push(`Konum: ${boyutAdi(d.dimension)} X ${x} Y ${y} Z ${z}`);
      }
    } else if (n === 'eylem') {
      const e = eylemMetni(d.activity);
      const m = e ? `Şu an şununla uğraşıyorum: ${e}.` : 'Şu an boştayım.';
      ses.push(m);
      yazi.push(m);
    } else if (n === 'envanter') {
      const liste = (Array.isArray(d.inventorySummary) ? d.inventorySummary : []).map(esyaMetni).filter(Boolean);
      if (!liste.length) {
        ses.push('Envanterim boş.');
        yazi.push('Envanter: boş.');
      } else {
        const ilk = liste.slice(0, 6);
        const kalan = liste.length - ilk.length;
        ses.push(`Envanterimde ${ilk.join(', ')}${kalan > 0 ? ` ve ${kalan} çeşit daha var` : ' var'}.`);
        yazi.push(`Envanter (${liste.length} çeşit): ${liste.join(', ')}`);
      }
    } else if (n === 'can') {
      const h = sayi(d.health);
      const m = h === null ? 'Canımı okuyamadım.' : `Canım 20 üzerinden ${Math.round(h)}.`;
      ses.push(m);
      yazi.push(m);
    } else if (n === 'aclik') {
      const f = sayi(d.food);
      const m = f === null ? 'Açlığımı okuyamadım.' : `Açlık barım 20 üzerinden ${Math.round(f)}${f <= 6 ? ', yemem lazım' : ''}.`;
      ses.push(m);
      yazi.push(m);
    }
  }
  return { ses: ses.join(' '), yazi: yazi.join('\n') };
}

/**
 * Tam akış: niyet yoksa hiç istek atmaz (null). Uç kapalıysa null (normal yola düş).
 * arkadas: yalnız Discord ID'si kisiler.json'da eşleşen arkadaşa modelsiz konum/durum verilir (A06-1).
 * Varsayılan false (kapalı): misafire konum, envanter, can bilgisi verilmez; istek normal yoldan modele gider.
 * @returns {Promise<null | {niyetler: string[], ses: string, yazi: string, ms: number}>}
 */
export async function hizliCevapDene(metin, { kelimeler = [], durumUrl, zamanAsimiMs = 700, fetchFn = fetch, arkadas = false, anahtar, coordsDiscord = true, dil = 'tr' } = {}) {
  if (arkadas !== true) return null;
  const niyetler = niyetBul(metin, kelimeler);
  if (!niyetler) return null;
  const t = Date.now();
  const d = await durumAl(durumUrl, { zamanAsimiMs, fetchFn, anahtar });
  if (!d) return null;
  return { niyetler, ...cevapUret(niyetler, d, { coordsDiscord, dil }), ms: Date.now() - t };
}

/** Cevabı /say kuyruğuna koyar: sesli istekte ses + yazı (farklıysa ikisi ayrı), yazılı istekte yalnız yazı. */
export function cevabiKuyrugaAl(kuyruk, cevap, kaynak = 'ses') {
  if (kaynak !== 'ses') return kuyruk.ekle({ text: cevap.yazi, channel: 'text' });
  if (cevap.ses === cevap.yazi) return kuyruk.ekle({ text: cevap.ses, channel: 'both' });
  kuyruk.ekle({ text: cevap.ses, channel: 'voice' });
  return kuyruk.ekle({ text: cevap.yazi, channel: 'text' });
}
