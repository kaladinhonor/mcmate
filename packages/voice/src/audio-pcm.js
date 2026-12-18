// PCM yardımcıları: 48k stereo s16le <-> 16k mono float32, WAV okuma/yazma, enerji (RMS) ve cümle bölme.

/** 48 kHz stereo s16le Buffer -> 16 kHz mono Float32Array (kanal ortalaması + 3'lü kutu filtre ile seyreltme). */
export function stereo48kTo16kMono(buf, durum = { artik: [] }) {
  const ornekSayisi = Math.floor(buf.length / 4);
  const mono = durum.artik.slice();
  for (let i = 0; i < ornekSayisi; i++) {
    const l = buf.readInt16LE(i * 4);
    const r = buf.readInt16LE(i * 4 + 2);
    mono.push((l + r) / 65536); // /2 ve /32768
  }
  const n = Math.floor(mono.length / 3);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (mono[3 * i] + mono[3 * i + 1] + mono[3 * i + 2]) / 3;
  durum.artik = mono.slice(n * 3);
  return out;
}

/** Float32Array (herhangi oran) -> hedef orana doğrusal aradeğerleme ile yeniden örnekleme. Aşağı örneklemede kutu filtre uygular. */
export function yenidenOrnekle(x, kaynak, hedef) {
  if (kaynak === hedef) return Float32Array.from(x);
  let girdi = x;
  if (hedef < kaynak) {
    const k = Math.max(1, Math.round(kaynak / hedef));
    if (k > 1) {
      const y = new Float32Array(x.length);
      let toplam = 0;
      for (let i = 0; i < x.length; i++) {
        toplam += x[i];
        if (i >= k) toplam -= x[i - k];
        y[i] = toplam / Math.min(i + 1, k);
      }
      girdi = y;
    }
  }
  const n = Math.floor(girdi.length * hedef / kaynak);
  const out = new Float32Array(n);
  const oran = kaynak / hedef;
  for (let i = 0; i < n; i++) {
    const p = i * oran;
    const a = Math.floor(p);
    const b = Math.min(a + 1, girdi.length - 1);
    const f = p - a;
    out[i] = girdi[a] * (1 - f) + girdi[b] * f;
  }
  return out;
}

/** 48 kHz mono s16le -> 48 kHz stereo s16le (Discord çalma için). */
export function monoToStereoS16(mono) {
  const n = Math.floor(mono.length / 2);
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = mono.readInt16LE(i * 2);
    out.writeInt16LE(v, i * 4);
    out.writeInt16LE(v, i * 4 + 2);
  }
  return out;
}

/** Basit WAV (RIFF PCM 16-bit) ayrıştırıcı. {sampleRate, channels, pcm: Buffer(s16le)} */
export function wavAyristir(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('WAV değil');
  }
  let p = 12, fmt = null, data = null;
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4);
    let boy = buf.readUInt32LE(p + 4);
    const bas = p + 8;
    if (bas + boy > buf.length) boy = buf.length - bas; // akışta uzunluk 0xFFFFFFFF olabilir
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(bas),
        channels: buf.readUInt16LE(bas + 2),
        sampleRate: buf.readUInt32LE(bas + 4),
        bits: buf.readUInt16LE(bas + 14),
      };
    } else if (id === 'data') {
      data = buf.subarray(bas, bas + boy);
    }
    p = bas + boy + (boy % 2);
  }
  if (!fmt || !data) throw new Error('WAV fmt/data eksik');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`desteklenmeyen WAV: format=${fmt.format} bit=${fmt.bits}`);
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, pcm: data };
}

/** s16le mono Buffer -> Float32Array [-1,1] (çok kanallıysa ilk kanal). */
export function s16ToFloat(pcm, kanal = 1) {
  const n = Math.floor(pcm.length / (2 * kanal));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = pcm.readInt16LE(i * 2 * kanal) / 32768;
  return out;
}

export function wavYaz(floatOrnekler, sampleRate) {
  const n = floatOrnekler.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(floatOrnekler[i] * 32767))), 44 + i * 2);
  return buf;
}

export function rms(f32) {
  if (!f32.length) return 0;
  let t = 0;
  for (let i = 0; i < f32.length; i++) t += f32[i] * f32[i];
  return Math.sqrt(t / f32.length);
}

/**
 * Enerji tabanlı basit cümle bölücü (kişi başı bir tane).
 * 16 kHz mono float32 parçaları alır, 20 ms çerçevelerle RMS hesaplar.
 * Olaylar: onBaslangic(), onParca(f32) (konuşma içindeki ses, ön tampon dahil), onBitis({sureMs, konusmaMs}).
 * Discord'un AfterSilence sonu da `bitir()` ile cümleyi kapatır.
 */
export class CumleBolucu {
  constructor({
    esik = 0.012,            // RMS eşiği (~-38 dBFS)
    sessizlikMs = 700,       // bu kadar sessizlik cümleyi bitirir
    enAzKonusmaMs = 300,     // daha kısa "konuşmalar" (tık, nefes) atılır
    enUzunMs = 15000,        // aşırı uzun cümle zorla kesilir
    onTamponMs = 200,        // konuşma başından önceki ses de eklenir
    oran = 16000,
    onBaslangic = () => {},
    onParca = () => {},
    onBitis = () => {},
  } = {}) {
    Object.assign(this, { esik, sessizlikMs, enAzKonusmaMs, enUzunMs, onTamponMs, oran, onBaslangic, onParca, onBitis });
    this.cerceve = Math.round(oran * 0.02);
    this.bekleyen = new Float32Array(0);
    this.onTampon = [];
    this.konusuyor = false;
    this.sessizMs = 0;
    this.konusmaMs = 0;
    this.toplamMs = 0;
  }

  besle(f32) {
    const birlesik = new Float32Array(this.bekleyen.length + f32.length);
    birlesik.set(this.bekleyen);
    birlesik.set(f32, this.bekleyen.length);
    let p = 0;
    while (p + this.cerceve <= birlesik.length) {
      this._cerceve(birlesik.subarray(p, p + this.cerceve));
      p += this.cerceve;
    }
    this.bekleyen = birlesik.slice(p);
  }

  _cerceve(c) {
    const kopya = Float32Array.from(c);
    const sesli = rms(c) >= this.esik;
    if (!this.konusuyor) {
      this.onTampon.push(kopya);
      const azami = Math.ceil(this.onTamponMs / 20);
      while (this.onTampon.length > azami) this.onTampon.shift();
      if (sesli) {
        this.konusuyor = true;
        this.sessizMs = 0;
        this.konusmaMs = 20;
        this.toplamMs = this.onTampon.length * 20;
        this.onBaslangic();
        for (const t of this.onTampon) this.onParca(t);
        this.onTampon = [];
      }
      return;
    }
    this.onParca(kopya);
    this.toplamMs += 20;
    if (sesli) { this.konusmaMs += 20; this.sessizMs = 0; } else { this.sessizMs += 20; }
    if (this.sessizMs >= this.sessizlikMs || this.toplamMs >= this.enUzunMs) this.bitir();
  }

  /** Cümleyi şimdi kapat (Discord akışı bittiğinde de çağrılır). */
  bitir() {
    if (!this.konusuyor) { this.onTampon = []; return; }
    const sonuc = { sureMs: this.toplamMs, konusmaMs: this.konusmaMs, gecerli: this.konusmaMs >= this.enAzKonusmaMs };
    this.konusuyor = false;
    this.sessizMs = 0;
    this.konusmaMs = 0;
    this.toplamMs = 0;
    this.onBitis(sonuc);
  }
}
