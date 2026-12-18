// Release fix 26, class 9 (two places answering the same question differently): voiceReadiness, which
// `mcmate doctor` reads, follows the bridge's rule for cloud endpoint overrides. Before, a cloud arm whose endpoint
// the bridge refuses (and therefore runs locally) was still reported as ready.
// Synthetic key names and values only; no network, no files outside a temporary folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { voiceReadiness } from '../src/model-files.js';
import { saglayiciKur } from '../src/voice-providers/index.js';

const VALUE = ['synthetic', 'value'].join('-');
const PAID = { ELEVENLABS_API_KEY: VALUE };
const FREE = { GEMINI_API_KEY: VALUE, GOOGLE_TTS_API_KEY: VALUE };
const REMOTE_HTTP = 'http://voice.example.test/v1';
const paid = (endpoints) => ({ voice: { provider: 'cloud-paid', wake: { mode: 'text' }, cloud: endpoints ? { endpoints } : {} } });
const free = (endpoints) => ({ voice: { provider: 'cloud-free', wake: { mode: 'text' }, cloud: { acceptFreeTierDataUse: true, ...(endpoints ? { endpoints } : {}) } } });

function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-cloud-ep-'));
  try { fs.mkdirSync(path.join(root, 'packages', 'voice'), { recursive: true }); return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('cloud.ok is key presence by name: the value is never part of the answer', () => withRoot((root) => {
  const missing = voiceReadiness(paid(), root, { env: {} });
  assert.equal(missing.cloud.ok, false);
  assert.deepEqual(missing.cloud.missingKeys, ['ELEVENLABS_API_KEY']);
  const blank = voiceReadiness(paid(), root, { env: { ELEVENLABS_API_KEY: '   ' } });
  assert.equal(blank.cloud.ok, false, 'a blank value is a missing key');
  const ready = voiceReadiness(paid(), root, { env: PAID });
  assert.equal(ready.cloud.ok, true);
  assert.deepEqual(ready.cloud.missingKeys, []);
  assert.deepEqual(ready.cloud.endpointErrors, []);
  assert.equal(JSON.stringify(ready).includes(VALUE), false, 'the key value does not appear anywhere in the result');
  const local = voiceReadiness({ voice: { provider: 'local' } }, root, { env: {} });
  assert.equal(local.cloud.needed, false);
  assert.equal(local.cloud.ok, true);
  assert.deepEqual(local.cloud.endpointErrors, []);
}));

test('a refused endpoint override: that arm is local in the bridge, and the readiness answer says the same', () => withRoot((root) => {
  const settings = paid({ elevenlabs: REMOTE_HTTP });
  // What the bridge decides (no request is sent: the provider object is only built).
  const warnings = [];
  const bridge = saglayiciKur({ ayar: settings, yerel: {}, env: PAID, fetchFn: () => { throw new Error('no network in this test'); }, defterYolu: null, uyar: (m) => warnings.push(m) });
  const health = bridge.saglik();
  assert.equal(bridge.bulutStt, false);
  assert.equal(health.stt, 'yerel');
  assert.equal(health.tts, 'yerel');
  assert.match(warnings.join('\n'), /voice\.cloud\.endpoints\.elevenlabs/);
  // The readiness answer for the same settings and environment.
  const r = voiceReadiness(settings, root, { env: PAID });
  assert.equal(r.cloud.ok, false, 'before: true, while the bridge ran both arms locally');
  assert.equal(r.cloud.stt, health.stt === 'bulut');
  assert.equal(r.cloud.tts, health.tts === 'bulut');
  assert.deepEqual(r.cloud.missingKeys, [], 'the key is there: the endpoint is the reason');
  assert.equal(r.cloud.endpointErrors.length, 1);
  assert.match(r.cloud.endpointErrors[0], /^voice\.cloud\.endpoints\.elevenlabs: plain http/);
  assert.match(String(r.cloud.error), /voice\.cloud\.endpoints\.elevenlabs/);
  assert.match(r.cloud.hint, /runs locally/);
  assert.equal(JSON.stringify(r).includes('voice.example.test'), false, 'the URL itself is not echoed');
  assert.equal(r.stt.needed, true, 'local speech-to-text is what will run');
  assert.equal(r.tts.needed, true, 'local text-to-speech is what will run');
}));

test('per arm: only the arm with the refused endpoint goes local; acceptable overrides change nothing', () => withRoot((root) => {
  const oneArm = voiceReadiness(free({ googleTts: REMOTE_HTTP }), root, { env: FREE });
  assert.equal(oneArm.cloud.stt, true);
  assert.equal(oneArm.cloud.tts, false);
  assert.equal(oneArm.cloud.ok, false);
  assert.match(oneArm.cloud.endpointErrors[0], /^voice\.cloud\.endpoints\.googleTts: /);
  assert.doesNotMatch(oneArm.cloud.hint, /acceptFreeTierDataUse/, 'consent was given: it is not the reason');
  for (const endpoints of [undefined, { elevenlabs: 'https://voice.example.test/v1' }, { elevenlabs: 'http://127.0.0.1:9/v1' }, { elevenlabs: '  ' }, { gemini: REMOTE_HTTP }]) {
    const r = voiceReadiness(paid(endpoints), root, { env: PAID });
    assert.equal(r.cloud.ok, true, JSON.stringify(endpoints ?? null));
    assert.deepEqual(r.cloud.endpointErrors, []);
  }
  const withCredentials = voiceReadiness(paid({ elevenlabs: ['https://user', 'pw@voice.example.test/v1'].join(':') }), root, { env: PAID });
  assert.equal(withCredentials.cloud.ok, false);
  assert.match(withCredentials.cloud.endpointErrors[0], /credentials in the URL/);
  assert.equal(JSON.stringify(withCredentials).includes('pw@'), false);
  // An arm that is local anyway (missing key) is not judged by its endpoint: the missing key is the reason.
  const noKey = voiceReadiness(paid({ elevenlabs: REMOTE_HTTP }), root, { env: {} });
  assert.deepEqual(noKey.cloud.missingKeys, ['ELEVENLABS_API_KEY']);
  assert.deepEqual(noKey.cloud.endpointErrors, []);
}));

test('rollback: MCMATE_VOICE_CLOUD_ALLOW_HTTP=1 accepts plain http here exactly as in the bridge', () => withRoot((root) => {
  const env = { ...PAID, MCMATE_VOICE_CLOUD_ALLOW_HTTP: '1' };
  const r = voiceReadiness(paid({ elevenlabs: REMOTE_HTTP }), root, { env });
  assert.equal(r.cloud.ok, true);
  assert.deepEqual(r.cloud.endpointErrors, []);
  assert.equal(r.cloud.error, null);
}));
