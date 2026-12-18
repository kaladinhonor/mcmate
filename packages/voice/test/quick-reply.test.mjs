// Modelsiz hızlı cevaplar (A6) + bot adı uyandırma varyantları. Sahte 47814 /status ile. Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { niyetBul, durumAl, cevapUret, hizliCevapDene, cevabiKuyrugaAl } from '../src/quick-reply.js';
import { uyandirmaCikar, uyandirmaBul } from '../src/text.js';
import { adVaryantlari, botAdiOku, uyandirmaKelimeleri, VARSAYILAN_AYARLAR } from '../src/config.js';

const K = ['bot', 'botum'];

test('niyet: Türkçe varyantlar (ı/i, büyük harf, ekli uyandırma, dolgu)', () => {
  const ornek = {
    konum: ['Bot neredesin?', 'botum nerdesin', 'BOT NEREDESİN', 'hey bot şu an neredesin', 'bot konumun ne', 'bot koordinatların ne', 'bota soruyorum nerdesin', 'Bot, nerdesiniz?', 'bot bana söyler misin neredesin'],
    eylem: ['bot ne yapıyorsun', 'Bot napıyorsun?', 'bot napiyon', 'BOT NE YAPIYORSUN', 'bot ne iş yapıyorsun', 'bot neyle meşgulsün'],
    envanter: ['bot envanterin', 'bot envanterinde ne var', 'Bot envanterinde neler var?', 'bot çantanda ne var', 'bot neyin var', 'bot envanterini söyle', 'ENVANTERİNDE NE VAR BOT'],
    can: ['bot canın kaç', 'Bot canın ne durumda', 'bot CANIN KAÇ', 'bot can kaç', 'bot kaç canın kaldı', 'bot canin kac'],
    aclik: ['bot açlığın', 'bot açlığın kaç', 'bot aç mısın', 'bot ACLIGIN KAC', 'bot tok musun'],
  };
  for (const [niyet, cumleler] of Object.entries(ornek))
    for (const c of cumleler) assert.deepEqual(niyetBul(c, K), [niyet], c);
  assert.deepEqual(niyetBul('bot canın ve açlığın kaç', K), ['can', 'aclik']);
  assert.deepEqual(niyetBul('bot neredesin ve ne yapıyorsun', K), ['konum', 'eylem']);
  assert.deepEqual(niyetBul('bot durumun ne', K), ['can', 'aclik']);
});

test('niyet: ek istek ya da başka konu içeren cümleler modele gider (null)', () => {
  for (const c of ['bot neredesin buraya gel', 'bot gel buraya', 'bot envanterindeki elmasları sandığa koy', 'bot canın azsa ye',
    'bot Can nerede', 'bot', 'bot ne yapıyorsun öyle durma kaz', 'bot üssün nerede', 'bot ev yap', '', 'neredesin neredesin neredesin neredesin'])
    assert.equal(niyetBul(c, K), null, c);
});

test('uyandırma çıkarma: ekli ve bot adı', () => {
  assert.equal(uyandirmaCikar("Bot'a soruyorum: neredesin?", K), 'soruyorum neredesin');
  assert.equal(uyandirmaCikar('Madenci neredesin', ['bot', 'madenci']), 'neredesin');
  assert.equal(uyandirmaCikar('hey bot neredesin', ['hey bot', 'bot']), 'neredesin');
});

const DURUM = {
  connected: true, username: 'Madenci_42', health: 13.6, food: 5,
  position: { x: 120.7, y: 64, z: -340.2 }, dimension: 'minecraft:overworld', activity: 'resource.mine_ore',
  inventorySummary: [{ name: 'oak_log', count: 12 }, { name: 'stone_pickaxe', count: 1 }, 'torch', { name: 'bread', count: 3 },
    { name: 'cobblestone', count: 64 }, { name: 'iron_ingot', count: 5 }, { name: 'coal', count: 9 }, { name: 'dirt', count: 20 }],
  nearbyPlayers: ['AliceMc'], time: { day: 3, isNight: false },
};

test('cevap: konum, eylem, envanter (ses ≤6 eşya, yazı tam), can, açlık, çevrim dışı', () => {
  const k = cevapUret(['konum'], DURUM);
  assert.equal(k.ses, 'Dünya, X 121, Y 64, Z -340 civarındayım.');
  assert.equal(k.yazi, 'Konum: Dünya X 121 Y 64 Z -340');
  assert.equal(cevapUret(['eylem'], DURUM).ses, 'Şu an şununla uğraşıyorum: resource mine ore.');
  assert.equal(cevapUret(['eylem'], { ...DURUM, activity: 'idle' }).ses, 'Şu an boştayım.');
  assert.equal(cevapUret(['eylem'], { ...DURUM, activity: { skillId: 'navigation.go_to' } }).ses, 'Şu an şununla uğraşıyorum: navigation go to.');
  const e = cevapUret(['envanter'], DURUM);
  assert.equal(e.ses, 'Envanterimde 12 oak log, stone pickaxe, torch, 3 bread, 64 cobblestone, 5 iron ingot ve 2 çeşit daha var.');
  assert.match(e.yazi, /^Envanter \(8 çeşit\): .*9 coal, 20 dirt$/);
  assert.equal(cevapUret(['envanter'], { ...DURUM, inventorySummary: [] }).ses, 'Envanterim boş.');
  assert.equal(cevapUret(['can'], DURUM).ses, 'Canım 20 üzerinden 14.');
  assert.equal(cevapUret(['aclik'], DURUM).ses, 'Açlık barım 20 üzerinden 5, yemem lazım.');
  assert.equal(cevapUret(['can', 'aclik'], DURUM).ses, 'Canım 20 üzerinden 14. Açlık barım 20 üzerinden 5, yemem lazım.');
  assert.equal(cevapUret(['konum'], { connected: false }).ses, 'Şu an oyunda değilim.');
  assert.equal(cevapUret(['konum'], { ...DURUM, position: null }).ses, 'Konumumu şu an okuyamadım.');
  assert.equal(cevapUret(['konum'], { ...DURUM, dimension: 'the_nether' }).ses.startsWith('Nether,'), true);
});

function sahte47814(isleyici) {
  return new Promise((r) => { const s = http.createServer(isleyici); s.listen(0, '127.0.0.1', () => r(s)); });
}

test('entegrasyon: sahte 47814 /status → modelsiz cevap; uç kapalı/hatalı/yavaşsa null (normal yola düş)', async (t) => {
  let istek = 0;
  let mod = 'ok';
  const s = await sahte47814((req, res) => {
    istek++;
    if (req.url !== '/status') { res.writeHead(404); return res.end(); }
    if (mod === '500') { res.writeHead(500); return res.end('x'); }
    if (mod === 'bozuk') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{bozuk'); }
    if (mod === 'yavas') return setTimeout(() => { res.writeHead(200); res.end(JSON.stringify(DURUM)); }, 1500);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(DURUM));
  });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.address().port}`;
  const c = await hizliCevapDene('Bot, neredesin?', { kelimeler: K, durumUrl: url, arkadas: true });
  assert.deepEqual(c.niyetler, ['konum']);
  assert.equal(c.ses, 'Dünya, X 121, Y 64, Z -340 civarındayım.');
  assert.ok(c.ms < 700);
  assert.equal(istek, 1);
  // A06-1: misafire (eşleşmeyen Discord ID) konum verilmez; uca hiç gidilmez. Varsayılan da kapalı.
  assert.equal(await hizliCevapDene('Bot, neredesin?', { kelimeler: K, durumUrl: url, arkadas: false }), null);
  assert.equal(await hizliCevapDene('Bot, neredesin?', { kelimeler: K, durumUrl: url }), null);
  assert.equal(istek, 1);
  // niyet yoksa uca hiç gidilmez
  assert.equal(await hizliCevapDene('bot buraya gel', { kelimeler: K, durumUrl: url, arkadas: true }), null);
  assert.equal(istek, 1);
  for (const m of ['500', 'bozuk', 'yavas']) {
    mod = m;
    const t0 = Date.now();
    assert.equal(await hizliCevapDene('bot canın kaç', { kelimeler: K, durumUrl: url, zamanAsimiMs: 300, arkadas: true }), null, m);
    assert.ok(Date.now() - t0 < 1200, `${m}: zaman aşımı kısa`);
  }
  assert.equal(await durumAl('http://127.0.0.1:1', { zamanAsimiMs: 300 }), null, 'uç kapalı');
});

test('kuyruğa alma: ses = yazı → both; farklı → voice + text; yazılı istek → text', () => {
  const e = [];
  const kuyruk = { ekle: (x) => e.push(x) };
  cevabiKuyrugaAl(kuyruk, { ses: 'Canım 20 üzerinden 14.', yazi: 'Canım 20 üzerinden 14.' });
  cevabiKuyrugaAl(kuyruk, { ses: 'Envanterimde 3 şey var.', yazi: 'Envanter (3 çeşit): a, b, c' });
  cevabiKuyrugaAl(kuyruk, { ses: 'x', yazi: 'Konum: Dünya X 1 Y 2 Z 3' }, 'yazi');
  assert.deepEqual(e, [
    { text: 'Canım 20 üzerinden 14.', channel: 'both' },
    { text: 'Envanterimde 3 şey var.', channel: 'voice' },
    { text: 'Envanter (3 çeşit): a, b, c', channel: 'text' },
    { text: 'Konum: Dünya X 1 Y 2 Z 3', channel: 'text' },
  ]);
});

test('bot adı: oyun-adi.txt okunur; sahibin hesabı ve geçersiz ad yok sayılır; varyantlar uyandırmaya eklenir', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ses-ad-'));
  try {
    const settings = { voice: { wakeWords: ['bot', 'botum'] }, owner: { minecraftName: 'OwnerMc', forbiddenAccounts: ['OtherAlt'] } };
    const ay = { ...VARSAYILAN_AYARLAR, settings, oyunAdiYolu: path.join(d, 'oyun-adi.txt') };
    assert.equal(botAdiOku(ay), null);
    assert.deepEqual(uyandirmaKelimeleri(ay), ['bot', 'botum']);
    for (const yasak of ['OwnerMc', 'ownermc\n', 'OWNERMC', 'otheralt']) {
      writeFileSync(ay.oyunAdiYolu, yasak);
      assert.equal(botAdiOku(ay), null, yasak);
      assert.deepEqual(uyandirmaKelimeleri(ay), ['bot', 'botum'], 'sahibin adı uyandırma kelimesi olmaz');
    }
    // Ayarsız: yasak hesap yok (varsayılan boş), uyandırma kelimeleri varsayılan
    assert.equal(botAdiOku({ ...VARSAYILAN_AYARLAR, oyunAdiYolu: ay.oyunAdiYolu }), 'otheralt');
    writeFileSync(ay.oyunAdiYolu, 'kötü ad');
    assert.equal(botAdiOku(ay), null);
    writeFileSync(ay.oyunAdiYolu, '﻿WiseMiner_07\r\n');
    assert.equal(botAdiOku(ay), 'WiseMiner_07');
    const v = adVaryantlari('WiseMiner_07');
    assert.ok(v.includes('wiseminer_07') && v.includes('wiseminer') && v.includes('wise miner') && v.includes('viseminer') && v.includes('viseminerot'), v.join(','));
    const k = uyandirmaKelimeleri(ay);
    assert.deepEqual(k.slice(0, 2), ['bot', 'botum']);
    for (const c of ['WiseMiner neredesin', 'wise miner gel', 'viseminer buraya', 'wiseminera söyle'])
      assert.ok(uyandirmaBul(c, k), c);
    assert.deepEqual(adVaryantlari('D4rk0N').sort(), ['d4rk0n', 'darkon', 'drkn'].sort());
    assert.deepEqual(adVaryantlari('OwnerMc', ['ownermc']), []);
    // botName ayarı da uyandırır (oyun adı dosyası olmasa bile)
    const ay2 = { ...VARSAYILAN_AYARLAR, settings: { botName: 'Pebble' }, oyunAdiYolu: path.join(d, 'yok.txt') };
    assert.deepEqual(uyandirmaKelimeleri(ay2), ['bot', 'botum', 'pebble']);
    assert.deepEqual(adVaryantlari('a b'), []);
    assert.deepEqual(niyetBul('WiseMiner canın kaç', k), ['can']);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
