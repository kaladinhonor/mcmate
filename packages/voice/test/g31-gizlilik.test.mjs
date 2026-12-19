// Görev 31 (C5, C6): privacy.coordinates.discord in the voice bridge, and the keyed MCP /status request.
// C5: with the setting false no text the bridge sends to Discord (text channel, DM, command answer, speech) carries
// coordinates, and the model-free "where are you" answer declines instead of reading the position out.
// C6: the bridge's /status request carries the event key (x-mcmate-event-key), so the MCP gives it the full body.
// No network (127.0.0.1 only), no Discord, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cevapUret, durumAl, hizliCevapDene, cevabiKuyrugaAl } from '../src/quick-reply.js';
import { apiSunucusu } from '../src/http-api.js';
import { SoylemeKuyrugu } from '../src/speak.js';
import { wavYaz } from '../src/audio-pcm.js';

/** The module is new in this change: a missing module fails each test instead of the whole file. */
const coords = () => import('../src/coords.js');

const DURUM = {
  connected: true, username: 'Madenci_42', health: 13.6, food: 5,
  position: { x: 120.7, y: 64, z: -340.2 }, dimension: 'minecraft:overworld', activity: 'idle', inventorySummary: [],
};
const KEY = 'k'.repeat(40);
const RAKAM = /\d/;

test('C5 quick reply: coordinates allowed (default) keep the old answer; false declines in text and speech', () => {
  const eski = cevapUret(['konum'], DURUM);
  assert.equal(eski.yazi, 'Konum: Dünya X 121 Y 64 Z -340', 'default unchanged');
  assert.equal(cevapUret(['konum'], DURUM, { coordsDiscord: true }).ses, 'Dünya, X 121, Y 64, Z -340 civarındayım.');
  const tr = cevapUret(['konum'], DURUM, { coordsDiscord: false, dil: 'tr' });
  assert.doesNotMatch(tr.yazi, RAKAM, tr.yazi);
  assert.doesNotMatch(tr.ses, RAKAM, tr.ses);
  assert.match(tr.yazi, /Discord/);
  const en = cevapUret(['konum'], DURUM, { coordsDiscord: false, dil: 'en' });
  assert.match(en.yazi, /Discord/);
  assert.doesNotMatch(en.yazi, RAKAM);
  assert.notEqual(en.yazi, tr.yazi, 'the answer follows the language');
  assert.equal(cevapUret(['konum'], DURUM, { coordsDiscord: false, dil: 'de' }).yazi, en.yazi, 'unknown language: English');
  // other intents are not touched
  assert.equal(cevapUret(['can'], DURUM, { coordsDiscord: false }).ses, 'Canım 20 üzerinden 14.');
  const iki = cevapUret(['konum', 'can'], DURUM, { coordsDiscord: false, dil: 'tr' });
  assert.match(iki.yazi, /Canım 20 üzerinden 14\./);
  assert.doesNotMatch(iki.yazi.split('\n')[0], RAKAM);
});

test('C6 quick reply: the /status request carries the event key header; without a key none', async () => {
  const istekler = [];
  const fetchFn = async (url, o = {}) => { istekler.push({ url, headers: { ...(o.headers ?? {}) } }); return { ok: true, json: async () => DURUM }; };
  assert.ok(await durumAl('http://127.0.0.1:47814', { fetchFn, anahtar: KEY }));
  assert.equal(istekler[0].url, 'http://127.0.0.1:47814/status');
  assert.equal(istekler[0].headers['x-mcmate-event-key'], KEY);
  assert.equal(istekler[0].headers['x-mcai-olay'], KEY, 'G31: the old header too, for an older MCP (one release)');
  await durumAl('http://127.0.0.1:47814/', { fetchFn });
  assert.equal(istekler[1].headers['x-mcmate-event-key'], undefined, 'no key: no header');
  assert.equal(istekler[1].headers['x-mcai-olay'], undefined, 'no key: no header');
  // the full flow passes the key and the privacy choice through
  const c = await hizliCevapDene('bot neredesin', { kelimeler: ['bot'], durumUrl: 'http://127.0.0.1:47814', fetchFn, arkadas: true, anahtar: KEY, coordsDiscord: false, dil: 'en' });
  assert.equal(istekler[2].headers['x-mcmate-event-key'], KEY);
  assert.doesNotMatch(c.yazi, RAKAM);
});

test('C5 coords.js: finds and masks the coordinate shapes; ordinary text is left alone', async () => {
  const { containsCoordinates, maskCoordinates } = await coords();
  for (const s of ['base 120 64 -40', 'Konum: Dünya X 121 Y 64 Z -340', 'x: 120 z: -40', 'z=-40, x=120', 'koordinat: 120 -40', '120, 64, -40', 'at 10§z0 6§z4 -20§z0', 'line one\n-12.5/70/300 there'])
    assert.equal(containsCoordinates(s), true, s);
  for (const s of ['Elmas kazmayı sandığa koydum.', 'I have 12 logs and 3 bread', 'Canım 20 üzerinden 14.', 'v0.1.0', '2026-12-19 10:00', ''])
    assert.equal(containsCoordinates(s), false, s);
  for (const s of ['base 120 64 -40, come', 'Konum: Dünya X 121 Y 64 Z -340', 'x: 120 z: -40 near the river', 'koordinat: 120 -40', 'at 10§z0 6§z4 -20§z0', 'a 1 2 3 b 4 5 6']) {
    const m = maskCoordinates(s, '[hidden]');
    assert.equal(containsCoordinates(m), false, `${s} -> ${m}`);
    assert.match(m, /\[hidden\]/, s);
  }
  assert.equal(maskCoordinates('base 120 64 -40, come', '[hidden]'), 'base [hidden], come', 'the rest of the text stays');
  assert.equal(maskCoordinates('I have 12 logs', '[hidden]'), 'I have 12 logs');
  assert.equal(maskCoordinates('line one\nbase 1 2 3\nline three', '[hidden]'), 'line one\nbase [hidden]\nline three', 'line breaks kept');
});

test('C5 coords.js: the Discord filter follows privacy.coordinates.discord (default true) and the language', async () => {
  const { discordCoordinatesAllowed, discordTextFilter } = await coords();
  assert.equal(discordCoordinatesAllowed({}), true, 'schema default: allowed');
  assert.equal(discordCoordinatesAllowed({ privacy: { coordinates: { discord: true } } }), true);
  assert.equal(discordCoordinatesAllowed({ privacy: { coordinates: { discord: false } } }), false);
  assert.equal(discordCoordinatesAllowed({ privacy: { coordinates: { discord: 'false' } } }), true, 'only the boolean false (the schema type) turns it off');
  assert.equal(discordTextFilter({})('base 120 64 -40'), 'base 120 64 -40', 'default: unchanged');
  const tr = discordTextFilter({ language: 'tr', privacy: { coordinates: { discord: false } } });
  const en = discordTextFilter({ language: 'en', privacy: { coordinates: { discord: false } } });
  assert.doesNotMatch(tr('base 120 64 -40'), RAKAM);
  assert.doesNotMatch(en('base 120 64 -40'), RAKAM);
  assert.notEqual(tr('base 120 64 -40'), en('base 120 64 -40'));
  assert.equal(en('no numbers here'), 'no numbers here');
});

test('C5 /say: with the setting false the fake Discord gets no coordinates (text channel and speech)', async (t) => {
  const { discordTextFilter } = await coords();
  const discordMetni = discordTextFilter({ privacy: { coordinates: { discord: false } } });
  const yazilan = [];
  const okunan = [];
  // Same wiring as bridge.js: the queue's text and speech outputs pass the filter.
  const kuyruk = new SoylemeKuyrugu({
    ttsAl: async (text) => { okunan.push(discordMetni(text)); return wavYaz(new Float32Array(480), 48000); },
    sesCal: async () => {},
    yaziGonder: async (text) => { yazilan.push(discordMetni(text)); },
  });
  const api = apiSunucusu({ kuyruk, saglik: () => ({}), anahtar: () => KEY, anahtarZorunlu: () => true });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  t.after(() => api.close());
  const r = await fetch(`http://127.0.0.1:${api.address().port}/say`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mcmate-event-key': KEY }, body: JSON.stringify({ text: 'base 120 64 -40', channel: 'both' }) });
  assert.equal(r.status, 200);
  await kuyruk.bosalinca();
  assert.equal(yazilan.length, 1);
  assert.equal(okunan.length, 1);
  for (const x of [...yazilan, ...okunan]) {
    assert.ok(!x.includes('120 64 -40'), x);
    assert.match(x, /^base /);
  }
  // the quick answer through the same queue
  const e = [];
  cevabiKuyrugaAl({ ekle: (x) => e.push(discordMetni(x.text)) }, cevapUret(['konum'], DURUM), 'yazi');
  assert.doesNotMatch(e[0], RAKAM, e[0]);
});

test('C5 wiring: every Discord output in bridge.js passes the filter; the quick answer gets the key and the setting', () => {
  // A Windows checkout may have CRLF line ends; the patterns are written for LF.
  const k = fs.readFileSync(fileURLToPath(new URL('../src/bridge.js', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  assert.match(k, /import \{[^}]*\bdiscordTextFilter\b[^}]*\} from '\.\/coords\.js'/);
  assert.match(k, /const discordMetni = discordTextFilter\(settingsOf\(ayarlar\)\);/);
  const govde = (ad) => {
    const m = new RegExp(`async function ${ad}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`).exec(k);
    assert.ok(m, `${ad} exists`);
    return m[1];
  };
  assert.match(govde('yaziGonder'), /kanal\.send\(\{ content: discordMetni\(text\),/);
  assert.match(govde('ozelMesajGonder'), /kisi\.send\(\{ content: discordMetni\(String\(text\)\)\.slice\(0, 2000\),/);
  assert.match(govde('komutCevapla'), /baglam\.channel\.send\(\{ content: discordMetni\(metin\),/);
  assert.match(k, /ttsAl: \(text\) => \{[^}]*return saglayici\.tts\(discordMetni\(text\)\); \}/);
  // no other Discord send left unfiltered
  const gonderimler = k.match(/\.send\(\{ content: [^,]+,/g) ?? [];
  assert.equal(gonderimler.length, 3);
  for (const g of gonderimler) assert.match(g, /content: discordMetni\(/, g);
  const hizli = govde('hizliCevapla');
  assert.match(hizli, /anahtar: olayAnahtari\(\)/);
  assert.match(hizli, /coordsDiscord: discordCoordinatesAllowed\(settingsOf\(ayarlar\)\)/);
  assert.match(hizli, /dil: voiceLanguage\(settingsOf\(ayarlar\)\)/);
});

// V-FIX-YETKI 7: the queue cut a long text (1899 characters for the text channel, voice.maxSayKarakter for speech)
// before the bridge masked it, so a cut through "120 64 -40" left "120 64", which the mask no longer reads as a
// position. A cut now drops a coordinate tail it would split.
test('V-FIX-YETKI 7 speak: a cut never leaves a piece of a coordinate for the mask to miss (text channel and speech)', async () => {
  const { discordTextFilter } = await coords();
  const discordMetni = discordTextFilter({ privacy: { coordinates: { discord: false } } });
  const yazilan = [];
  const okunan = [];
  const kuyruk = new SoylemeKuyrugu({
    ttsAl: async (text) => { okunan.push(discordMetni(text)); return wavYaz(new Float32Array(480), 48000); },
    sesCal: async () => {},
    yaziGonder: async (text) => { yazilan.push(discordMetni(text)); },
  });
  kuyruk.ekle({ text: `${'a'.repeat(1890)} 120 64 -40`, channel: 'text' });
  kuyruk.ekle({ text: `${'b'.repeat(290)} 120 64 -40 tamam`, channel: 'voice' });
  kuyruk.ekle({ text: `${'c'.repeat(1890)} x: 120 z: -40 sonra`, channel: 'text' });
  await kuyruk.bosalinca();
  assert.equal(yazilan.length, 2);
  assert.equal(okunan.length, 1);
  for (const x of [...yazilan, ...okunan]) {
    assert.doesNotMatch(x, RAKAM, x.slice(-40));
    assert.ok(x.endsWith('…'), x.slice(-20));
  }
  assert.ok(yazilan[0].length <= 1900);
  // A cut that splits no coordinate keeps the old text; a short text is not touched.
  const sade = [];
  const k2 = new SoylemeKuyrugu({ ttsAl: async () => null, sesCal: async () => {}, yaziGonder: async (t) => { sade.push(t); } });
  k2.ekle({ text: 'd'.repeat(2000), channel: 'text' });
  k2.ekle({ text: 'üs 120 64 -40', channel: 'text' });
  await k2.bosalinca();
  assert.equal(sade[0], `${'d'.repeat(1899)}…`);
  assert.equal(sade[1], 'üs 120 64 -40');
});
