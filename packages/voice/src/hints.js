// @ts-check
// STT ipucu (hotword / contextual biasing) listesi (A07-1, KARARLAR.md:80, 87).
// sherpa-onnx yalnız transducer + modified_beam_search ile destekler (seda-v0.2 ikisini de karşılar).
// seda'da bpe.vocab yok: her satır tokens.txt token dizisi olarak yazılır (açgözlü en uzun eşleşme).
// Kısa ve Türkçe'ye benzeyen kelimeler listeye konmaz (A07 ölçümü: "üsse" sonraki kelimeyi yuttu; skor 2,5'te "krep" -> "creep").
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { kucukHarf } from './text.js';

/** Listeye girecek kelimenin en az harf sayısı (boşluksuz). */
export const IPUCU_EN_AZ_HARF = 4;

/** tokens.txt -> token kümesi. */
export function tokenKumesi(tokensYolu) {
  return new Set(readFileSync(tokensYolu, 'utf8').split(/\r?\n/).map((s) => s.split(' ')[0]).filter(Boolean));
}

/** Bir kelimeyi "▁" önekiyle açgözlü en uzun eşleşmeyle tokenlara böler. Bölünemezse null. bas: ilk token için en çok uzunluk. */
function bol(kelime, vocab, bas = Infinity) {
  const s = '▁' + kelime;
  const out = [];
  let i = 0;
  while (i < s.length) {
    let j = Math.min(s.length, i === 0 ? i + bas : s.length);
    while (j > i && !vocab.has(s.slice(i, j))) j--;
    if (j === i) return null;
    out.push(s.slice(i, j));
    i = j;
  }
  return out;
}

/**
 * İfade (bir ya da birkaç kelime) -> token dizisi seçenekleri. İlk kelime için iki bölünme üretir:
 * açgözlü ("▁kal a di n") ve ilk tokeni bir kademe kısa ("▁ka la di n"); model iki yolu da üretebiliyor (A07 hw-b).
 * @returns {string[]} her biri boşlukla ayrılmış token satırı
 */
export function ifadeTokenla(ifade, vocab) {
  const kelimeler = kucukHarf(ifade).replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!kelimeler.length) return [];
  const digerleri = [];
  for (const k of kelimeler.slice(1)) {
    const t = bol(k, vocab);
    if (!t) return [];
    digerleri.push(...t);
  }
  const secenek = new Set();
  const acgozlu = bol(kelimeler[0], vocab);
  if (!acgozlu) return [];
  secenek.add([...acgozlu, ...digerleri].join(' '));
  if (acgozlu[0].length > 3) {
    const kisa = bol(kelimeler[0], vocab, acgozlu[0].length - 1);
    if (kisa && kisa[0].length >= 3) secenek.add([...kisa, ...digerleri].join(' '));
  }
  return [...secenek];
}

/**
 * İpucu kelime listesi: ayarlardaki temel liste + arkadaşların gerçek adları + botun adı varyantları.
 * Rakam/alt çizgi içeren ve kısa (<4 harf) kelimeler atlanır. Tekrarlar tek.
 * @param {{temel?: string[], arkadaslar?: string[], botAdlari?: string[]}} o
 */
export function ipucuKelimeleri({ temel = [], arkadaslar = [], botAdlari = [] } = {}) {
  const out = [];
  const gorulen = new Set();
  for (const ham of [...temel, ...arkadaslar, ...botAdlari]) {
    const k = kucukHarf(ham).trim().replace(/\s+/g, ' ');
    if (!k || /[^\p{L} ]/u.test(k)) continue;
    if (k.replace(/ /g, '').length < IPUCU_EN_AZ_HARF) continue;
    if (gorulen.has(k)) continue;
    gorulen.add(k);
    out.push(k);
  }
  return out;
}

/** bot/kisiler.json'dan gerçek adlar (yalnız okunur; biçim esnek). */
export function kisilerdenAdlar(kisilerYolu) {
  try {
    const v = JSON.parse(readFileSync(kisilerYolu, 'utf8').replace(/^﻿/, ''));
    const liste = Array.isArray(v) ? v : Array.isArray(v?.kisiler) ? v.kisiler : [];
    return liste.map((k) => k?.gercekAd ?? k?.ad).filter((x) => typeof x === 'string');
  } catch {
    return [];
  }
}

/**
 * Hotword dosyasını yazar. @returns {{yol: string, satirlar: string[], atlanan: string[]}}
 */
export function hotwordDosyasiYaz({ kelimeler, tokensYolu, hedefYol }) {
  const vocab = tokenKumesi(tokensYolu);
  const satirlar = [];
  const atlanan = [];
  for (const k of kelimeler) {
    const t = ifadeTokenla(k, vocab);
    if (!t.length) { atlanan.push(k); continue; }
    for (const s of t) if (!satirlar.includes(s)) satirlar.push(s);
  }
  mkdirSync(path.dirname(hedefYol), { recursive: true });
  writeFileSync(hedefYol, satirlar.join('\n') + '\n', 'utf8');
  return { yol: hedefYol, satirlar, atlanan };
}
