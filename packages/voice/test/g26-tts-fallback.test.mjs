// Task 26 (class 9): the local TTS server must not silently send reply text to the online edge-tts service when the
// local engine cannot load or fails. Default: error (the bridge answers in text); MCMATE_TTS_EDGE_FALLBACK=1 restores
// the automatic fallback. Runs the real server module with fake engines (no numpy, no model, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { TTS_SERVIS_ADI } from '../src/tts-manager.js';

const yol = (g) => fileURLToPath(new URL(g, import.meta.url));
const py = process.platform === 'win32' ? ['py', ['-3']] : ['python3', []];
// Private tree: tts/sunucu.py; open-source tree: tts/server.py (oss/manifest.json). The script is a SOURCE file of both
// layouts, so its absence is never normal: with MCMATE_TEST_REQUIRE_BUILD=1 (CI) the test FAILS instead of skipping.
// An empty TTS_SUNUCU_YOLU counts as "not set" (before: it silently skipped the test).
const adaylar = ['../tts/sunucu.py', '../tts/server.py'].map(yol);
const sunucuYolu = process.env.TTS_SUNUCU_YOLU || adaylar.find((f) => fs.existsSync(f));
const zorunlu = process.env.MCMATE_TEST_REQUIRE_BUILD === '1';
const pythonVar = spawnSync(py[0], [...py[1], '--version'], { stdio: 'ignore' }).status === 0;
const atla = !sunucuYolu ? (zorunlu ? false : 'TTS server file not found (MCMATE_TEST_REQUIRE_BUILD=1 makes this a failure)') : !pythonVar ? 'Python not available' : false;
const sunucuGerekli = () => { if (!sunucuYolu) assert.fail(`TTS server script not found (tried ${adaylar.join(', ')}); MCMATE_TEST_REQUIRE_BUILD=1 requires it`); };

test('class 9: local TTS failure does not fall back to online edge-tts unless MCMATE_TTS_EDGE_FALLBACK=1', { skip: atla }, () => {
  sunucuGerekli();
  const r = spawnSync(py[0], [...py[1], '-I', yol('./g26-tts-fallback-harness.py'), sunucuYolu], { encoding: 'utf8', env: { ...process.env, MCMATE_TTS_EDGE_FALLBACK: '' } });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  // local engine cannot load: the server refuses to start instead of serving through the online engine
  assert.deepEqual(o.loadFail_default, { started: false, edgeCalls: 0 });
  assert.deepEqual(o.loadFail_optIn, { started: true, engine: 'edge' }, 'opt-in reproduces the old behaviour');
  // local engine fails for one request: error, no online call; an explicitly requested edge voice still works
  assert.equal(o.synthFail_default.first, 'ema');
  assert.match(o.synthFail_default.afterFailure, /^error:/);
  assert.equal(o.synthFail_default.edgeCallsAfterFailure, 0, 'the failed local request did not go online');
  assert.equal(o.synthFail_default.explicitEdge, 'edge');
  assert.equal(o.synthFail_default.explicitVoice, 'edge');
  assert.equal(o.synthFail_default.edgeCalls, 2, 'only the two explicit requests reached the online engine');
  assert.deepEqual(o.synthFail_optIn, { afterFailure: 'edge', edgeCalls: 1 });
  assert.deepEqual(o.explicitEdgeEngine, { started: true, engine: 'edge' }, '--motor edge is an explicit choice');
  assert.equal(o.envDefault, false);
  assert.equal(o.envOptIn, true);
  assert.equal(o.service, TTS_SERVIS_ADI, 'server and bridge agree on the /health identity');
});
