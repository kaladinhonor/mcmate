// Ana iş parçacığı tarafı: KWS işçisi (Görev 22 B). Akış = bir cümle: besle(f) hafif (mesaj), tetik geri çağrısı
// cümle sürerken gelir; son() cümle sonunda tüm tetikleri döndürür (sona yakın söylenen ad da yakalanır).
// İşçi çökerse bekleyen son() çağrıları [] ile çözülür ve `onCikis` çağrılır (tembel sarmalayıcı yeniden yükler).
import { Worker } from 'node:worker_threads';
import { childEnv } from './child-env.js';
import { TembelKaynak } from './lazy.js';

const VARSAYILAN_ISCI = new URL('./kws-worker.js', import.meta.url);
/** Environment handed to the worker thread (exported for the regression test). */
export const isciOrtami = (base = process.env) => childEnv('worker', base);

export class KwsIsci {
  /**
   * @param {object} o
   * @param {object} o.motor  KwsMotoru seçenekleri {model, anahtarDosyasi, skor, esik, threads, ...}
   * @param {(workerData: object) => Worker} [o.isciOlustur]
   * @param {number} [o.toplaOrnek]  bu kadar örnek birikince işçiye gönder (16k: 1600 = 100 ms)
   */
  constructor({ motor = {}, isciOlustur, toplaOrnek = 1600, log = () => {}, uyar = () => {}, onCikis = () => {} } = {}) {
    Object.assign(this, { motor, toplaOrnek, log, uyar, onCikis });
    // Task 26 (B4): the worker gets its own filtered environment copy (child-env.js role `worker`: system + MCMATE_*/MCAI_*
    // settings, no tokens or API keys); the native recogniser never needs them. Old behaviour: MCMATE_CHILD_ENV_LEGACY=1.
    this.isciOlustur = isciOlustur ?? ((wd) => new Worker(VARSAYILAN_ISCI, { workerData: wd, env: isciOrtami() }));
    this.ad = motor.model ?? '?';
    this.lisans = '?';
    this.siradakiId = 1;
    this.bekleyen = new Map();   // id -> coz (son)
    this.dinleyen = new Map();   // id -> onTetik
    this.canli = true;
    this.kapandi = false;
    this.sayac = { cumle: 0, tetikli: 0 };
    let hc, hr;
    this._hazirSoz = new Promise((c, r) => { hc = c; hr = r; });
    this._hazirSoz.catch(() => {});
    const w = this.isciOlustur({ ...motor });
    this.w = w;
    w.on('message', (m) => {
      if (m?.t === 'hazir') { this.ad = m.ad ?? this.ad; this.lisans = m.lisans ?? '?'; hc(m); }
      else if (m?.t === 'hata') { this.uyar(`KWS yüklenemedi: ${m.mesaj}`); hr(new Error(m.mesaj)); }
      else if (m?.t === 'tetik') { const f = this.dinleyen.get(m.id); if (f) { try { f(m.etiket, m.sn); } catch (e) { this.uyar(`KWS tetik işleme: ${e?.message ?? e}`); } } }
      else if (m?.t === 'son') {
        const c = this.bekleyen.get(m.id);
        this.bekleyen.delete(m.id); this.dinleyen.delete(m.id);
        if (m.tetik?.length) this.sayac.tetikli++;
        c?.(Array.isArray(m.tetik) ? m.tetik : []);
      } else if (m?.t === 'sayac') { const c = this.bekleyen.get('sayac'); this.bekleyen.delete('sayac'); c?.(m); }
    });
    w.on('error', (e) => this.uyar(`KWS işçi hatası: ${e?.message ?? e}`));
    w.on('exit', (kod) => {
      this.canli = false;
      hr(new Error(`KWS işçisi çıktı (kod ${kod})`));
      for (const [id, c] of this.bekleyen) { this.bekleyen.delete(id); c(id === 'sayac' ? null : []); }
      this.dinleyen.clear();
      if (!this.kapandi) { this.uyar(`KWS işçisi beklenmedik biçimde kapandı (kod ${kod})`); this.onCikis(this); }
    });
  }

  hazir() { return this._hazirSoz; }

  /** Bir cümle akışı. onTetik(etiket, sn) cümle sürerken algılanınca çağrılır. */
  akis(onTetik = () => {}) {
    const id = this.siradakiId++;
    const ben = this;
    let tampon = [], n = 0, bitti = false;
    this.sayac.cumle++;
    this.dinleyen.set(id, onTetik);
    const gonder = () => {
      if (!n) return;
      const f = new Float32Array(n);
      let p = 0;
      for (const c of tampon) { f.set(c, p); p += c.length; }
      tampon = []; n = 0;
      if (ben.canli) ben.w.postMessage({ t: 'besle', id, f }, [f.buffer]);
    };
    return {
      besle(f32) {
        if (bitti || !ben.canli) return;
        tampon.push(Float32Array.from(f32));
        n += f32.length;
        if (n >= ben.toplaOrnek) gonder();
      },
      son() {
        if (bitti) return Promise.resolve([]);
        bitti = true;
        if (!ben.canli) { ben.dinleyen.delete(id); return Promise.resolve([]); }
        gonder();
        return new Promise((coz) => { ben.bekleyen.set(id, coz); ben.w.postMessage({ t: 'son', id }); });
      },
      iptal() {
        if (bitti) return;
        bitti = true;
        ben.dinleyen.delete(id);
        if (ben.canli) ben.w.postMessage({ t: 'iptal', id });
      },
    };
  }

  /** İşçideki çözümleme sayaçları (ölçüm). */
  sayaclar() {
    if (!this.canli) return Promise.resolve(null);
    return new Promise((c) => { this.bekleyen.set('sayac', c); this.w.postMessage({ t: 'sayac' }); });
  }

  async kapat() {
    this.kapandi = true;
    for (const [id, c] of this.bekleyen) { this.bekleyen.delete(id); c(id === 'sayac' ? null : []); }
    this.dinleyen.clear();
    const w = this.w;
    this.canli = false;
    if (w) await w.terminate();
  }

  durum() { return { model: this.ad, canli: this.canli, cumle: this.sayac.cumle, tetikli: this.sayac.tetikli }; }
}

/**
 * Tembel KWS: ilk cümlede işçiyi açar, boşta kapatır. akis() hemen döner; işçi yüklenene kadar parçalar tamponlanır.
 * `olustur(onCikis)` KwsIsci döndürür (hazır olunca çözülen Promise).
 */
export class TembelKws {
  constructor({ olustur, bosSureMs = 600_000, simdi, zamanlayici, denetimMs, log = () => {}, uyar = () => {} }) {
    this.kaynak = new TembelKaynak({
      ad: 'KWS', bosSureMs, simdi, zamanlayici, denetimMs, log, uyar,
      yukle: async () => {
        const k = await olustur((x) => this.kaynak.dustu(x));
        await k.hazir?.();
        return k;
      },
      bosalt: (k) => k?.kapat?.(),
    });
  }

  get hazirMi() { return this.kaynak.hazirMi; }
  isit() { this.kaynak.isit(); }

  akis(onTetik = () => {}) {
    const k = this.kaynak;
    const birak = k.tut();
    let ic = null, tampon = [], bitti = false;
    const hazirAkis = () => {
      if (ic || bitti) return ic;
      if (!k.deger) return null;
      ic = k.deger.akis(onTetik);
      for (const f of tampon) ic.besle(f);
      tampon = [];
      return ic;
    };
    const yukleme = k.hazirMi ? Promise.resolve(k.deger) : k.al();
    yukleme.then(() => hazirAkis(), () => {});
    return {
      besle(f32) {
        if (bitti) return;
        const a = hazirAkis();
        if (a) a.besle(f32); else tampon.push(Float32Array.from(f32));
      },
      async son() {
        if (bitti) return [];
        try { await yukleme; } catch { bitti = true; birak(); return []; }
        const a = hazirAkis();
        bitti = true;
        try { return a ? await a.son() : []; } finally { birak(); }
      },
      iptal() {
        if (bitti) return;
        bitti = true; tampon = [];
        try { ic?.iptal(); } catch { /* */ }
        birak();
      },
    };
  }

  durum() { return { ...(this.kaynak.deger?.durum?.() ?? {}), tembel: this.kaynak.ozet() }; }
  async kapat() { await this.kaynak.bosalt(); }
}
