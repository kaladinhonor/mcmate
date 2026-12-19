// @ts-check
// Yerel Türkçe akışlı STT (sherpa-onnx-node, Zipformer2 transducer).
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { voiceDataDir } from './settings.js';

const require = createRequire(import.meta.url);
// Görev 30: models are user data (installed by the user; hotwords-mcai.txt is written beside them): the voice package
// folder in a checkout, <install root>/data/voice when packaged (settings.js voiceDataDir).
export const MODEL_KOK = path.join(voiceDataDir(), 'modeller');

/** Modelin tokens.txt yolu ve hotword dosyasının yazılacağı yer (modeller/ gitignore'da). */
export function modelYollari(model) {
  const m = MODELLER[model];
  if (!m) return null;
  const d = path.join(MODEL_KOK, m.klasor);
  return { tokens: path.join(d, m.tokens), hotwords: path.join(d, 'hotwords-mcai.txt') };
}

export const MODELLER = {
  // atasoglu/seda-v0.2 "balanced": kök klasördeki 1.28 sn parçalı model, beam 4.
  // Not: sherpa-onnx-node 2.0.4 akışlı tanıyıcıda LM (rnnlm + LODR) parametresi sunmuyor; LM'siz çalışır.
  'seda-v0.2': {
    klasor: 'seda-v0.2',
    encoder: 'encoder.int8.onnx',
    decoder: 'decoder.onnx',
    joiner: 'joiner.int8.onnx',
    tokens: 'tokens.txt',
    decodingMethod: 'modified_beam_search',
    maxActivePaths: 4,
    sonDolguSn: 1.6, // 1.28 sn parça; son kelime düşmesin
    lisans: 'CC BY-SA 4.0 - https://huggingface.co/atasoglu/seda-v0.2 (see THIRD_PARTY_NOTICES)',
  },
};

export class SttMotoru {
  /**
   * @param {{model?: string, threads?: number, hotwordsFile?: string|null, hotwordsScore?: number}} o
   * hotwordsFile: hints.js ile üretilen token satırları (A07-1). Yalnız modified_beam_search ile kullanılır.
   */
  constructor({ model = 'seda-v0.2', threads = 1, hotwordsFile = null, hotwordsScore = 1.5 } = {}) {
    const m = MODELLER[model];
    if (!m) throw new Error(`bilinmeyen STT modeli: ${model} (seçenekler: ${Object.keys(MODELLER).join(', ')})`);
    const d = path.join(MODEL_KOK, m.klasor);
    for (const f of [m.encoder, m.decoder, m.joiner, m.tokens]) {
      if (!existsSync(path.join(d, f))) throw new Error(`STT model dosyası yok: ${path.join(d, f)}`);
    }
    const sherpa = require('sherpa-onnx-node');
    this.ad = model;
    this.tanim = m;
    this.oran = 16000;
    const ipucu = hotwordsFile && m.decodingMethod === 'modified_beam_search' && existsSync(hotwordsFile);
    this.ipucu = ipucu ? { dosya: hotwordsFile, skor: hotwordsScore } : null;
    this.tanici = new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: path.join(d, m.encoder),
          decoder: path.join(d, m.decoder),
          joiner: path.join(d, m.joiner),
        },
        tokens: path.join(d, m.tokens),
        numThreads: Math.max(1, Math.min(2, threads)),
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: m.decodingMethod,
      maxActivePaths: m.maxActivePaths,
      enableEndpoint: 0, // cümle sonunu biz belirliyoruz (enerji + Discord sessizliği)
      ...(ipucu ? { hotwordsFile, hotwordsScore } : {}),
    });
  }

  /** Yeni cümle akışı. */
  akis() {
    const tanici = this.tanici;
    const stream = tanici.createStream();
    const oran = this.oran;
    const dolgu = this.tanim.sonDolguSn;
    return {
      /** 16 kHz mono Float32Array parçası ekle ve hazır olan kısmı çöz. */
      besle(f32) {
        stream.acceptWaveform({ samples: f32, sampleRate: oran });
        while (tanici.isReady(stream)) tanici.decode(stream);
      },
      /** Ara sonuç (cümle sürerken). */
      ara() {
        return tanici.getResult(stream).text.trim();
      },
      /** Cümleyi kapat, son metni döndür. */
      bitir() {
        stream.acceptWaveform({ samples: new Float32Array(Math.round(oran * dolgu)), sampleRate: oran });
        stream.inputFinished();
        while (tanici.isReady(stream)) tanici.decode(stream);
        return tanici.getResult(stream).text.trim();
      },
    };
  }

  /** Tüm ses tek seferde (testler için): 100 ms parçalarla akışlı besler. */
  yaziyaCevir(f32, parcaMs = 100) {
    const a = this.akis();
    const adim = Math.round(this.oran * parcaMs / 1000);
    for (let i = 0; i < f32.length; i += adim) a.besle(f32.subarray(i, Math.min(f32.length, i + adim)));
    return a.bitir();
  }
}
