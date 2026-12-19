// @ts-check
// STT işçisi mesaj işleyicisi (Görev 20 A41(5); stt-worker.js'ten ayrıldı, birim testli).
//  - Çözümleme hatası işçiyi çökertmez: 'bitir' hatasında boş metin döner (bekleyen cümle çözülür, işçi yeniden
//    başlatılmaz), 'besle' hatası o akışı düşürür.
//  - bitir/iptal gelmeyen akışlar (ör. konuşmacı akışı kopan bağlantıyla yarıda kaldı) ttlMs sonunda silinir.

/**
 * @param {object} o
 * @param {{akis: () => {besle: (f: Float32Array) => void, bitir: () => string}}} o.stt
 * @param {(m: object) => void} o.post
 * @param {() => number} [o.simdi]
 * @param {number} [o.ttlMs]  son beslemeden bu kadar sonra akış atılır (varsayılan 2 dk)
 * @param {(m: string) => void} [o.uyar]
 */
export function isciIsleyici({ stt, post, simdi = () => Date.now(), ttlMs = 120_000, uyar = () => {} }) {
  const akislar = new Map(); // id -> { a, t }
  return {
    mesaj(m) {
      if (m?.t === 'besle') {
        let k = akislar.get(m.id);
        try {
          if (!k) { k = { a: stt.akis(), t: simdi() }; akislar.set(m.id, k); }
          k.t = simdi();
          k.a.besle(m.f);
        } catch (e) {
          akislar.delete(m.id);
          uyar(`STT besle hatası: ${e?.message ?? e}`);
        }
      } else if (m?.t === 'bitir') {
        const k = akislar.get(m.id);
        akislar.delete(m.id);
        const t = performance.now();
        let metin = '';
        try { metin = k ? String(k.a.bitir() ?? '') : ''; } catch (e) { uyar(`STT çözümleme hatası: ${e?.message ?? e}`); metin = ''; }
        post({ t: 'metin', id: m.id, metin, ms: Math.round(performance.now() - t) });
      } else if (m?.t === 'iptal') {
        akislar.delete(m.id);
      }
    },
    /** Süresi geçen akışları siler; silinen sayısını döner. */
    temizle() {
      const sinir = simdi() - ttlMs;
      let n = 0;
      for (const [id, k] of akislar) if (k.t < sinir) { akislar.delete(id); n++; }
      return n;
    },
    boyut: () => akislar.size,
  };
}
