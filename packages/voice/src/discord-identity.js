// @ts-check
// Discord kimliği (A06-1): kim olduğu görünen addan DEĞİL, Discord ID -> ayarlardaki people[].discordId eşlemesinden çıkar.
// Eşleşen arkadaş: user = MC adı. Eşleşmeyen herkes: user = "misafir", görünen ad ayrı alanda (displayName).
// Görünen ad herkes tarafından değiştirilebilir (ör. takma adını bir arkadaşın adı yapan yabancı); kimlik için kullanılmaz.
import { kisiKaydiBul } from './config.js';

export const MISAFIR = 'misafir';

/** Görünen adı olaya koymadan önce temizler: kontrol/bidi/sıfır genişlikli karakterler, köşeli parantez, en çok 32 karakter. */
export function gorunenAdTemizle(ad) {
  return String(ad ?? '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[[\]<>@`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

/**
 * @param {object} ayarlar  ayarlariYukle() çıktısı (settings/settingsFile, isteğe bağlı kisilerYolu)
 * @param {string} discordId
 * @param {string} [gorunenAd]  yalnız misafir için bilgi amaçlı
 * @returns {{arkadas: boolean, user: string, discordId: string, displayName?: string}}
 */
export function kimlikBul(ayarlar, discordId, gorunenAd) {
  const id = String(discordId ?? '');
  const k = /^\d{5,25}$/.test(id) ? kisiKaydiBul(ayarlar, id) : null;
  if (k && k.arkadas) return { arkadas: true, user: k.mc, discordId: id };
  const g = { arkadas: false, user: MISAFIR, discordId: id };
  const ad = gorunenAdTemizle(gorunenAd);
  if (ad) g.displayName = ad;
  return g;
}
