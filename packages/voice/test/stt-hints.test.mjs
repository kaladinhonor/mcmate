// STT ipucu (hotword) listesi ve düzeltme sözlüğü (A07-1, KARARLAR.md:80). Model yüklemez. Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ipucuKelimeleri, ifadeTokenla, hotwordDosyasiYaz, kisilerdenAdlar, tokenKumesi } from '../src/hints.js';
import { sttDuzelt } from '../src/text.js';
import { sttCorrections } from '../src/settings.js';
import { modelYollari } from '../src/stt.js';

test('ipucu kelimeleri: kısa, rakamlı ve tekrar eden kelimeler atlanır', () => {
  assert.deepEqual(ipucuKelimeleri({ temel: ['Botley', 'creeper', 'üs', 'botley'], arkadaslar: ['Alice', 'Bob', 'Owner'], botAdlari: ['al1ce', 'bob miner'] }),
    ['botley', 'creeper', 'alice', 'owner', 'bob miner']);
});

test('ipucu tokenlama: açgözlü + ilk token kısa seçeneği; bölünemeyen atlanır', () => {
  const vocab = new Set(['▁', '▁bo', '▁bot', 't', 'le', 'y', 'c', 're', 'e', 'p', 'er', '▁ke', 'l', 's', 'o']);
  assert.deepEqual(ifadeTokenla('Botley', vocab), ['▁bot le y', '▁bo t le y']);
  assert.deepEqual(ifadeTokenla('creeper', vocab), ['▁ c re e p er']);
  assert.deepEqual(ifadeTokenla('xyz', vocab), []);
  const d = mkdtempSync(path.join(tmpdir(), 'ses-ipucu-'));
  try {
    writeFileSync(path.join(d, 'tokens.txt'), [...vocab].map((t, i) => `${t} ${i}`).join('\n'));
    const r = hotwordDosyasiYaz({ kelimeler: ['botley', 'creeper', 'xyz'], tokensYolu: path.join(d, 'tokens.txt'), hedefYol: path.join(d, 'alt', 'hw.txt') });
    assert.deepEqual(r.atlanan, ['xyz']);
    assert.equal(readFileSync(r.yol, 'utf8'), '▁bot le y\n▁bo t le y\n▁ c re e p er\n');
    writeFileSync(path.join(d, 'k.json'), JSON.stringify({ kisiler: [{ mc: 'AliceMc', gercekAd: 'Alice' }, { mc: 'OwnerMc', gercekAd: 'Owner' }] }));
    assert.deepEqual(kisilerdenAdlar(path.join(d, 'k.json')), ['Alice', 'Owner']);
    assert.deepEqual(kisilerdenAdlar(path.join(d, 'yok.json')), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('ipucu: seda-v0.2 tokens.txt ile A07 ölçüm listesi (hw-b; bot adı test adıyla) birebir üretilir', { skip: !existsSync(modelYollari('seda-v0.2').tokens) && 'model yok' }, () => {
  const vocab = tokenKumesi(modelYollari('seda-v0.2').tokens);
  const satir = ipucuKelimeleri({ temel: ['botley', 'creeper', 'netherite', 'redstone', 'enderman', 'ender'] }).flatMap((k) => ifadeTokenla(k, vocab));
  assert.deepEqual(satir.sort(), ['▁bo t le y', '▁ c re e p er', '▁ne t h er i te', '▁ re d s t o ne', '▁en de r ma n', '▁en de r'].sort());
});

test('düzeltme sözlüğü: sesçe benzer -> doğru terim, ek korunur, Türkçe kelimelere dokunmaz', () => {
  assert.equal(sttDuzelt('botley neterite kılıcını sakın atma'), 'botley netherite kılıcını sakın atma');
  assert.equal(sttDuzelt('Netarit kazma yap.'), 'netherite kazma yap.');
  assert.equal(sttDuzelt('caladin restone ve kömür topla'), 'caladin redstone ve kömür topla');
  assert.equal(sttDuzelt('griper geliyor kaç'), 'creeper geliyor kaç');
  // Kişi adları kodda değil: ayarların people[].sttAliases listesi (settings.js sttCorrections) ek sözlük olarak verilir
  const ek = sttCorrections({ people: [{ minecraftName: 'BobMc', sttAliases: ['bobi', 'bobmik'] }, { minecraftName: 'AliceMc', sttAliases: ['alis', 'Alis'] }, { minecraftName: 'CarolMc' }] });
  assert.deepEqual(Object.keys(ek), ['BobMc', 'AliceMc']);
  assert.equal(sttDuzelt('bobiye yardım et', ek), "BobMc'ye yardım et");
  assert.equal(sttDuzelt('alisin yanına git', ek), "AliceMc'in yanına git");
  assert.equal(sttDuzelt('griper geliyor kaç', ek), 'creeper geliyor kaç', 'genel terimler ek sözlükle de düzelir');
  assert.equal(sttDuzelt('bobiye yardım et'), 'bobiye yardım et', 'ayarsız kişi düzeltmesi yok');
  for (const s of ['üstse dön', 'bobicik', 'sahidin yanına git', 'elmas kazma', '']) assert.equal(sttDuzelt(s, ek), s);
});
