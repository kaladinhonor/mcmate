// Görev 22 C: ElevenLabs. STT: POST /v1/speech-to-text (multipart: model_id=scribe_v2, language_code=tr, file); TTS:
// POST /v1/text-to-speech/{voice_id}?output_format=pcm_48000 (JSON: text, model_id=eleven_flash_v2_5, language_code=tr).
// Kimlik başlığı `xi-api-key`. https://elevenlabs.io/docs/api-reference
// DOĞRULANMADI (gerçek anahtar yok): pcm_48000'in hangi abonelik katmanında açık olduğu; yanıt gövdesi alanları (`text`).
// Çıktı biçimi `voice.cloud.elevenlabsOutputFormat` ile (vars. pcm_48000) değiştirilebilir; pcm_<oran> ham s16le mono beklenir.
import { istek, pcmWav, wav48kMono, sesWav16k, BulutHatasi, kimlikBasligi } from './http.js';

export const ELEVENLABS_TABAN = 'https://api.elevenlabs.io';
export const ELEVENLABS_SES_VARSAYILAN = '21m00Tcm4TlvDq8ikWAM'; // premade "Rachel" (belge örneği); Türkçe için ayardan seçin
export const ELEVENLABS_STT_MODEL = 'scribe_v2';
export const ELEVENLABS_TTS_MODEL = 'eleven_flash_v2_5';

export function elevenlabsStt({ anahtar, model = ELEVENLABS_STT_MODEL, dil = 'tr', taban = ELEVENLABS_TABAN, fetchFn = fetch, zamanAsimiMs = 8000 }) {
  return async (f32, { signal } = {}) => {
    const form = new FormData();
    form.set('model_id', model);
    form.set('language_code', dil);
    form.set('file', new Blob([sesWav16k(f32)], { type: 'audio/wav' }), 'ses.wav');
    const r = await istek(fetchFn, `${taban}/v1/speech-to-text`, { method: 'POST', headers: kimlikBasligi('xi-api-key', anahtar), body: form },
      { zamanAsimiMs, signal, anahtarlar: [anahtar], ad: 'ElevenLabs STT' });
    const j = await r.json();
    if (typeof j?.text !== 'string') throw new BulutHatasi('bicim', 'ElevenLabs STT: yanıtta text yok');
    return { metin: j.text.trim() };
  };
}

export function elevenlabsTts({ anahtar, sesId = ELEVENLABS_SES_VARSAYILAN, model = ELEVENLABS_TTS_MODEL, dil = 'tr', cikti = 'pcm_48000', taban = ELEVENLABS_TABAN, fetchFn = fetch, zamanAsimiMs = 10000 }) {
  const m = /^pcm_(\d+)$/.exec(cikti);
  if (!m) throw new BulutHatasi('bicim', `ElevenLabs TTS: yalnız pcm_<oran> çıktı biçimi desteklenir (${cikti})`);
  const oran = Number(m[1]);
  return async (text, { signal } = {}) => {
    const r = await istek(fetchFn, `${taban}/v1/text-to-speech/${encodeURIComponent(sesId)}?output_format=${encodeURIComponent(cikti)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...kimlikBasligi('xi-api-key', anahtar) },
      body: JSON.stringify({ text, model_id: model, language_code: dil }),
    }, { zamanAsimiMs, signal, anahtarlar: [anahtar], ad: 'ElevenLabs TTS' });
    const pcm = Buffer.from(await r.arrayBuffer());
    if (pcm.length < 2) throw new BulutHatasi('bicim', 'ElevenLabs TTS: boş ses');
    return { wav: wav48kMono(pcmWav(pcm, oran)), karakter: [...text].length };
  };
}
