// KWS işçisi mesaj işleyicisi (Görev 22 B; stt-worker-core.js deseni, birim testli). Akış = bir cümle (id).
//   -> {t:'besle', id, f}   16 kHz mono parça; algılanırsa <- {t:'tetik', id, etiket, sn}
//   -> {t:'son', id}        cümle sonu (kısa sessizlik dolgusu + son çözüm); <- {t:'son', id, tetik: [etiket...], ms}
//   -> {t:'iptal', id}
// Hata işçiyi çökertmez: o akış düşer, 'son' boş tetik listesiyle cevaplanır.

/**
 * @param {object} o
 * @param {{akis: () => {besle: (f: Float32Array) => {etiket: string, sn: number}[], son: () => {etiket: string, sn: number}[]}}} o.kws
 * @param {(m: object) => void} o.post
 */
export function kwsIsleyici({ kws, post, simdi = () => Date.now(), ttlMs = 120_000, uyar = () => {} }) {
  const akislar = new Map(); // id -> { a, t, tetik: [] }
  const sayac = { besle: 0, cozumMs: 0, tetik: 0 };
  const yay = (id, k, liste) => {
    for (const x of liste) {
      k.tetik.push(x.etiket);
      sayac.tetik++;
      post({ t: 'tetik', id, etiket: x.etiket, sn: x.sn });
    }
  };
  return {
    mesaj(m) {
      if (m?.t === 'besle') {
        let k = akislar.get(m.id);
        try {
          if (!k) { k = { a: kws.akis(), t: simdi(), tetik: [] }; akislar.set(m.id, k); }
          k.t = simdi();
          const t0 = performance.now();
          const r = k.a.besle(m.f);
          sayac.cozumMs += performance.now() - t0;
          sayac.besle++;
          yay(m.id, k, r);
        } catch (e) {
          akislar.delete(m.id);
          uyar(`KWS besle hatası: ${e?.message ?? e}`);
        }
      } else if (m?.t === 'son') {
        const k = akislar.get(m.id);
        akislar.delete(m.id);
        const t0 = performance.now();
        let tetik = k ? [...k.tetik] : [];
        try {
          if (k) { const r = k.a.son(); for (const x of r) { tetik.push(x.etiket); sayac.tetik++; } }
        } catch (e) { uyar(`KWS son hatası: ${e?.message ?? e}`); }
        tetik = [...new Set(tetik)];
        post({ t: 'son', id: m.id, tetik, ms: Math.round(performance.now() - t0) });
      } else if (m?.t === 'iptal') {
        akislar.delete(m.id);
      } else if (m?.t === 'sayac') {
        post({ t: 'sayac', ...sayac, cozumMs: Math.round(sayac.cozumMs), akis: akislar.size });
      }
    },
    temizle() {
      const sinir = simdi() - ttlMs;
      let n = 0;
      for (const [id, k] of akislar) if (k.t < sinir) { akislar.delete(id); n++; }
      return n;
    },
    boyut: () => akislar.size,
  };
}
