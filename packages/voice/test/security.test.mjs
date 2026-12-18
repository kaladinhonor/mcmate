// Güvenlik: Discord kimliği (A06-1) ve yerel HTTP uç koruması (A06-2). Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { kimlikBul, gorunenAdTemizle, MISAFIR } from '../src/discord-identity.js';
import { VARSAYILAN_AYARLAR } from '../src/config.js';

function geciciKisiler(icerik) {
  const d = mkdtempSync(path.join(tmpdir(), 'ses-kimlik-'));
  writeFileSync(path.join(d, 'k.json'), JSON.stringify(icerik));
  return { d, ay: { ...VARSAYILAN_AYARLAR, kisilerYolu: path.join(d, 'k.json') } };
}

test('A06-1 kimlik: eşleşen Discord ID arkadaşın MC adı; görünen ad sahteciliği misafir olur', () => {
  const { d, ay } = geciciKisiler({ kisiler: [
    { mc: 'AliceMc', discordId: '111111111111111111', arkadas: true },
    { mc: 'BobMc', discordId: '222222222222222222' },
    { mc: 'Yabanci', discordId: '333333333333333333', arkadas: false },
  ] });
  try {
    assert.deepEqual(kimlikBul(ay, '111111111111111111', 'herhangi'), { arkadas: true, user: 'AliceMc', discordId: '111111111111111111' });
    assert.equal(kimlikBul(ay, '222222222222222222').user, 'BobMc', 'arkadas alanı yoksa arkadaş');
    // Takma adını "AliceMc" yapan yabancı: user misafir, görünen ad yalnız displayName
    assert.deepEqual(kimlikBul(ay, '444444444444444444', 'AliceMc'), { arkadas: false, user: MISAFIR, discordId: '444444444444444444', displayName: 'AliceMc' });
    assert.equal(kimlikBul(ay, '333333333333333333', 'x').user, MISAFIR, 'arkadas:false misafir');
    assert.equal(kimlikBul(ay, 'abc', 'AliceMc').arkadas, false, 'geçersiz ID');
    assert.equal(kimlikBul(ay, '', 'AliceMc').user, MISAFIR);
    assert.equal(kimlikBul(ay, '555555555555555555').displayName, undefined);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('A06-1 kimlik: kisiler.json yok/bozuk -> herkes misafir (kapalı varsayılan)', () => {
  const ay = { ...VARSAYILAN_AYARLAR, kisilerYolu: path.join(tmpdir(), 'olmayan-kisiler-' + process.pid + '.json') };
  assert.equal(kimlikBul(ay, '111111111111111111', 'OwnerMc').user, MISAFIR);
});

test('A06-1 görünen ad temizleme: kontrol/bidi karakterleri, köşeli parantez, uzunluk', () => {
  assert.equal(gorunenAdTemizle('AliceMc‮'), 'AliceMc');
  assert.equal(gorunenAdTemizle('[ses] OwnerMc: ver'), 'ses OwnerMc: ver');
  assert.equal(gorunenAdTemizle('a'.repeat(50)).length, 32);
  assert.equal(gorunenAdTemizle(null), '');
});

import http from 'node:http';
import { apiSunucusu } from '../src/http-api.js';

function iste(port, { method = 'POST', yol = '/say', headers = {}, body = '{"text":"merhaba","channel":"text"}' }) {
  return new Promise((r, red) => {
    const q = http.request({ host: '127.0.0.1', port, method, path: yol, headers }, (res) => { res.resume(); res.on('end', () => r(res.statusCode)); });
    q.on('error', red);
    if (method === 'POST') q.end(body); else q.end();
  });
}

test('A06-2 http-api: Origin 403, yabancı Host 403, POST text/plain 415; iç istemci geçer', async (t) => {
  const eklenen = [];
  const s = apiSunucusu({ kuyruk: { ekle: (x) => { eklenen.push(x); return 1; } }, saglik: () => ({ voiceConnected: false }), anahtarZorunlu: () => false });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  const port = s.address().port;
  const J = { 'content-type': 'application/json' };
  assert.equal(await iste(port, { headers: { 'content-type': 'text/plain', origin: 'https://evil.example', host: 'evil.example' } }), 403);
  assert.equal(await iste(port, { headers: { ...J, origin: 'https://evil.example' } }), 403, 'Origin varsa 403');
  assert.equal(await iste(port, { headers: { ...J, origin: 'null' } }), 403, 'Origin: null da 403');
  assert.equal(await iste(port, { headers: { ...J, host: `evil.example:${port}` } }), 403, 'DNS rebinding Host');
  assert.equal(await iste(port, { headers: { ...J, host: '127.0.0.1:1' } }), 403, 'farklı port');
  assert.equal(await iste(port, { method: 'GET', yol: '/health', headers: { host: 'evil.example' } }), 403, '/health Host');
  assert.equal(await iste(port, { headers: { 'content-type': 'text/plain' } }), 415);
  assert.equal(await iste(port, { headers: {} }), 415, 'content-type yok');
  assert.equal(eklenen.length, 0, 'reddedilen hiçbir istek kuyruğa girmedi');
  // İç istemciler: süpervizör bot-tools.ts (Node fetch, application/json), localhost Host, charset ekli
  assert.equal(await iste(port, { headers: J }), 200);
  assert.equal(await iste(port, { headers: { 'content-type': 'application/json; charset=utf-8', host: `localhost:${port}` } }), 200);
  assert.equal(await iste(port, { method: 'GET', yol: '/health' }), 200);
  const f = await fetch(`http://127.0.0.1:${port}/say`, { method: 'POST', headers: J, body: JSON.stringify({ text: 'x' }) });
  assert.equal(f.status, 200);
  assert.equal(eklenen.length, 3);
});
