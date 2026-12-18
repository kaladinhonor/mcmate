// Görev 22 C: Gemini ile STT (ses girdisi). POST {base}/v1beta/models/{model}:generateContent, x-goog-api-key başlığı,
// inline_data audio/wav (base64). https://ai.google.dev/gemini-api/docs/audio
import { istek, sesWav16k, kimlikBasligi } from './http.js';

export const GEMINI_TABAN = 'https://generativelanguage.googleapis.com';
export const GEMINI_STT_MODEL = 'gemini-3.5-flash-lite';

/**
 * @returns {(f32: Float32Array, o?: {signal?: AbortSignal, ipuclari?: string[]}) => Promise<{metin: string, tokenSayisi: number|null}>}
 */
/**
 * Transcription prompt. Turkish keeps the original Turkish wording (measured in Task 22); every other language gets the
 * English template with the language name in it (Task 26 B9a: the prompt used to say "Türkçe" for every language).
 */
export function geminiIstemi(dil = 'Türkçe', ipuclari = []) {
  const adlar = ipuclari.slice(0, 40).join(', ');
  if (/^(türkçe|turkish|tr)$/i.test(dil)) {
    return `Bu ses kaydını Türkçe olarak yazıya çevir. Yalnızca konuşulan metni yaz; açıklama, tırnak ya da etiket ekleme. Konuşma yoksa boş bırak.${adlar ? ` Olası özel adlar: ${adlar}.` : ''}`;
  }
  return `Transcribe this audio recording in ${dil}. Write only the spoken words; add no explanation, quotes or labels. Leave the answer empty when there is no speech.${adlar ? ` Possible proper names: ${adlar}.` : ''}`;
}

export function geminiStt({ anahtar, model = GEMINI_STT_MODEL, taban = GEMINI_TABAN, fetchFn = fetch, zamanAsimiMs = 8000, dil = 'Türkçe' }) {
  return async (f32, { signal, ipuclari = [] } = {}) => {
    const wav = sesWav16k(f32);
    const govde = {
      contents: [{ role: 'user', parts: [
        { text: geminiIstemi(dil, ipuclari) },
        { inline_data: { mime_type: 'audio/wav', data: wav.toString('base64') } },
      ] }],
      generationConfig: { temperature: 0 },
    };
    const r = await istek(fetchFn, `${taban}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...kimlikBasligi('x-goog-api-key', anahtar) },
      body: JSON.stringify(govde),
    }, { zamanAsimiMs, signal, anahtarlar: [anahtar], ad: 'Gemini STT' });
    const j = await r.json();
    const metin = (j?.candidates?.[0]?.content?.parts ?? []).map((p) => p?.text ?? '').join('').trim();
    const tokenSayisi = Number.isFinite(j?.usageMetadata?.promptTokenCount) ? j.usageMetadata.promptTokenCount : null;
    return { metin, tokenSayisi };
  };
}
