// Görev 20 A14(3): TTS sunucusu tarayıcı kaynaklı (Origin/Host/Content-Type) istekleri reddeder, eşzamanlılığı sınırlar.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const yol = (g) => fileURLToPath(new URL(g, import.meta.url));
const py = process.platform === 'win32' ? ['py', ['-3']] : ['python3', []];

function istek(port, { headers = {}, body = '{"text":"merhaba"}', host } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/tts', headers: { host: host ?? `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
    r.end(body);
  });
}

// Private tree: tts/sunucu.py; open-source tree: tts/server.py (oss/manifest.json). The script is a SOURCE file of both
// layouts, so its absence is never normal: with MCMATE_TEST_REQUIRE_BUILD=1 (CI) the test FAILS instead of skipping.
// An empty TTS_SUNUCU_YOLU counts as "not set" (before: it silently skipped the test).
const adaylar = ['../tts/sunucu.py', '../tts/server.py'].map(yol);
const sunucuYolu = process.env.TTS_SUNUCU_YOLU || adaylar.find((f) => fs.existsSync(f));
const zorunlu = process.env.MCMATE_TEST_REQUIRE_BUILD === '1';
const pythonVar = spawnSync(py[0], [...py[1], '--version'], { stdio: 'ignore' }).status === 0;
const atla = !sunucuYolu ? (zorunlu ? false : 'TTS server file not found (MCMATE_TEST_REQUIRE_BUILD=1 makes this a failure)') : !pythonVar ? 'Python not available' : false;
const sunucuGerekli = () => { if (!sunucuYolu) assert.fail(`TTS server script not found (tried ${adaylar.join(', ')}); MCMATE_TEST_REQUIRE_BUILD=1 requires it`); };

test('A14(3) tts sunucusu: Origin/Host/Content-Type denetimi, 2 eşzamanlı sınırı (3. istek 503)', { skip: atla }, async (t) => {
  sunucuGerekli();
  const p = spawn(py[0], [...py[1], yol('./tts-guard-harness.py'), sunucuYolu], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => p.kill());
  const port = await new Promise((res, rej) => { p.stdout.once('data', (d) => res(Number(String(d).trim()))); p.on('error', rej); p.on('exit', () => rej(new Error('harness çıktı'))); });
  assert.equal(await istek(port), 200, 'normal istek');
  assert.equal(await istek(port, { headers: { origin: 'http://evil.example' } }), 403, 'Origin başlıklı istek');
  assert.equal(await istek(port, { host: 'evil.example' }), 403, 'yabancı Host (DNS rebinding)');
  assert.equal(await istek(port, { headers: { 'content-type': 'text/plain' } }), 415, 'basit POST (text/plain)');
  const yavas = '{"text":"yavas"}';
  const [a, b] = [istek(port, { body: yavas }), istek(port, { body: yavas })];
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await istek(port, { body: yavas }), 503, '3. eşzamanlı istek reddedilir');
  assert.deepEqual(await Promise.all([a, b]), [200, 200]);
});
