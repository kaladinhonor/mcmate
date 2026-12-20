// Voice note → text for chat channels (Telegram sends OGG/Opus). Uses the bridge's existing prism-media
// OggDemuxer + the Opus decoder of prism-media (opusscript, or @discordjs/opus when a checkout still has it) and the shared STT engine.
// EXPERIMENTAL: not yet verified with real Telegram audio (no real Telegram in tests); failures are caught by the
// gateway and the message is dropped with a warning.
import { Readable } from 'node:stream';

/** s16le mono 48 kHz → Float32 mono 16 kHz (3:1 average). `state.rest` keeps leftover samples between chunks. */
export function mono48kTo16k(pcm, state = { rest: [] }) {
  const n = Math.floor(pcm.length / 2);
  const samples = [...state.rest];
  for (let i = 0; i < n; i++) samples.push(pcm.readInt16LE(i * 2) / 32768);
  const out = new Float32Array(Math.floor(samples.length / 3));
  for (let i = 0; i < out.length; i++) out[i] = (samples[i * 3] + samples[i * 3 + 1] + samples[i * 3 + 2]) / 3;
  state.rest = samples.slice(out.length * 3);
  return out;
}

/**
 * @param {{ogg: Uint8Array}} audio
 * @param {{stt: {akis: () => {besle: (f: Float32Array) => void, bitir: () => Promise<string>|string, iptal?: () => void}}, prism?: any, maxSec?: number}} o
 * @returns {Promise<string>}
 */
export async function transcribeOggOpus(audio, { stt, prism, maxSec = 60, zamanAsimiMs = 30_000 } = {}) {
  if (!audio?.ogg?.length) return '';
  const p = prism ?? (await import('prism-media')).default;
  const demux = new p.opus.OggDemuxer();
  const dec = new p.opus.Decoder({ rate: 48000, channels: 1, frameSize: 960 });
  const akis = stt.akis();
  const state = { rest: [] };
  let samples = 0;
  const limit = maxSec * 16000;
  // Görev 20 A31(2): sınır aşılınca (ya da toplam süre dolunca) çözme durdurulur; eskiden yalnız STT beslemesi
  // duruyor, demux/decoder dosyanın sonuna kadar ana iş parçacığında çözmeye devam ediyordu.
  await new Promise((resolve, reject) => {
    let bitti = false;
    const durdur = () => {
      try { src.unpipe(demux); } catch { /* */ }
      try { demux.unpipe(dec); } catch { /* */ }
      try { demux.destroy(); } catch { /* */ }
      try { dec.destroy(); } catch { /* */ }
    };
    const sonuc = (e) => {
      if (bitti) return;
      bitti = true;
      clearTimeout(zaman);
      if (e) { durdur(); akis.iptal?.(); reject(e); } else resolve();
    };
    const zaman = setTimeout(() => { durdur(); sonuc(); }, zamanAsimiMs);
    zaman.unref?.();
    demux.on('error', (e) => sonuc(e));
    dec.on('error', (e) => sonuc(e));
    dec.on('data', (pcm) => {
      if (bitti) return;
      const f = mono48kTo16k(pcm, state);
      const kalan = limit - samples;
      if (kalan <= 0) { durdur(); sonuc(); return; }
      const parca = f.length > kalan ? f.subarray(0, kalan) : f;
      samples += parca.length;
      akis.besle(parca);
      if (samples >= limit) { durdur(); sonuc(); }
    });
    dec.on('end', () => sonuc());
    const src = Readable.from([Buffer.from(audio.ogg)]);
    src.pipe(demux).pipe(dec);
  });
  return String((await akis.bitir()) ?? '').trim();
}
