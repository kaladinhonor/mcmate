// Bota yönelik söz/yazının yolu (Görev 7: bridge.js'ten ayrıldı, birim testli).
// Sıra: ses/yazı komutu (gel, sesten çık) -> modelsiz "dur" hızlı yolu -> hızlı cevap -> onay sesi + POST /event.
//  - Ö3: doğrulanmış arkadaşın "dur"u onay sesi ("tamam, bakıyorum") ÇALMADAN ve hızlı cevap denenmeden hemen
//    süpervizöre gider; süpervizör MCP'ye iptal eder ve "Durdum." der (köprü ayrıca ses çalmaz: çift ses yok).
//  - §10-4: hızlı cevap kalıbına uymayan istekte onay sesi /status beklenmeden hemen başlar (eskiden her istek
//    önce hızlı cevap denemesini, /status yavaşsa 700 ms'ye kadar, bekliyordu).
//  - Ö11: istek kimliği (istekId) ile zaman damgaları: soz_sonu, stt_bitti, onay_basla, event_post, event_cevap;
//    süpervizör aynı kimliği /say'e geri verir (say_alindi, cal_basla).
// Eski sıra (önce hızlı cevap, sonra onay; dur da onay sesiyle): MCMATE_BRIDGE_LEGACY_ORDER=1.
// Görev 20:
//  - A41(1): modelsiz dur, ses komutlarından (ve bekleyen belirsiz "çık" sorusundan) ÖNCE denetlenir; dur bekleyen soruyu
//    kapatır. Eski sıra (önce komutlar): MCMATE_BRIDGE_STOP_AFTER_COMMANDS=1.
//  - A31(3)/A41(2): köprünün dur saydığı söz süpervizöre kanonik "dur" metniyle gider (köprünün ad listesi botun adı
//    varyantları + ikincil kelimeleri içerir, süpervizörünki içermez; aynı söze iki farklı karar verilmesin).
//    Eski (ham metin): MCMATE_BRIDGE_STOP_RAW_TEXT=1.
//  - C12: dönüşte `iptal` (süpervizör modelsiz durdurmayı doğruladı: veri.modelsizDur) ayrı taşınır; "iletildi" ile
//    "durdu" karışmasın.
import { randomBytes } from 'node:crypto';
import { durIstegiMi } from './stop.js';
import { olayGovdesi, chatEventBody } from './event.js';

/** Kısa istek kimliği (log eşleştirme için; gizli değil). */
export function yeniIstekId() {
  return randomBytes(5).toString('hex');
}

/**
 * Ölçüm satırı (Ö11): `ZAMAN {"id":..,"adim":..,"t":<epoch ms>,...}`. tools/olcum-cekirdek.cjs sesZamanlari() eşler.
 * Metin içeriği yazılmaz.
 */
export function zamanSatiri(id, adim, ek = {}, t = Date.now()) {
  return `ZAMAN ${JSON.stringify({ id, adim, t, ...ek })}`;
}

/**
 * @param {object} g
 * @param {'ses'|'yazi'} g.kaynak
 * @param {string} g.metin             düzeltilmiş tam metin
 * @param {string} g.userId            Discord ID
 * @param {{arkadas:boolean,user:string,displayName?:string}} g.kim
 * @param {string} g.neden             uyandirma | pencere | mention | cevap
 * @param {string} [g.istekId]
 * @param {object} [g.komutEk]         ses-komut.isle'ye ek alanlar (yazı: kisininKanali, baglam)
 * @param {string} [g.channel]         Task 14: chat channel id (telegram, web...); absent or 'discord' = Discord body
 * @param {string} [g.userRef]         chat channel user reference "<channel>:<id>"
 * @param {string} [g.replyTo]         opaque reply target for /say routing
 * @param {'stt'|'yazi'} [g.textSource] chat: where the text came from (voice note → stt)
 * @param {object} d  bağımlılıklar
 * @param {string[]} d.kelimeler
 * @param {{isle:Function}|null} d.komutlar
 * @param {(metin:string, kelimeler:string[])=>string} d.uyandirmaCikar
 * @param {(metin:string)=>boolean} d.hizliNiyet       metin hızlı cevap kalıbına uyuyor mu (senkron, ağ yok)
 * @param {(metin:string, kaynak:string, arkadas:boolean)=>Promise<boolean>} d.hizliCevapla
 * @param {(userId:string)=>boolean} d.onayCal        yalnız ses; çaldıysa true
 * @param {(govde:object)=>Promise<{ok:boolean,status:number,veri?:any,hata?:string}>} d.olayGonder
 * @param {(...a:any[])=>void} d.log
 * @param {(...a:any[])=>void} d.uyar
 * @param {(id:string, adim:string, ek?:object)=>void} [d.zaman]
 * @returns {Promise<{yol:'komut'|'dur'|'hizli'|'olay', ok?:boolean, komut?:string}>}
 */
export async function istekIsle(g, d) {
  const { kaynak, userId, kim, neden } = g;
  const istekId = g.istekId ?? yeniIstekId();
  const zaman = d.zaman ?? (() => {});
  const eskiSira = process.env.MCMATE_BRIDGE_LEGACY_ORDER === '1';
  const durOnce = !eskiSira && process.env.MCMATE_BRIDGE_STOP_AFTER_COMMANDS !== '1';
  let gidecek = g.metin;
  const durMu = (m) => !eskiSira && kim.arkadas && durIstegiMi(m, d.kelimeler);
  const erkenDur = durOnce && durMu(gidecek);
  if (erkenDur) d.komutlar?.iptal?.(userId);
  if (d.komutlar && !erkenDur) {
    const c = await d.komutlar.isle({ userId, arkadas: kim.arkadas, kalan: d.uyandirmaCikar(g.metin, d.kelimeler), hamMetin: g.metin, kaynak, ...(g.komutEk ?? {}) });
    if (c.islendi) { d.log(`[komut] ${kaynak === 'ses' ? 'ses' : 'yazı'}: ${c.komut}`); return { yol: 'komut', komut: c.komut }; }
    if (c.metin) gidecek = c.metin;
  }
  const chat = !!g.channel && g.channel !== 'discord';
  const source = kaynak === 'ses' ? 'discord_voice' : 'discord_text';
  const govde = chat
    ? chatEventBody({ channel: g.channel, userRef: g.userRef, route: g.channel, replyTo: g.replyTo, user: kim.user, displayName: kim.displayName, text: gidecek, kaynak: g.textSource ?? 'yazi', neden })
    : olayGovdesi({ source, user: kim.user, discordId: userId, displayName: kim.displayName, text: gidecek, priority: 'now', kaynak: kaynak === 'ses' ? 'stt' : 'yazi', neden });
  govde.istekId = istekId;
  const gonder = async (yol) => {
    if (yol === 'dur' && process.env.MCMATE_BRIDGE_STOP_RAW_TEXT !== '1') govde.text = 'dur';
    zaman(istekId, 'event_post', { yol });
    const s = await d.olayGonder(govde);
    zaman(istekId, 'event_cevap', { status: s.status, ...(s.veri?.modelsizDur ? { modelsizDur: true } : {}) });
    if (!s.ok) d.uyar(`süpervizöre olay gönderilemedi (status ${s.status}${s.hata ? ', ' + s.hata : ''})`);
    return s;
  };
  // Ö3: dur hızlı yolu (yalnız doğrulanmış arkadaş; misafirin "dur"u normal istek olarak gider ve iptal etmez).
  if (erkenDur || durMu(gidecek)) {
    const s = await gonder('dur');
    d.log(`[dur] ${kaynak}: süpervizöre modelsiz dur ${s.ok ? 'iletildi' : 'İLETİLEMEDİ'}${s.veri?.modelsizDur ? ' (iptal edildi)' : ''}`);
    // Görev 20 C12: eklenti hub'ı gönderen doğrulanamadıysa (verifiedFriend:false) /event'i yine 202 ile kabul eder ama MCP
    // durdurmaz; bu "dur" başarılı sayılmaz (dogrulanmadi). Eski: MCMATE_BRIDGE_STOP_UNVERIFIED_OK=1.
    const dogrulanmadi = !!(s.ok && s.veri?.verifiedFriend === false && !s.veri?.modelsizDur && process.env.MCMATE_BRIDGE_STOP_UNVERIFIED_OK !== '1');
    return { yol: 'dur', ok: s.ok && !dogrulanmadi, iptal: !!(s.ok && s.veri?.modelsizDur), ...(dogrulanmadi ? { dogrulanmadi: true } : {}) };
  }
  // §10-4: kalıba uymayan istekte hızlı cevap denenmez; onay sesi hemen.
  const hizliDene = eskiSira || (kim.arkadas && d.hizliNiyet(gidecek));
  if (hizliDene && (await d.hizliCevapla(gidecek, kaynak, kim.arkadas))) return { yol: 'hizli', ok: true };
  if (kaynak === 'ses' && d.onayCal(userId)) zaman(istekId, 'onay_basla');
  const s = await gonder('olay');
  return { yol: 'olay', ok: s.ok, ...(s.veri?.modelsizDur ? { iptal: !!s.ok } : {}) };
}
