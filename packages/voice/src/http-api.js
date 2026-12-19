// 127.0.0.1:47812 — POST /say, GET /health (ARAYUZLER.md)
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

/** Görev 20 A14(2): /say anahtar başlığı (süpervizör /event ile aynı anahtar ve başlık, .runtime/olay-anahtari). */
export const SAY_KEY_HEADER = 'x-mcmate-event-key';
/** Görev 31: başlığın eski adı; bir sürüm kabul edilir (sunucu başına bir uyarı), istemciler ikisini de gönderir. */
export const ESKI_SAY_KEY_HEADER = 'x-mcai-olay';
const ozet = (s) => createHash('sha256').update(String(s)).digest();
/** Sabit zamanlı karşılaştırma (özetler). */
export function anahtarEsit(verilen, beklenen) {
  if (typeof verilen !== 'string' || typeof beklenen !== 'string' || !beklenen) return false;
  return timingSafeEqual(ozet(verilen), ozet(beklenen));
}

/** Task 26 (Y10): Discord user id accepted in the /say body field `dmUserId`. */
export const DM_USER_ID = /^\d{15,22}$/;
/**
 * Capabilities the bridge names in its /health body (`caps`, bridge.js). `say-dm`: this bridge understands `dmUserId` in POST /say and
 * never sends such a text to a channel. A caller that must keep a text private (the supervisor's owner notice) checks
 * for it first: a bridge from before Task 26 ignores the unknown field and would post the text to the text channel.
 */
export const BRIDGE_CAPS = Object.freeze(['say-dm']);
/** Longest wait for a private message before the answer is `ozel_basarisiz`. */
export const DM_ZAMAN_ASIMI_MS = 8000;

/**
 * @param {object} o
 * @param {import('./speak.js').SoylemeKuyrugu} o.kuyruk
 * @param {()=>object} o.saglik  {voiceConnected, stt, tts}
 */
/**
 * A06-2: tarayıcı kaynaklı (CSRF) ve DNS rebinding isteklerini reddet.
 * - Origin başlığı varsa 403 (iç istemciler, Node fetch, Origin göndermez).
 * - Host yalnız 127.0.0.1:<port> ya da localhost:<port> (port: sunucunun dinlediği port).
 * - POST gövdesi yalnız application/json (tarayıcı "basit istek" gönderemez; ön kontrol gerekir, CORS cevabı yok).
 * @returns {null | {kod: number, error: string}}
 */
export function yerelIstekDenetle(req) {
  if (req.headers.origin !== undefined) return { kod: 403, error: 'Origin başlıklı istek reddedildi' };
  const port = req.socket?.localPort;
  const host = String(req.headers.host ?? '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return { kod: 403, error: 'Host geçersiz' };
  if (req.method === 'POST') {
    const tur = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (tur !== 'application/json') return { kod: 415, error: 'content-type application/json olmalı' };
  }
  return null;
}

/**
 * POST /say (§10-5): ?bekle=1 ise cevap, çalma başlayınca ya da başarısız olunca (en çok ?ms=, varsayılan 1500,
 * en çok 10000) döner: {ok, durum: caliyor|yazildi|yaziya_dustu|hata|atildi|kuyrukta, hata?, atilan}. 'hata' → 502.
 * bekle yoksa eski sözleşme (kuyruğa alındı, 200) + atilan. Gövdede istekId (Ö11) → zaman(istekId, 'say_alindi').
 * Task 14 item 2: `channels` (ChannelGateway) routes a /say to a chat channel when the body has `replyTo`, or when its
 * istekId came from a chat event; everything else keeps the Discord queue path unchanged.
 * Görev 20 A14(2): `x-mcmate-event-key` başlığı (Görev 31: bir sürüm eski adı `x-mcai-olay` da, ilkinde bir uyarı) varsa `anahtar()` ile eşleşmeli (yoksa 401). `anahtarZorunlu()` true ise
 * başlıksız istek de 401. Task 26 (A14a): the key header is required (no switch turns this off); with no key
 * available every /say is refused (fail closed). Anahtarsız istekte gövdedeki
 * `replyTo` yalnız köprünün bir sohbet olayından kaydettiği hedef olabilir (`channels.knowsReplyTo`), aksi 403: yerel
 * bir süreç izinsiz bir sohbete yazdıramaz.
 * Task 26 (Y10): body field `dmUserId` (Discord user id, string): the text goes ONLY to that user as a private Discord
 * message through `ozelMesaj(userId, text)`; it never falls back to the channel or to voice. Answer is HTTP 200 with
 * durum `ozel` (sent) or `ozel_basarisiz` (+ `hata`; also when Discord is off) and the caller decides what to do.
 * Only a request that carries the key may name a recipient (403 otherwise). A body that has the field with any other
 * value (null included) is answered 400 and is not delivered anywhere.
 */
export function apiSunucusu({ kuyruk, saglik, log = () => {}, zaman = () => {}, channels = null, anahtar = () => null, anahtarZorunlu = () => true, ozelMesaj = null, discordAcik = () => true }) {
  let eskiBaslikUyarildi = false;
  return http.createServer((req, res) => {
    const [yol, sorgu = ''] = (req.url || '').split('?');
    const q = new URLSearchParams(sorgu);
    const json = (kod, g) => {
      const b = Buffer.from(JSON.stringify(g));
      res.writeHead(kod, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length });
      res.end(b);
    };
    const red = yerelIstekDenetle(req);
    if (red) {
      log(`istek reddedildi: ${req.method} ${yol} -> ${red.kod} (${red.error})`);
      req.resume();
      return json(red.kod, { ok: false, error: red.error });
    }
    if (req.method === 'GET' && yol === '/health') {
      return json(200, { ok: true, ...saglik() });
    }
    if (req.method === 'POST' && yol === '/say') {
      let baslik = req.headers[SAY_KEY_HEADER];
      if (baslik === undefined && req.headers[ESKI_SAY_KEY_HEADER] !== undefined) {
        baslik = req.headers[ESKI_SAY_KEY_HEADER];
        if (!eskiBaslikUyarildi) {
          eskiBaslikUyarildi = true;
          log(`WARNING: a request used the old header ${ESKI_SAY_KEY_HEADER}; send ${SAY_KEY_HEADER} (the old name works until the next release)`);
        }
      }
      let yetkili = false;
      if (baslik !== undefined) {
        if (!anahtarEsit(String(baslik), anahtar())) { req.resume(); log('/say reddedildi: anahtar geçersiz'); return json(401, { ok: false, error: 'anahtar geçersiz' }); }
        yetkili = true;
      } else if (anahtarZorunlu()) {
        req.resume();
        log(`/say reddedildi: anahtar yok (${SAY_KEY_HEADER} başlığı gerekli)`);
        return json(401, { ok: false, error: 'anahtar gerekli' });
      }
      const parcalar = [];
      let boy = 0;
      req.on('data', (c) => {
        boy += c.length;
        if (boy > 64 * 1024) { json(413, { ok: false, error: 'gövde çok büyük' }); req.destroy(); return; }
        parcalar.push(c);
      });
      req.on('end', () => {
        if (res.writableEnded) return;
        let g;
        try { g = JSON.parse(Buffer.concat(parcalar).toString('utf8')); } catch { return json(400, { ok: false, error: 'geçersiz JSON' }); }
        const istekId = typeof g?.istekId === 'string' && /^[A-Za-z0-9-]{4,40}$/.test(g.istekId) ? g.istekId : undefined;
        if (istekId) zaman(istekId, 'say_alindi');
        // A body that NAMES dmUserId is a private message or nothing: an invalid value (null, a number, a malformed
        // id) is refused here and never continues to the channel / voice path below. (Before: null counted as "not
        // given" and the text went to the channel.) No switch back: the old result was a private text in public.
        if (g !== null && typeof g === 'object' && Object.hasOwn(g, 'dmUserId')) {
          if (!yetkili) { log('/say reddedildi: dmUserId anahtarsız istekte kullanılamaz'); return json(403, { ok: false, error: 'dmUserId requires the key header' }); }
          if (typeof g.dmUserId !== 'string' || !DM_USER_ID.test(g.dmUserId)) return json(400, { ok: false, error: 'dmUserId must be a Discord user id string' });
          const text = typeof g?.text === 'string' ? g.text.trim().slice(0, 2000) : '';
          if (!text) return json(400, { ok: false, error: 'text boş' });
          const basarisiz = (hata) => { if (!res.writableEnded) json(200, { ok: false, durum: 'ozel_basarisiz', hata: String(hata).slice(0, 200) }); };
          if (typeof ozelMesaj !== 'function') { log('/say özel mesaj: Discord kapalı'); return basarisiz('Discord is off'); }
          log(`/say -> özel mesaj (${text.length} karakter, alıcı ...${g.dmUserId.slice(-4)})`);
          const z = setTimeout(() => basarisiz('timeout'), DM_ZAMAN_ASIMI_MS);
          Promise.resolve().then(() => ozelMesaj(g.dmUserId, text)).then(
            () => { clearTimeout(z); if (!res.writableEnded) json(200, { ok: true, durum: 'ozel' }); },
            // Discord error text only (code/name); never the message text
            (e) => { clearTimeout(z); log(`/say özel mesaj gönderilemedi: ${e?.code ?? e?.name ?? 'hata'}`); basarisiz(e?.code ? `Discord ${e.code}` : (e?.message ?? 'error')); },
          );
          return;
        }
        const acikHedef = typeof g?.replyTo === 'string';
        let replyTo = channels ? (acikHedef ? g.replyTo : channels.replyTargetFor(istekId)) : undefined;
        // Görev 37 B2: Discord off → a message that answers no chat request (modelless "Durdum.", notices, the model's
        // say) goes to the owner's text channel (the web panel) instead of the Discord queue, where it was dropped
        // ("Discord yok"). Discord on, or no such channel: unchanged (Discord queue; with no Discord it is dropped
        // and logged there). An expired chat request keeps its C14 answer below.
        let sahibeYonlendi = false;
        if (!replyTo && !acikHedef && channels && !discordAcik() && !channels.isExpiredRequest?.(istekId) && !channels.wasChatRequest?.(istekId)) {
          const hedef = channels.ownerTextTarget?.();
          if (hedef) { replyTo = hedef; sahibeYonlendi = true; }
        }
        // Task 20 C14: an answer to a chat channel that is not running, or to an expired chat request, must not fall to
        // Discord. Old behaviour (Discord fallback): MCMATE_REPLY_FALLBACK_DISCORD=1 (same name as in the supervisor).
        if (channels && process.env.MCMATE_REPLY_FALLBACK_DISCORD !== '1') {
          if (replyTo && channels.isChatTarget?.(replyTo) && !channels.routes(replyTo)) {
            log(`/say reddedildi: sohbet kanalı çalışmıyor (${replyTo.split(':')[0]})`);
            return json(502, { ok: false, durum: 'hata', hata: `chat channel is not running (${replyTo.split(':')[0]}); not sent to Discord` });
          }
          // Codex 8: a chat request whose reply target was dropped (more than maxReplies newer requests) is an answer,
          // not a notice: it is refused like an expired one instead of going to the owner's channel or Discord.
          if (!replyTo && !acikHedef && (channels.isExpiredRequest?.(istekId) || channels.wasChatRequest?.(istekId))) {
            log('/say reddedildi: istek süresi dolmuş, replyTo yok');
            return json(410, { ok: false, durum: 'hata', hata: 'request expired and no replyTo; not sent to Discord' });
          }
        }
        if (replyTo && channels.routes(replyTo)) {
          if (acikHedef && !yetkili && !channels.knowsReplyTo?.(replyTo)) {
            log(`/say reddedildi: bilinmeyen sohbet hedefi (${replyTo.split(':')[0]})`);
            return json(403, { ok: false, error: 'bilinmeyen sohbet hedefi' });
          }
          const text = typeof g?.text === 'string' ? g.text.trim().slice(0, 4000) : '';
          if (!text) return json(400, { ok: false, error: 'text boş' });
          log(`/say -> ${replyTo.split(':')[0]} (${text.length} karakter${sahibeYonlendi ? ', Discord kapalı: sahibin yazı kanalı' : ''})`);
          const p = channels.deliver(replyTo, { kind: 'text', text });
          if (q.get('bekle') !== '1') { p.catch(() => {}); return json(200, { ok: true }); }
          p.then((s) => { if (!res.writableEnded) json(s.ok ? 200 : 502, { ok: s.ok, durum: s.durum, ...(s.hata ? { hata: s.hata } : {}) }); },
            () => { if (!res.writableEnded) json(502, { ok: false, durum: 'hata' }); });
          return;
        }
        let r;
        try {
          r = typeof kuyruk.ekleSonuclu === 'function'
            ? kuyruk.ekleSonuclu({ text: g?.text, channel: g?.channel ?? 'voice', istekId })
            : { sira: kuyruk.ekle({ text: g?.text, channel: g?.channel ?? 'voice' }), atilan: 0, sonuc: Promise.resolve({ durum: 'kuyrukta' }) };
          log(`/say kuyruğa alındı (${String(g.text).length} karakter, ${g?.channel ?? 'voice'}, sıra ${r.sira}${r.atilan ? ', KUYRUK DOLU: en eski atıldı' : ''})`);
        } catch (e) {
          return json(400, { ok: false, error: e.message });
        }
        if (q.get('bekle') !== '1') return json(200, { ok: true, ...(r.atilan ? { atilan: r.atilan } : {}) });
        const ms = Math.max(100, Math.min(10_000, Number(q.get('ms')) || 1500));
        let zamanlayici;
        const zamanAsimi = new Promise((coz) => { zamanlayici = setTimeout(() => coz({ durum: 'kuyrukta' }), ms); });
        Promise.race([r.sonuc, zamanAsimi]).then((s) => {
          clearTimeout(zamanlayici);
          if (res.writableEnded) return;
          const ok = s.durum !== 'hata' && s.durum !== 'atildi';
          json(ok ? 200 : 502, { ok, durum: s.durum, ...(s.hata ? { hata: s.hata } : {}), sira: r.sira, atilan: r.atilan });
        });
      });
      return;
    }
    json(404, { ok: false, error: 'bulunamadı' });
  });
}
