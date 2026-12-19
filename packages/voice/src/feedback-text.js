// @ts-check
// Task 26 (B17b): the short fixed things the bridge says without the model, by language. Turkish is the original
// wording (and keeps its cached WAV file names); every other language falls back to English.
import { voiceLanguage } from './settings.js';

export const FEEDBACK_TEXTS = Object.freeze({
  tr: Object.freeze({
    ack: 'Tamam, bakıyorum.',
    wait: 'Bir saniye.',
    leavingVoice: 'Tamam, sesten çıkıyorum.',
    leaveWhich: 'Sesten mi, oyundan mı, dışarı mı?',
    ackFile: 'tamam-bakiyorum.wav',
    waitFile: 'bir-saniye.wav',
  }),
  en: Object.freeze({
    ack: 'OK, on it.',
    wait: 'One moment.',
    leavingVoice: 'OK, leaving the voice channel.',
    leaveWhich: 'Leave the voice channel, the game, or go outside?',
    ackFile: 'en/ok-on-it.wav',
    waitFile: 'en/one-moment.wav',
  }),
});

/** Feedback texts for a language tag (`tr`, `en`, `en-GB`, ...); unknown languages get English. */
export function feedbackTexts(lang) {
  const code = String(lang ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return FEEDBACK_TEXTS[code] ?? FEEDBACK_TEXTS.en;
}

/** Feedback texts for a settings object (voice.language > language > schema default). */
export const feedbackTextsFor = (settings) => feedbackTexts(voiceLanguage(settings));
