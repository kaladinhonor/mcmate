// Köprü birim/entegrasyon testleri (Discord token'ı gerekmez). Çalıştırma: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { uyandirmaBul, katla, kisalt, hataOranlari } from '../src/text.js';
import { KonusmaPenceresi, karar, olayGovdesi, olayGonder } from '../src/event.js';
import { SoylemeKuyrugu, ttsIste, wavToDiscordPcm } from '../src/speak.js';
import { apiSunucusu } from '../src/http-api.js';
import { CumleBolucu, stereo48kTo16kMono, wavYaz, wavAyristir, s16ToFloat } from '../src/audio-pcm.js';
import { mcAdiBul, uyandirmaKelimeleri, tokenOku, sorulariYaz, VARSAYILAN_AYARLAR, VARSAYILAN_UYANDIRMA } from '../src/config.js';

const VARS = ['bot', 'botum'];

test('uyandırma: temel ve büyük/küçük harf', () => {
  assert.equal(uyandirmaBul('Bot, buraya gel', VARS), 'bot');
  assert.equal(uyandirmaBul('BOT gel', VARS), 'bot');
  assert.equal(uyandirmaBul('botum nerdesin', VARS), 'bot'); // ek almış hâli de eşleşir
  assert.equal(uyandirmaBul('BOTUM NERDESİN', VARS), 'bot');
});

test('uyandırma: Türkçe ekler ve kesme işareti', () => {
  for (const s of ['bota söyle', "bot'a söyle", 'botu çağır', 'botla gel', 'botcuğum gel', 'BOTCUĞUM', 'bottan haber', "bot’un evi"]) {
    assert.ok(uyandirmaBul(s, VARS), s);
  }
});

test('uyandırma: yanlış pozitif yok', () => {
  for (const s of ['robot gibi', 'botanik bahçesi', 'kova getir', 'boş ver', 'bota­nikçi', 'botox', '']) {
    assert.equal(uyandirmaBul(s, VARS), null, s);
  }
});

test('uyandırma: ı/i, İ/I ve özel isim', () => {
  const k = ['Kıvılcım'];
  assert.equal(uyandirmaBul('kivilcim gel', k), 'Kıvılcım');
  assert.equal(uyandirmaBul('KIVILCIM buraya', k), 'Kıvılcım');
  assert.equal(uyandirmaBul('Kıvılcıma bak', k), 'Kıvılcım');
  assert.equal(uyandirmaBul('kıvılcın neredesin', k), 'Kıvılcım'); // 1 harf STT hatası (5+ harf)
  assert.equal(uyandirmaBul('İSTANBUL', ['istanbul']), 'istanbul');
  assert.equal(katla('IŞIK İçin ĞÜÇÖ'), 'isik icin guco');
  assert.equal(uyandirmaBul('hey bot ordamısın', ['hey bot']), 'hey bot');
});

test('karar + 20 sn konuşma penceresi', () => {
  let t = 0;
  const p = new KonusmaPenceresi({ sureSn: 20, simdi: () => t });
  assert.deepEqual(karar('bugün hava güzel', 'u1', VARS, p).yonelik, false);
  assert.equal(karar('bot gel buraya', 'u1', VARS, p).neden, 'uyandirma');
  t = 10_000;
  assert.equal(karar('bir de odun getir', 'u1', VARS, p).neden, 'pencere');
  assert.equal(karar('odun getir', 'u2', VARS, p).yonelik, false, 'başka kişi pencerede değil');
  t = 29_000; // A07-6: pencere içindeki söz pencereyi UZATMAZ (uyandırmadan 29 sn sonra kapalı)
  assert.equal(karar('tamam sağol', 'u1', VARS, p).yonelik, false);
  t = 60_000;
  assert.equal(karar('ne yapıyorsun', 'u1', VARS, p).yonelik, false);
});

test('A07-6: bot konuşunca açık pencereler bir kez yenilenir; kapanmış pencere açılmaz', () => {
  let t = 0;
  const p = new KonusmaPenceresi({ sureSn: 20, simdi: () => t });
  karar('bot gel', 'u1', VARS, p);
  t = 5_000; karar('bot bak', 'u2', VARS, p);
  t = 22_000; // u1 kapandı (22 sn), u2 açık (17 sn)
  p.botKonustu();
  t = 40_000; // u2 botun cevabından 18 sn sonra hâlâ açık; u1 açılmadı
  assert.equal(karar('tamam geliyorum', 'u2', VARS, p).neden, 'pencere');
  assert.equal(karar('tamam', 'u1', VARS, p).yonelik, false);
  t = 43_000;
  assert.equal(karar('bir de odun', 'u2', VARS, p).yonelik, false, 'söz pencereyi uzatmadı');
});

test('A07-6: yalnız uyandırma kelimesi (ve dolgu) olan söz modele gitmez', async () => {
  const { yalnizUyandirma } = await import('../src/event.js');
  const K = ['botley', 'bötley', 'bot ley', 'bot', 'botum'];
  for (const s of ['Botley.', 'hey Botley', 'Botley?', 'bot ley', 'ya botley', 'Botum!']) assert.equal(yalnizUyandirma(s, K), true, s);
  for (const s of ['Botley gel', 'hey botley bak', 'botley neredesin', 'botley dur']) assert.equal(yalnizUyandirma(s, K), false, s);
});

test('olay gövdesi biçimi (ARAYUZLER.md)', () => {
  const g = olayGovdesi({ source: 'discord_voice', user: 'AliceMc', discordId: '888888888888888888', text: 'bot gel', priority: 'now' });
  assert.deepEqual(g, { source: 'discord_voice', user: 'AliceMc', discordId: '888888888888888888', text: 'bot gel', priority: 'now' });
  assert.deepEqual(Object.keys(olayGovdesi({ source: 'discord_text', user: 'x', discordId: '12345', text: 'y' })).sort(), ['discordId', 'priority', 'source', 'text', 'user']);
  assert.throws(() => olayGovdesi({ source: 'game', user: 'x', discordId: '12345', text: 'y' }));
  // A06-1: discordId zorunlu; misafir görünen adı ayrı alanda; A07-4 kaynak etiketi
  assert.throws(() => olayGovdesi({ source: 'discord_text', user: 'x', text: 'y' }), /discordId/);
  assert.deepEqual(olayGovdesi({ source: 'discord_voice', user: 'misafir', discordId: '99999', displayName: 'AliceMc', text: 'botley gel', kaynak: 'stt', neden: 'uyandirma' }),
    { source: 'discord_voice', user: 'misafir', discordId: '99999', text: 'botley gel', priority: 'now', displayName: 'AliceMc', kaynak: 'stt', neden: 'uyandirma' });
});

test('kısaltma ~300 karakter', () => {
  const uzun = 'Bu bir cümle. '.repeat(40);
  const k = kisalt(uzun, 300);
  assert.ok(k.length <= 300, k.length);
  assert.ok(k.endsWith('.'));
  const kelimeler = 'kelime '.repeat(100);
  const k2 = kisalt(kelimeler, 300);
  assert.ok(k2.length <= 301 && k2.endsWith('…'));
  assert.equal(kisalt('kısa', 300), 'kısa');
});

test('CER/WER normalizasyonu', () => {
  const r = hataOranlari('Creeper geliyor, kaç!', 'creeper geliyor kaç');
  assert.equal(r.wer, 0);
  assert.equal(r.cer, 0);
  const r2 = hataOranlari('Üsse dönüyorum.', 'üste dönüyorum');
  assert.equal(r2.wer, 0.5);
});

test('cümle bölücü: enerji + sessizlik', () => {
  const olaylar = [];
  const b = new CumleBolucu({ onBaslangic: () => olaylar.push('bas'), onBitis: (s) => olaylar.push(s) });
  const sessiz = new Float32Array(16000 * 0.5);
  const ton = Float32Array.from({ length: 16000 }, (_, i) => 0.2 * Math.sin(2 * Math.PI * 300 * i / 16000));
  b.besle(sessiz); b.besle(ton); b.besle(new Float32Array(16000));
  assert.equal(olaylar[0], 'bas');
  assert.equal(olaylar[1].gecerli, true);
  assert.ok(olaylar[1].konusmaMs >= 980 && olaylar[1].konusmaMs <= 1020, olaylar[1].konusmaMs);
  // kısa tık geçersiz
  const o2 = [];
  const b2 = new CumleBolucu({ onBitis: (s) => o2.push(s) });
  b2.besle(Float32Array.from({ length: 1600 }, () => 0.3)); b2.besle(new Float32Array(16000));
  assert.equal(o2[0].gecerli, false);
});

test('48k stereo -> 16k mono ve WAV gidiş-dönüş', () => {
  const buf = Buffer.alloc(960 * 4);
  for (let i = 0; i < 960; i++) { buf.writeInt16LE(16384, i * 4); buf.writeInt16LE(16384, i * 4 + 2); }
  const m = stereo48kTo16kMono(buf);
  assert.equal(m.length, 320);
  assert.ok(Math.abs(m[0] - 0.5) < 1e-3);
  const w = wavAyristir(wavYaz(m, 16000));
  assert.equal(w.sampleRate, 16000);
  assert.ok(Math.abs(s16ToFloat(w.pcm)[5] - 0.5) < 1e-3);
  const pcm = wavToDiscordPcm(wavYaz(new Float32Array(4800), 48000));
  assert.equal(pcm.length, 4800 * 4, 'mono 48k -> stereo');
  const pcm2 = wavToDiscordPcm(wavYaz(new Float32Array(2400), 24000));
  assert.equal(pcm2.length, 4800 * 4, '24k -> 48k stereo');
});

test('/say kuyruğu: sıra, kanal yönlendirme, hata yedekleri', async () => {
  const cagri = [];
  let bagli = true;
  let ttsHata = false;
  const k = new SoylemeKuyrugu({
    ttsAl: async (t) => { cagri.push(['tts', t]); if (ttsHata) throw new Error('tts kapalı'); return wavYaz(new Float32Array(480), 48000); },
    sesCal: async (pcm) => { cagri.push(['cal', pcm.length]); await new Promise((r) => setTimeout(r, 5)); },
    yaziGonder: async (t) => { cagri.push(['yazi', t]); },
    sesBagli: () => bagli,
    maxKarakter: 300,
  });
  k.ekle({ text: 'bir', channel: 'voice' });
  k.ekle({ text: 'iki', channel: 'text' });
  k.ekle({ text: 'üç', channel: 'both' });
  await k.bosalinca();
  assert.deepEqual(cagri, [['tts', 'bir'], ['cal', 1920], ['yazi', 'iki'], ['tts', 'üç'], ['cal', 1920], ['yazi', 'üç']]);
  cagri.length = 0;
  bagli = false;
  k.ekle({ text: 'bağlı değil', channel: 'voice' });
  await k.bosalinca();
  assert.deepEqual(cagri, [['yazi', 'bağlı değil']]);
  cagri.length = 0; bagli = true; ttsHata = true;
  k.ekle({ text: 'tts bozuk', channel: 'voice' });
  await k.bosalinca();
  assert.deepEqual(cagri, [['tts', 'tts bozuk'], ['yazi', 'tts bozuk']]);
  cagri.length = 0; ttsHata = false;
  k.ekle({ text: 'x'.repeat(50) + ' ' + 'uzun '.repeat(100), channel: 'voice' });
  await k.bosalinca();
  assert.ok(cagri[0][1].length <= 301, 'seslendirilen metin kısaltıldı');
  assert.throws(() => k.ekle({ text: '' }));
  assert.throws(() => k.ekle({ text: 'a', channel: 'radyo' }));
});

function sunucu(isleyici) {
  return new Promise((r) => { const s = http.createServer(isleyici); s.listen(0, '127.0.0.1', () => r(s)); });
}
const gövdeOku = (req) => new Promise((r) => { const p = []; req.on('data', (c) => p.push(c)); req.on('end', () => r(Buffer.concat(p).toString())); });

test('entegrasyon: sahte 47811 + sahte 47813, /say -> TTS -> çal, olay gönderimi', async (t) => {
  const ttsIstekleri = [];
  const sahteTts = await sunucu(async (req, res) => {
    if (req.url === '/tts') {
      ttsIstekleri.push(JSON.parse(await gövdeOku(req)));
      const wav = wavYaz(new Float32Array(48000 / 10), 48000);
      res.writeHead(200, { 'content-type': 'audio/wav', 'x-motor': 'ema' });
      return res.end(wav);
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"engine":"ema"}');
  });
  const olaylar = [];
  const sahteSup = await sunucu(async (req, res) => {
    olaylar.push({ yol: req.url, govde: JSON.parse(await gövdeOku(req)) });
    res.writeHead(202, { 'content-type': 'application/json' }); res.end('{"ok":true,"id":"e1"}');
  });
  const ttsUrl = `http://127.0.0.1:${sahteTts.address().port}`;
  const supUrl = `http://127.0.0.1:${sahteSup.address().port}`;
  const calinan = [], yazilan = [];
  const kuyruk = new SoylemeKuyrugu({
    ttsAl: (text) => ttsIste(ttsUrl, text),
    sesCal: async (pcm) => { calinan.push(pcm.length); },
    yaziGonder: async (x) => { yazilan.push(x); },
  });
  const api = apiSunucusu({ kuyruk, saglik: () => ({ voiceConnected: false, stt: 'seda-v0.2', tts: 'ema' }), anahtarZorunlu: () => false });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  t.after(() => { api.close(); sahteTts.close(); sahteSup.close(); });

  const h = await (await fetch(apiUrl + '/health')).json();
  assert.deepEqual(h, { ok: true, voiceConnected: false, stt: 'seda-v0.2', tts: 'ema' });

  const r = await fetch(apiUrl + '/say', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Elmas kazmayı sandığa koydum.', channel: 'both' }) });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  await kuyruk.bosalinca();
  assert.deepEqual(ttsIstekleri, [{ text: 'Elmas kazmayı sandığa koydum.' }]);
  assert.deepEqual(calinan, [4800 * 4]);
  assert.deepEqual(yazilan, ['Elmas kazmayı sandığa koydum.']);
  const JSON_BASLIK = { 'content-type': 'application/json' };
  assert.equal((await fetch(apiUrl + '/say', { method: 'POST', headers: JSON_BASLIK, body: 'xx' })).status, 400);
  assert.equal((await fetch(apiUrl + '/say', { method: 'POST', headers: JSON_BASLIK, body: '{"text":""}' })).status, 400);
  assert.equal((await fetch(apiUrl + '/say', { method: 'POST', body: '{"text":"x"}' })).status, 415, 'A06-2: text/plain reddedilir');
  assert.equal((await fetch(apiUrl + '/yok')).status, 404);

  const s = await olayGonder(supUrl, olayGovdesi({ source: 'discord_voice', user: 'OwnerMc', discordId: '10001', text: 'bot gel', priority: 'now' }));
  assert.equal(s.ok, true);
  assert.equal(s.status, 202);
  assert.deepEqual(olaylar, [{ yol: '/event', govde: { source: 'discord_voice', user: 'OwnerMc', discordId: '10001', text: 'bot gel', priority: 'now' } }]);
  // süpervizör kapalıyken atmamalı
  const kapali = await olayGonder('http://127.0.0.1:1', { a: 1 }, { zamanAsimiMs: 500 });
  assert.equal(kapali.ok, false);
});

test('ayarlar: kişi eşleme biçimleri, uyandırma kelimeleri, token, SORULAR.md', () => {
  const d = mkdtempSync(path.join(tmpdir(), 'ses-test-'));
  try {
    const ay = { ...VARSAYILAN_AYARLAR, kisilerYolu: path.join(d, 'k.json'), tokenYolu: path.join(d, 'd.env'), sorularYolu: path.join(d, 'S.md'), oyunAdiYolu: path.join(d, 'oyun-adi.txt') };
    assert.equal(mcAdiBul(ay, '42'), null);
    writeFileSync(ay.kisilerYolu, JSON.stringify([{ discordId: '42', mc: 'AliceMc' }]));
    assert.equal(mcAdiBul(ay, '42'), 'AliceMc');
    writeFileSync(ay.kisilerYolu, JSON.stringify({ 43: 'OwnerMc', 44: { mc: 'BobMc' } }));
    assert.equal(mcAdiBul(ay, '43'), 'OwnerMc');
    assert.equal(mcAdiBul(ay, '44'), 'BobMc');
    writeFileSync(ay.kisilerYolu, JSON.stringify({ AliceMc: { discordId: '45', ad: 'Alice' } }));
    assert.equal(mcAdiBul(ay, '45'), 'AliceMc');
    // Ayarların people[] listesi önce gelir; misafir rolü arkadaş değildir
    const people = [{ minecraftName: 'CarolMc', discordId: '46', role: 'friend' }, { minecraftName: 'DaveMc', discordId: '47', role: 'guest' }];
    assert.equal(mcAdiBul({ ...ay, settings: { people } }, '46'), 'CarolMc');
    assert.equal(mcAdiBul({ ...ay, settings: { people } }, '45'), 'AliceMc', 'people[]de yoksa dosyaya bakılır');
    assert.equal(mcAdiBul({ ...VARSAYILAN_AYARLAR, settings: { people } }, '45'), null, 'varsayılan kişi dosyası yok');

    assert.deepEqual(uyandirmaKelimeleri(ay), VARSAYILAN_UYANDIRMA);
    assert.deepEqual(uyandirmaKelimeleri({ ...ay, settings: { voice: { wakeWords: ['kıvılcım', 'bot'] } } }), ['kıvılcım', 'bot']);

    assert.equal(tokenOku(ay), null);
    writeFileSync(ay.tokenYolu, '# yorum\nDISCORD_TOKEN="sahte.deger.123"\n');
    assert.equal(tokenOku(ay), 'sahte.deger.123');

    writeFileSync(ay.sorularYolu, '# SORULAR\n\n## Başka bölüm\nkorunmalı\n');
    assert.equal(sorulariYaz(ay), true);
    assert.equal(sorulariYaz(ay), false, 'ikinci kez eklenmez');
    const icerik = readFileSync(ay.sorularYolu, 'utf8');
    assert.ok(icerik.includes('## Başka bölüm\nkorunmalı'));
    assert.ok(icerik.includes('permissions=3214336'));
    assert.equal(icerik.split('ses-kopru: discord').length, 2);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('G17 EK 3: JSON önbelleği aynı mtime ile yeniden yazılan dosyayı yeniden okur (Windows CI: kaba mtime)', async () => {
  const { utimesSync, statSync } = await import('node:fs');
  const d = mkdtempSync(path.join(tmpdir(), 'ses-mtime-'));
  try {
    const ay = { ...VARSAYILAN_AYARLAR, kisilerYolu: path.join(d, 'k.json') };
    writeFileSync(ay.kisilerYolu, JSON.stringify([{ discordId: '42', mc: 'AliceMc' }]));
    const t = statSync(ay.kisilerYolu).mtime;
    assert.equal(mcAdiBul(ay, '42'), 'AliceMc');
    writeFileSync(ay.kisilerYolu, JSON.stringify({ 43: 'OwnerMc' }));
    utimesSync(ay.kisilerYolu, t, t); // CI'daki durumu taklit: içerik değişti, mtime aynı
    assert.equal(mcAdiBul(ay, '43'), 'OwnerMc');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
