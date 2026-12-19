// Görev 22 B: yerel anahtar sözcük algılama (sherpa-onnx KeywordSpotter). Botun adı (ve "bot dur") duyulunca o cümle
// STT'ye gider; ad duyulmayan cümleler (açık konuşma penceresi dışında) hiç yazıya çevrilmez.
// Türkçe hazır KWS modeli yok; adaylar (G22 ölçümü: notlar/g22/V-SES.md):
//   gigaspeech-3.3M  İngilizce BPE (k2-fsa kws-models, Apache-2.0); Türkçe ad İngilizce yazım varyantlarıyla
//   zh-en-3M         CMU fonem + pinyin (k2-fsa kws-models); Türkçe ad harf->fonem varyantlarıyla
//   seda-v0.2        köprünün Türkçe STT transducer'ı KWS kipinde (Türkçe BPE; daha ağır)
// Anahtar dosyası satırı: `<token dizisi> :<skor> #<eşik> @<etiket>`; etiket `ad:<ifade>` ya da `dur:<ifade>`.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ifadeTokenla, tokenKumesi } from './hints.js';
import { voiceDataDir } from './settings.js';
import { katla, levenshtein } from './text.js';

const require = createRequire(import.meta.url);
// Görev 30: user-installed models; <install root>/data/voice/modeller when packaged (settings.js voiceDataDir).
export const KWS_MODEL_KOK = path.join(voiceDataDir(), 'modeller');

export const KWS_MODELLER = {
  'gigaspeech-3.3M': {
    klasor: 'kws/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01',
    encoder: 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
    decoder: 'decoder-epoch-12-avg-2-chunk-16-left-64.onnx',
    joiner: 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
    tokens: 'tokens.txt',
    bpeModel: 'bpe.model',
    birim: 'bpe-en',
    esik: 0.1, skor: 3.0,
    lisans: 'Apache-2.0 - https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models (gigaspeech 3.3M; see THIRD_PARTY_NOTICES)',
  },
  'zh-en-3M': {
    klasor: 'kws/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20',
    encoder: 'encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx',
    decoder: 'decoder-epoch-13-avg-2-chunk-16-left-64.onnx',
    joiner: 'joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx',
    tokens: 'tokens.txt',
    sozluk: 'en.phone',
    birim: 'fonem',
    esik: 0.1, skor: 3.0,
    lisans: 'Apache-2.0 - https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models (zh-en 3M; see THIRD_PARTY_NOTICES)',
  },
  'seda-v0.2': {
    klasor: 'seda-v0.2',
    encoder: 'encoder.int8.onnx',
    decoder: 'decoder.onnx',
    joiner: 'joiner.int8.onnx',
    tokens: 'tokens.txt',
    birim: 'bpe-tr',
    // G22 ölçümü (V-SES.md): eşik 0.15 + skor 1.5 -> kaçırma %8,3, 678 olumsuzda 0 yanlış tetik
    esik: 0.15, skor: 1.5,
    lisans: 'CC BY-SA 4.0 - https://huggingface.co/atasoglu/seda-v0.2 (see THIRD_PARTY_NOTICES)',
  },
};

// G22 ölçümü: hazır İngilizce/zh-en KWS modelleri Türkçe adı çoğunlukla kaçırdı (%58 / %47); Türkçe STT modeli KWS
// kipinde hedefi tuttu (kaçırma %8,3, yanlış tetik 0/678, 10 dk olumsuz akışta 0).
export const VARSAYILAN_KWS_MODELI = 'seda-v0.2';

/** Modelin klasörü ve dosyaları; model bilinmiyorsa null. */
export function kwsModelYollari(model, kok = KWS_MODEL_KOK) {
  const m = KWS_MODELLER[model];
  if (!m) return null;
  const d = path.join(kok, m.klasor);
  const y = (f) => (f ? path.join(d, f) : null);
  return { klasor: d, encoder: y(m.encoder), decoder: y(m.decoder), joiner: y(m.joiner), tokens: y(m.tokens), bpeModel: y(m.bpeModel), sozluk: y(m.sozluk), anahtarlar: path.join(d, 'keywords-mcai.txt') };
}

/** Model dosyaları diskte mi? */
export function kwsModelVarMi(model, kok) {
  const y = kwsModelYollari(model, kok);
  return !!y && [y.encoder, y.decoder, y.joiner, y.tokens].every((f) => existsSync(f));
}

// ---------- sentencepiece BPE (bpe.model) okuyucu ve kodlayıcı (bağımlılıksız) ----------

function varint(buf, p) {
  let x = 0, kay = 0, b;
  do { b = buf[p++]; x += (b & 0x7f) * 2 ** kay; kay += 7; } while (b & 0x80);
  return [x, p];
}

/** bpe.model (sentencepiece ModelProto) -> Map<parça, skor> (yalnız normal/kullanıcı parçaları). */
export function bpeModelOku(yol) {
  const buf = readFileSync(yol);
  const parcalar = new Map();
  let modelTuru = 'unigram';
  let p = 0;
  while (p < buf.length) {
    let anahtar; [anahtar, p] = varint(buf, p);
    const alan = Math.floor(anahtar / 8), tur = anahtar & 7;
    if (tur === 2) {
      let n; [n, p] = varint(buf, p);
      if (alan === 1) {
        const alt = buf.subarray(p, p + n);
        let q = 0, parca = null, skor = 0, tip = 1;
        while (q < alt.length) {
          let k; [k, q] = varint(alt, q);
          const a = Math.floor(k / 8), t = k & 7;
          if (t === 2) { let m; [m, q] = varint(alt, q); if (a === 1) parca = alt.subarray(q, q + m).toString('utf8'); q += m; }
          else if (t === 5) { if (a === 2) skor = alt.readFloatLE(q); q += 4; }
          else if (t === 0) { let v; [v, q] = varint(alt, q); if (a === 3) tip = v; }
          else if (t === 1) q += 8;
          else break;
        }
        if (parca !== null && (tip === 1 || tip === 4)) parcalar.set(parca, skor);
      } else if (alan === 2) {
        // TrainerSpec.model_type (alan 3): 1 UNIGRAM, 2 BPE
        const alt = buf.subarray(p, p + n);
        let q = 0;
        while (q < alt.length) {
          let k; [k, q] = varint(alt, q);
          const a = Math.floor(k / 8), t = k & 7;
          if (t === 0) { let v; [v, q] = varint(alt, q); if (a === 3) modelTuru = v === 2 ? 'bpe' : 'unigram'; }
          else if (t === 2) { let m; [m, q] = varint(alt, q); q += m; }
          else if (t === 5) q += 4;
          else if (t === 1) q += 8;
          else break;
        }
      }
      p += n;
    } else if (tur === 0) { [, p] = varint(buf, p); }
    else if (tur === 5) p += 4;
    else if (tur === 1) p += 8;
    else break;
  }
  parcalar.tur = modelTuru;
  return parcalar;
}

/** sentencepiece unigram kodlaması (Viterbi: parça log-olasılıkları toplamı en büyük bölünme). Bölünemezse null. */
function unigramKelime(s, parcalar) {
  const n = s.length;
  const en = new Array(n + 1).fill(-Infinity);
  const geri = new Array(n + 1).fill(-1);
  en[0] = 0;
  for (let i = 0; i < n; i++) {
    if (en[i] === -Infinity) continue;
    for (let j = i + 1; j <= n; j++) {
      const sk = parcalar.get(s.slice(i, j));
      if (sk === undefined) continue;
      if (en[i] + sk > en[j]) { en[j] = en[i] + sk; geri[j] = i; }
    }
  }
  if (en[n] === -Infinity) return null;
  const out = [];
  for (let j = n; j > 0; j = geri[j]) out.unshift(s.slice(geri[j], j));
  return out;
}

/**
 * sentencepiece kodlaması (bpe.model; icefall modellerinde adına rağmen çoğu unigram): unigram -> Viterbi,
 * BPE -> en yüksek skorlu bitişik çifti birleştir.
 */
export function bpeKodla(metin, parcalar) {
  const out = [];
  for (const kelime of String(metin).trim().split(/\s+/).filter(Boolean)) {
    if (parcalar.tur !== 'bpe') {
      const u = unigramKelime('▁' + kelime, parcalar);
      if (!u) return null;
      out.push(...u);
      continue;
    }
    let s = [...('▁' + kelime)];
    for (;;) {
      let en = -Infinity, ei = -1;
      for (let i = 0; i + 1 < s.length; i++) {
        const sk = parcalar.get(s[i] + s[i + 1]);
        if (sk !== undefined && sk > en) { en = sk; ei = i; }
      }
      if (ei < 0) break;
      s = [...s.slice(0, ei), s[ei] + s[ei + 1], ...s.slice(ei + 2)];
    }
    out.push(...s);
  }
  return out;
}

// ---------- Türkçe ifade -> model birimleri ----------

/** Türkçe kelimenin İngilizce okunuşa yakın büyük harf yazım varyantları (gigaspeech BPE için). */
export function ingilizceYazimlar(kelime) {
  const k = katla(kelime).replace(/[^a-z]/g, '');
  if (!k) return [];
  const v = new Set();
  const temel = k.toUpperCase();
  v.add(temel);
  v.add(temel.replace(/I(?=[^AEIOU]*$)/, 'EE'));             // son i uzun: KALADEEN
  if (/^K/.test(temel)) v.add('C' + temel.slice(1));          // CALADIN
  v.add(temel.replace(/C/g, 'J').replace(/U/g, 'OO'));        // Türkçe c=j, u=oo (DUR -> DOOR değil DOOR'a yakın)
  if (/UR$/.test(temel)) v.add(temel.replace(/UR$/, 'OOR'));  // DUR -> DOOR benzeri
  return [...v].filter(Boolean);
}

const TR_UNSUZ = { b: 'B', c: 'JH', ç: 'CH', d: 'D', f: 'F', g: 'G', h: 'HH', j: 'ZH', k: 'K', l: 'L', m: 'M', n: 'N', p: 'P', r: 'R', s: 'S', ş: 'SH', t: 'T', v: 'V', y: 'Y', z: 'Z', w: 'W', x: 'K S', q: 'K' };
const TR_UNLU = { a: ['AA', 'AH'], e: ['EH', 'EH'], ı: ['AH', 'IH'], i: ['IY', 'IH'], o: ['OW', 'AO'], ö: ['ER', 'ER'], u: ['UW', 'UH'], ü: ['UW', 'UH'] };

/** Türkçe kelime -> CMU fonem dizisi varyantları (vurgu ilk ya da ikinci ünlüde; ana / zayıf ünlü seti). */
export function turkceFonemler(kelime) {
  const k = String(kelime).toLocaleLowerCase('tr-TR').replace(/[^a-zçğıöşüâîû]/g, '').replace(/â/g, 'a').replace(/î/g, 'i').replace(/û/g, 'u');
  if (!k) return [];
  const unluSayisi = [...k].filter((h) => TR_UNLU[h]).length;
  const out = new Set();
  for (const vurgu of [0, 1]) {
    if (vurgu >= unluSayisi && vurgu > 0) continue;
    for (const set of [0, 1]) {
      let u = 0;
      const f = [];
      for (const h of k) {
        if (h === 'ğ') continue;
        if (TR_UNLU[h]) {
          const temel = TR_UNLU[h][u === vurgu ? 0 : set];
          f.push(temel + (u === vurgu ? '1' : '0'));
          u++;
        } else if (TR_UNSUZ[h]) f.push(TR_UNSUZ[h]);
      }
      out.add(f.join(' '));
    }
  }
  return [...out];
}

/** en.phone (CMU sözlüğü) -> Map<KELIME, [fonem dizisi]> (yalnız istenen kelimeler için tarar). */
export function sozlukAra(sozlukYolu, kelimeler) {
  const ist = new Set(kelimeler.map((k) => k.toUpperCase()));
  const out = new Map();
  if (!ist.size || !sozlukYolu || !existsSync(sozlukYolu)) return out;
  for (const s of readFileSync(sozlukYolu, 'utf8').split(/\r?\n/)) {
    const i = s.indexOf(' ');
    if (i < 1) continue;
    const w = s.slice(0, i);
    if (!ist.has(w)) continue;
    if (!out.has(w)) out.set(w, []);
    out.get(w).push(s.slice(i + 1).trim());
  }
  return out;
}

/** Çarpım: her kelimenin seçenekleri -> tam ifade seçenekleri (en çok `sinir`). */
function carpim(secenekler, ayrac = ' ', sinir = 8) {
  let out = [''];
  for (const s of secenekler) {
    const yeni = [];
    for (const a of out) for (const b of s) { yeni.push(a ? a + ayrac + b : b); if (yeni.length >= sinir) break; }
    out = yeni;
  }
  return out;
}

/**
 * Bir ifadenin (Türkçe) model birimleriyle token dizisi seçenekleri.
 * @param {string} ifade
 * @param {{birim: 'bpe-en'|'fonem'|'bpe-tr', vocab: Set<string>, bpe?: Map<string, number>, sozluk?: Map<string, string[]>}} m
 */
export function ifadeBirimleri(ifade, m) {
  const kelimeler = String(ifade).trim().split(/\s+/).filter(Boolean);
  if (!kelimeler.length) return [];
  let satirlar = [];
  if (m.birim === 'bpe-tr') {
    satirlar = ifadeTokenla(ifade, m.vocab);
  } else if (m.birim === 'bpe-en') {
    const her = kelimeler.map((k) => ingilizceYazimlar(k));
    if (her.some((x) => !x.length)) return [];
    for (const yazim of carpim(her)) {
      const t = m.bpe ? bpeKodla(yazim, m.bpe) : null;
      if (t && t.every((x) => m.vocab.has(x))) satirlar.push(t.join(' '));
    }
  } else if (m.birim === 'fonem') {
    const her = kelimeler.map((k) => {
      const s = m.sozluk?.get(katla(k).toUpperCase());
      return [...new Set([...(s ?? []), ...turkceFonemler(k)])].slice(0, 6);
    });
    if (her.some((x) => !x.length)) return [];
    satirlar = carpim(her, ' ', 12);
  }
  return [...new Set(satirlar)].filter((s) => s.split(' ').every((t) => m.vocab.has(t)));
}

/**
 * KWS'ye girecek adlar: botun adı varyantları + ayardaki uyandırma kelimelerinden addan belirgin biçimde farklı olanlar
 * (gerçek takma ad). Ada 2 harf ya da daha yakın / adla başlayan kelimeler ("garadin", "karadi", "karadinim" — ad "karadin" iken) metin
 * eşleştirmesi için yazılmış STT yazım varyantlarıdır; KWS'de kazanç getirmeden yanlış tetik ekledi (G22: 0 -> 4/678).
 * Botun adı bilinmiyorsa uyandırma kelimelerinin hepsi.
 */
export function kwsAdlari(botAdlari = [], uyandirmaKelimeleri = []) {
  const bitisik = (x) => katla(x).replace(/ /g, '');
  const adlar = botAdlari.map(bitisik).filter(Boolean);
  if (!adlar.length) return [...uyandirmaKelimeleri];
  const out = [...botAdlari];
  for (const w of uyandirmaKelimeleri) {
    const k = bitisik(w);
    if (!k || adlar.some((a) => levenshtein(a, k) <= 2 || k.startsWith(a) || a.startsWith(k))) continue;
    out.push(w);
  }
  return out;
}

const DUR_SOZLERI = ['dur'];

/**
 * KWS anahtar ifadeleri: botun adı varyantları (etiket "ad") ve ikincil kelime + dur ("bot dur", etiket "dur").
 * Yalnız harf içeren, en az 4 harfli adlar (kısa adlar her sohbette tetikler). Tekrarlar tek.
 * @param {{adlar: string[], ikinciller?: string[]}} o
 * @returns {{ifade: string, etiket: 'ad'|'dur'}[]}
 */
export function anahtarIfadeleri({ adlar = [], ikinciller = [] }) {
  const out = [];
  const gorulen = new Set();
  const ekle = (ifade, etiket) => {
    const k = katla(ifade);
    if (!k || gorulen.has(k)) return;
    gorulen.add(k);
    out.push({ ifade: String(ifade).toLocaleLowerCase('tr-TR').trim().replace(/\s+/g, ' '), etiket });
  };
  for (const a of adlar) {
    const k = katla(a);
    if (!/^[a-z ]+$/.test(k) || k.replace(/ /g, '').length < 4) continue;
    ekle(a, 'ad');
  }
  for (const ik of ikinciller) {
    const k = katla(ik);
    if (!/^[a-z]+$/.test(k) || k.length < 3) continue;
    for (const d of DUR_SOZLERI) ekle(`${ik} ${d}`, 'dur');
  }
  return out;
}

/**
 * Anahtar dosyası satırları. Her ifade için birden çok token dizisi (yazım/bölünme varyantları); hepsi aynı etiketle.
 * @param {{ifadeler: {ifade: string, etiket: string}[], model: object, skor?: number, esik?: number, durEsik?: number}} o
 */
export function anahtarSatirlari({ ifadeler, model, skor, esik, durEsik }) {
  const satirlar = [];
  const atlanan = [];
  for (const { ifade, etiket } of ifadeler) {
    const b = ifadeBirimleri(ifade, model);
    if (!b.length) { atlanan.push(ifade); continue; }
    const e = etiket === 'dur' ? (durEsik ?? esik) : esik;
    const ek = `${skor !== undefined ? ` :${skor}` : ''}${e !== undefined ? ` #${e}` : ''} @${etiket}:${ifade.replace(/\s+/g, '_')}`;
    for (const t of b) { const s = t + ek; if (!satirlar.includes(s)) satirlar.push(s); }
  }
  return { satirlar, atlanan };
}

/** Modelin birim bilgisi (vocab, bpe, sözlük) — anahtar satırları için. */
export function modelBirimleri(model, { kok, ifadeler = [] } = {}) {
  const m = KWS_MODELLER[model];
  const y = kwsModelYollari(model, kok);
  if (!m || !y) throw new Error(`bilinmeyen KWS modeli: ${model}`);
  const vocab = tokenKumesi(y.tokens);
  const bpe = m.birim === 'bpe-en' && y.bpeModel && existsSync(y.bpeModel) ? bpeModelOku(y.bpeModel) : null;
  const kelimeler = [...new Set(ifadeler.flatMap((x) => String(x.ifade).split(/\s+/)).map((k) => katla(k).toUpperCase()))];
  const sozluk = m.birim === 'fonem' ? sozlukAra(y.sozluk, kelimeler) : null;
  return { birim: m.birim, vocab, bpe, sozluk };
}

/** Anahtar dosyasını yazar. @returns {{yol, satirlar, atlanan}} */
export function anahtarDosyasiYaz({ model, ifadeler, skor, esik, durEsik, hedefYol, kok }) {
  const mb = modelBirimleri(model, { kok, ifadeler });
  const r = anahtarSatirlari({ ifadeler, model: mb, skor, esik, durEsik });
  if (!r.satirlar.length) throw new Error(`KWS anahtar listesi boş (tokenlanamayan: ${r.atlanan.join(', ') || '-'})`);
  const yol = hedefYol ?? kwsModelYollari(model, kok).anahtarlar;
  mkdirSync(path.dirname(yol), { recursive: true });
  writeFileSync(yol, r.satirlar.join('\n') + '\n', 'utf8');
  return { yol, ...r };
}

/** Etiket ("ad:karadin" / "dur:bot_dur") -> {tur, ifade}. */
export function etiketCoz(etiket) {
  const s = String(etiket ?? '');
  const i = s.indexOf(':');
  if (i < 0) return { tur: 'ad', ifade: s.replace(/_/g, ' ') };
  return { tur: s.slice(0, i) === 'dur' ? 'dur' : 'ad', ifade: s.slice(i + 1).replace(/_/g, ' ') };
}

/** sherpa KeywordSpotter sarmalayıcısı (işçi içinde çalışır). */
export class KwsMotoru {
  /**
   * @param {{model?: string, anahtarDosyasi: string, threads?: number, skor?: number, esik?: number, sonBosluk?: number, yolSayisi?: number, kok?: string}} o
   */
  constructor({ model = VARSAYILAN_KWS_MODELI, anahtarDosyasi, threads = 1, skor, esik, sonBosluk = 1, yolSayisi = 4, kok } = {}) {
    const m = KWS_MODELLER[model];
    if (!m) throw new Error(`bilinmeyen KWS modeli: ${model} (seçenekler: ${Object.keys(KWS_MODELLER).join(', ')})`);
    skor ??= m.skor ?? 1.0;
    esik ??= m.esik ?? 0.25;
    const y = kwsModelYollari(model, kok);
    for (const f of [y.encoder, y.decoder, y.joiner, y.tokens]) if (!existsSync(f)) throw new Error(`KWS model dosyası yok: ${f}`);
    if (!anahtarDosyasi || !existsSync(anahtarDosyasi)) throw new Error(`KWS anahtar dosyası yok: ${anahtarDosyasi}`);
    const sherpa = require('sherpa-onnx-node');
    this.ad = model;
    this.tanim = m;
    this.oran = 16000;
    this.kws = new sherpa.KeywordSpotter({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: y.encoder, decoder: y.decoder, joiner: y.joiner },
        tokens: y.tokens,
        numThreads: Math.max(1, Math.min(2, threads)),
        provider: 'cpu',
        debug: 0,
      },
      maxActivePaths: yolSayisi,
      numTrailingBlanks: sonBosluk,
      keywordsScore: skor,
      keywordsThreshold: esik,
      keywordsFile: anahtarDosyasi,
    });
    this.esik = esik;
    this.skor = skor;
  }

  /** Yeni akış (bir cümle). besle/son algılanan etiketleri döndürür. */
  akis() {
    const kws = this.kws;
    const oran = this.oran;
    let s = kws.createStream();
    let ornek = 0;
    const coz = () => {
      const out = [];
      while (kws.isReady(s)) {
        kws.decode(s);
        const r = kws.getResult(s);
        if (r?.keyword) {
          out.push({ etiket: r.keyword, sn: Math.round((r.start_time ?? 0) * 100) / 100 });
          kws.reset(s);
        }
      }
      return out;
    };
    return {
      besle(f32) { ornek += f32.length; s.acceptWaveform({ samples: f32, sampleRate: oran }); return coz(); },
      /** Cümle sonu: kısa sessizlikle son kelimenin de çözülmesini sağla. */
      son(dolguSn = 0.5) {
        s.acceptWaveform({ samples: new Float32Array(Math.round(oran * dolguSn)), sampleRate: oran });
        const out = coz();
        return out;
      },
      get sureSn() { return ornek / oran; },
    };
  }

  /** Tüm ses (ölçüm/test): 100 ms parçalarla besler, tüm tetikleri döndürür. */
  tara(f32, parcaMs = 100) {
    const a = this.akis();
    const adim = Math.round(this.oran * parcaMs / 1000);
    const out = [];
    for (let i = 0; i < f32.length; i += adim) out.push(...a.besle(f32.subarray(i, Math.min(f32.length, i + adim))));
    out.push(...a.son());
    return out;
  }
}
