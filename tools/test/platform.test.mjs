// tools/platform.mjs unit tests. Every OS branch (win32, linux, darwin) runs on any host: createPlatform() gets fake
// exec/execSync/spawn/kill/which/fs/clock functions. No real process is listed, killed or spawned, no notification is
// shown and no power setting is changed (default stubs throw if a test forgets to inject something).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../platform.mjs';
import {
  createPlatform, cimJsonParse, wmicCsvParse, psTimeSn, psOutputParse, imageName, procStatParse, shellQuote,
} from '../platform.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'platform');
const fix = (n) => fs.readFileSync(path.join(FIX, n), 'utf8');
const errno = (code) => Object.assign(new Error(code), { code });

/** Platform object with recording fakes. Anything not overridden refuses to touch the real OS. */
function mk(platform, o = {}) {
  const calls = { exec: [], execSync: [], spawn: [], kill: [], warn: [], children: [] };
  let t = 0;
  const deps = {
    platform, env: {}, selfPid: 777,
    exec: async (f, a, opts) => { calls.exec.push([f, a, opts]); throw new Error(`unexpected exec ${f}`); },
    execSync: (f, a, opts) => { calls.execSync.push([f, a, opts]); throw new Error(`unexpected execSync ${f}`); },
    spawn: (f, a, opts) => {
      const c = { pid: 9000 + calls.spawn.length, handlers: {}, unrefd: false, killed: 0 };
      c.on = (ev, fn) => { c.handlers[ev] = fn; return c; };
      c.unref = () => { c.unrefd = true; };
      c.kill = () => { c.killed++; };
      calls.spawn.push([f, a, opts]); calls.children.push(c);
      return c;
    },
    kill: (pid, sig) => { calls.kill.push([pid, sig]); throw errno('ESRCH'); },
    which: () => null,
    fs: { existsSync: () => false, readdirSync: () => { throw new Error('unexpected fs'); }, readFileSync: () => { throw new Error('unexpected fs'); } },
    now: () => t,
    sleep: async (ms) => { t += ms; },
    warn: (m) => calls.warn.push(m),
    ...o,
  };
  // Wrap overrides so they are still recorded.
  if (o.exec) deps.exec = async (f, a, opts) => { calls.exec.push([f, a, opts]); return o.exec(f, a, opts); };
  if (o.execSync) deps.execSync = (f, a, opts) => { calls.execSync.push([f, a, opts]); return o.execSync(f, a, opts); };
  if (o.kill) deps.kill = (pid, sig) => { calls.kill.push([pid, sig]); return o.kill(pid, sig); };
  if (o.spawn) deps.spawn = (f, a, opts) => { calls.spawn.push([f, a, opts]); return o.spawn(f, a, opts); };
  return { P: createPlatform(deps), calls, clock: () => t };
}

/** Fake process table for kill(): alive set; reaction per (pid, signal). */
function fakeKill({ alive = [], groups = [], onSignal = () => {}, eperm = false } = {}) {
  const live = new Set(alive), grp = new Set(groups);
  return {
    live,
    kill(pid, sig) {
      if (eperm) throw errno('EPERM');
      if (pid < 0) {
        if (!grp.has(-pid)) throw errno('ESRCH');
        onSignal(pid, sig, live, grp);
        return true;
      }
      if (!live.has(pid)) throw errno('ESRCH');
      if (sig !== 0) onSignal(pid, sig, live, grp);
      return true;
    },
  };
}

// ---------------- pure parsers ----------------

test('cimJsonParse: array, single object, empty and null CommandLine', () => {
  const l = cimJsonParse(fix('cim.json'));
  assert.equal(l.length, 2);
  assert.deepEqual(l[0], { pid: 100, ppid: 1, name: 'node.exe', cmd: 'node dist/index.js', rss: 104857600, handles: 420, cpu100ns: 4000000 });
  assert.deepEqual(l[1], { pid: 4, ppid: 0, name: 'System', cmd: '', rss: undefined, handles: undefined, cpu100ns: undefined });
  assert.equal(cimJsonParse('{"ProcessId":5,"ParentProcessId":1,"Name":"java.exe","CommandLine":"java -jar x"}').length, 1);
  assert.deepEqual(cimJsonParse(''), []);
  assert.deepEqual(cimJsonParse('null'), []);
});

test('wmicCsvParse: CommandLine with commas is resolved from the right; header and blank lines skipped', () => {
  const l = wmicCsvParse(fix('wmic.csv'));
  assert.equal(l.length, 3);
  assert.deepEqual(l[0], { pid: 100, ppid: 1, name: 'node.exe', cmd: '"C:\\Program Files\\nodejs\\node.exe" dist/index.js --a=1,2,3', rss: 104857600, handles: 420, cpu100ns: 4000000 });
  assert.equal(l[1].name, 'System Idle Process');
  assert.equal(l[1].cmd, '');
  assert.equal(l[2].name, 'python.exe');
  assert.equal(l[2].rss, 419430400);
  // The fixture names a neutral install folder, never a developer checkout (the leak gate reads .csv files too).
  assert.equal(l[2].cmd, 'C:\\apps\\voice\\tts\\.venv\\Scripts\\python.exe -I server.py');
  assert.deepEqual(wmicCsvParse('Node,CommandLine\r\nbroken,line'), []);
});

test('psTimeSn: Linux and macOS TIME formats', () => {
  assert.equal(psTimeSn('00:01:02'), 62);
  assert.equal(psTimeSn('1-02:03:04'), 86400 + 7200 + 180 + 4);
  assert.equal(psTimeSn('0:00.05'), 0.05);
  assert.equal(psTimeSn('12:30'), 750);
  assert.equal(psTimeSn('garbage'), null);
  assert.equal(psTimeSn(''), null);
});

test('psOutputParse: Linux ps output with time column', () => {
  const l = psOutputParse(fix('ps-linux.txt'), { time: true });
  assert.equal(l.length, 4);
  assert.deepEqual(l[1], { pid: 100, ppid: 1, name: 'node', cmd: '/usr/bin/node /home/u/mc-ai/supervisor/dist/index.js --port 47811', rss: 102400 * 1024, handles: undefined, cpu100ns: 62 * 1e7 });
  assert.equal(l[2].name, 'python3.12');
  assert.equal(l[2].cpu100ns, (86400 + 7200 + 180 + 4) * 1e7);
  assert.equal(l[3].name, 'kworker/0:1'.split('/').pop()); // basename of comm
});

test('psOutputParse: macOS ps output, comm is a full path that may contain spaces', () => {
  const l = psOutputParse(fix('ps-darwin.txt'));
  assert.equal(l.length, 3);
  assert.equal(l[0].name, 'node');
  assert.equal(l[0].cmd, '/usr/local/bin/node /Users/u/mc-ai/supervisor/dist/index.js');
  assert.equal(l[1].name, 'Electron');
  assert.match(l[1].cmd, /--type=renderer$/);
  assert.equal(l[2].name, 'java');
  assert.equal(l[2].cpu100ns, undefined);
  assert.deepEqual(psOutputParse('not a ps line\n\n'), []);
});

test('procStatParse: comm containing spaces and parentheses', () => {
  const s = procStatParse(fix('proc-stat.txt'));
  assert.deepEqual(s, { pid: 300, name: 'python3 (tts) x', ppid: 1, cpuTik: 200, rssSayfa: 2560 });
  assert.equal(procStatParse('no parens here'), null);
});

test('shellQuote: win32 and posix quoting (display only)', () => {
  assert.equal(shellQuote('plain', 'win32'), 'plain');
  assert.equal(shellQuote('C:\\Program Files\\x', 'win32'), '"C:\\Program Files\\x"');
  assert.equal(shellQuote('say "hi"', 'win32'), '"say \\"hi\\""');
  assert.equal(shellQuote('', 'win32'), '""');
  assert.equal(shellQuote('/usr/bin/node', 'linux'), '/usr/bin/node');
  assert.equal(shellQuote("it's here", 'linux'), "'it'\\''s here'");
  assert.equal(shellQuote('$HOME', 'darwin'), "'$HOME'");
  assert.equal(mk('win32').P.shellQuote('a b'), '"a b"');
  assert.equal(mk('linux').P.shellQuote('a b'), "'a b'");
});

// ---------------- names / images / liveness ----------------

test('exeName and sameImage per platform', () => {
  const w = mk('win32').P, l = mk('linux').P, d = mk('darwin').P;
  assert.equal(w.exeName('java'), 'java.exe');
  assert.equal(w.exeName('node.EXE'), 'node.EXE');
  assert.equal(l.exeName('java'), 'java');
  assert.equal(d.exeName('python'), 'python');
  assert.equal(w.isWindows, true);
  assert.equal(l.isWindows, false);

  assert.equal(w.sameImage('NODE.EXE', 'node.exe'), true);
  assert.equal(w.sameImage('node', 'node.exe'), false); // exact on Windows
  assert.equal(w.sameImage('python3.12.exe', 'python.exe'), false);
  assert.equal(l.sameImage('node', 'node.exe'), true); // .exe stripped on posix
  assert.equal(l.sameImage('python3.12', 'python'), true);
  assert.equal(d.sameImage('java', 'java'), true);
  assert.equal(l.sameImage('nodejs', 'java'), false);
  assert.equal(l.sameImage(null, 'node'), false);
  assert.equal(w.sameImage('node.exe', ''), false);
});

test('isAlive: signal 0 probe; ESRCH = dead, EPERM = alive, falsy pid = dead', () => {
  const { P, calls } = mk('linux', { kill: (pid) => { if (pid === 1) return true; if (pid === 2) throw errno('EPERM'); throw errno('ESRCH'); } });
  assert.equal(P.isAlive(1), true);
  assert.equal(P.isAlive(2), true);
  assert.equal(P.isAlive(3), false);
  assert.equal(P.isAlive(0), false);
  assert.equal(P.isAlive(undefined), false);
  assert.deepEqual(calls.kill, [[1, 0], [2, 0], [3, 0]]);
});

// ---------------- processInfo ----------------

test('processInfo win32: tasklist CSV, no match, failure', () => {
  let out = fix('tasklist.csv');
  const { P, calls } = mk('win32', { execSync: () => { if (out === null) throw new Error('boom'); return out; } });
  assert.deepEqual(P.processInfo(4242), { pid: 4242, name: 'node.exe' });
  assert.deepEqual(calls.execSync[0].slice(0, 2), ['tasklist', ['/FI', 'PID eq 4242', '/FO', 'CSV', '/NH']]);
  out = fix('tasklist-empty.txt');
  assert.equal(P.processInfo(4242), null);
  out = null;
  assert.equal(P.processInfo(4242), null);
  assert.equal(P.processInfo(0), null);
  assert.equal(calls.execSync.length, 3);
});

test('processInfo linux/darwin: ps -o comm=, basename and lower case', () => {
  const l = mk('linux', { execSync: () => 'node\n' });
  assert.deepEqual(l.P.processInfo(100), { pid: 100, name: 'node' });
  assert.deepEqual(l.calls.execSync[0].slice(0, 2), ['ps', ['-o', 'comm=', '-p', '100']]);
  const d = mk('darwin', { execSync: () => '/Applications/Foo.app/Contents/MacOS/Java\n' });
  assert.deepEqual(d.P.processInfo(5), { pid: 5, name: 'java' });
  assert.equal(mk('linux', { execSync: () => '\n' }).P.processInfo(5), null);
  assert.equal(mk('linux', { execSync: () => { throw new Error('exit 1'); } }).P.processInfo(5), null);
});

// ---------------- listProcesses ----------------

test('listProcesses win32: CIM query via PowerShell with name filter and detailed fields', async () => {
  const { P, calls } = mk('win32', { exec: async () => fix('cim.json') });
  const l = await P.listProcesses({ names: ['node', 'java'], detailed: true, timeoutMs: 1234 });
  assert.equal(l.length, 2);
  const [f, a, o] = calls.exec[0];
  assert.equal(f, 'powershell');
  assert.deepEqual(a.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(a[3], /^Get-CimInstance Win32_Process -Filter "Name='node\.exe' or Name='java\.exe'" \| Select-Object .*WorkingSetSize,HandleCount,KernelModeTime,UserModeTime \| ConvertTo-Json -Compress$/);
  assert.equal(o.timeout, 1234);
  await P.listProcesses();
  assert.equal(calls.exec[1][1][3], 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress');
});

test('listProcesses win32: falls back to wmic (name filter in JS), throws when both fail', async () => {
  const { P, calls } = mk('win32', { exec: async (f) => { if (f === 'powershell') throw new Error('no ps'); return fix('wmic.csv'); } });
  const l = await P.listProcesses({ names: ['python'] });
  assert.deepEqual(l.map((s) => s.pid), [300]);
  assert.equal(calls.exec[1][0], 'wmic');
  assert.equal(calls.exec[1][1].at(-1), '/format:csv');
  const all = await P.listProcesses({ nameIncludes: 'NODE' });
  assert.deepEqual(all.map((s) => s.pid), [100]);

  const bad = mk('win32', { exec: async (f) => { throw new Error(`${f} missing\nmore`); } });
  await assert.rejects(bad.P.listProcesses(), /powershell: powershell missing; wmic: wmic missing/);
});

test('listProcesses linux: ps arguments, name filter (python matches python3.12), nameIncludes', async () => {
  const { P, calls } = mk('linux', { exec: async () => fix('ps-linux.txt') });
  const l = await P.listProcesses({ names: ['python', 'node'], detailed: true });
  assert.deepEqual(l.map((s) => s.pid).sort(), [100, 300]);
  assert.deepEqual(calls.exec[0][1], ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'rss=', '-o', 'time=', '-o', 'comm=', '-o', 'args=']);
  assert.equal(calls.exec[0][0], 'ps');
  const k = await P.listProcesses({ nameIncludes: 'SYSTEM', detailed: true });
  assert.deepEqual(k.map((s) => s.pid), [1]);
  const plain = mk('linux', { exec: async () => '  5  1  100 bash            -bash\n' });
  assert.deepEqual((await plain.P.listProcesses()).map((s) => [s.pid, s.name, s.cmd]), [[5, 'bash', '-bash']]);
  assert.ok(!plain.calls.exec[0][1].includes('time='), 'time column only when detailed');
});

test('listProcesses linux: without ps falls back to /proc; darwin without ps throws', async () => {
  const files = {
    '/proc/300/stat': fix('proc-stat.txt'),
    '/proc/300/cmdline': '/home/u/.venv/bin/python\0-I\0sunucu.py\0',
    '/proc/1/stat': '1 (systemd) S 0 1 1 0 -1 0 0 0 0 0 5 5 0 0 20 0 1 0 1 1 100',
  };
  const fakeFs = {
    existsSync: () => false,
    readdirSync: (d) => { assert.equal(d, '/proc'); return ['1', 'self', '300', 'sys']; },
    readFileSync: (f) => { if (!(f in files)) throw errno('ENOENT'); return files[f]; },
  };
  const { P } = mk('linux', { exec: async () => { throw errno('ENOENT'); }, fs: fakeFs });
  const l = await P.listProcesses();
  assert.deepEqual(l.map((s) => [s.pid, s.ppid, s.name, s.cmd]), [[1, 0, 'systemd', ''], [300, 1, 'python3 (tts) x', '/home/u/.venv/bin/python -I sunucu.py']]);
  assert.equal(l[1].rss, 2560 * 4096);
  assert.equal(l[1].cpu100ns, 2 * 1e7); // 200 ticks at 100 Hz = 2 s

  const d = mk('darwin', { exec: async () => { throw new Error('ps gone'); } });
  await assert.rejects(d.P.listProcesses(), /ps: ps gone/);
});

// ---------------- killTree ----------------

test('killTree win32: taskkill /PID /T /F; /T omitted for tree:false; failure checks liveness', async () => {
  const { P, calls } = mk('win32', { execSync: () => '' });
  assert.equal(await P.killTree(123), true);
  assert.deepEqual(calls.execSync[0].slice(0, 2), ['taskkill', ['/PID', '123', '/T', '/F']]);
  assert.equal(calls.execSync[0][2].stdio, 'ignore');
  await P.killTree(124, { tree: false });
  assert.deepEqual(calls.execSync[1][1], ['/PID', '124', '/F']);
  assert.equal(calls.kill.length, 0, 'no POSIX signals on Windows');

  const gone = mk('win32', { execSync: () => { throw new Error('not found'); }, kill: () => { throw errno('ESRCH'); } });
  assert.equal(await gone.P.killTree(5), true);
  const stuck = mk('win32', { execSync: () => { throw new Error('access denied'); }, kill: () => true });
  assert.equal(await stuck.P.killTree(5), false);
  assert.equal(await mk('win32').P.killTree(0), true);
});

test('killTree posix: process group gets SIGTERM, then SIGKILL for remaining members', async () => {
  const k = fakeKill({ alive: [123], groups: [123], onSignal: (pid, sig, live) => { if (sig === 'SIGTERM') live.delete(123); } });
  const { P, calls, clock } = mk('linux', { kill: k.kill });
  assert.equal(await P.killTree(123, { graceMs: 3000 }), true);
  const sigs = calls.kill.filter(([, s]) => s !== 0);
  assert.deepEqual(sigs, [[-123, 'SIGTERM'], [-123, 'SIGKILL']]);
  assert.ok(clock() < 3000, 'did not wait the full grace period once the leader exited');
});

test('killTree posix: SIGTERM ignored -> waits graceMs (fake clock) then SIGKILL', async () => {
  const k = fakeKill({ alive: [50], groups: [50], onSignal: (pid, sig, live) => { if (sig === 'SIGKILL') live.delete(50); } });
  const { P, calls, clock } = mk('darwin', { kill: k.kill });
  assert.equal(await P.killTree(50, { graceMs: 3000 }), true);
  assert.deepEqual(calls.kill.filter(([, s]) => s !== 0), [[-50, 'SIGTERM'], [-50, 'SIGKILL']]);
  assert.ok(clock() >= 3000);
});

test('killTree posix: unkillable process -> false after the SIGKILL wait', async () => {
  const k = fakeKill({ alive: [60], groups: [60] });
  const { P, clock } = mk('linux', { kill: k.kill });
  assert.equal(await P.killTree(60, { graceMs: 1000 }), false);
  assert.ok(clock() >= 3000);
});

test('killTree posix: no process group -> single pid; already gone -> true; EPERM -> false', async () => {
  const k = fakeKill({ alive: [70], onSignal: (pid, sig, live) => { if (sig === 'SIGTERM') live.delete(70); } });
  const a = mk('linux', { kill: k.kill });
  assert.equal(await a.P.killTree(70), true);
  assert.deepEqual(a.calls.kill.filter(([, s]) => s !== 0), [[-70, 'SIGTERM'], [70, 'SIGTERM']]);

  const b = mk('linux', { kill: fakeKill().kill });
  assert.equal(await b.P.killTree(71), true);
  assert.deepEqual(b.calls.kill, [[-71, 'SIGTERM'], [71, 'SIGTERM']]);

  const c = mk('linux', { kill: fakeKill({ eperm: true }).kill });
  assert.equal(await c.P.killTree(72), false);

  const d = mk('linux', { kill: fakeKill({ alive: [73], groups: [73], onSignal: (p, s, live) => live.delete(73) }).kill });
  await d.P.killTree(73, { tree: false });
  assert.ok(d.calls.kill.every(([pid]) => pid > 0), 'tree:false never signals the group');
  assert.equal(await mk('linux').P.killTree(null), true);
});

// ---------------- notify ----------------

test('notify win32: hidden detached PowerShell balloon, sanitized text, MCMATE_NOTIFY=0 disables', () => {
  const { P, calls } = mk('win32');
  assert.equal(P.notify("Ti'tle\"$x`", 'line1\nline2'), true);
  const [f, a, o] = calls.spawn[0];
  assert.equal(f, 'powershell');
  assert.deepEqual(a.slice(0, 5), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command']);
  assert.match(a[5], /NotifyIcon/);
  assert.match(a[5], /ShowBalloonTip\(10000, 'Ti tle  x ', 'line1 line2'/);
  assert.deepEqual([o.detached, o.windowsHide, o.stdio], [true, true, 'ignore']);
  assert.equal(calls.children[0].unrefd, true);
  assert.equal(typeof calls.children[0].handlers.error, 'function');

  const off = mk('win32', { env: { MCMATE_NOTIFY: '0' } });
  assert.equal(off.P.notify('a', 'b'), false);
  assert.equal(off.calls.spawn.length, 0);
});

test('notify linux: notify-send when present, no-op when missing or spawn throws', () => {
  const { P, calls } = mk('linux', { which: (c) => (c === 'notify-send' ? '/usr/bin/notify-send' : null) });
  assert.equal(P.notify('T', 'B'), true);
  assert.deepEqual(calls.spawn[0].slice(0, 2), ['notify-send', ['--app-name=mcmate', '--', 'T', 'B']]);
  const none = mk('linux');
  assert.equal(none.P.notify('T', 'B'), false);
  assert.equal(none.calls.spawn.length, 0);
  const boom = mk('linux', { which: () => '/x', spawn: () => { throw errno('ENOENT'); } });
  assert.equal(boom.P.notify('T', 'B'), false);
});

test('notify darwin: osascript display notification, no-op when missing', () => {
  const { P, calls } = mk('darwin', { which: (c) => (c === 'osascript' ? '/usr/bin/osascript' : null) });
  assert.equal(P.notify('Title\\', 'Body "q"'), true);
  assert.deepEqual(calls.spawn[0][1], ['-e', 'display notification "Body  q " with title "Title "']);
  assert.equal(mk('darwin').P.notify('a', 'b'), false);
});

// ---------------- keepAwake ----------------

test('keepAwake win32: SetThreadExecutionState helper via encoded PowerShell, stops once', () => {
  const { P, calls } = mk('win32');
  const h = P.keepAwake({ reason: 'test', durationSec: 89.2 });
  assert.equal(h.active, true);
  assert.equal(h.method, 'SetThreadExecutionState');
  const [f, a, o] = calls.spawn[0];
  assert.equal(f, 'powershell');
  assert.deepEqual(a.slice(0, 5), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand']);
  const script = Buffer.from(a[5], 'base64').toString('utf16le');
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483649\)/); // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483648\)/); // reset to ES_CONTINUOUS
  assert.match(script, /\(Get-Date\)\.AddSeconds\(90\)/);
  assert.match(script, /Get-Process -Id 777 /); // exits when the parent dies
  assert.equal(o.detached, true);
  h.stop(); h.stop();
  assert.equal(calls.children[0].killed, 1);

  const forever = mk('win32');
  forever.P.keepAwake();
  assert.match(Buffer.from(forever.calls.spawn[0][1][5], 'base64').toString('utf16le'), /\[datetime\]::MaxValue/);
});

test('keepAwake linux: systemd-inhibit sleep N | parent-bound shell loop; missing tool -> warn + inactive no-op', () => {
  const { P, calls } = mk('linux', { which: (c) => (c === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null) });
  const h = P.keepAwake({ reason: 'long "run"', durationSec: 60 });
  assert.equal(h.method, 'systemd-inhibit');
  assert.deepEqual(calls.spawn[0].slice(0, 2), ['systemd-inhibit', ['--what=sleep', '--who=mcmate', '--why=long  run ', '--mode=block', 'sleep', '60']]);
  P.keepAwake();
  assert.equal(calls.spawn[1][1].at(-1), 'while kill -0 777 2>/dev/null; do sleep 5; done'); // A40(4): no orphan sleep infinity

  const none = mk('linux');
  const n = none.P.keepAwake({ durationSec: 10 });
  assert.deepEqual([n.active, n.method], [false, null]);
  assert.doesNotThrow(() => n.stop());
  assert.equal(none.calls.spawn.length, 0);
  assert.match(none.calls.warn[0], /systemd-inhibit/);

  const boom = mk('linux', { which: () => '/x', spawn: () => { throw errno('ENOENT'); } });
  assert.equal(boom.P.keepAwake().active, false);
  assert.equal(boom.calls.warn.length, 1);
});

test('keepAwake darwin: caffeinate -i -t N or -i -w <own pid>; missing -> no-op', () => {
  const { P, calls } = mk('darwin', { which: (c) => (c === 'caffeinate' ? '/usr/bin/caffeinate' : null) });
  assert.equal(P.keepAwake({ durationSec: 30 }).method, 'caffeinate');
  assert.deepEqual(calls.spawn[0].slice(0, 2), ['caffeinate', ['-i', '-t', '30']]);
  P.keepAwake();
  assert.deepEqual(calls.spawn[1][1], ['-i', '-w', '777']);
  assert.equal(mk('darwin').P.keepAwake().active, false);
});

// ---------------- openUrl, python, npm, hints, which ----------------

test('openUrl: only http(s)/file; rundll32 / xdg-open / open; missing opener -> false', () => {
  const w = mk('win32');
  assert.equal(w.P.openUrl('javascript:alert(1)'), false);
  assert.equal(w.P.openUrl('https://example.com/a?b=1&c=2'), true);
  assert.deepEqual(w.calls.spawn[0].slice(0, 2), ['rundll32', ['url.dll,FileProtocolHandler', 'https://example.com/a?b=1&c=2']]);
  const l = mk('linux', { which: (c) => (c === 'xdg-open' ? '/usr/bin/xdg-open' : null) });
  assert.equal(l.P.openUrl('http://x'), true);
  assert.equal(l.calls.spawn[0][0], 'xdg-open');
  const d = mk('darwin', { which: (c) => (c === 'open' ? '/usr/bin/open' : null) });
  assert.equal(d.P.openUrl('file:///tmp/a.html'), true);
  assert.equal(d.calls.spawn[0][0], 'open');
  assert.equal(mk('linux').P.openUrl('http://x'), false);
});

test('pythonBin (venv layout) and pythonLauncher (py -3 vs python3, MCMATE_PYTHON override)', () => {
  assert.equal(mk('win32').P.pythonBin('C:\\mcmate\\ses\\tts\\.venv'), 'C:\\mcmate\\ses\\tts\\.venv\\Scripts\\python.exe');
  assert.equal(mk('linux').P.pythonBin('/srv/mcmate/ses/tts/.venv'), '/srv/mcmate/ses/tts/.venv/bin/python');
  assert.equal(mk('darwin').P.pythonBin('/Users/u/.venv'), '/Users/u/.venv/bin/python');
  assert.deepEqual(mk('win32').P.pythonLauncher(), { cmd: 'py', args: ['-3'] });
  assert.deepEqual(mk('linux').P.pythonLauncher(), { cmd: 'python3', args: [] });
  assert.deepEqual(mk('darwin').P.pythonLauncher(), { cmd: 'python3', args: [] });
  assert.deepEqual(mk('win32', { env: { MCMATE_PYTHON: 'C:\\Py\\python.exe' } }).P.pythonLauncher(), { cmd: 'C:\\Py\\python.exe', args: [] });
});

test('npmCmd and portIpucu per platform', () => {
  assert.deepEqual(mk('win32').P.npmCmd(['run', 'build']), { cmd: 'cmd.exe', args: ['/d', '/s', '/c', 'npm run build'] });
  assert.deepEqual(mk('linux').P.npmCmd(['run', 'build']), { cmd: 'npm', args: ['run', 'build'] });
  assert.equal(mk('win32').P.portIpucu(47811), 'netstat -ano | findstr :47811');
  assert.equal(mk('linux').P.portIpucu(47811), 'ss -ltnp | grep :47811');
  assert.equal(mk('darwin').P.portIpucu(), 'lsof -nP -iTCP:PORT');
});

test('which (default resolver): PATH/Path + PATHEXT on win32, PATH on posix', () => {
  const winFs = { existsSync: (f) => f === 'C:\\tools\\npm.CMD' };
  const w = createPlatform({ platform: 'win32', env: { Path: 'C:\\bin;C:\\tools', PATHEXT: '.EXE;.CMD' }, fs: winFs });
  assert.equal(w.which('npm'), 'C:\\tools\\npm.CMD');
  assert.equal(w.which('nope'), null);
  const pFs = { existsSync: (f) => f === '/bin/notify-send' };
  const l = createPlatform({ platform: 'linux', env: { PATH: '/usr/bin:/bin' }, fs: pFs });
  assert.equal(l.which('notify-send'), '/bin/notify-send');
  assert.equal(createPlatform({ platform: 'linux', env: {}, fs: pFs }).which('notify-send'), null);
});

test('default export is built for the host platform and named exports are its members', () => {
  assert.equal(M.default.platform, process.platform);
  assert.equal(M.platform, process.platform);
  assert.equal(M.isWindows, process.platform === 'win32');
  for (const k of ['exeName', 'sameImage', 'isAlive', 'processInfo', 'listProcesses', 'killTree', 'notify', 'keepAwake', 'openUrl', 'pythonBin', 'pythonLauncher', 'npmCmd', 'portIpucu', 'which']) {
    assert.equal(typeof M[k], 'function', k);
    assert.equal(M[k], M.default[k], k);
  }
  assert.equal(typeof M.default.shellQuote, 'function');
});

test('G27: process lists name a thread-renamed Node main thread (node-MainThread) by its argv0', () => {
  assert.equal(imageName('node-MainThread', '/content/node/bin/node /x/supervisor/dist/index.js'), 'node');
  assert.equal(imageName('MainThread', 'node /x/mcp-server.js --fast'), 'node');
  assert.equal(imageName('java', '/x/jdk25/bin/java -jar paper.jar'), 'java');
  assert.equal(imageName('node-MainThread', ''), 'node-MainThread', 'no command line: the comm stays');
  const l = psOutputParse('14019     1  91234 node-MainThread  /content/node/bin/node --env-file=/c/a.env /c/supervisor/dist/index.js\n');
  assert.equal(l[0].name, 'node');
  assert.match(l[0].cmd, /supervisor\/dist\/index\.js$/);
});
