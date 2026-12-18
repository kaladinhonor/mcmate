// Task 26, wave 3 (K5): voiceReadiness (used by `mcmate doctor`) names the configurations in which the cloud
// recogniser hears ALL speech in the voice channel, and no longer reports "local fallback / voice input off" while
// the bridge (MCMATE_VOICE_KWS_FALLBACK=text) is sending every sentence to the provider.
// Temporary install roots only; nothing is loaded, nothing leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { voiceReadiness, sttModelFiles, kwsModelFiles } from '../src/model-files.js';
import { recogniserWithoutSpotter, kwsYedekKipi } from '../src/wake-gate.js';

const KEY_ENV = { ELEVENLABS_API_KEY: ['synthetic', 'value', '0004'].join('-') };
const KWS_MODEL = 'gigaspeech-3.3M';

function kurulum({ stt = false, kws = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-allcloud-'));
  const voiceDir = path.join(root, 'packages', 'voice');
  fs.mkdirSync(voiceDir, { recursive: true });
  fs.writeFileSync(path.join(voiceDir, 'package.json'), '{}');
  const yaz = (spec) => { for (const f of spec.files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); } };
  if (stt) yaz(sttModelFiles(undefined, voiceDir));
  if (kws) yaz(kwsModelFiles(KWS_MODEL, voiceDir));
  return root;
}
const ayar = (mode) => ({ voice: { provider: 'cloud-paid', wake: { model: KWS_MODEL, ...(mode ? { mode } : {}) } } });

test('K5: MCMATE_VOICE_KWS_FALLBACK=text + cloud STT + no wake-word model is reported as "all speech to the cloud", not as a local fallback', () => {
  const root = kurulum({ stt: true });
  const guvenli = voiceReadiness(ayar(), root, { env: KEY_ENV });
  assert.equal(guvenli.kws.cloudSttWithoutKws, true);
  assert.equal(guvenli.voiceInput, 'local-fallback');
  assert.equal(guvenli.allSpeechToCloud, null, 'default: the cloud recogniser stays closed');
  assert.equal(guvenli.kws.allSpeechToCloudUnexpected, false);

  const env = { ...KEY_ENV, MCMATE_VOICE_KWS_FALLBACK: 'text' };
  const r = voiceReadiness(ayar(), root, { env });
  assert.equal(r.allSpeechToCloud, 'kws-fallback-text');
  assert.equal(r.kws.allSpeechToCloud, 'kws-fallback-text');
  assert.equal(r.kws.allSpeechToCloudUnexpected, true);
  assert.equal(r.kws.cloudSttWithoutKws, false, 'the bridge does not keep the cloud closed in this case (before: true)');
  assert.equal(r.voiceInput, 'ok', 'voice input is on (before: reported as local-fallback / off)');
  assert.match(r.kws.hint, /ALL speech in the voice channel goes to the cloud/);
  assert.match(r.kws.hint, /MCMATE_VOICE_KWS_FALLBACK=text/);
  assert.ok(!JSON.stringify(r).includes(KEY_ENV.ELEVENLABS_API_KEY), 'no key value in the answer');

  // the answer agrees with what the bridge does: the pure selection the gate uses returns the cloud provider
  const provider = { bulutStt: true, akis: () => 'cloud', yerelAkis: () => 'local' };
  assert.equal(recogniserWithoutSpotter({ provider, fallback: kwsYedekKipi(env), localSttAvailable: true }), provider);
  assert.notEqual(recogniserWithoutSpotter({ provider, fallback: kwsYedekKipi(KEY_ENV), localSttAvailable: true }), provider);

  // no local model either: the flag still opens the cloud (voice input is not "off")
  const bos = voiceReadiness(ayar(), kurulum(), { env });
  assert.equal(bos.voiceInput, 'ok'); assert.equal(bos.allSpeechToCloud, 'kws-fallback-text');
});

test('K5: wake mode "both" / "text" with a cloud recogniser is named; "both" without the wake-word model is the unexpected case', () => {
  const eksik = voiceReadiness(ayar('both'), kurulum({ stt: true }), { env: KEY_ENV });
  assert.equal(eksik.allSpeechToCloud, 'wake-mode-both');
  assert.equal(eksik.kws.allSpeechToCloudUnexpected, true);
  assert.match(eksik.kws.hint, /wake mode "both" without the wake-word model/);
  assert.equal(eksik.kws.cloudSttWithoutKws, false);
  const tam = voiceReadiness(ayar('both'), kurulum({ kws: true }), { env: KEY_ENV });
  assert.equal(tam.allSpeechToCloud, 'wake-mode-both');
  assert.equal(tam.kws.allSpeechToCloudUnexpected, false, 'the user chose "both" and the model is there');
  assert.equal(tam.kws.hint, '');
  const metin = voiceReadiness(ayar('text'), kurulum(), { env: KEY_ENV });
  assert.equal(metin.allSpeechToCloud, 'wake-mode-text');
  assert.equal(metin.kws.allSpeechToCloudUnexpected, false);
});

test('K5: nothing is flagged when the cloud recogniser only hears speech after the wake word, or is not in use', () => {
  const kws = voiceReadiness(ayar(), kurulum({ kws: true }), { env: KEY_ENV });
  assert.equal(kws.allSpeechToCloud, null); assert.equal(kws.voiceInput, 'ok');
  const yerel = voiceReadiness({ voice: { provider: 'local', wake: { mode: 'both' } } }, kurulum({ stt: true }), { env: { MCMATE_VOICE_KWS_FALLBACK: 'text' } });
  assert.equal(yerel.allSpeechToCloud, null, 'local speech-to-text: nothing leaves the machine');
  assert.equal(yerel.kws.allSpeechToCloudUnexpected, false);
  const anahtarsiz = voiceReadiness(ayar('both'), kurulum({ stt: true }), { env: {} });
  assert.equal(anahtarsiz.allSpeechToCloud, null, 'no key: the arm runs locally');
});
