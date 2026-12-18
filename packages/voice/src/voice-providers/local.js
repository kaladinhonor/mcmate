// Görev 22: yerel ses sağlayıcısı — köprünün tüm STT/TTS çağrıları bu nesnenin arkasında (Görev C bulut sağlayıcıları
// aynı arayüzle eklenir). Arayüz:
//   id: 'local'
//   stt(f32_16k: Float32Array, {signal}) -> Promise<string>     tek parça ses -> metin (Telegram sesli notu, ölçüm)
//   akis() -> {besle(f32), bitir(): Promise<string>, iptal()}   akışlı STT (Discord ses kanalı; yerelde gerçek akış)
//   tts(text, {signal, voice}) -> Promise<Buffer>               WAV (16-bit PCM; yerel: 48 kHz mono)
//   isit({stt, tts})                                            ön ısıtma (uyandırmada)
//   hazirMi: {stt: boolean, tts: boolean}                       soğuk başlangıç bilgisi ("bir saniye" kararı)
//   durum() -> {stt, tts}                                       /health
//   kapat() -> Promise<void>
// Bulut sağlayıcıları akis()'i stt() üstüne tamponlayarak sağlayabilir (akisTampondan).

/** stt(f32) fonksiyonundan akış nesnesi: besle tamponlar, bitir tek çağrı yapar. */
export function akisTampondan(sttFn) {
  let parcalar = [];
  let bitti = false;
  const ac = new AbortController();
  return {
    besle(f32) { if (!bitti) parcalar.push(Float32Array.from(f32)); },
    async bitir() {
      if (bitti) return '';
      bitti = true;
      const n = parcalar.reduce((a, b) => a + b.length, 0);
      const f = new Float32Array(n);
      let p = 0;
      for (const c of parcalar) { f.set(c, p); p += c.length; }
      parcalar = [];
      return String((await sttFn(f, { signal: ac.signal })) ?? '');
    },
    iptal() { bitti = true; parcalar = []; ac.abort(); },
  };
}

/**
 * @param {object} o
 * @param {import('../lazy.js').TembelStt} o.stt
 * @param {import('../tts-manager.js').TtsYonetici} o.tts
 * @param {number} [o.parcaOrnek]  stt() beslemesinde parça boyu (16k: 1600 = 100 ms)
 */
export function yerelSaglayici({ stt, tts, parcaOrnek = 1600 }) {
  return {
    id: 'local',
    akis: () => stt.akis(),
    async stt(f32, { signal } = {}) {
      const a = stt.akis();
      if (signal?.aborted) { a.iptal(); return ''; }
      const iptal = () => a.iptal();
      signal?.addEventListener?.('abort', iptal, { once: true });
      try {
        for (let i = 0; i < f32.length; i += parcaOrnek) a.besle(f32.subarray(i, Math.min(f32.length, i + parcaOrnek)));
        return await a.bitir();
      } finally { signal?.removeEventListener?.('abort', iptal); }
    },
    tts: (text, { voice } = {}) => tts.iste(text, { voice }),
    isit({ stt: s = true, tts: t = true } = {}) { if (s) stt.isit(); if (t) tts.hazirla(); },
    get hazirMi() { return { stt: stt.hazirMi, tts: tts.hazirMi }; },
    durum: () => ({ stt: stt.durum(), tts: tts.durum() }),
    async kapat() { await Promise.allSettled([stt.kapat(), tts.kapat()]); },
  };
}
