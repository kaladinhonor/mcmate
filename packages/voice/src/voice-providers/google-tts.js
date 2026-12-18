// Görev 22 C: Google Cloud TTS Chirp 3 HD. POST {base}/v1/text:synthesize; voice {languageCode, name: tr-TR-Chirp3-HD-<Ses>},
// audioConfig {LINEAR16, 48000}. Yanıt {audioContent: base64 WAV}. Kimlik: API anahtarı `x-goog-api-key` başlığıyla gönderilir.
// DOĞRULANMADI: Cloud TTS belgesi (authentication sayfası) yalnız gcloud/ADC ve OAuth taşıyıcı belirteci anlatıyor; API anahtarı
// kabulü gerçek anahtarla denenmedi. Reddedilirse (401/403) çağrı açık hata verip yerel yedeğe düşer.
import { istek, pcmWav, wav48kMono, BulutHatasi, kimlikBasligi } from './http.js';

export const GOOGLE_TTS_TABAN = 'https://texttospeech.googleapis.com';
export const GOOGLE_TTS_SES = 'Aoede';

export function googleTts({ anahtar, ses = GOOGLE_TTS_SES, dilKodu = 'tr-TR', taban = GOOGLE_TTS_TABAN, fetchFn = fetch, zamanAsimiMs = 10000 }) {
  const ad = ses.includes('-') ? ses : `${dilKodu}-Chirp3-HD-${ses}`;
  return async (text, { signal } = {}) => {
    const r = await istek(fetchFn, `${taban}/v1/text:synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...kimlikBasligi('x-goog-api-key', anahtar) },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: dilKodu, name: ad },
        audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: 48000 },
      }),
    }, { zamanAsimiMs, signal, anahtarlar: [anahtar], ad: 'Google TTS' });
    const j = await r.json();
    if (typeof j?.audioContent !== 'string' || !j.audioContent) throw new BulutHatasi('bicim', 'Google TTS: audioContent yok');
    const ham = Buffer.from(j.audioContent, 'base64');
    const wav = ham.toString('ascii', 0, 4) === 'RIFF' ? ham : pcmWav(ham, 48000);
    return { wav: wav48kMono(wav), karakter: [...text].length };
  };
}
