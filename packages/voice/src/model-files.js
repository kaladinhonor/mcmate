// Task 26 (Y15): one place that answers "is local voice installed?" for the bridge and for `mcmate doctor`.
// Pure: reads nothing but file existence (fs.existsSync) and the presence of environment names. It never loads
// sherpa-onnx, never starts a process, never writes. The model tables come from stt.js / kws.js, which load the
// native module only when a recogniser is constructed.
// `mcmate doctor` imports voiceReadiness from this file: keep the returned shape stable.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODELLER } from './stt.js';
import { KWS_MODELLER, VARSAYILAN_KWS_MODELI } from './kws.js';
import { wakeModu, kwsYedekKipi } from './wake-gate.js';
import { saglayiciPlani } from './voice-providers/index.js';
import { tabanKusuru } from './voice-providers/http.js';
import { voiceCloud, voiceDataDir, wakeSettings } from './settings.js';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_STT_MODEL = 'seda-v0.2';

/** Voice package directory under an install root: `<root>/packages/voice` (open-source layout) or `<root>/ses`. */
export function voiceDirOf(root, exists = existsSync) {
  if (!root) return PACKAGE_DIR;
  const oss = path.join(root, 'packages', 'voice');
  const priv = path.join(root, 'ses');
  if (exists(path.join(oss, 'package.json')) || exists(oss)) return oss;
  if (exists(path.join(priv, 'package.json')) || exists(priv)) return priv;
  return oss;
}

/** Managed TTS script: `tts/server.py` (open-source name) or `tts/sunucu.py` (private name); the one that exists wins. */
export function ttsScriptPath(voiceDir = PACKAGE_DIR, exists = existsSync) {
  const candidates = [path.join(voiceDir, 'tts', 'server.py'), path.join(voiceDir, 'tts', 'sunucu.py')];
  return candidates.find((f) => exists(f)) ?? candidates[0];
}

/** venv python of the managed TTS (Windows: Scripts/python.exe, elsewhere bin/python). */
export function ttsPythonPath(voiceDir = PACKAGE_DIR, platform = process.platform) {
  const venv = path.join(voiceDir, 'tts', '.venv');
  return platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
}

/** Folder and required files of a local STT model; null for an unknown model. */
export function sttModelFiles(model = DEFAULT_STT_MODEL, voiceDir = PACKAGE_DIR) {
  const m = MODELLER[model];
  if (!m) return null;
  const dir = path.join(voiceDir, 'modeller', m.klasor);
  return { dir, files: [m.encoder, m.decoder, m.joiner, m.tokens].map((f) => path.join(dir, f)) };
}

/** Folder and required files of a keyword-spotting model; null for an unknown model. */
export function kwsModelFiles(model = VARSAYILAN_KWS_MODELI, voiceDir = PACKAGE_DIR) {
  const m = KWS_MODELLER[model];
  if (!m) return null;
  const dir = path.join(voiceDir, 'modeller', m.klasor);
  return { dir, files: [m.encoder, m.decoder, m.joiner, m.tokens].map((f) => path.join(dir, f)) };
}

function modelState(spec, model, exists, what) {
  if (!spec) return { ok: false, model, path: '', missing: [], hint: `unknown ${what} model "${model}"` };
  const missing = spec.files.filter((f) => !exists(f));
  return {
    ok: missing.length === 0, model, path: spec.dir, missing,
    hint: missing.length ? `${what} model "${model}" is not installed: put its files in ${spec.dir} (missing: ${missing.map((f) => path.basename(f)).join(', ')})` : '',
  };
}

/**
 * What the voice bridge needs for the selected provider and wake mode, and whether it is on disk.
 * @param {object|null} settings  config.json object (raw)
 * @param {string} [root]         install root; the voice package is `<root>/packages/voice` or `<root>/ses`
 * @param {{env?: object, exists?: (p: string) => boolean, platform?: string, voiceDir?: string, dataDir?: string, sttModel?: string}} [opts]
 *   voiceDir: the voice package (program files: tts/server.py); dataDir (Görev 30): where the models and the TTS Python
 *   environment are installed, default settings.js voiceDataDir (the package itself in a checkout, <root>/data/voice when
 *   packaged).
 */
export function voiceReadiness(settings, root, opts = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const platform = opts.platform ?? process.platform;
  const voiceDir = opts.voiceDir ?? voiceDirOf(root, exists);
  const dataDir = opts.dataDir ?? voiceDataDir({ root, env, codeDir: voiceDir });
  const plan = { ...saglayiciPlani({ ayar: s, env, kok: root }) };
  // Task 26 (class 9): the bridge keeps an arm local when its endpoint override is not acceptable (plain http to
  // another machine, credentials in the URL). The answer here follows the same rule, so `mcmate doctor` does not
  // report a cloud arm as ready while the bridge runs it locally. Only the reason is kept: the URL is never echoed.
  // MCMATE_VOICE_CLOUD_ALLOW_HTTP=1 (read by tabanKusuru) accepts plain http, as in the bridge.
  const overrides = voiceCloud(s).endpoints;
  const endpoints = overrides && typeof overrides === 'object' ? overrides : {};
  const endpointDefect = (name) => {
    const raw = endpoints[name];
    const defect = typeof raw === 'string' && raw.trim() ? tabanKusuru(raw.trim(), env) : null;
    return defect ? `voice.cloud.endpoints.${name}: ${defect}` : null;
  };
  const armEndpoints = plan.kip === 'cloud-free' ? { stt: 'gemini', tts: 'googleTts' } : plan.kip === 'cloud-paid' ? { stt: 'elevenlabs', tts: 'elevenlabs' } : {};
  const sttDefect = plan.bulutStt ? endpointDefect(armEndpoints.stt) : null;
  const ttsDefect = plan.bulutTts ? endpointDefect(armEndpoints.tts) : null;
  const endpointErrors = [...new Set([sttDefect, ttsDefect].filter(Boolean))];
  if (sttDefect) plan.bulutStt = false;
  if (ttsDefect) plan.bulutTts = false;
  const wakeMode = wakeModu(s, env);
  const sttModel = opts.sttModel ?? DEFAULT_STT_MODEL;
  const kwsModel = wakeSettings(s).model ?? VARSAYILAN_KWS_MODELI;

  const stt = { needed: !plan.bulutStt, ...modelState(sttModelFiles(sttModel, dataDir), sttModel, exists, 'speech-to-text') };
  const kwsState = modelState(kwsModelFiles(kwsModel, dataDir), kwsModel, exists, 'wake-word');
  // The bridge's own rule (wake-gate.js recogniserWithoutSpotter): with MCMATE_VOICE_KWS_FALLBACK=text a missing
  // spotter does NOT keep the cloud recogniser closed. Before, this answer said "local fallback / voice input off"
  // for that case while the bridge was sending every sentence to the provider.
  const fallbackText = kwsYedekKipi(env) === 'text';
  const cloudSttWithoutKws = plan.bulutStt && wakeMode === 'kws' && !kwsState.ok && !fallbackText;
  // Does the cloud recogniser hear everything said in the voice channel (not only speech after the wake word)?
  //   'kws-fallback-text' : wake mode "kws", spotter missing, MCMATE_VOICE_KWS_FALLBACK=text
  //   'wake-mode-both'    : wake mode "both" (every sentence goes to the recogniser; the spotter only adds triggers)
  //   'wake-mode-text'    : wake mode "text" (the wake word is searched in the transcript)
  // null: no cloud recogniser, or it only hears the conversation window after a wake word.
  const allSpeechToCloud = !plan.bulutStt ? null
    : wakeMode === 'text' ? 'wake-mode-text'
      : wakeMode === 'both' ? 'wake-mode-both'
        : (!kwsState.ok && fallbackText ? 'kws-fallback-text' : null);
  // The cases nobody chose in the settings file: the spotter was expected and is missing, and speech goes out anyway.
  const allSpeechToCloudUnexpected = allSpeechToCloud === 'kws-fallback-text' || (allSpeechToCloud === 'wake-mode-both' && !kwsState.ok);
  const kws = { needed: wakeMode !== 'text', ...kwsState, cloudSttWithoutKws, allSpeechToCloud, allSpeechToCloudUnexpected };
  if (allSpeechToCloudUnexpected) {
    kws.hint = `${kwsState.hint}; ALL speech in the voice channel goes to the cloud speech-to-text provider (`
      + (allSpeechToCloud === 'kws-fallback-text' ? 'MCMATE_VOICE_KWS_FALLBACK=text' : 'wake mode "both" without the wake-word model')
      + '); install the wake-word model and use wake mode "kws" to send only speech after the wake word';
  }
  if (cloudSttWithoutKws) {
    kws.hint = `${kwsState.hint}; cloud speech-to-text never listens continuously in wake mode "kws": `
      + (stt.ok ? 'the local recogniser is used for the wake word instead' : 'voice input is off until the model is installed')
      + ' (or choose voice.wake.mode "text" / "both" to send all speech to the cloud provider)';
  }

  const python = ttsPythonPath(dataDir, platform);
  const script = ttsScriptPath(voiceDir, exists);
  const pythonOk = exists(python);
  const scriptOk = exists(script);
  const tts = {
    needed: !plan.bulutTts, ok: pythonOk && scriptOk, python, script, pythonOk, scriptOk,
    hint: pythonOk && scriptOk ? '' : !scriptOk ? `local text-to-speech script is missing: ${script}`
      : `local text-to-speech Python environment is missing: create it at ${path.join(dataDir, 'tts', '.venv')} and install ${path.join(voiceDir, 'tts', 'requirements.lock.txt')}`,
  };

  const missingKeys = plan.kip === 'cloud-paid' ? Object.keys(plan.anahtarlar).filter((k) => k.startsWith('ELEVENLABS') && !plan.anahtarlar[k])
    : plan.kip === 'cloud-free' ? Object.keys(plan.anahtarlar).filter((k) => !k.startsWith('ELEVENLABS') && !plan.anahtarlar[k]) : [];
  const cloudNeeded = plan.kip !== 'local';
  const consentMissing = plan.kip === 'cloud-free' && !plan.bulutStt && !plan.bulutTts && missingKeys.length === 0 && endpointErrors.length === 0;
  const cloud = {
    needed: cloudNeeded, ok: cloudNeeded ? plan.bulutStt && plan.bulutTts : true, stt: plan.bulutStt, tts: plan.bulutTts,
    missingKeys, endpointErrors, error: plan.hata ?? (endpointErrors.length ? endpointErrors.join('; ') : null),
    hint: !cloudNeeded || (plan.bulutStt && plan.bulutTts) ? ''
      : endpointErrors.length ? `${endpointErrors.join('; ')}; that part runs locally until the endpoint is corrected`
      : missingKeys.length ? `set ${missingKeys.join(', ')} for voice.provider "${plan.kip}"; that part runs locally until then`
        : consentMissing ? 'voice.provider "cloud-free" needs voice.cloud.acceptFreeTierDataUse: true; local voice is used until then'
          : String(plan.hata ?? ''),
  };

  const voiceInput = plan.bulutStt
    ? (cloudSttWithoutKws ? (stt.ok ? 'local-fallback' : 'off') : 'ok')
    : (stt.ok ? 'ok' : 'off');
  return { voiceDir, provider: plan.kip, wakeMode, stt, kws, tts, cloud, voiceInput, allSpeechToCloud };
}

/**
 * Task 26 (Y15): what the bridge does about local speech-to-text at start. Pure (the bridge passes what it knows).
 *   load      : load the model now (eager memory mode with Discord on, or MCMATE_STT_EAGER=1)
 *   lazy      : load on first use
 *   voice-off : Discord is on, STT is local and the model files are missing: keep the text channels, do not listen
 *   exit      : same situation with the old behaviour requested (MCMATE_STT_REQUIRED=1, or the older
 *               MCMATE_STT_EAGER=1 switch, which always meant "exit when it cannot load")
 * `required` also tells the caller what to do when a `load` fails: exit 4 (true) or continue with voice input off.
 * Before Task 26 both `voice-off` and a failed `load` were `process.exit(4)`: a fresh install without model files
 * lost its Discord TEXT channel as well.
 */
export function sttStartupPlan({ discordActive, cloudStt, eagerMemory, filesPresent, env = process.env }) {
  const eagerFlag = env?.MCMATE_STT_EAGER === '1';
  const required = env?.MCMATE_STT_REQUIRED === '1' || eagerFlag;
  if (!cloudStt && ((discordActive && eagerMemory) || eagerFlag)) return { action: 'load', required };
  if (discordActive && !cloudStt && !filesPresent) return { action: required ? 'exit' : 'voice-off', required };
  return { action: 'lazy', required };
}
