// Görev 22 A: gerektiğinde yükle, boşta kapat.
//  - TembelKaynak: bir kaynağı (STT işçisi, KWS işçisi, TTS süreci) ilk ihtiyaçta yükler; `bosSureMs` boyunca kullanılmazsa
//    (ve meşgul değilse) boşaltır. bosSureMs = 0: hiç boşaltma (eski "hep açık" davranışı).
//  - TembelStt: SttIsci'yi sarar; akis() model yüklü değilken de hemen döner, yükleme bitene kadar beslenen parçalar
//    tamponlanır ve yükleme bitince sırayla aktarılır (kayıp yok). bitir() yüklemeyi bekler.
// Ölçüm (G22, notlar/g22/V-SES.md): worker_threads sonlanınca sherpa yerel belleği gerçekten bırakılıyor
// (köprü RSS 220 -> 57 MB), bu yüzden STT alt sürece alınmadı.

const sn = (ms) => Math.round(ms);

export class TembelKaynak {
  /**
   * @param {object} o
   * @param {string} o.ad                      log adı
   * @param {() => Promise<any>} o.yukle       kaynağı yükler (hazır olunca çözülür)
   * @param {(x: any) => Promise<void>|void} o.bosalt  kaynağı kapatır
   * @param {number} [o.bosSureMs]             0: hiç boşaltma
   * @param {() => number} [o.simdi]
   * @param {{setInterval: Function, clearInterval: Function}} [o.zamanlayici]
   * @param {number} [o.denetimMs]             boşta denetim aralığı (varsayılan: bosSureMs/4, en çok 30 sn)
   */
  constructor({ ad, yukle, bosalt, bosSureMs = 600_000, simdi = () => Date.now(), zamanlayici = { setInterval, clearInterval }, denetimMs, log = () => {}, uyar = () => {} }) {
    Object.assign(this, { ad, _yukle: yukle, _bosalt: bosalt, bosSureMs, simdi, zamanlayici, log, uyar });
    this.denetimMs = denetimMs ?? Math.max(250, Math.min(30_000, Math.floor(bosSureMs / 4) || 30_000));
    this.deger = null;
    this._soz = null;
    this._nesil = 0;
    this.mesgul = 0;
    this.sonKullanim = simdi();
    this._z = null;
    this.sayac = { yukleme: 0, bosaltma: 0, hata: 0, sonYuklemeMs: null };
  }

  /** 'uyku' | 'yukleniyor' | 'hazir' */
  get durum() { return this.deger ? 'hazir' : this._soz ? 'yukleniyor' : 'uyku'; }
  get hazirMi() { return !!this.deger; }

  /** Kullanım işareti (boşta süresi baştan sayılır). */
  dokun() { this.sonKullanim = this.simdi(); }

  /** Kaynağı al (gerekirse yükle). Yükleme hatasında reddeder; sonraki çağrı yeniden dener. */
  al() {
    this.dokun();
    if (this.deger) return Promise.resolve(this.deger);
    if (this._soz) return this._soz;
    const nesil = ++this._nesil;
    const p = performance.now();
    this._soz = Promise.resolve().then(() => this._yukle()).then((x) => {
      if (nesil !== this._nesil) { Promise.resolve(this._bosalt(x)).catch(() => {}); throw new Error(`${this.ad}: yükleme iptal edildi`); }
      this.deger = x;
      this._soz = null;
      this.sayac.yukleme++;
      this.sayac.sonYuklemeMs = sn(performance.now() - p);
      this.sonKullanim = this.simdi();
      this.log(`${this.ad}: yüklendi (${this.sayac.sonYuklemeMs} ms${this.bosSureMs ? `, ${Math.round(this.bosSureMs / 60000 * 10) / 10} dk boşta kalırsa kapanır` : ', boşta kapanmaz'})`);
      this._zamanlayiciKur();
      return x;
    }, (e) => {
      if (nesil === this._nesil) this._soz = null;
      this.sayac.hata++;
      throw e;
    });
    return this._soz;
  }

  /** Yükleme başlat, sonucu bekleme (ön ısıtma). */
  isit() { this.al().catch((e) => this.uyar(`${this.ad} ön ısıtma: ${e?.message ?? e}`)); }

  /** Meşgul işareti: dönen fonksiyon çağrılana kadar boşaltılmaz. */
  tut() {
    this.mesgul++;
    this.dokun();
    let birakildi = false;
    return () => { if (birakildi) return; birakildi = true; this.mesgul = Math.max(0, this.mesgul - 1); this.dokun(); };
  }

  _zamanlayiciKur() {
    if (!this.bosSureMs || this._z) return;
    this._z = this.zamanlayici.setInterval(() => this.denetle(), this.denetimMs);
    this._z?.unref?.();
  }

  _zamanlayiciKaldir() {
    if (this._z) this.zamanlayici.clearInterval(this._z);
    this._z = null;
  }

  /** Boşta süresi dolduysa boşaltır; boşalttıysa true. (Zamanlayıcı çağırır; testler doğrudan çağırabilir.) */
  async denetle() {
    if (!this.bosSureMs || !this.deger || this.mesgul > 0) return false;
    const bos = this.simdi() - this.sonKullanim;
    if (bos < this.bosSureMs) return false;
    this.log(`${this.ad}: ${Math.round(bos / 1000)} sn kullanılmadı, bellekten çıkarılıyor`);
    await this.bosalt();
    return true;
  }

  /** Hemen boşalt (kapanışta da kullanılır). Süren yükleme iptal edilir. */
  async bosalt() {
    this._nesil++;
    this._soz = null;
    this._zamanlayiciKaldir();
    const x = this.deger;
    this.deger = null;
    if (!x) return;
    this.sayac.bosaltma++;
    try { await this._bosalt(x); } catch (e) { this.uyar(`${this.ad} kapatılamadı: ${e?.message ?? e}`); }
  }

  /** Kaynak kendi kendine öldüyse (ör. süreç çıktı): durumu uykuya al, sonraki al() yeniden yükler. */
  dustu(x) {
    if (x !== undefined && x !== this.deger) return;
    this.deger = null;
    this._zamanlayiciKaldir();
  }

  ozet() {
    return { durum: this.durum, yukleme: this.sayac.yukleme, bosaltma: this.sayac.bosaltma, hata: this.sayac.hata, sonYuklemeMs: this.sayac.sonYuklemeMs, bosSureDk: this.bosSureMs ? Math.round(this.bosSureMs / 6000) / 10 : 0, mesgul: this.mesgul };
  }
}

/**
 * STT'nin tembel sarmalayıcısı. `olustur()` SttIsci (ya da {akis, kapat, ad, ipucu, tanim, durum}) döndürür ve hazır
 * olunca çözülür. Arayüz SttIsci ile aynı: akis() -> {besle, bitir(): Promise<string>, iptal}, ad, durum(), kapat().
 */
export class TembelStt {
  constructor({ olustur, bosSureMs = 600_000, simdi, zamanlayici, denetimMs, log = () => {}, uyar = () => {} }) {
    this.kaynak = new TembelKaynak({
      ad: 'STT', bosSureMs, simdi, zamanlayici, denetimMs, log, uyar,
      yukle: async () => { const m = await olustur(); return m; },
      bosalt: (m) => m?.kapat?.(),
    });
    this.uyar = uyar;
    this._sonAd = null;
  }

  get ad() { return this.kaynak.deger?.ad ?? this._sonAd; }
  get ipucu() { return this.kaynak.deger?.ipucu ?? null; }
  get tanim() { return this.kaynak.deger?.tanim ?? { lisans: '?' }; }
  get hazirMi() { return this.kaynak.hazirMi; }

  /** Yüklenmesini bekle (Telegram sesli notu, eski "hemen yükle" yolu). */
  async hazir() { const m = await this.kaynak.al(); this._sonAd = m.ad; return m; }

  /** Ön ısıtma (uyandırmada). */
  isit() { this.kaynak.isit(); }

  /**
   * Yeni cümle akışı. Model yoksa yükleme başlar; o sırada beslenen parçalar tamponlanır ve model hazır olunca
   * aynı sırayla aktarılır. Yükleme başarısızsa bitir() '' döner.
   */
  akis() {
    const k = this.kaynak;
    const birak = k.tut();
    let ic = null;        // gerçek akış
    let tampon = [];      // yükleme sürerken gelen parçalar
    let bitti = false;
    let iptal = false;
    const hazirAkis = () => {
      if (ic || iptal) return ic;
      if (!k.deger) return null;
      ic = k.deger.akis();
      for (const f of tampon) ic.besle(f);
      tampon = [];
      return ic;
    };
    // Yükleme sürüyorsa bitince tamponu aktar (bitir beklenmeden: akışlı çözümleme erken başlasın).
    const yukleme = k.hazirMi ? Promise.resolve(k.deger) : k.al();
    yukleme.then((m) => { this._sonAd = m?.ad ?? this._sonAd; if (!bitti) hazirAkis(); }, () => {});
    return {
      besle(f32) {
        if (bitti) return;
        k.dokun();
        const a = hazirAkis();
        if (a) a.besle(f32); else tampon.push(Float32Array.from(f32));
      },
      async bitir() {
        if (bitti) return '';
        bitti = true;
        try {
          await yukleme;
        } catch (e) {
          birak();
          return '';
        }
        try {
          const a = hazirAkis();
          return a ? String((await a.bitir()) ?? '') : '';
        } finally { birak(); }
      },
      iptal() {
        if (bitti) return;
        bitti = true; iptal = true; tampon = [];
        try { ic?.iptal?.(); } catch { /* */ }
        birak();
      },
      /** Test/ölçüm: tamponda bekleyen parça sayısı. */
      get tamponda() { return tampon.length; },
    };
  }

  durum() {
    const ic = this.kaynak.deger?.durum?.() ?? { isci: true, calisiyor: false };
    return { ...ic, tembel: this.kaynak.ozet() };
  }

  async kapat() { await this.kaynak.bosalt(); }
}
