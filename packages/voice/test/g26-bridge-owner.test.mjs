// Release fix 26, wave 2 (class 8b): the bridge closes itself when the process it serves is gone.
// `mcmate start --detach` (or a service) and the plugin service start the bridge detached; when the supervisor or the
// event hub ended on its own, the bridge (with its TTS process, speech models and Discord voice connection) kept
// running. The starter now names the owner (--supervisor-pid / MCMATE_SUPERVISOR_PID, or a pid file) and the bridge
// polls it. Here: the REAL bridge process (no Discord, no models, loopback only) and a stand-in owner process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bridgeJs = fileURLToPath(new URL('../src/bridge.js', import.meta.url));
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const bosPort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const WATCH_MS = 150;

/** A process that does nothing until it is killed: the stand-in supervisor / event hub. */
function sahteSahip() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}
const oldur = (p) => new Promise((r) => { if (p.exitCode !== null || p.signalCode !== null) return r(); p.once('exit', () => r()); p.kill(); });
/** The pid of a process that has already ended. */
async function olmusPid() {
  const p = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((r) => p.once('exit', r));
  return p.pid;
}

function kopruAc(port, env = {}, ek = []) {
  const kok = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-bridge-owner-'));
  fs.writeFileSync(path.join(kok, 'config.json'), JSON.stringify({ version: 1, language: 'en', channels: { discord: { enabled: false } } }));
  const temiz = { ...process.env };
  for (const ad of ['MCMATE_STT_REQUIRED', 'MCMATE_STT_EAGER', 'MCMATE_VOICE_EAGER', 'MCAI_KOK', 'MCMATE_CONFIG', 'DISCORD_TOKEN',
    'MCMATE_SUPERVISOR_PID', 'MCMATE_SUPERVISOR_PID_FILE', 'MCMATE_BRIDGE_OWNER_WATCH', 'MCMATE_SUPERVISOR_WATCH_MS']) delete temiz[ad];
  const p = spawn(process.execPath, [bridgeJs, '--discordsuz', '--stt', 'missing-model-xyz', '--api-port', String(port), '--supervisor-url', 'http://127.0.0.1:1', '--tts-url', 'http://127.0.0.1:1', ...ek],
    { env: { ...temiz, MCMATE_ROOT: kok, MCMATE_SUPERVISOR_WATCH_MS: String(WATCH_MS), ...env }, stdio: 'ignore' });
  p.kok = kok;
  return p;
}
async function saglik(port) {
  try { const r = await fetch(`http://127.0.0.1:${port}/health`); return r.ok ? await r.json() : null; } catch { return null; }
}
async function saglikBekle(port, p) {
  for (let i = 0; i < 150; i++) {
    if (p.exitCode !== null) return null;
    const h = await saglik(port);
    if (h) return h;
    await bekle(100);
  }
  return null;
}
/** Exit code of `p`, or 'alive' when it is still running after `ms`. */
const cikis = (p, ms) => new Promise((r) => {
  if (p.exitCode !== null) return r(p.exitCode);
  const t = setTimeout(() => r('alive'), ms);
  p.once('exit', (c) => { clearTimeout(t); r(c); });
});

test('8b: the bridge names its pid in /health and closes itself when the owner process (fixed pid) is gone', async () => {
  const sahip = sahteSahip();
  const port = await bosPort();
  const p = kopruAc(port, { MCMATE_SUPERVISOR_PID: String(sahip.pid) });
  try {
    const h = await saglikBekle(port, p);
    assert.ok(h, 'bridge is up');
    assert.equal(h.pid, p.pid, 'C34: the starter compares this with the pid it spawned');
    await bekle(WATCH_MS * 3);
    const h2 = await saglik(port);
    assert.deepEqual(h2.owner, { pid: sahip.pid, alive: true, source: 'pid' });
    assert.equal(p.exitCode, null, 'a live owner keeps the bridge up');
    await oldur(sahip);
    // before the fix the bridge stayed up for good here (nothing told it its supervisor had ended)
    assert.equal(await cikis(p, 8000), 0, 'the bridge closes the normal way (exit 0)');
    assert.equal(await saglik(port), null, 'the port is free again');
  } finally { await oldur(sahip); await oldur(p); }
});

test('8b: with a pid file the bridge follows a new owner; it closes only after two polls without a live owner', async () => {
  const a = sahteSahip();
  const b = sahteSahip();
  const port = await bosPort();
  const dosya = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g26-bridge-ownerfile-')), 'bridge-owner.pid');
  fs.writeFileSync(dosya, `${a.pid}\n`);
  const p = kopruAc(port, {}, ['--supervisor-pid-file', dosya]);
  try {
    assert.ok(await saglikBekle(port, p), 'bridge is up');
    // restart of the supervisor: the old one ends, the starter writes the new pid (plugin-service.mjs startBridge)
    await oldur(a);
    fs.writeFileSync(dosya, `${b.pid}\n`);
    assert.equal(await cikis(p, WATCH_MS * 8), 'alive', 'the reused bridge serves the new owner');
    assert.deepEqual((await saglik(port)).owner, { pid: b.pid, alive: true, source: 'file' });
    // a pid file that is briefly unreadable (being rewritten) is not "owner gone"
    fs.writeFileSync(dosya, '');
    assert.equal(await cikis(p, WATCH_MS * 5), 'alive');
    fs.writeFileSync(dosya, `${b.pid}\n`);
    await bekle(WATCH_MS * 2);
    await oldur(b);
    assert.equal(await cikis(p, 8000), 0, 'the last owner is gone: the bridge closes');
  } finally { await oldur(a); await oldur(b); await oldur(p); }
});

test('8b rollback: MCMATE_BRIDGE_OWNER_WATCH=0 and "no owner named" keep the old behaviour (the bridge stays up)', async () => {
  const yok = await olmusPid();
  const port = await bosPort();
  const p = kopruAc(port, { MCMATE_SUPERVISOR_PID: String(yok), MCMATE_BRIDGE_OWNER_WATCH: '0' });
  const port2 = await bosPort();
  const q = kopruAc(port2, {});
  try {
    const h = await saglikBekle(port, p);
    assert.ok(h, 'bridge is up although the named owner does not exist');
    assert.equal(h.owner, undefined, 'the watch is off');
    const h2 = await saglikBekle(port2, q);
    assert.ok(h2);
    assert.equal(h2.owner, undefined, 'no owner named: no watch');
    assert.equal(await cikis(p, WATCH_MS * 8), 'alive');
    assert.equal(q.exitCode, null);
  } finally { await oldur(p); await oldur(q); }
  // the same dead owner WITH the watch closes the bridge: the flag is what made the difference
  const port3 = await bosPort();
  const r = kopruAc(port3, { MCMATE_SUPERVISOR_PID: String(yok) });
  try { assert.equal(await cikis(r, 15000), 0); } finally { await oldur(r); }
});
