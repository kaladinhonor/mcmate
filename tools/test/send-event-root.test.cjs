// Gorev 20 A1 (ses kismi): tools/send-event.cjs anahtar yolu, kopru ve supervizorle ayni kokten
// (MCMATE_ROOT > MCAI_KOK > depo koku), eski OSS yeri packages/.runtime de okunur, en yeni dosya kazanir.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const O = require('../send-event.cjs');

function yaz(f, s, yasMs = 0) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, s);
  if (yasMs) { const t = new Date(Date.now() - yasMs); fs.utimesSync(f, t, t); }
}

test('send-event: kok MCMATE_ROOT > MCAI_KOK; anahtar adaylari kok/.runtime ve eski packages/.runtime', () => {
  const a = path.resolve(os.tmpdir(), 'se-a'), b = path.resolve(os.tmpdir(), 'se-b');
  assert.equal(O.kokBul({ MCMATE_ROOT: a, MCAI_KOK: b }), a);
  assert.equal(O.kokBul({ MCAI_KOK: b }), b);
  assert.deepEqual(O.anahtarAdaylari(a), [path.join(a, '.runtime', 'olay-anahtari'), path.join(a, 'packages', '.runtime', 'olay-anahtari')]);
});

test('send-event: MCMATE_ROOT altindaki anahtar bulunur; en yeni gecerli dosya kazanir', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'se-kok-'));
  try {
    assert.equal(O.anahtarBul({ env: { MCMATE_ROOT: d } }), null);
    yaz(path.join(d, 'packages', '.runtime', 'olay-anahtari'), 'p'.repeat(40), 60_000);
    assert.equal(O.anahtarBul({ env: { MCMATE_ROOT: d } }), 'p'.repeat(40), 'eski OSS yeri');
    yaz(path.join(d, '.runtime', 'olay-anahtari'), 'r'.repeat(40));
    assert.equal(O.anahtarBul({ env: { MCMATE_ROOT: d } }), 'r'.repeat(40), 'kokteki yeni anahtar');
    yaz(path.join(d, '.runtime', 'olay-anahtari'), 'bozuk');
    assert.equal(O.anahtarBul({ env: { MCMATE_ROOT: d } }), 'p'.repeat(40), 'gecersiz dosya atlanir');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
