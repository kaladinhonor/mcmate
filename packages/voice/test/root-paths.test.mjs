// Görev 20 A1 (ses kısmı) + A45(4): kök dizin çözümü (MCMATE_ROOT > MCAI_KOK > depo kökü arama; özel ve OSS
// `packages/voice` yerleşimi), oyun-adi.txt / discord.env / olay anahtarı yollarının süpervizörle aynı kökten türemesi,
// Discord token'ının ortamdan okunması. Gerçek kurulum dosyalarına dokunmaz (geçici klasörler). Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findCheckoutRoot, rootDir, findSettingsFile } from '../src/settings.js';
import { ayarlariYukle, tokenOku, VARSAYILAN_AYARLAR } from '../src/config.js';
import { olayAnahtari, anahtarAdaylari } from '../src/event.js';

function gecici() {
  return mkdtempSync(path.join(tmpdir(), 'ses-kok-'));
}
function dosya(yol, icerik = '{}') {
  mkdirSync(path.dirname(yol), { recursive: true });
  writeFileSync(yol, icerik);
}

test('A1 kök: OSS düzeni (packages/voice/src) depo kökünü bulur, packages/ değil', () => {
  const d = gecici();
  try {
    dosya(path.join(d, 'packages', 'supervisor', 'package.json'));
    dosya(path.join(d, 'packages', 'voice', 'src', 'settings.js'), '');
    assert.equal(findCheckoutRoot(path.join(d, 'packages', 'voice', 'src', 'settings.js')), d);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('A1 kök: özel düzen (ses/src) depo kökünü bulur', () => {
  const d = gecici();
  try {
    dosya(path.join(d, 'supervisor', 'package.json'));
    assert.equal(findCheckoutRoot(path.join(d, 'ses', 'src', 'settings.js')), d);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('A1 kök: öncelik MCMATE_ROOT > MCAI_KOK > arama', () => {
  const a = path.resolve(tmpdir(), 'kok-a');
  const b = path.resolve(tmpdir(), 'kok-b');
  assert.equal(rootDir({ MCMATE_ROOT: a, MCAI_KOK: b }), a);
  assert.equal(rootDir({ MCAI_KOK: b }), b, 'MCAI_KOK da okunur (süpervizör ve araçlarla aynı kural)');
  assert.equal(rootDir({ MCMATE_ROOT: '  ', MCAI_KOK: b }), b, 'boş MCMATE_ROOT yok sayılır');
});

test('A1: OSS düzeninde ayar dosyası depo kökünden bulunur (köprü herkesi misafir saymaz)', () => {
  const d = gecici();
  try {
    dosya(path.join(d, 'packages', 'supervisor', 'package.json'));
    dosya(path.join(d, 'config.json'), '{"version":1}');
    const kok = findCheckoutRoot(path.join(d, 'packages', 'voice', 'src', 'settings.js'));
    assert.equal(findSettingsFile({}, kok), path.join(d, 'config.json'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('A1: oyun-adi.txt, discord.env ve SORULAR.md yolu ortamdaki kökten (ms-login ve süpervizörle aynı)', () => {
  const d = gecici();
  try {
    const ay = ayarlariYukle(path.join(d, 'yok-ayarlar.json'), { MCMATE_ROOT: d });
    assert.equal(ay.oyunAdiYolu, path.join(d, 'gizli', 'oyun-adi.txt'));
    assert.equal(ay.tokenYolu, path.join(d, 'gizli', 'discord.env'));
    assert.equal(ay.sorularYolu, path.join(d, 'SORULAR.md'));
    const ay2 = ayarlariYukle(path.join(d, 'yok-ayarlar.json'), { MCAI_KOK: d });
    assert.equal(ay2.oyunAdiYolu, path.join(d, 'gizli', 'oyun-adi.txt'));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('A1: olay anahtarı kökteki .runtime\'dan; eski OSS yeri (packages/.runtime) de okunur, en yenisi kazanır', () => {
  const d = gecici();
  try {
    const A = 'a'.repeat(32), B = 'b'.repeat(32);
    assert.deepEqual(anahtarAdaylari(d), [path.join(d, '.runtime', 'olay-anahtari'), path.join(d, 'packages', '.runtime', 'olay-anahtari')]);
    dosya(path.join(d, 'packages', '.runtime', 'olay-anahtari'), B);
    assert.equal(olayAnahtari({ env: {}, kok: d }), B, 'yalnız eski yer varsa o');
    dosya(path.join(d, '.runtime', 'olay-anahtari'), A);
    const eski = new Date(Date.now() - 60_000);
    utimesSync(path.join(d, 'packages', '.runtime', 'olay-anahtari'), eski, eski);
    assert.equal(olayAnahtari({ env: {}, kok: d }), A, 'yeni yazılan kök anahtarı');
    utimesSync(path.join(d, '.runtime', 'olay-anahtari'), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    assert.equal(olayAnahtari({ env: {}, kok: d }), B, 'daha yeni olan kazanır (bayat dosya seçilmez)');
    assert.equal(olayAnahtari({ env: { MCAI_OLAY_ANAHTARI: 'c'.repeat(30) }, kok: path.join(d, 'yok') }), 'c'.repeat(30), 'dosya yoksa ortam');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('A45(4): Discord token ortamdan (channels.discord.tokenEnv, yoksa DISCORD_TOKEN); dosya yedek', () => {
  const d = gecici();
  try {
    const ay = { ...VARSAYILAN_AYARLAR, tokenYolu: path.join(d, 'gizli', 'discord.env'), settings: {} };
    assert.equal(tokenOku(ay, { DISCORD_TOKEN: 'env-token-1' }), 'env-token-1');
    const ay2 = { ...ay, settings: { channels: { discord: { tokenEnv: 'MY_BOT_TOKEN' } } } };
    assert.equal(tokenOku(ay2, { MY_BOT_TOKEN: ' env-token-2 ', DISCORD_TOKEN: 'x' }), 'env-token-2');
    assert.equal(tokenOku(ay, {}), null, 'ne ortam ne dosya');
    dosya(ay.tokenYolu, 'DISCORD_TOKEN="file-token"\n');
    assert.equal(tokenOku(ay, {}), 'file-token', 'ortam yoksa dosya');
    assert.equal(tokenOku({ ...ay, settings: { channels: { discord: { tokenEnv: 'bad name;' } } } }, { 'bad name;': 'x' }), 'file-token', 'geçersiz ortam adı okunmaz');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
