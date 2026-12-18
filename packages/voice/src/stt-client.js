// Ana iş parçacığı tarafı: STT'yi worker_threads içinde çalıştırır (A07-3).
// Arayüz SttMotoru.akis() ile aynı, yalnız bitir() Promise döndürür. Worker çökerse bekleyen cümleler '' ile
// çözülür (o cümle kaybolur), worker geri çekilmeli olarak yeniden başlatılır.
import { Worker } from 'node:worker_threads';
import { childEnv } from './child-env.js';

const VARSAYILAN_ISCI = new URL('./stt-worker.js', import.meta.url);
/** Environment handed to the worker thread (exported for the regression test). */
export const isciOrtami = (base = process.env) => childEnv('worker', base);

export class SttIsci {
  /**
   * @param {object} o
   * @param {object} o.motor  SttMotoru seçenekleri {model, threads, hotwordsFile, hotwordsScore} (worker'a gider)
   * @param {(workerData: object) => Worker} [o.isciOlustur]  testler için (varsayılan: src/stt-worker.js)
   * @param {number[]} [o.yenidenBaslatMs]  ardışık çökmelerde bekleme merdiveni
   * @param {number} [o.toplaOrnek]  bu kadar örnek birikince worker'a gönder (16k: 1600 = 100 ms)
   */
  constructor({ motor = {}, isciOlustur, yenidenBaslatMs = [1000, 5000, 30000], toplaOrnek = 1600, log = () => {}, uyar = () => {}, zamanlayici = { setTimeout, clearTimeout } } = {}) {
    this.motor = motor;
    // Task 26 (B4): the worker gets its own filtered environment copy (child-env.js role `worker`: system + MCMATE_*/MCAI_*
    // settings, no tokens or API keys); the native recogniser never needs them. Old behaviour: MCMATE_CHILD_ENV_LEGACY=1.
    this.isciOlustur = isciOlustur ?? ((wd) => new Worker(VARSAYILAN_ISCI, { workerData: wd, env: isciOrtami() }));
    Object.assign(this, { yenidenBaslatMs, toplaOrnek, log, uyar, zamanlayici });
    this.ad = motor.model ?? 'seda-v0.2';
    this.tanim = { lisans: '?' };
    this.ipucu = null;
    this.w = null;
    this.nesil = 0;
    this.siradakiId = 1;
    this.bekleyen = new Map(); // id -> {coz, nesil}
    this.cokme = 0;            // ardışık çökme (hazır olunca sıfırlanır)
    this.yenidenBaslama = 0;   // toplam
    this.kapandi = false;
    this._hazirSoz = null;
    this._baslat();
  }

  /** İlk yükleme bitince çözülür; yükleme hatasında reddeder. */
  hazir() { return this._hazirSoz; }

  get calisiyor() { return !!this.w && this._hazirMi === true; }

  _baslat() {
    const nesil = ++this.nesil;
    this._hazirMi = false;
    let w;
    try {
      w = this.isciOlustur({ ...this.motor });
    } catch (e) {
      this.uyar(`STT worker oluşturulamadı: ${e.message}`);
      this._planla();
      return;
    }
    this.w = w;
    let ilkCoz, ilkRed;
    const soz = new Promise((c, r) => { ilkCoz = c; ilkRed = r; });
    soz.catch(() => {});
    if (!this._hazirSoz) this._hazirSoz = soz;
    w.on('message', (m) => {
      if (nesil !== this.nesil) return;
      if (m?.t === 'hazir') {
        this._hazirMi = true;
        this.cokme = 0;
        this.ad = m.ad ?? this.ad;
        this.ipucu = m.ipucu ?? null;
        this.tanim = { lisans: m.lisans ?? '?' };
        ilkCoz(m);
      } else if (m?.t === 'metin') {
        const b = this.bekleyen.get(m.id);
        if (b) { this.bekleyen.delete(m.id); b.coz(String(m.metin ?? '')); }
      } else if (m?.t === 'hata') {
        this.uyar(`STT worker yüklenemedi: ${m.mesaj}`);
        ilkRed(new Error(m.mesaj));
      }
    });
    w.on('error', (e) => { if (nesil === this.nesil) this.uyar(`STT worker hatası: ${e?.message ?? e}`); });
    w.on('exit', (kod) => {
      if (nesil !== this.nesil) return;
      this.w = null;
      this._hazirMi = false;
      ilkRed(new Error(`STT worker çıktı (kod ${kod})`));
      // Bu nesildeki bekleyen cümleler kaybolur
      for (const [id, b] of this.bekleyen) if (b.nesil === nesil) { this.bekleyen.delete(id); b.coz(''); }
      if (this.kapandi) return;
      this.uyar(`STT worker beklenmedik biçimde kapandı (kod ${kod}); yeniden başlatılacak`);
      this._planla();
    });
  }

  _planla() {
    if (this.kapandi) return;
    const ms = this.yenidenBaslatMs[Math.min(this.cokme, this.yenidenBaslatMs.length - 1)];
    this.cokme++;
    this.yenidenBaslama++;
    this.log(`STT worker ${ms} ms sonra yeniden başlatılıyor (deneme ${this.yenidenBaslama})`);
    const z = this.zamanlayici.setTimeout(() => { if (!this.kapandi) this._baslat(); }, ms);
    z?.unref?.();
  }

  /** Yeni cümle akışı: besle(f32) senkron ve hafif (mesaj), bitir(): Promise<string>. */
  akis() {
    const id = this.siradakiId++;
    const nesil = this.nesil;
    const ben = this;
    let tampon = [];
    let n = 0;
    let bitti = false;
    const canli = () => ben.w && ben.nesil === nesil;
    const gonder = () => {
      if (!n) return;
      const f = new Float32Array(n);
      let p = 0;
      for (const c of tampon) { f.set(c, p); p += c.length; }
      tampon = []; n = 0;
      if (canli()) ben.w.postMessage({ t: 'besle', id, f }, [f.buffer]);
    };
    return {
      besle(f32) {
        if (bitti || !canli()) return;
        tampon.push(Float32Array.from(f32));
        n += f32.length;
        if (n >= ben.toplaOrnek) gonder();
      },
      bitir() {
        if (bitti) return Promise.resolve('');
        bitti = true;
        if (!canli()) return Promise.resolve('');
        gonder();
        return new Promise((coz) => {
          ben.bekleyen.set(id, { coz, nesil });
          ben.w.postMessage({ t: 'bitir', id });
        });
      },
      iptal() {
        bitti = true;
        if (canli()) ben.w.postMessage({ t: 'iptal', id });
      },
    };
  }

  async kapat() {
    this.kapandi = true;
    for (const [id, b] of this.bekleyen) { this.bekleyen.delete(id); b.coz(''); }
    const w = this.w;
    this.w = null;
    if (w) await w.terminate();
  }

  durum() {
    return { isci: true, calisiyor: this.calisiyor, yenidenBaslama: this.yenidenBaslama, bekleyen: this.bekleyen.size };
  }
}
