// Görev 22 A: köprünün yönettiği tembel TTS süreci (ses/tts/sunucu.py, 127.0.0.1:47813).
//  - İlk ihtiyaçta (uyandırma ön ısıtması ya da /say) açılır, /health hazır olunca kullanılır; `bosSureMs` boyunca
//    kullanılmazsa süreç kapatılır (EMA + torch ~300-380 MB RAM geri gelir).
//  - Adreste zaten çalışan bir TTS varsa (dış: başlatıcının eski davranışı, elle açılmış) ona DOKUNULMAZ: yalnız kullanılır.
//  - Köprü çökerse TTS yetim kalmasın: süreç köprünün alt sürecidir (taskkill /T ağacı) ve `--ebeveyn-pid <köprü>` ile
//    köprü kapanınca kendini kapatır (stdin borusu değil: Windows'ta bloklu stdin okuması EMA yüklemesini kilitledi).
//  - yonet=false: süreç açılmaz/kapanmaz, yalnız adresteki TTS kullanılır (eski davranış).
import { spawn as spawnVarsayilan, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { TembelKaynak } from './lazy.js';
import { ttsIste } from './speak.js';
import { childEnv } from './child-env.js';

/**
 * Task 26 (B2): the managed TTS script. The private tree ships `tts/sunucu.py`, the open-source export renames it to
 * `tts/server.py` (oss/manifest.json). Whichever exists is used; with neither on disk the open-source name is returned
 * so the error message points at the name a fresh clone should have.
 */
export function ttsBetigi(sesKok, exists = existsSync) {
  const adaylar = [path.join(sesKok, 'tts', 'server.py'), path.join(sesKok, 'tts', 'sunucu.py')];
  return adaylar.find((f) => exists(f)) ?? adaylar[0];
}

/**
 * Task 26 (B4c): environment of the TTS Python process. The bridge legitimately holds the Discord token, chat tokens,
 * cloud voice keys and the event key; none of them is passed on to Python (torch, edge-tts, huggingface_hub are
 * third-party code). Allow list: child-env.js role `tts-python` (system, PYTHON*, HF_*, TORCH_*, OMP_*, MCMATE_TTS_*).
 * Old behaviour (whole bridge environment): MCMATE_TTS_FULL_ENV=1.
 */
export function ttsOrtami(base = process.env, ek = {}) {
  if (base?.MCMATE_TTS_FULL_ENV === '1') return { ...base, ...ek };
  return childEnv('tts-python', base, { extra: ek });
}

/** Service name the bundled TTS server reports in /health (tts/server.py | tts/sunucu.py). */
export const TTS_SERVIS_ADI = 'mcmate-tts';

/**
 * Task 26 (class 9): is the process answering /health on the TTS address really our TTS server? Before, any process
 * that answered `{ok: true}` on the loopback port received every reply text. Accepted: the service name, or the
 * engine field of the bundled server from before the name existed (`ema` | `edge`).
 * Old behaviour (accept anything that answers): MCMATE_TTS_ACCEPT_ANY=1.
 */
export function ttsKimligiGecerli(j, env = process.env) {
  if (!j || typeof j !== 'object' || j.ok !== true) return false;
  if (env?.MCMATE_TTS_ACCEPT_ANY === '1') return true;
  return j.service === TTS_SERVIS_ADI || j.engine === 'ema' || j.engine === 'edge';
}

/** venv içindeki python yolu (Windows: Scripts/python.exe, diğerleri: bin/python). */
export function venvPython(venv, platform = process.platform) {
  return platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
}

/**
 * Süreci alt süreçleriyle öldürür. Windows'ta venv `python.exe` asıl yorumlayıcıyı alt süreç olarak açan bir
 * başlatıcıdır; yalnız başlatıcıyı öldürmek asıl TTS'i (port + RAM) bırakmayabilir -> taskkill /T. Senkron (exit kancası).
 */
export function agacOldur(c, platform = process.platform) {
  if (!c?.pid) return;
  if (platform === 'win32') {
    const r = spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    if (r.status === 0) return;
  }
  c.kill?.();
}

/** /health of the TTS address. Returns the body, `{ yabanci: true }` when something else answers there, or null. */
async function saglikAl(url, fetchFn, ms = 1500) {
  try {
    const r = await fetchFn(url.replace(/\/$/, '') + '/health', { signal: AbortSignal.timeout(ms) });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.ok === false) return null;
    return ttsKimligiGecerli(j) ? j : { yabanci: true };
  } catch { return null; }
}

export class TtsYonetici {
  /**
   * @param {object} o
   * @param {string} o.url                 TTS adresi (http://127.0.0.1:47813)
   * @param {boolean} [o.yonet]            false: süreç açma/kapatma yok (eski davranış)
   * @param {number} [o.bosSureMs]         0: açılınca hiç kapanma
   * @param {string} [o.python]            python yolu
   * @param {string[]} [o.argumanlar]      python argümanları (ör. ['-I', 'sunucu.py', '--threads', '2', '--ebeveyn-pid', String(process.pid)])
   * @param {string} [o.cwd]
   * @param {object} [o.env]               eklenecek ortam değişkenleri
   * @param {string} [o.logYolu]           TTS stdout/stderr (metin içermez)
   * @param {number} [o.hazirZamanAsimiMs]
   */
  constructor({ url, yonet = true, bosSureMs = 600_000, python, argumanlar = [], cwd, env = {}, logYolu = null, hazirZamanAsimiMs = 180_000, yoklamaMs = 250,
    spawnFn = spawnVarsayilan, fetchFn = fetch, ttsFn = ttsIste, agacOldurFn = agacOldur, simdi, zamanlayici, denetimMs, hazirOlunca = () => {}, log = () => {}, uyar = () => {} }) {
    Object.assign(this, { url, yonet, python, argumanlar, cwd, env, logYolu, hazirZamanAsimiMs, yoklamaMs, spawnFn, fetchFn, ttsFn, agacOldurFn, hazirOlunca, log, uyar });
    this.motor = null;      // son bilinen motor (ema | edge)
    this.surec = null;
    this.kaynak = new TembelKaynak({
      ad: 'TTS', bosSureMs: yonet ? bosSureMs : 0, simdi, zamanlayici, denetimMs, log, uyar,
      yukle: async () => { const x = await this._yukle(); queueMicrotask(() => { try { this.hazirOlunca(); } catch { /* */ } }); return x; },
      bosalt: (x) => this._kapat(x),
    });
  }

  get hazirMi() { return this.kaynak.hazirMi; }

  /** Ön ısıtma: yüklemeyi başlat, bekleme. */
  hazirla() { this.kaynak.isit(); }

  /** Hazır olana kadar bekle (yükleme hatasında reddeder). */
  bekle() { return this.kaynak.al(); }

  /** Metni WAV'a çevir (gerekirse TTS'i açar). */
  async iste(text, { voice, zamanAsimiMs } = {}) {
    const birak = this.kaynak.tut();
    try {
      const x = await this.kaynak.al();
      try {
        return await this.ttsFn(this.url, text, { voice, ...(zamanAsimiMs ? { zamanAsimiMs } : {}), fetchFn: this.fetchFn });
      } catch (e) {
        // Dış TTS kapandıysa (ya da yeniden başlatıldıysa) bir sonraki istek adresi yeniden yoklasın / kendi sürecini açsın.
        if (x?.dis && !(await this._saglik())) this.kaynak.dustu(x);
        throw e;
      }
    } finally { birak(); }
  }

  /** Health of our TTS only: a foreign service on the address counts as "no TTS here". */
  async _saglik(ms) {
    const h = await saglikAl(this.url, this.fetchFn, ms);
    return h && !h.yabanci ? h : null;
  }

  async _yukle() {
    const ilk = await saglikAl(this.url, this.fetchFn);
    if (ilk?.yabanci) {
      // The port is taken by something that is not our TTS: never send reply text to it, and our own process could
      // not bind the port either.
      throw new Error(`TTS adresinde tanınmayan bir servis yanıt veriyor (${this.url}); metin gönderilmedi. Portu boşaltın ya da voice TTS adresini değiştirin.`);
    }
    const dis = ilk;
    if (dis) {
      this.motor = dis.engine ?? 'bilinmiyor';
      this.log(`TTS: adreste çalışan TTS kullanılıyor (${this.motor}; köprü kapatmaz)`);
      return { dis: true };
    }
    if (!this.yonet) throw new Error('TTS kapalı (köprü TTS yönetmiyor)');
    if (!this.python || !existsSync(this.python)) throw new Error(`TTS python yok: ${this.python}`);
    let fd = null;
    if (this.logYolu) {
      try { mkdirSync(path.dirname(this.logYolu), { recursive: true }); fd = openSync(this.logYolu, 'a'); } catch { fd = null; }
    }
    const t0 = performance.now();
    const c = this.spawnFn(this.python, this.argumanlar, {
      cwd: this.cwd, windowsHide: true,
      stdio: ['ignore', fd ?? 'ignore', fd ?? 'ignore'],
      env: ttsOrtami(process.env, this.env),
    });
    if (fd !== null) { try { closeSync(fd); } catch { /* */ } }
    const x = { dis: false, surec: c, pid: c.pid, cikti: false };
    this.surec = x;
    c.on?.('exit', (kod) => {
      x.cikti = true;
      if (this.surec === x) this.surec = null;
      if (this.kaynak.deger === x) {
        this.uyar(`TTS süreci beklenmedik biçimde kapandı (kod ${kod}); sonraki istekte yeniden açılacak`);
        this.kaynak.dustu(x);
      }
    });
    c.on?.('error', (e) => { x.cikti = true; this.uyar(`TTS süreci başlatılamadı: ${e?.message ?? e}`); });
    const son = Date.now() + this.hazirZamanAsimiMs;
    while (Date.now() < son) {
      if (x.cikti) throw new Error(`TTS süreci açılırken kapandı (log: ${this.logYolu ?? 'yok'})`);
      const h = await this._saglik(1000);
      if (h) {
        this.motor = h.engine ?? 'bilinmiyor';
        this.log(`TTS süreci hazır (${this.motor}, pid ${c.pid}, ${Math.round(performance.now() - t0)} ms)`);
        return x;
      }
      await new Promise((r) => setTimeout(r, this.yoklamaMs));
    }
    this._oldur(x);
    throw new Error(`TTS ${Math.round(this.hazirZamanAsimiMs / 1000)} sn içinde hazır olmadı`);
  }

  _oldur(x) {
    try { this.agacOldurFn(x.surec); } catch { /* */ }
  }

  async _kapat(x) {
    if (!x || x.dis) return; // dış TTS'e dokunulmaz
    if (this.surec === x) this.surec = null;
    if (x.cikti) return;
    const bitti = new Promise((r) => { x.surec?.once?.('exit', r); setTimeout(r, 5000).unref?.(); });
    this._oldur(x);
    await bitti;
    this.log(`TTS süreci kapatıldı (pid ${x.pid})`);
  }

  /** Dış TTS hâlâ ayakta mı (30 sn'de bir; kapandıysa sonraki istek yeniden yoklar ya da kendi sürecini açar). */
  async yokla() {
    const x = this.kaynak.deger;
    if (x?.dis && !(await this._saglik())) { this.log('TTS: dış TTS yanıt vermiyor'); this.kaynak.dustu(x); }
  }

  /** Köprü kapanırken (senkron): sahip olunan süreci öldür. */
  kapatSenkron() {
    const x = this.surec;
    if (x && !x.cikti) this._oldur(x);
  }

  async kapat() { await this.kaynak.bosalt(); }

  /** /health için kısa metin: hazırsa motor, değilse durum (uyku | yukleniyor). */
  get motorMetni() { return this.kaynak.hazirMi ? (this.motor ?? 'bilinmiyor') : this.kaynak.durum; }

  durum() {
    const d = this.kaynak.deger;
    return { ...this.kaynak.ozet(), motor: this.motor, sahip: d ? (d.dis ? 'dis' : 'kopru') : null, pid: d && !d.dis ? d.pid : null, yonet: this.yonet };
  }
}
