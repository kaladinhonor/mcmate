// Task 26, wave 3 (K6): the two TTS server tests must not skip silently when the server script is missing.
// With MCMATE_TEST_REQUIRE_BUILD=1 (CI) a missing script is a FAILURE; without it the test is skipped with the reason.
// Each test file is copied into an empty temporary tree (no tts/ folder there) and run with `node --test`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const burada = path.dirname(fileURLToPath(import.meta.url));

/** Runs a copy of `dosya` in a tree without the TTS script. Returns the exit code and the reporter output. */
function kos(dosya, env) {
  const kok = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-reqbuild-'));
  fs.mkdirSync(path.join(kok, 'test'), { recursive: true });
  fs.mkdirSync(path.join(kok, 'src'), { recursive: true });
  fs.copyFileSync(path.join(burada, dosya), path.join(kok, 'test', dosya));
  // the only project import of g26-tts-fallback.test.mjs (a constant); a stand-in keeps the copy self-contained
  fs.writeFileSync(path.join(kok, 'src', 'tts-manager.js'), "export const TTS_SERVIS_ADI = 'stand-in';\n");
  const temiz = { ...process.env };
  for (const k of Object.keys(temiz)) if (/^NODE_TEST|^TTS_SUNUCU_YOLU$|^MCMATE_TEST_REQUIRE_BUILD$/.test(k)) delete temiz[k];
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join('test', dosya)], { cwd: kok, encoding: 'utf8', env: { ...temiz, ...env }, timeout: 60_000 });
  fs.rmSync(kok, { recursive: true, force: true });
  return { kod: r.status, cikti: `${r.stdout}\n${r.stderr}` };
}

for (const dosya of ['tts-guard-g20.test.mjs', 'g26-tts-fallback.test.mjs']) {
  test(`K6: ${dosya} without the TTS script: skipped by default, FAILS with MCMATE_TEST_REQUIRE_BUILD=1`, () => {
    const yumusak = kos(dosya, {});
    assert.equal(yumusak.kod, 0, yumusak.cikti);
    assert.match(yumusak.cikti, /# skipped 1/);
    assert.match(yumusak.cikti, /TTS server file not found/, 'the skip names its reason');
    const sert = kos(dosya, { MCMATE_TEST_REQUIRE_BUILD: '1' });
    assert.notEqual(sert.kod, 0, 'CI: a missing script is a red test (before: skipped 1, pass 0, exit 0)');
    assert.match(sert.cikti, /# fail 1/);
    assert.match(sert.cikti, /TTS server script not found/);
    assert.match(sert.cikti, /# skipped 0/);
    // an empty override is "not set", not "skip" (the reproduction of the counter-verification)
    const bos = kos(dosya, { MCMATE_TEST_REQUIRE_BUILD: '1', TTS_SUNUCU_YOLU: '' });
    assert.notEqual(bos.kod, 0, 'TTS_SUNUCU_YOLU= no longer turns the test into a skip');
  });
}
