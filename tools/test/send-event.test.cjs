// Gorev 7 O10: tools/send-event.cjs (anahtar bulma, baslik, sahte ses istegi govdesi). Ag: yalniz yerel sahte sunucu.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const O = require('../send-event.cjs');

test('olay-gonder: anahtar sirasi (dosya > ortam), baslik, ses istegi govdesi, ag hatasinda atmaz', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'olay-gonder-'));
  const dosya = path.join(d, 'olay-anahtari');
  assert.equal(O.anahtarBul({ env: {}, dosya }), null);
  assert.equal(O.anahtarBul({ env: { MCMATE_EVENT_KEY: 'k'.repeat(32) }, dosya }), 'k'.repeat(32));
  // Gorev 31: the older name still works for one release; the new name wins.
  assert.equal(O.anahtarBul({ env: { MCAI_OLAY_ANAHTARI: 'k'.repeat(32) }, dosya }), 'k'.repeat(32));
  assert.equal(O.anahtarBul({ env: { MCMATE_EVENT_KEY: 'n'.repeat(32), MCAI_OLAY_ANAHTARI: 'k'.repeat(32) }, dosya }), 'n'.repeat(32));
  assert.equal(O.varsayilanUrl({ MCMATE_EVENT_URL: 'http://127.0.0.1:1/event', MCAI_OLAY_URL: 'http://127.0.0.1:2/event' }), 'http://127.0.0.1:1/event');
  assert.equal(O.varsayilanUrl({ MCAI_OLAY_URL: 'http://127.0.0.1:2/event' }), 'http://127.0.0.1:2/event');
  fs.writeFileSync(dosya, 'd'.repeat(48));
  assert.equal(O.anahtarBul({ env: { MCMATE_EVENT_KEY: 'k'.repeat(32) }, dosya }), 'd'.repeat(48));
  const g = O.istekGovdesi('ses', 'Alice', 'botley odun getir', { discordId: '888888888888888888', istekId: 'abcd1234' });
  assert.deepEqual(g, { source: 'discord_voice', user: 'Alice', discordId: '888888888888888888', text: 'botley odun getir', priority: 'now', kaynak: 'stt', neden: 'uyandirma', istekId: 'abcd1234' });
  assert.equal(O.istekGovdesi('yazi', 'X', 't', { discordId: '888888888888888888' }).source, 'discord_text');
  assert.throws(() => O.istekGovdesi('ses', 'YokBoyleBiri', 't', { discordId: null }), /discordId/);
  const gelen = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      gelen.push({ h: req.headers, b: JSON.parse(b) });
      res.writeHead(req.headers['x-mcmate-event-key'] === 'd'.repeat(48) ? 202 : 401, { 'content-type': 'application/json' });
      res.end('{"ok":true,"id":"x"}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/event`;
  const r = await O.olayGonder(g, { url, anahtar: 'd'.repeat(48) });
  assert.equal(r.ok, true);
  assert.equal(r.status, 202);
  assert.equal(r.veri.id, 'x');
  assert.equal(gelen[0].h['x-mcai-olay'], 'd'.repeat(48), 'Gorev 31: the older header name too, for a supervisor one release older');
  const r2 = await O.olayGonder(g, { url, anahtar: null });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 401);
  assert.equal(gelen[1].h['x-mcmate-event-key'], undefined);
  assert.equal(gelen[1].h['x-mcai-olay'], undefined);
  srv.close();
  const r3 = await O.olayGonder(g, { url: 'http://127.0.0.1:9/event', anahtar: null, zamanAsimiMs: 500 });
  assert.equal(r3.ok, false);
  assert.equal(r3.status, 0);
});
