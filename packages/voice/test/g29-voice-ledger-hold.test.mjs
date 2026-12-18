// Görev 29 Z01 (read side): the voice cost ledger's hold marker `<ledger>.hold`. While it exists the ledger is not
// trusted: with a monthly voice cap set, cloud voice calls stay off (same as a damaged file) until the owner deletes
// the marker; the bridge notices that without a restart. MCMATE_LEDGER_FAIL_OPEN=1 ignores it.
// No network: fake fetch only; files in a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defterAc } from '../src/voice-providers/cost.js';
import { saglayiciKur } from '../src/voice-providers/index.js';

const KEY = 'synthetic-elevenlabs-key-0001';
const dirs = [];
const gecici = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'g29-voice-hold-')); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const SAAT = () => Date.parse('2026-12-17T10:00:00Z');
const gecerli = () => JSON.stringify({ aylar: { '2026-12': { usd: 0.001, kalemler: { 'elevenlabs-tts': { karakter: 25, cagri: 1, usd: 0.001 } } } } });
const pcm = () => new Response(new Uint8Array(480), { status: 200 });
const METIN = 'a'.repeat(100);
const ayar = (butce) => ({ language: 'tr', voice: { provider: 'cloud-paid' }, budgets: { voiceUsd: butce } });
function yerel() {
  const y = { tts: 0 };
  y.nesne = { id: 'local', akis: () => ({ besle() {}, bitir: async () => 'yerel', iptal() {} }), stt: async () => 'yerel', tts: async () => { y.tts++; return Buffer.from('yerel-wav'); }, isit() {}, hazirMi: { stt: true, tts: true }, durum: () => ({}), kapat: async () => {} };
  return y;
}

test('Z01: a hold marker next to a good voice ledger is a fault; deleting it clears the fault without a restart', () => {
  const yol = path.join(gecici(), 'voice-cost.json');
  fs.writeFileSync(yol, gecerli());
  const d = defterAc({ yol, saat: SAAT, env: {} });
  assert.equal(d.hata(), null);
  fs.writeFileSync(`${yol}.hold`, '{broken');
  assert.match(String(d.hata()), /held/, 'presence alone counts, content may be unreadable');
  assert.equal(d.usd(), 0.001, 'the total is still read');
  fs.rmSync(`${yol}.hold`);
  assert.equal(d.hata(), null);
  // A hold present at open time, and a hold without any ledger file (fresh restore).
  fs.writeFileSync(`${yol}.hold`, JSON.stringify({ v: 1, reason: 'restored-older-snapshot', since: '2026-12-17T09:00:00Z', detail: 'x' }));
  assert.match(String(defterAc({ yol, saat: SAAT, env: {} }).hata()), /held/);
  const yeni = path.join(gecici(), 'voice-cost.json');
  fs.writeFileSync(`${yeni}.hold`, '');
  assert.match(String(defterAc({ yol: yeni, saat: SAAT, env: {} }).hata()), /held/);
  // Old behaviour behind the flag; a memory-only ledger has no marker.
  assert.equal(defterAc({ yol, saat: SAAT, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } }).hata(), null);
  assert.equal(defterAc({ yol: null, saat: SAAT, env: {} }).hata(), null);
});

test('Z01: with a voice cap set, a held ledger keeps cloud voice off; the bridge resumes once the hold is deleted', async () => {
  const yol = path.join(gecici(), 'voice-cost.json');
  fs.writeFileSync(yol, gecerli());
  fs.writeFileSync(`${yol}.hold`, JSON.stringify({ v: 1, reason: 'corrupt-at-save', since: '2026-12-17T09:00:00Z', detail: 'x' }));
  let cagri = 0;
  const y = yerel();
  const s = saglayiciKur({ ayar: ayar(1), yerel: y.nesne, env: { ELEVENLABS_API_KEY: KEY }, fetchFn: async () => { cagri++; return pcm(); }, saat: SAAT, defterYolu: yol });
  assert.equal(String(await s.tts(METIN)), 'yerel-wav');
  assert.equal(cagri, 0, 'no cloud call while held');
  assert.match(String(s.saglik().maliyet.defterHatasi), /held/);
  fs.rmSync(`${yol}.hold`);
  await s.tts(METIN);
  assert.equal(cagri, 1, 'cloud voice resumes without a restart');
  assert.equal(s.saglik().maliyet.defterHatasi, null);
});
