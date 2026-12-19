// Task 26: POST /say contract — A14a/C23 (key header required; Görev 31 removed MCMATE_SAY_REQUIRE_KEY), Y10 (dmUserId -> private Discord message,
// never the channel), Y15 (the bridge process stays up without a local STT model). Loopback only; the key is a
// synthetic value passed through the environment of a temporary install root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apiSunucusu, SAY_KEY_HEADER, BRIDGE_CAPS } from '../src/http-api.js';

const KEY = 'synthetic-say-key-'.padEnd(40, 'k');
/** Synthetic Discord user id (18 digits), built at run time so that no id-shaped literal is in the source. */
const DM_ID = '1'.repeat(18);
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (url, body, headers = {}) => fetch(url + '/say', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function sunucu(o) {
  const s = apiSunucusu({ saglik: () => ({}), anahtar: () => KEY, ...o });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, url: `http://127.0.0.1:${s.address().port}` };
}

test('A14a: /say requires the key header; the removed MCMATE_SAY_REQUIRE_KEY=0 is no way back', async (t) => {
  const eklenen = [];
  const kuyruk = { ekle: (x) => { eklenen.push(x); return 1; } };
  const onceki = process.env.MCMATE_SAY_REQUIRE_KEY; delete process.env.MCMATE_SAY_REQUIRE_KEY;
  t.after(() => { if (onceki === undefined) delete process.env.MCMATE_SAY_REQUIRE_KEY; else process.env.MCMATE_SAY_REQUIRE_KEY = onceki; });
  // the factory default is the closed side: a caller that forgets the option still gets a protected endpoint
  const a = await sunucu({ kuyruk });
  t.after(() => a.s.close());
  assert.equal((await post(a.url, { text: 'x' })).status, 401, 'another local process without the key cannot make the bot speak');
  assert.equal((await post(a.url, { text: 'x' }, { [SAY_KEY_HEADER]: 'y'.repeat(40) })).status, 401);
  assert.equal(eklenen.length, 0);
  assert.equal((await post(a.url, { text: 'x' }, { [SAY_KEY_HEADER]: KEY })).status, 200);
  assert.equal(eklenen.length, 1);
  // no key available at all -> everything is refused (fail closed), not accepted
  const b = await sunucu({ kuyruk, anahtar: () => null });
  t.after(() => b.s.close());
  assert.equal((await post(b.url, { text: 'x' })).status, 401);
  assert.equal((await post(b.url, { text: 'x' }, { [SAY_KEY_HEADER]: KEY })).status, 401);
  // Görev 31: the switch was removed; defined in the environment, the endpoint is still protected
  process.env.MCMATE_SAY_REQUIRE_KEY = '0';
  assert.equal((await post(a.url, { text: 'x' })).status, 401, 'the removed switch is not read');
  assert.equal(eklenen.length, 1);
});

test('Y10: dmUserId sends ONLY a private message; failure is reported (HTTP 200, ozel_basarisiz) and nothing reaches the channel or voice', async (t) => {
  const kuyruk = { eklenen: [], ekle(x) { this.eklenen.push(x); return 1; } };
  const ozel = [];
  let hata = null;
  const a = await sunucu({ kuyruk, ozelMesaj: async (id, text) => { if (hata) throw hata; ozel.push({ id, text }); } });
  t.after(() => a.s.close());
  const K = { [SAY_KEY_HEADER]: KEY };
  const ID = DM_ID;
  let r = await post(a.url, { text: 'Budget limit reached (5 $).', channel: 'both', dmUserId: ID }, K);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, durum: 'ozel' });
  assert.deepEqual(ozel, [{ id: ID, text: 'Budget limit reached (5 $).' }]);
  assert.equal(kuyruk.eklenen.length, 0, 'the amount did not go to the shared channel / voice');
  // Discord error -> ozel_basarisiz, still nothing in the channel
  hata = Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
  r = await post(a.url, { text: 'x', dmUserId: ID }, K);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.durum, 'ozel_basarisiz'); assert.equal(j.ok, false); assert.match(j.hata, /50007/);
  assert.equal(kuyruk.eklenen.length, 0, 'no fallback to the channel: the caller decides');
  // invalid id / empty text
  assert.equal((await post(a.url, { text: 'x', dmUserId: 'everyone' }, K)).status, 400);
  assert.equal((await post(a.url, { text: 'x', dmUserId: Number(DM_ID) }, K)).status, 400, 'must be a string');
  assert.equal((await post(a.url, { text: ' ', dmUserId: ID }, K)).status, 400);
  assert.equal(kuyruk.eklenen.length, 0);
  // Discord off -> ozel_basarisiz
  const b = await sunucu({ kuyruk, ozelMesaj: null });
  t.after(() => b.s.close());
  r = await post(b.url, { text: 'x', dmUserId: ID }, K);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).durum, 'ozel_basarisiz');
  // a request without the key can never pick a recipient, even when the key is optional
  const c = await sunucu({ kuyruk, anahtarZorunlu: () => false, ozelMesaj: async (id, text) => { ozel.push({ id, text }); } });
  t.after(() => c.s.close());
  const once = ozel.length;
  assert.equal((await post(c.url, { text: 'x', dmUserId: ID })).status, 403);
  assert.equal(ozel.length, once);
  // without dmUserId the queue path is unchanged
  assert.equal((await post(a.url, { text: 'normal' }, K)).status, 200);
  assert.equal(kuyruk.eklenen.length, 1);
});

// ---- the real bridge process (no Discord, no models, loopback only) ----
const bridgeJs = fileURLToPath(new URL('../src/bridge.js', import.meta.url));
const bosPort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
function kopruAc(port, env, ek = []) {
  const kok = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-bridge-'));
  fs.writeFileSync(path.join(kok, 'config.json'), JSON.stringify({ version: 1, language: 'en', channels: { discord: { enabled: false } } }));
  const temiz = { ...process.env };
  for (const ad of ['MCMATE_SAY_REQUIRE_KEY', 'MCMATE_STT_REQUIRED', 'MCMATE_STT_EAGER', 'MCMATE_VOICE_EAGER', 'MCAI_KOK', 'MCMATE_CONFIG', 'DISCORD_TOKEN']) delete temiz[ad];
  return spawn(process.execPath, [bridgeJs, '--discordsuz', '--stt', 'missing-model-xyz', '--api-port', String(port), '--supervisor-url', 'http://127.0.0.1:1', '--tts-url', 'http://127.0.0.1:1', ...ek],
    { env: { ...temiz, MCMATE_ROOT: kok, MCMATE_EVENT_KEY: KEY, ...env }, stdio: 'ignore' });
}
async function saglikBekle(port, p) {
  for (let i = 0; i < 100; i++) {
    if (p.exitCode !== null) return null;
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return await r.json(); } catch { /* not up yet */ }
    await bekle(100);
  }
  return null;
}

test('bridge process: /say needs the key, the removed MCMATE_SAY_REQUIRE_KEY=0 changes nothing, dmUserId with Discord off -> ozel_basarisiz', async () => {
  const port = await bosPort();
  const p = kopruAc(port, {});
  try {
    const h = await saglikBekle(port, p);
    assert.ok(h, 'bridge is up');
    const url = `http://127.0.0.1:${port}`;
    assert.equal((await post(url, { text: 'hello' })).status, 401, 'no header');
    assert.equal((await post(url, { text: 'hello' }, { [SAY_KEY_HEADER]: KEY })).status, 200, 'key of the install root');
    const r = await post(url, { text: 'private', dmUserId: DM_ID }, { [SAY_KEY_HEADER]: KEY });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).durum, 'ozel_basarisiz');
    assert.equal(h.voiceInput.ok, true, 'Discord off: voice input is not in use, nothing to switch off');
    // contract: the running bridge names the capability; the null dmUserId of the counter-verification is refused
    assert.deepEqual(h.caps, ['say-dm'], '/health of the real bridge carries caps');
    assert.equal((await post(url, { text: 'private', dmUserId: null }, { [SAY_KEY_HEADER]: KEY })).status, 400, 'dmUserId null does not fall to the channel');
  } finally { p.kill(); }
  const port2 = await bosPort();
  const e = kopruAc(port2, { MCMATE_SAY_REQUIRE_KEY: '0' });
  try {
    assert.ok(await saglikBekle(port2, e));
    assert.equal((await post(`http://127.0.0.1:${port2}`, { text: 'hello' })).status, 401, 'defined, the removed switch does not open the endpoint');
    assert.equal((await post(`http://127.0.0.1:${port2}`, { text: 'hello' }, { [SAY_KEY_HEADER]: KEY })).status, 200);
  } finally { e.kill(); }
});

test('Y15: Discord on + local STT + missing model -> voice input off instead of exit 4; old behaviour on request', async () => {
  const { sttStartupPlan } = await import('../src/model-files.js');
  const temel = { discordActive: true, cloudStt: false, eagerMemory: false, filesPresent: false, env: {} };
  // the fresh-install case: before Task 26 this was process.exit(4) and Discord text chat died with it
  assert.deepEqual(sttStartupPlan(temel), { action: 'voice-off', required: false });
  assert.deepEqual(sttStartupPlan({ ...temel, env: { MCMATE_STT_REQUIRED: '1' } }), { action: 'exit', required: true });
  assert.deepEqual(sttStartupPlan({ ...temel, filesPresent: true }), { action: 'lazy', required: false });
  assert.deepEqual(sttStartupPlan({ ...temel, cloudStt: true }), { action: 'lazy', required: false }, 'cloud STT: the local model is only a fallback');
  assert.deepEqual(sttStartupPlan({ ...temel, discordActive: false }), { action: 'lazy', required: false }, 'chat channels only');
  // eager memory mode: load now; a failed load is not fatal unless required
  assert.deepEqual(sttStartupPlan({ ...temel, eagerMemory: true }), { action: 'load', required: false });
  assert.deepEqual(sttStartupPlan({ ...temel, discordActive: false, env: { MCMATE_STT_EAGER: '1' } }), { action: 'load', required: true }, 'older switch keeps its exit-4 meaning');
  // bridge.js takes its decision from this function and has no unconditional exit(4) left on the model path
  const kaynak = fs.readFileSync(bridgeJs, 'utf8');
  assert.match(kaynak, /sttStartupPlan\(\{ discordActive: DISCORD_AKTIF/);
  const cikislar = kaynak.split('\n').filter((l) => /process\.exit\(4\)/.test(l));
  assert.equal(cikislar.length, 2);
  for (const l of cikislar) assert.match(l, /STT_ZORUNLU/, 'every exit(4) is behind the "required" switch');
  // real process, old switch: still exits 4 (no Discord, no model, loopback only)
  const port2 = await bosPort();
  const e = kopruAc(port2, { MCMATE_STT_EAGER: '1' });
  const kod = await new Promise((r) => { const z = setTimeout(() => { e.kill(); r('timeout'); }, 20000); e.on('exit', (c) => { clearTimeout(z); r(c); }); });
  assert.equal(kod, 4);
});

test('Y18: without a Discord token the bridge writes the owner questions for THIS install (real paths, provider-specific consent) and exits 2', async () => {
  const kok = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-bridge-q-'));
  fs.writeFileSync(path.join(kok, 'config.json'), JSON.stringify({
    version: 1, language: 'en', voice: { provider: 'cloud-paid', wake: { mode: 'text' } },
    channels: { discord: { enabled: true, tokenEnv: 'G26_SYNTHETIC_DISCORD', guildId: '111111111111111111', voiceChannelId: '222222222222222222', textChannelId: '333333333333333333' } },
  }));
  const temiz = { ...process.env };
  for (const ad of ['DISCORD_TOKEN', 'G26_SYNTHETIC_DISCORD', 'MCAI_KOK', 'MCMATE_CONFIG', 'MCMATE_STT_EAGER', 'MCMATE_VOICE_EAGER']) delete temiz[ad];
  // a synthetic cloud key makes speech-to-text a cloud arm, so the consent line must name the provider
  const p = spawn(process.execPath, [bridgeJs, '--api-port', String(await bosPort())], { env: { ...temiz, MCMATE_ROOT: kok, ELEVENLABS_API_KEY: 'synthetic-elevenlabs-key-0001' }, stdio: 'ignore' });
  const kod = await new Promise((r) => { const z = setTimeout(() => { p.kill(); r('timeout'); }, 20000); p.on('exit', (c) => { clearTimeout(z); r(c); }); });
  assert.equal(kod, 2, 'exits before any network use');
  const metin = fs.readFileSync(path.join(kok, 'SORULAR.md'), 'utf8');
  assert.ok(metin.includes(path.join(kok, '.env')), 'names the .env of this install');
  assert.ok(metin.includes(path.join(kok, 'config.json')));
  assert.match(metin, /G26_SYNTHETIC_DISCORD=\.\.\./, 'the token variable that is actually read');
  assert.match(metin, /ALL speech in the channel is sent to the \*\*ElevenLabs\*\* cloud service/);
  assert.doesNotMatch(metin, /on this computer, without keeping recordings|yerelde/);
  assert.ok(!metin.includes('synthetic-elevenlabs-key-0001'));
  assert.ok(metin.includes(path.resolve(path.dirname(bridgeJs), '..')), 'the voice package folder is the resolved one of this checkout');
});

test('K5: a /say body that names dmUserId with an invalid value (null included) is refused with 400 and reaches neither the channel nor voice', async (t) => {
  const kuyruk = { eklenen: [], ekle(x) { this.eklenen.push(x); return 1; } };
  const teslim = [];
  const channels = { replyTargetFor: () => undefined, routes: () => true, isChatTarget: () => true, knowsReplyTo: () => true, isExpiredRequest: () => false, deliver: async (hedef, m) => { teslim.push({ hedef, m }); return { ok: true, durum: 'yazildi' }; } };
  const ozel = [];
  const a = await sunucu({ kuyruk, channels, ozelMesaj: async (id, text) => { ozel.push({ id, text }); } });
  t.after(() => a.s.close());
  const K = { [SAY_KEY_HEADER]: KEY };
  const GIZLI = 'Budget limit reached (5 $).';
  for (const [ad, deger] of [['null', null], ['empty string', ''], ['number', 7], ['boolean', false], ['array', [DM_ID]], ['object', { id: DM_ID }], ['short id', '1'.repeat(5)]]) {
    const r = await post(a.url, { text: GIZLI, channel: 'both', dmUserId: deger }, K);
    assert.equal(r.status, 400, `${ad}: refused`);
    assert.equal((await r.json()).ok, false);
    // the same with an explicit chat target: the private text must not be routed there either
    assert.equal((await post(a.url, { text: GIZLI, replyTo: 'telegram:1', dmUserId: deger }, K)).status, 400, `${ad} + replyTo: refused`);
  }
  assert.equal(kuyruk.eklenen.length, 0, 'nothing went to the shared channel / voice (before: dmUserId null fell through to it)');
  assert.equal(teslim.length, 0, 'nothing went to a chat channel');
  assert.equal(ozel.length, 0);
  // without the key the field is refused before its value is looked at
  assert.equal((await post(a.url, { text: GIZLI, dmUserId: null })).status, 401);
  // a body without the field keeps the normal path
  assert.equal((await post(a.url, { text: 'hello' }, K)).status, 200);
  assert.equal(kuyruk.eklenen.length, 1);
  assert.equal((await post(a.url, { text: 'hello', dmUserId: undefined }, K)).status, 200, 'undefined is dropped by JSON: field absent');
});

test('contract: the capability "say-dm" exists and a server built from this module honours dmUserId', async (t) => {
  assert.deepEqual([...BRIDGE_CAPS], ['say-dm']);
  assert.ok(Object.isFrozen(BRIDGE_CAPS));
  const a = await sunucu({ kuyruk: { ekle: () => { throw new Error('must not reach the queue'); } } });
  t.after(() => a.s.close());
  const r = await post(a.url, { text: 'x', dmUserId: DM_ID }, { [SAY_KEY_HEADER]: KEY });
  assert.equal((await r.json()).durum, 'ozel_basarisiz', 'Discord off: reported, not sent to the channel');
  // bridge.js puts the list into its /health body (checked against the running bridge in the "bridge process" test above)
  const kaynak = fs.readFileSync(fileURLToPath(new URL('../src/bridge.js', import.meta.url)), 'utf8');
  assert.match(kaynak, /caps: \[\.\.\.BRIDGE_CAPS\],/);
});
