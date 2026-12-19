// /say kuyruğu: metin -> TTS (47813) -> ses kanalında çal; channel text/both ise yazılı kanala da yaz.
import { kisalt } from './text.js';
import { wavAyristir, monoToStereoS16, s16ToFloat, yenidenOrnekle } from './audio-pcm.js';

// V-FIX-YETKI: the bridge masks coordinates (coords.js) AFTER this queue cuts a long text, so a cut through "120 64 -40"
// left "120 64", which no longer reads as a position. A cut now also drops the coordinate-like tail it would split:
// numbers, x/y/z labels and their separators at the very end of the kept part. Only a cut text is touched.
// A backward scan, not a regex: a nested number pattern backtracks badly on a long run of digits.
const KUYRUK_ISARETI = /[\d\s,;/|:=+\-.]/;
const EKSEN = /[xyz]/i;
const HARF = /[\p{L}\p{N}_]/u;

/** The kept part of a cut text without a split coordinate tail (a tail holding a digit). */
export function kesikKoordinatAt(parca) {
  const s = String(parca ?? '');
  let i = s.length;
  while (i > 0) {
    const c = s[i - 1];
    if (KUYRUK_ISARETI.test(c)) { i--; continue; }
    // a lone axis letter ("x: 120"): a word of its own
    if (EKSEN.test(c) && (i === 1 || !HARF.test(s[i - 2]))) { i--; continue; }
    break;
  }
  return /\d/.test(s.slice(i)) ? s.slice(0, i).trimEnd() : s;
}

/** kisalt() for speech, without a split coordinate tail when it cut. */
function konusmaKisalt(text, sinir) {
  const kisa = kisalt(text, sinir);
  if (kisa.length >= String(text ?? '').replace(/\s+/g, ' ').trim().length) return kisa;
  const uc = kisa.endsWith('…') ? '…' : '';
  return kesikKoordinatAt(uc ? kisa.slice(0, -1) : kisa) + uc;
}

/** TTS servisinden WAV al. */
export async function ttsIste(ttsUrl, text, { zamanAsimiMs = 30000, fetchFn = fetch, voice } = {}) {
  const govde = { text };
  if (voice) govde.voice = voice;
  const r = await fetchFn(ttsUrl.replace(/\/$/, '') + '/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(govde),
    signal: AbortSignal.timeout(zamanAsimiMs),
  });
  if (!r.ok) throw new Error(`TTS HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/**
 * Görev 20 A31(5): bir kaynağı oynatıcıda çalar; Idle olunca çözülür, hata olunca reddeder. Oynatıcı hiç Idle'a
 * dönmezse (bağlantı sessizce yok oldu vb.) `sureMs` sonunda oynatıcıyı durdurur ve reddeder; söyleme kuyruğu kilitlenmez.
 * @param {import('node:events').EventEmitter & {play: Function, stop: Function}} oynatici
 * @param {any} kaynak
 * @param {{idle: string, sureMs: number}} o  idle: AudioPlayerStatus.Idle; sureMs: ses süresi + pay
 */
export function oynaticidaCal(oynatici, kaynak, { idle, sureMs }) {
  return new Promise((coz, red) => {
    let z = null;
    const temizle = () => { clearTimeout(z); oynatici.off('stateChange', durum); oynatici.off('error', hata); };
    const durum = (_o, y) => { if (y?.status === idle) { temizle(); coz(); } };
    const hata = (e) => { temizle(); red(e); };
    z = setTimeout(() => {
      temizle();
      try { oynatici.stop(true); } catch { /* */ }
      red(new Error('çalma zaman aşımı'));
    }, sureMs);
    z.unref?.();
    oynatici.on('stateChange', durum);
    oynatici.on('error', hata);
    oynatici.play(kaynak);
  });
}

/** 48 kHz stereo s16le PCM süresi (ms). */
export const pcmSureMs = (pcm) => Math.round((pcm.length / (48000 * 2 * 2)) * 1000);

/** Herhangi WAV -> Discord için 48 kHz stereo s16le. */
export function wavToDiscordPcm(wavBuf) {
  const w = wavAyristir(wavBuf);
  if (w.sampleRate === 48000 && w.channels === 1) return monoToStereoS16(w.pcm);
  if (w.sampleRate === 48000 && w.channels === 2) return w.pcm;
  const f = yenidenOrnekle(s16ToFloat(w.pcm, w.channels), w.sampleRate, 48000);
  const mono = Buffer.alloc(f.length * 2);
  for (let i = 0; i < f.length; i++) mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767))), i * 2);
  return monoToStereoS16(mono);
}

export class SoylemeKuyrugu {
  /**
   * @param {object} o
   * @param {(text:string)=>Promise<Buffer>} o.ttsAl  WAV döndürür
   * @param {(pcm:Buffer)=>Promise<void>} o.sesCal  48k stereo s16le çalar, bitince çözülür
   * @param {(text:string)=>Promise<void>} o.yaziGonder
   * @param {()=>boolean} o.sesBagli
   */
  /**
   * olay(adim, is, ek): §10-5/Ö11 geri bildirim kancası. adim: 'cal_basla' | 'yazildi' | 'tts_hata' | 'cal_hata' |
   * 'yazi_hata' | 'atildi'. is: {text, channel, istekId}.
   */
  constructor({ ttsAl, sesCal, yaziGonder, sesBagli = () => true, maxKarakter = 300, maxKuyruk = 10, log = () => {}, olay = () => {} }) {
    Object.assign(this, { ttsAl, sesCal, yaziGonder, sesBagli, maxKarakter, maxKuyruk, log, olay });
    this.kuyruk = [];
    this.calisiyor = false;
    this.bosaldiBekleyenler = [];
    this.islenen = 0;
    /** §10-5 sayaçlar (/health): taşmada atılan, seslendirme/çalma hatası, yazı hatası. */
    this.sayac = { atilan: 0, sesHatasi: 0, yaziHatasi: 0 };
  }

  /** Kuyruğa al. channel: voice | text | both. Dönüş: kuyruk uzunluğu (eski sözleşme). */
  ekle({ text, channel = 'voice', istekId }) {
    return this.ekleSonuclu({ text, channel, istekId }).sira;
  }

  /**
   * §10-5: kuyruğa al ve sonucu izle. sonuc: Promise<{durum, hata?}>; durum 'caliyor' (ses çalmaya başladı),
   * 'yazildi' (yalnız yazı istendi ve gitti), 'yaziya_dustu' (ses olmadı, yazıya yazıldı), 'hata' (hiçbiri),
   * 'atildi' (kuyruk taştı, sırası gelmeden atıldı). atilan: bu ekleme yüzünden atılan en eski öğe sayısı.
   */
  ekleSonuclu({ text, channel = 'voice', istekId }) {
    const t = String(text ?? '').trim();
    if (!t) throw new Error('text boş');
    if (!['voice', 'text', 'both'].includes(channel)) throw new Error('channel voice|text|both olmalı');
    let atilan = 0;
    if (this.kuyruk.length >= this.maxKuyruk) {
      // En eski atılır (en taze söz daha anlamlı) ama artık sessiz değil: sayaç, log, sahibine 'atildi', /say cevabı.
      const eski = this.kuyruk.shift();
      atilan = 1;
      this.sayac.atilan++;
      this.log(`say kuyruğu dolu (${this.maxKuyruk}): en eski atıldı (${eski.text.length} karakter)`);
      this.olay('atildi', eski, {});
      eski.coz?.({ durum: 'atildi', hata: 'kuyruk dolu' });
    }
    let coz;
    const sonuc = new Promise((r) => { coz = r; });
    this.kuyruk.push({ text: t, channel, istekId, coz });
    queueMicrotask(() => this._isle());
    return { sira: this.kuyruk.length, atilan, sonuc };
  }

  get uzunluk() { return this.kuyruk.length + (this.calisiyor ? 1 : 0); }

  /** Kuyruk boşalınca çözülür (testler için). */
  bosalinca() {
    if (!this.calisiyor && this.kuyruk.length === 0) return Promise.resolve();
    return new Promise((r) => this.bosaldiBekleyenler.push(r));
  }

  async _isle() {
    if (this.calisiyor) return;
    this.calisiyor = true;
    try {
      while (this.kuyruk.length) {
        const is = this.kuyruk.shift();
        await this._tek(is);
        this.islenen++;
      }
    } finally {
      this.calisiyor = false;
      const b = this.bosaldiBekleyenler.splice(0);
      b.forEach((r) => r());
    }
  }

  async _tek(is) {
    const { text, channel } = is;
    const sesli = channel === 'voice' || channel === 'both';
    let yazili = channel === 'text' || channel === 'both';
    let sesHata = null;
    let caldi = false;
    if (sesli) {
      if (!this.sesBagli()) {
        this.log('ses kanalına bağlı değil; metin yazılı kanala yönlendirildi');
        sesHata = 'ses kanalına bağlı değil';
        yazili = true;
      } else {
        const kisa = konusmaKisalt(text, this.maxKarakter);
        let wav;
        try {
          wav = await this.ttsAl(kisa);
        } catch (e) {
          sesHata = `TTS: ${e?.message || e}`;
        }
        if (wav) {
          try {
            const pcm = wavToDiscordPcm(wav);
            const oynat = this.sesCal(pcm);
            caldi = true;
            this.olay('cal_basla', is, {});
            // Çalma başladı: bekleyen /say?bekle=1 hemen cevaplanır (çalma bitmesi beklenmez).
            if (!yazili) is.coz?.({ durum: 'caliyor' });
            await oynat;
          } catch (e) {
            caldi = false;
            sesHata = `Discord ses: ${e?.message || e}`;
          }
        }
        if (sesHata) {
          this.sayac.sesHatasi++;
          this.olay(wav ? 'cal_hata' : 'tts_hata', is, { hata: sesHata });
          this.log(`seslendirme başarısız (${sesHata}); yazılı kanala yönlendirildi`);
          yazili = true;
        }
      }
    }
    if (yazili) {
      try {
        await this.yaziGonder(text.length > 1900 ? kesikKoordinatAt(text.slice(0, 1899)) + '…' : text);
        this.olay('yazildi', is, {});
        is.coz?.(caldi ? { durum: 'caliyor' } : sesHata ? { durum: 'yaziya_dustu', hata: sesHata } : { durum: 'yazildi' });
      } catch (e) {
        this.sayac.yaziHatasi++;
        const yh = `yazı: ${e?.message || e}`;
        this.olay('yazi_hata', is, { hata: yh });
        this.log(`yazılı kanala gönderilemedi: ${e?.message || e}`);
        is.coz?.(caldi ? { durum: 'caliyor', hata: yh } : { durum: 'hata', hata: [sesHata, yh].filter(Boolean).join('; ') });
      }
    }
  }
}
