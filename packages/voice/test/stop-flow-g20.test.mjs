// Görev 20: köprü "dur" yolu düzeltmeleri (tüm bağımlılıklar sahte; Discord/süpervizör yok).
//  A41(1) bekleyen "çık" sorusu varken de "dur" modelsiz dur yolundan gider (önce dur, sonra komutlar);
//  A31(3) köprünün dur saydığı söz süpervizöre kanonik "dur" metniyle gider (ad listeleri farklı olsa da iki taraf aynı karar);
//  A41(2) dur sözlüğü: durdur, vazgeç, cancel, abort, please stop, stop it;
//  A36(3) rolü owner/trusted/friend dışında olan (ör. "Guest") kişi arkadaş sayılmaz;
//  C12 (köprü tarafı) web:panel açık eşleme olmadan sahip sayılmaz; /api/stop yalnız iptal doğrulanınca ok.
import test from 'node:test';
import assert from 'node:assert/strict';
import { durIstegiMi } from '../src/stop.js';
import { istekIsle } from '../src/request-flow.js';
import { uyandirmaCikar } from '../src/text.js';
import { SesKomutlari, BELIRSIZ_SORU } from '../src/voice-command.js';
import { personByUserRef, chatIdentity, telegramAllowedUsers } from '../src/channels/identity.js';
import { personByDiscordId } from '../src/settings.js';
import { createWebAdapter } from '../src/channels/web.js';

const K = ['mavibot', 'mavi bot', 'bot', 'botum'];
const ARKADAS = { arkadas: true, user: 'BobMc' };

function deps(komutlar = null, veri = { ok: true, modelsizDur: true }) {
  const giden = [];
  const d = {
    kelimeler: K, komutlar, uyandirmaCikar,
    hizliNiyet: () => false, hizliCevapla: async () => false, onayCal: () => false,
    olayGonder: async (g) => { giden.push(g); return { ok: true, status: 202, veri }; },
    log: () => {}, uyar: () => {},
  };
  return { d, giden };
}

function sahteKomutlar() {
  const cevaplar = [];
  const kanal = { baglanti: {}, hedefKanalId: 'K1', cik() { this.cikildi = true; }, async gel() { return { ok: true, durum: 'girildi' }; } };
  const k = new SesKomutlari({ kanal, cevapla: async (_kaynak, m) => { cevaplar.push(m); } });
  return { k, kanal, cevaplar };
}

test('A41(1): bekleyen belirsiz "çık" sorusu varken "dur" modelsiz dur yolundan gider ve soru temizlenir', async () => {
  const { k, cevaplar } = sahteKomutlar();
  const u = '111111111111111111';
  const r1 = await istekIsle({ kaynak: 'ses', metin: 'mavibot çık', userId: u, kim: ARKADAS, neden: 'uyandirma' }, deps(k).d);
  assert.equal(r1.yol, 'komut');
  assert.deepEqual(cevaplar, [BELIRSIZ_SORU]);
  assert.equal(k.bekliyorMu(u), true);
  const { d, giden } = deps(k);
  const r2 = await istekIsle({ kaynak: 'ses', metin: 'mavibot dur', userId: u, kim: ARKADAS, neden: 'uyandirma' }, d);
  assert.equal(r2.yol, 'dur', 'soru penceresinde de acil dur');
  assert.equal(giden.length, 1);
  assert.equal(k.bekliyorMu(u), false, 'bekleyen soru kapandı');
});

test('A31(3): köprünün dur saydığı söz (ad varyantı / ikincil kelime) süpervizöre kanonik "dur" metniyle gider', async () => {
  for (const metin of ['mavi bot dur', 'Mavibot, dur!', 'bot dur', 'iptal et']) {
    const { d, giden } = deps();
    const r = await istekIsle({ kaynak: 'ses', metin, userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d);
    assert.equal(r.yol, 'dur', metin);
    assert.equal(giden[0].text, 'dur', `${metin} -> "dur"`);
  }
  // Görev 31: eski davranış bayrağı (ham metin) kaldırıldı; tanımlı olsa da kanonik "dur" gider.
  process.env.MCMATE_BRIDGE_STOP_RAW_TEXT = '1';
  try {
    const { d, giden } = deps();
    await istekIsle({ kaynak: 'ses', metin: 'mavi bot dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d);
    assert.equal(giden[0].text, 'dur');
  } finally { delete process.env.MCMATE_BRIDGE_STOP_RAW_TEXT; }
});

test('A41(2): dur sözlüğü genişledi (durdur, vazgeç, cancel, abort, please stop, stop it); cümle içinde değil', () => {
  for (const s of ['durdur', 'mavibot durdur', 'vazgeç', 'vazgec', 'cancel', 'abort', 'please stop', 'stop it', 'stop it please', 'mavibot cancel']) {
    assert.equal(durIstegiMi(s, K), true, `dur olmalı: ${s}`);
  }
  for (const s of ['saldırıyı durdur ve gel', 'cancel the trade with bob', 'abort mission and come home', 'neden vazgeçtin', 'it']) {
    assert.equal(durIstegiMi(s, K), false, `dur DEĞİL: ${s}`);
  }
  // Görev 31: eski sözlük bayrağı kaldırıldı; tanımlı olsa da yeni sözlük geçerli.
  assert.equal(durIstegiMi('vazgeç', K, { MCMATE_STOP_WORDS_LEGACY: '1' }), true, 'eski sözlük bayrağı yok sayılır');
  assert.equal(durIstegiMi('dur', K, { MCMATE_STOP_WORDS_LEGACY: '1' }), true);
});

test('A36(3): rol izin listesi owner|trusted|friend (yoksa friend); "Guest" ya da bilinmeyen rol misafir', () => {
  const s = { people: [
    { minecraftName: 'A', role: 'Guest', discordId: '111111111111111111', identities: { telegram: '1' } },
    { minecraftName: 'B', role: 'admin', discordId: '222222222222222222', identities: { telegram: '2' } },
    { minecraftName: 'C', discordId: '333333333333333333', identities: { telegram: '3' } },
    { minecraftName: 'D', role: 'trusted', identities: { telegram: '4' } },
  ] };
  assert.equal(personByUserRef(s, 'telegram:1'), undefined);
  assert.equal(personByUserRef(s, 'telegram:2'), undefined);
  assert.equal(personByUserRef(s, 'telegram:3').minecraftName, 'C', 'rolsüz kişi friend');
  assert.equal(personByUserRef(s, 'telegram:4').minecraftName, 'D');
  assert.equal(personByDiscordId(s, '111111111111111111').arkadas, false);
  assert.equal(personByDiscordId(s, '222222222222222222').arkadas, false);
  assert.equal(personByDiscordId(s, '333333333333333333').arkadas, true);
  assert.deepEqual([...telegramAllowedUsers(s)].sort(), ['3', '4']);
});

test('C12 köprü: web:panel açık identities.web="panel" eşlemesiyle kişi; eşleme yoksa sahip (süpervizör/hub ile aynı), bayrak=0 katı', () => {
  const yalnizSahip = { people: [{ minecraftName: 'OwnerMc', role: 'owner' }] };
  assert.equal(personByUserRef(yalnizSahip, 'web:panel').minecraftName, 'OwnerMc');
  assert.equal(chatIdentity(yalnizSahip, 'web:panel').arkadas, true);
  const acik = { people: [{ minecraftName: 'OwnerMc', role: 'owner', identities: { web: 'panel' } }] };
  assert.equal(personByUserRef(acik, 'web:panel').minecraftName, 'OwnerMc');
  process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK = '0';
  try {
    assert.equal(personByUserRef(yalnizSahip, 'web:panel'), undefined, 'katı mod');
  } finally { delete process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK; }
});

test('C12 köprü: dur yolu sonucu iptalin doğrulanıp doğrulanmadığını taşır', async () => {
  const a = deps(null, { ok: true, modelsizDur: true });
  assert.deepEqual(await istekIsle({ kaynak: 'yazi', metin: 'dur', userId: '111111111111111111', kim: ARKADAS, neden: 'mention' }, a.d), { yol: 'dur', ok: true, iptal: true });
  const b = deps(null, { ok: true }); // hub: kuyruğa aldı, iptal bilgisi yok
  assert.deepEqual(await istekIsle({ kaynak: 'yazi', metin: 'dur', userId: '111111111111111111', kim: ARKADAS, neden: 'mention' }, b.d), { yol: 'dur', ok: true, iptal: false });
});

async function webPanel(emitResult) {
  let announced = '';
  const a = createWebAdapter({ port: 0 }, { announce: (u) => { announced = u; }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) });
  await a.start({ emit: async () => emitResult, log() {}, warn() {} });
  const key = announced.split('#k=')[1];
  return { a, key };
}

test('C12 köprü: /api/stop yalnız iptal doğrulanınca ok:true; iletildi ama doğrulanmadıysa ok:false, forwarded:true', async () => {
  for (const [res, ok, forwarded] of [[{ yol: 'dur', ok: true, iptal: true }, true, true], [{ yol: 'dur', ok: true, iptal: false }, false, true], [{ yol: 'olay', ok: true, iptal: true }, true, true], [{ yol: 'olay', ok: true }, false, true]]) {
    const { a, key } = await webPanel(res);
    try {
      const r = await fetch(`http://127.0.0.1:${a.port}/api/stop`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' });
      const j = await r.json();
      assert.equal(r.status, 202);
      assert.equal(j.ok, ok, JSON.stringify(res));
      assert.equal(j.forwarded, forwarded);
    } finally { await a.stop(); }
  }
});

test('C12 köprü: hub dur olayını verifiedFriend:false ile kabul ederse dur ok sayılmaz; /api/stop 502 "gönderildi ama doğrulanmadı"', async () => {
  const { d } = deps(null, { ok: true, id: '1', verifiedFriend: false });
  const r = await istekIsle({ kaynak: 'ses', metin: 'mavibot dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d);
  assert.equal(r.yol, 'dur');
  assert.equal(r.ok, false);
  assert.equal(r.dogrulanmadi, true);
  // doğrulanmış arkadaş: eskisi gibi ok
  const { d: d2 } = deps(null, { ok: true, id: '2', verifiedFriend: true });
  assert.equal((await istekIsle({ kaynak: 'ses', metin: 'mavibot dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d2)).ok, true);
  // panel
  const { a, key } = await webPanel({ yol: 'dur', ok: false, iptal: false, dogrulanmadi: true });
  try {
    const x = await fetch(`http://127.0.0.1:${a.port}/api/stop`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' });
    const j = await x.json();
    assert.equal(x.status, 502);
    assert.equal(j.ok, false);
    assert.equal(j.forwarded, true);
    assert.match(j.error, /not verified/);
  } finally { await a.stop(); }
  // Görev 31: eski davranış bayrağı kaldırıldı; tanımlı olsa da doğrulanmamış dur başarılı sayılmaz.
  process.env.MCMATE_BRIDGE_STOP_UNVERIFIED_OK = '1';
  try {
    const { d: d3 } = deps(null, { ok: true, id: '3', verifiedFriend: false });
    const r3 = await istekIsle({ kaynak: 'ses', metin: 'mavibot dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d3);
    assert.equal(r3.ok, false);
    assert.equal(r3.dogrulanmadi, true);
  } finally { delete process.env.MCMATE_BRIDGE_STOP_UNVERIFIED_OK; }
});
