// Task 26: local voice install checks and paths — B2 (TTS script in both layouts), B4c (TTS Python / worker
// environment), Y15 (voiceReadiness), TTS identity, bot-name file, generated owner questions, language defaults.
// No network, no real models: temporary directories and fake `exists` / `spawn` / `fetch`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { TtsYonetici, ttsBetigi, ttsOrtami, ttsKimligiGecerli, TTS_SERVIS_ADI } from '../src/tts-manager.js';
import { isciOrtami as sttIsciOrtami } from '../src/stt-client.js';
import { isciOrtami as kwsIsciOrtami } from '../src/kws-client.js';
import { voiceReadiness, voiceDirOf, ttsScriptPath, sttModelFiles, kwsModelFiles } from '../src/model-files.js';
import { botAdiOku, kokYollari, oyunAdiAdaylari, soruMetni, sorulariYaz, VARSAYILAN_AYARLAR } from '../src/config.js';
import { feedbackTexts, feedbackTextsFor } from '../src/feedback-text.js';
import { voiceLanguage, voiceLanguageCodes } from '../src/settings.js';
import { SesKomutlari } from '../src/voice-command.js';

const gecici = () => fs.mkdtempSync(path.join(os.tmpdir(), 'g26-voice-'));
const yaz = (f, icerik = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, icerik); };

// ---------- B2 ----------
test('B2: managed TTS script resolves in both layouts (tts/server.py open-source, tts/sunucu.py private)', () => {
  const oss = gecici(); yaz(path.join(oss, 'tts', 'server.py'));
  const ozel = gecici(); yaz(path.join(ozel, 'tts', 'sunucu.py'));
  const bos = gecici();
  assert.equal(ttsBetigi(oss), path.join(oss, 'tts', 'server.py'));
  assert.equal(ttsBetigi(ozel), path.join(ozel, 'tts', 'sunucu.py'), 'before Task 26 only this name was tried, so the open-source tree never started TTS');
  assert.equal(ttsBetigi(bos), path.join(bos, 'tts', 'server.py'), 'nothing on disk: the open-source name is reported');
  assert.equal(ttsScriptPath(oss), ttsBetigi(oss));
  assert.equal(ttsScriptPath(ozel), ttsBetigi(ozel));
  // the script of THIS checkout (whichever layout the test runs in) exists
  const buPaket = path.resolve(import.meta.dirname, '..');
  assert.ok(fs.existsSync(ttsBetigi(buPaket)), `bundled TTS script found: ${path.basename(ttsBetigi(buPaket))}`);
  // bridge.js no longer hard-codes one name
  const kopru = fs.readFileSync(path.join(buPaket, 'src', 'bridge.js'), 'utf8');
  assert.match(kopru, /ttsBetigi\(SES_KOK\)/);
  assert.doesNotMatch(kopru, /path\.join\(SES_KOK, 'tts', '(sunucu|server)\.py'\)/);
});

// ---------- B4c + workers ----------
const SENTETIK = {
  PATH: '/usr/bin', SystemRoot: 'C:\\Windows', TEMP: '/tmp', HF_HOME: '/models/hf', OMP_NUM_THREADS: '4',
  MCMATE_TTS_EDGE_FALLBACK: '1', MCMATE_ROOT: '/synthetic/root',
  DISCORD_TOKEN: 'synthetic-discord-token', MCMATE_TELEGRAM_TOKEN: 'synthetic-telegram-token',
  ELEVENLABS_API_KEY: 'synthetic-elevenlabs', GEMINI_API_KEY: 'synthetic-gemini', GOOGLE_TTS_API_KEY: 'synthetic-google',
  MCMATE_EVENT_KEY: 'synthetic-event-key', MCAI_OLAY_ANAHTARI: 'synthetic-event-key', HF_TOKEN: 'synthetic-hf', ANTHROPIC_API_KEY: 'synthetic-anthropic',
};
const SIRLAR = ['DISCORD_TOKEN', 'MCMATE_TELEGRAM_TOKEN', 'ELEVENLABS_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_TTS_API_KEY', 'MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI', 'HF_TOKEN', 'ANTHROPIC_API_KEY'];

test('B4c: TTS Python environment carries no token or API key; bridge extras and the edge-fallback switch pass', () => {
  const env = ttsOrtami({ ...SENTETIK }, { HF_HUB_OFFLINE: '1', PYTHONUNBUFFERED: '1' });
  for (const ad of SIRLAR) assert.equal(env[ad], undefined, `${ad} must not reach Python`);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HF_HOME, '/models/hf');
  assert.equal(env.HF_HUB_OFFLINE, '1');
  assert.equal(env.MCMATE_TTS_EDGE_FALLBACK, '1', 'the bridge forwards the opt-in fallback switch');
  assert.equal(env.MCMATE_ROOT, undefined, 'unrelated project settings are not forwarded');
  // Görev 31: MCMATE_TTS_FULL_ENV was removed; defined or not, the secrets stay out
  const eski = ttsOrtami({ ...SENTETIK, MCMATE_TTS_FULL_ENV: '1' }, { HF_HUB_OFFLINE: '1' });
  for (const ad of SIRLAR) assert.equal(eski[ad], undefined, `${ad} must not reach Python even with the removed switch`);
});

test('B4c: TtsYonetici spawns Python with the filtered environment (synthetic secrets set in process.env)', async () => {
  const onceki = {};
  for (const ad of SIRLAR) { onceki[ad] = process.env[ad]; process.env[ad] = SENTETIK[ad]; }
  const eskiBayrak = process.env.MCMATE_TTS_FULL_ENV; delete process.env.MCMATE_TTS_FULL_ENV;
  const eskiLegacy = process.env.MCMATE_CHILD_ENV_LEGACY; delete process.env.MCMATE_CHILD_ENV_LEGACY;
  try {
    let yakalanan = null, canli = false;
    const spawnFn = (cmd, args, opt) => { yakalanan = opt.env; canli = true; const c = new EventEmitter(); c.pid = 4242; c.kill = () => { canli = false; c.emit('exit', 0); }; return c; };
    const fetchFn = async () => (canli ? { ok: true, json: async () => ({ ok: true, service: TTS_SERVIS_ADI, engine: 'ema' }) } : { ok: false, json: async () => ({}) });
    const y = new TtsYonetici({ url: 'http://127.0.0.1:47813', python: process.execPath, argumanlar: ['-I', 'server.py'], env: { HF_HUB_OFFLINE: '1' }, spawnFn, fetchFn, agacOldurFn: (c) => c.kill(), yoklamaMs: 1, bosSureMs: 0 });
    await y.bekle();
    assert.ok(yakalanan, 'process started');
    for (const ad of SIRLAR) assert.equal(yakalanan[ad], undefined, `${ad} leaked to the TTS process`);
    assert.equal(yakalanan.HF_HUB_OFFLINE, '1');
    assert.ok(Object.keys(yakalanan).some((k) => k.toUpperCase() === 'PATH'), 'PATH is kept');
    await y.kapat();
  } finally {
    for (const ad of SIRLAR) { if (onceki[ad] === undefined) delete process.env[ad]; else process.env[ad] = onceki[ad]; }
    if (eskiBayrak !== undefined) process.env.MCMATE_TTS_FULL_ENV = eskiBayrak;
    if (eskiLegacy !== undefined) process.env.MCMATE_CHILD_ENV_LEGACY = eskiLegacy;
  }
});

test('B4: STT / KWS worker threads get a filtered environment copy (no tokens, no API keys)', () => {
  for (const f of [sttIsciOrtami, kwsIsciOrtami]) {
    const env = f({ ...SENTETIK });
    for (const ad of SIRLAR) assert.equal(env[ad], undefined, `${ad} must not reach the worker`);
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.MCMATE_ROOT, '/synthetic/root');
  }
  for (const dosya of ['stt-client.js', 'kws-client.js']) {
    const kaynak = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', dosya), 'utf8');
    assert.match(kaynak, /new Worker\(VARSAYILAN_ISCI, \{ workerData: wd, env: isciOrtami\(\) \}\)/);
  }
});

// ---------- class 9: TTS identity ----------
test('class 9: a foreign service answering /health on the TTS port is not used as TTS (reply text is not sent to it)', async () => {
  assert.equal(ttsKimligiGecerli({ ok: true, service: TTS_SERVIS_ADI, engine: 'ema' }, {}), true);
  assert.equal(ttsKimligiGecerli({ ok: true, engine: 'edge' }, {}), true, 'bundled server from before the service name');
  assert.equal(ttsKimligiGecerli({ ok: true }, {}), false);
  assert.equal(ttsKimligiGecerli({ ok: true, engine: 'whatever' }, {}), false);
  assert.equal(ttsKimligiGecerli({ ok: true }, { MCMATE_TTS_ACCEPT_ANY: '1' }), true, 'rollback switch');
  let ttsCagri = 0, spawnCagri = 0;
  const y = new TtsYonetici({
    url: 'http://127.0.0.1:47813', python: process.execPath, argumanlar: [],
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }), // some other local service
    spawnFn: () => { spawnCagri++; return new EventEmitter(); },
    ttsFn: async () => { ttsCagri++; return Buffer.alloc(44); }, yoklamaMs: 1,
  });
  await assert.rejects(y.iste('secret reply text'), /tanınmayan bir servis/);
  assert.equal(ttsCagri, 0, 'the text was not posted to the foreign service');
  assert.equal(spawnCagri, 0);
});

// ---------- Y15 ----------
function kurulum({ stt = false, kws = false, venv = false, betik = 'server.py' } = {}) {
  const root = gecici();
  const v = path.join(root, 'packages', 'voice');
  yaz(path.join(v, 'package.json'), '{}');
  if (betik) yaz(path.join(v, 'tts', betik));
  if (venv) { yaz(path.join(v, 'tts', '.venv', 'Scripts', 'python.exe')); yaz(path.join(v, 'tts', '.venv', 'bin', 'python')); }
  if (stt) for (const f of sttModelFiles('seda-v0.2', v).files) yaz(f);
  if (kws) for (const f of kwsModelFiles('gigaspeech-3.3M', v).files) yaz(f);
  return { root, v };
}

test('Y15: voiceReadiness reports missing local models / venv per part, with real paths, without touching anything', () => {
  const bos = kurulum();
  const once = fs.readdirSync(bos.v).sort();
  const r = voiceReadiness({}, bos.root, { env: {} });
  assert.equal(r.voiceDir, bos.v);
  assert.equal(r.provider, 'local');
  assert.equal(r.stt.needed, true); assert.equal(r.stt.ok, false);
  assert.equal(r.stt.missing.length, 4);
  assert.ok(r.stt.hint.includes(path.join(bos.v, 'modeller', 'seda-v0.2')), 'hint names the real folder');
  assert.equal(r.tts.needed, true); assert.equal(r.tts.ok, false); assert.equal(r.tts.scriptOk, true); assert.equal(r.tts.pythonOk, false);
  assert.ok(r.tts.hint.includes(path.join(bos.v, 'tts', '.venv')));
  assert.equal(r.cloud.needed, false); assert.equal(r.cloud.ok, true);
  assert.equal(r.voiceInput, 'off', 'the bridge keeps text channels and turns voice input off (no exit 4)');
  assert.deepEqual(fs.readdirSync(bos.v).sort(), once, 'pure: nothing was created');

  const tam = kurulum({ stt: true, venv: true });
  const r2 = voiceReadiness({}, tam.root, { env: {} });
  assert.equal(r2.stt.ok, true); assert.equal(r2.tts.ok, true); assert.equal(r2.voiceInput, 'ok');
  assert.equal(r2.kws.ok, true, 'default wake model is the STT model in KWS mode (same files)');
  assert.equal(r2.stt.hint, ''); assert.equal(r2.tts.hint, '');
});

test('Y15 + Y06: cloud provider — keys by name only, and "cloud STT without KWS" is flagged', () => {
  const k = kurulum();
  const ayar = { voice: { provider: 'cloud-paid' } };
  const anahtarsiz = voiceReadiness(ayar, k.root, { env: {} });
  assert.equal(anahtarsiz.cloud.needed, true); assert.equal(anahtarsiz.cloud.ok, false);
  assert.deepEqual(anahtarsiz.cloud.missingKeys, ['ELEVENLABS_API_KEY']);
  assert.equal(anahtarsiz.stt.needed, true, 'without the key speech-to-text runs locally');
  const env = { ELEVENLABS_API_KEY: 'synthetic-secret-value-123' };
  const r = voiceReadiness(ayar, k.root, { env });
  assert.equal(r.cloud.ok, true); assert.equal(r.stt.needed, false);
  assert.equal(r.kws.cloudSttWithoutKws, true);
  assert.equal(r.voiceInput, 'off', 'no KWS model and no local model: nothing may listen');
  assert.match(r.kws.hint, /never listens continuously/);
  assert.ok(!JSON.stringify(r).includes('synthetic-secret-value-123'), 'key values never appear in the result');
  const yerelVar = kurulum({ kws: true });
  const r2 = voiceReadiness({ voice: { provider: 'cloud-paid', wake: { model: 'gigaspeech-3.3M' } } }, yerelVar.root, { env });
  assert.equal(r2.kws.ok, true); assert.equal(r2.kws.cloudSttWithoutKws, false); assert.equal(r2.voiceInput, 'ok');
  const sttVar = kurulum({ stt: true });
  const r3 = voiceReadiness({ voice: { provider: 'cloud-paid', wake: { model: 'gigaspeech-3.3M' } } }, sttVar.root, { env });
  assert.equal(r3.kws.cloudSttWithoutKws, true); assert.equal(r3.voiceInput, 'local-fallback');
  const metin = voiceReadiness({ voice: { provider: 'cloud-paid', wake: { mode: 'text' } } }, k.root, { env });
  assert.equal(metin.kws.needed, false); assert.equal(metin.voiceInput, 'ok', 'explicit text mode: continuous cloud recognition is the user\'s choice');
  const onaysiz = voiceReadiness({ voice: { provider: 'cloud-free' } }, k.root, { env: { GEMINI_API_KEY: 'a', GOOGLE_TTS_API_KEY: 'b' } });
  assert.equal(onaysiz.cloud.ok, false); assert.match(onaysiz.cloud.hint, /acceptFreeTierDataUse/);
});

test('Y15: voice package directory resolves in both layouts', () => {
  const oss = kurulum();
  assert.equal(voiceDirOf(oss.root), oss.v);
  const ozel = gecici(); yaz(path.join(ozel, 'ses', 'package.json'), '{}'); yaz(path.join(ozel, 'ses', 'tts', 'sunucu.py'));
  assert.equal(voiceDirOf(ozel), path.join(ozel, 'ses'));
  assert.equal(voiceReadiness({}, ozel, { env: {} }).tts.script, path.join(ozel, 'ses', 'tts', 'sunucu.py'));
});

// ---------- bot name file ----------
test('bot name: <root>/data/minecraft-name.txt (written by `mcmate login`) is read first, then gizli/oyun-adi.txt', () => {
  const kok = gecici();
  const ay = () => ({ ...VARSAYILAN_AYARLAR, ...kokYollari(kok), settings: { owner: { forbiddenAccounts: ['OwnerAcc'] } } });
  assert.deepEqual(oyunAdiAdaylari(kok), [path.join(kok, 'data', 'minecraft-name.txt'), path.join(kok, 'gizli', 'oyun-adi.txt')]);
  assert.equal(botAdiOku(ay()), null);
  yaz(path.join(kok, 'gizli', 'oyun-adi.txt'), 'OldName_1\n');
  assert.equal(botAdiOku(ay()), 'OldName_1', 'private layout still works');
  yaz(path.join(kok, 'data', 'minecraft-name.txt'), 'NewName_2\n');
  assert.equal(botAdiOku(ay()), 'NewName_2', 'open-source login file wins (before Task 26 it was never read)');
  yaz(path.join(kok, 'data', 'minecraft-name.txt'), 'OwnerAcc\n');
  assert.equal(botAdiOku(ay()), 'OldName_1', 'a forbidden name in the first file falls through to the next');
  // an explicitly configured single file is the only one read
  yaz(path.join(kok, 'ozel.txt'), 'Explicit_3');
  assert.equal(botAdiOku({ ...ay(), oyunAdiYolu: path.join(kok, 'ozel.txt') }), 'Explicit_3');
});

// ---------- Y18 + B17a ----------
test('Y18 + B17a: owner questions are generated from the resolved root and the selected provider (no fixed developer path)', () => {
  const kok = gecici();
  const sesKok = path.join(kok, 'packages', 'voice');
  const yerel = soruMetni({ kok, sesKok, dil: 'tr' });
  assert.ok(yerel.includes(path.join(kok, '.env')) && yerel.includes(path.join(kok, 'config.json')) && yerel.includes(sesKok));
  assert.match(yerel, /bu bilgisayarda/);
  const bulut = soruMetni({ kok, sesKok, provider: 'cloud-paid', bulutStt: true, wakeMod: 'kws', dil: 'tr' });
  assert.doesNotMatch(bulut, /yerelde|bu bilgisayarda, kayıt tutmadan/, 'a cloud provider must not be described as local processing');
  assert.match(bulut, /ElevenLabs/);
  const bulutMetin = soruMetni({ kok, sesKok, provider: 'cloud-free', bulutStt: true, wakeMod: 'text', dil: 'en' });
  assert.match(bulutMetin, /ALL speech/); assert.match(bulutMetin, /Google/);
  const en = soruMetni({ kok, sesKok, tokenEnv: 'MY_DISCORD', dil: 'en' });
  assert.match(en, /MY_DISCORD=\.\.\./); assert.match(en, /on this computer/);
  // no hard-coded developer root anywhere in the sources that print paths
  const src = path.resolve(import.meta.dirname, '..', 'src');
  const eskiKok = new RegExp(['C:', 'mc-ai'].join('\\\\{1,2}'), 'i');
  for (const dosya of ['config.js', 'bridge.js', 'tts-manager.js', path.join('voice-providers', 'index.js')]) {
    assert.doesNotMatch(fs.readFileSync(path.join(src, dosya), 'utf8'), eskiKok, `${dosya} has no fixed developer path`);
  }
  for (const m of [yerel, bulut, en]) assert.doesNotMatch(m, eskiKok);
  // the file is written once, with the generated text
  const ay = { sorularYolu: path.join(kok, 'SORULAR.md') };
  assert.equal(sorulariYaz(ay, en), true);
  assert.equal(sorulariYaz(ay, en), false);
  assert.match(fs.readFileSync(ay.sorularYolu, 'utf8'), /QUESTIONS/);
});

// ---------- B9a / B17b ----------
test('B9a + B17b: language defaults follow the configured language; fixed feedback texts are per language', async () => {
  assert.equal(voiceLanguage({ language: 'tr' }), 'tr');
  assert.equal(voiceLanguage({ language: 'tr', voice: { language: 'en-GB' } }), 'en');
  assert.equal(voiceLanguage({}), 'en', 'schema default');
  assert.deepEqual(voiceLanguageCodes({ language: 'tr' }), { code: 'tr', locale: 'tr-TR', name: 'Türkçe' });
  assert.deepEqual(voiceLanguageCodes({ language: 'en' }), { code: 'en', locale: 'en-US', name: 'English' });
  assert.equal(voiceLanguageCodes({ language: 'en-GB' }).locale, 'en-GB');
  assert.equal(feedbackTexts('tr').ack, 'Tamam, bakıyorum.');
  assert.equal(feedbackTexts('tr').ackFile, 'tamam-bakiyorum.wav', 'the existing Turkish cache file keeps its name');
  assert.equal(feedbackTexts('en').ack, 'OK, on it.');
  assert.equal(feedbackTexts('de-DE').wait, 'One moment.', 'unknown language -> English');
  assert.equal(feedbackTextsFor({ language: 'tr' }).wait, 'Bir saniye.');
  // voice command answers use the injected texts
  const soylenen = [];
  const kanal = { bagli: true, cik: () => {}, gel: async () => ({ ok: true }) };
  const k = new SesKomutlari({ kanal, cevapla: async (kaynak, m) => { soylenen.push(m); }, metinler: { leavingVoice: feedbackTexts('en').leavingVoice } });
  await k.isle?.({ kaynak: 'ses', kalan: 'sesten cik', hamMetin: 'sesten çık', userId: 'u1' }).catch(() => {});
  assert.equal(k.metinler.leavingVoice, 'OK, leaving the voice channel.');
  assert.equal(new SesKomutlari({ kanal, cevapla: async () => {} }).metinler.leavingVoice, 'Tamam, sesten çıkıyorum.', 'default stays Turkish');
});
