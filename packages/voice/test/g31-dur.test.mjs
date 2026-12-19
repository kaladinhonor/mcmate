// Görev 31 (A-DUR): köprü "dur" yolunda kaldırılan eski davranış bayrakları ve ortak dur kuralı.
// Tüm bağımlılıklar sahte; Discord/süpervizör yok.
import test from 'node:test';
import assert from 'node:assert/strict';
import { durIstegiMi } from '../src/stop.js';
import { istekIsle } from '../src/request-flow.js';
import { uyandirmaCikar } from '../src/text.js';

const K = ['botley', 'bot', 'botum'];
const ARKADAS = { arkadas: true, user: 'BobMc' };

function deps() {
  const olay = [];
  const komut = { isle: 0, iptal: 0 };
  const d = {
    kelimeler: K, uyandirmaCikar,
    komutlar: { isle: async () => { komut.isle++; return { islendi: true, komut: 'gel' }; }, iptal: () => { komut.iptal++; } },
    hizliNiyet: () => false, hizliCevapla: async () => false, onayCal: () => false,
    olayGonder: async (g) => { olay.push(g.text); return { ok: true, status: 202, veri: { ok: true, modelsizDur: true } }; },
    log: () => {}, uyar: () => {},
  };
  return { d, olay, komut };
}

async function withEnv(vars, fn) {
  const eski = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(eski)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('G31: MCMATE_BRIDGE_STOP_AFTER_COMMANDS=1 tanımlı olsa da "dur" komutlardan önce denetlenir', () => withEnv({ MCMATE_BRIDGE_STOP_AFTER_COMMANDS: '1' }, async () => {
  const { d, olay, komut } = deps();
  const r = await istekIsle({ kaynak: 'ses', metin: 'botley dur', userId: '111111111111111111', kim: ARKADAS, neden: 'uyandirma' }, d);
  assert.equal(r.yol, 'dur');
  assert.deepEqual(olay, ['dur']);
  assert.equal(komut.isle, 0, 'komutlar denenmedi');
  assert.equal(komut.iptal, 1, 'bekleyen komut sorusu kapandı');
}));

test('G31: kaldırılan dört köprü bayrağı birlikte tanımlıyken de varsayılan dur yolu', () => withEnv({
  MCMATE_BRIDGE_LEGACY_ORDER: '1', MCMATE_BRIDGE_STOP_AFTER_COMMANDS: '1', MCMATE_BRIDGE_STOP_RAW_TEXT: '1', MCMATE_BRIDGE_STOP_UNVERIFIED_OK: '1',
}, async () => {
  const { d, olay } = deps();
  d.olayGonder = async (g) => { olay.push(g.text); return { ok: true, status: 202, veri: { ok: true, verifiedFriend: false } }; };
  const r = await istekIsle({ kaynak: 'yazi', metin: 'Botley, iptal et!', userId: '111111111111111111', kim: ARKADAS, neden: 'mention' }, d);
  assert.equal(r.yol, 'dur');
  assert.deepEqual(olay, ['dur'], 'kanonik "dur" metni');
  assert.equal(r.ok, false, 'doğrulanmamış dur başarılı sayılmaz');
  assert.equal(r.dogrulanmadi, true);
}));

test('G31 M1: ortak kural eklenti kipinin İngilizce sözlerini de tanır, cümle içindeki dur sözünü tanımaz', () => {
  for (const s of ['halt', 'freeze', 'stop playing', 'Botley halt']) assert.equal(durIstegiMi(s, K), true, s);
  for (const s of ['keep playing', 'playing', 'stop sign', 'şu ağacı kes', 'freeze the water']) assert.equal(durIstegiMi(s, K), false, s);
});
