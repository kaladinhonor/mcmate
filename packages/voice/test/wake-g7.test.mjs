// Görev 7 md.7: "bot"/"botum" tek başına uyandırmaz; botun adıyla aynı cümlede ayıklanır; kısa "bot dur" istisna.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { karar, yalnizUyandirma } from '../src/event.js';
import { uyandirmaCikar } from '../src/text.js';
import { VARSAYILAN_AYARLAR, birincilUyandirma, ikincilUyandirma } from '../src/config.js';

test('md.7: bot tek başına uyandırmaz; botun adıyla uyanır ve bot ayıklanır; "bot dur" istisna (pencere açmaz)', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ses-uy-'));
  try {
    // bot birincil listeye yazılmış olsa bile filtrelenir; ikinciller ayarlanmamışsa varsayılan (bot, botum)
    const ay = { ...VARSAYILAN_AYARLAR, oyunAdiYolu: path.join(d, 'yok.txt'), settings: { voice: { wakeWords: ['botley', 'botlei', 'bot ley', 'bot', 'botum'] } } };
    const B = birincilUyandirma(ay, {});
    const I = ikincilUyandirma(ay);
    assert.deepEqual(B, ['botley', 'botlei', 'bot ley']);
    assert.deepEqual(I, ['bot', 'botum']);
    assert.ok(birincilUyandirma(ay, { MCMATE_BOT_NAME_WAKES: '1' }).includes('bot'), 'eski davranış anahtarı');
    let t = 0;
    const p = { son: new Map(), icinde(u) { return this.son.has(u) && t - this.son.get(u) <= 20000; }, yenile(u) { this.son.set(u, t); } };
    for (const s of ['bot buraya gel', 'botum nerdesin', 'bota söyle odun getirsin', 'bot', 'botcuğum gel'])
      assert.equal(karar(s, 'u1', B, p, I).yonelik, false, s);
    assert.equal(p.icinde('u1'), false, 'pencere açılmadı');
    const k = karar('botley botum buraya gel', 'u1', B, p, I);
    assert.equal(k.yonelik, true);
    assert.equal(k.kelime, 'botley');
    assert.equal(uyandirmaCikar('botley botum buraya gel', [...B, ...I]), 'buraya gel');
    assert.equal(yalnizUyandirma('botley botum', [...B, ...I]), true);
    // "bot dur" istisnası
    t = 100000;
    assert.equal(karar('bot dur', 'u2', B, p, I).yonelik, true);
    assert.equal(karar('bota dur!', 'u2', B, p, I).yonelik, true);
    assert.equal(p.icinde('u2'), false, 'bot dur pencere açmaz');
    assert.equal(karar('bot dur bakalım ne var', 'u2', B, p, I).yonelik, false);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('md.7: ikincil kelimeler voice.secondaryWakeWords ayarından; hepsi ikincilse botun adı varyantları', () => {
  const ay = { ...VARSAYILAN_AYARLAR, oyunAdiYolu: '/yok/oyun-adi.txt', settings: { botName: 'Botley', voice: { wakeWords: ['bot'], secondaryWakeWords: ['bot', 'botcuk'] } } };
  assert.deepEqual(ikincilUyandirma(ay), ['bot', 'botcuk']);
  assert.ok(birincilUyandirma(ay, {}).includes('botley'));
  assert.ok(!birincilUyandirma(ay, {}).includes('bot'));
  assert.deepEqual(ikincilUyandirma({ ...ay, settings: { voice: { secondaryWakeWords: [] } } }), []);
  assert.deepEqual(birincilUyandirma({ ...VARSAYILAN_AYARLAR, oyunAdiYolu: '/yok/oyun-adi.txt', settings: {} }, {}), []);
});
