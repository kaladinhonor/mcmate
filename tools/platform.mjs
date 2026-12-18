// mc-ai platform soyutlamasi (win32 | linux | darwin). Bagimliliksiz ESM (Gorev 12 EK 4, notlar/acik-kaynak/_taslak/capraz-platform.md).
// Windows davranisi bugunku kodla birebir: taskkill /T /F, tasklist CSV, Get-CimInstance Win32_Process (yedek wmic),
// PowerShell NotifyIcon balonu. Linux/macOS: surec grubu sinyalleri, ps (Linux'ta yoksa /proc), notify-send/osascript,
// systemd-inhibit/caffeinate, xdg-open/open. Arac yoksa bildirim/uyanik tutma/URL acma sessizce no-op olur.
//
// Test icin: createPlatform({ platform, exec, execSync, spawn, kill, which, env, fs, sleep, now, warn, selfPid }) — hepsi istege bagli.
//   exec(file, args, opts)     -> Promise<string stdout>   (hata: reddeder)
//   execSync(file, args, opts) -> string stdout            (hata: firlatir)
//   spawn(file, args, opts)    -> ChildProcess benzeri ({ pid, on, unref, kill })
//   kill(pid, sig)             -> process.kill benzeri
//   which(cmd)                 -> PATH'te varsa yol, yoksa null
//   sleep(ms) / now()          -> clock used by killTree grace loops (tests pass a fake clock; no real waiting)
// Varsayilan ihrac: process.platform icin kurulmus nesne (default) ve onun fonksiyonlari (adli ihraclar).
import childProcess from 'node:child_process';
import nodeFs from 'node:fs';
import path from 'node:path';

const varsayilanExec = (file, args, opts = {}) => new Promise((res, rej) =>
  childProcess.execFile(file, args, { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', ...opts }, (e, out) => (e ? rej(e) : res(out))));
const varsayilanExecSync = (file, args, opts = {}) => childProcess.execFileSync(file, args, { encoding: 'utf8', windowsHide: true, ...opts });
const uyuVarsayilan = (ms) => new Promise((r) => setTimeout(r, ms));

/** CIM alanlari: ayrintili (kaynak-ornekle) ve kisa (baslaticinin yetim taramasi). */
const CIM_KISA = 'ProcessId,ParentProcessId,Name,CommandLine';
const CIM_AYRINTILI = 'ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,HandleCount,KernelModeTime,UserModeTime';

// ---------- saf ayristiricilar (her platformda test edilir) ----------

/** Get-CimInstance ... | ConvertTo-Json -Compress -> normal bicim [{pid, ppid, name, cmd, rss, handles, cpu100ns}]. */
export function cimJsonParse(json) {
  const d = JSON.parse(json || '[]');
  return (Array.isArray(d) ? d : [d]).filter(Boolean).map((p) => ({
    pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name || '', cmd: p.CommandLine || '',
    rss: p.WorkingSetSize === undefined ? undefined : Number(p.WorkingSetSize) || 0,
    handles: p.HandleCount === undefined ? undefined : Number(p.HandleCount) || 0,
    cpu100ns: p.KernelModeTime === undefined && p.UserModeTime === undefined ? undefined : (Number(p.KernelModeTime) || 0) + (Number(p.UserModeTime) || 0),
  }));
}

/** wmic /format:csv: Node,CommandLine,HandleCount,KernelModeTime,Name,ParentProcessId,ProcessId,UserModeTime,WorkingSetSize. CommandLine virgul icerebilir: sagdan coz. */
export function wmicCsvParse(csv) {
  const out = [];
  const satirlar = String(csv).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of satirlar.slice(1)) {
    const p = l.split(',');
    if (p.length < 9) continue;
    const son = p.slice(-7);
    const cmd = p.slice(1, p.length - 7).join(',');
    const [tut, ker, name, ppid, pid, usr, ws] = son;
    if (!/^\d+$/.test(pid)) continue;
    out.push({ pid: Number(pid), ppid: Number(ppid), name, cmd, rss: Number(ws) || 0, handles: Number(tut) || 0, cpu100ns: (Number(ker) || 0) + (Number(usr) || 0) });
  }
  return out;
}

/** ps TIME alani: [[dd-]hh:]mm:ss[.cc] -> saniye (macOS "0:00.05", Linux "00:01:02" / "1-02:03:04"). */
export function psTimeSn(t) {
  const m = String(t || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  return (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3]) * 60) + Number(m[4]);
}

/**
 * `ps -A -ww -o pid= -o ppid= -o rss= [-o time=] -o comm= -o args=` ciktisi -> normal bicim.
 * comm bosluk icerebilir (macOS'ta tam yol): args genelde comm ile baslar, bolme noktasi buna gore bulunur; bulunamazsa ilk sozcuk.
 */
/**
 * Görev 27: Node 24+ on Linux renames its main thread ("node-MainThread" / "MainThread") and comm shows that name; the
 * image is then the basename of the command line's first word (argv0). Any other comm is kept as it is.
 */
export function imageName(comm, args) {
  const c = path.posix.basename(String(comm ?? ''));
  if (!/mainthread$/i.test(c)) return c;
  const argv0 = String(args ?? '').trim().split(/\s+/)[0];
  return argv0 ? path.posix.basename(argv0) : c;
}

export function psOutputParse(text, { time = false } = {}) {
  const out = [];
  for (const satir of String(text).split(/\r?\n/)) {
    const l = satir.trim();
    if (!l) continue;
    const re = time ? /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/ : /^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;
    const m = l.match(re);
    if (!m) continue;
    const kalan = time ? m[5] : m[4];
    let comm = null, args = '';
    for (let i = kalan.indexOf(' '); i > 0; i = kalan.indexOf(' ', i + 1)) {
      const c = kalan.slice(0, i);
      if (kalan.slice(i + 1).startsWith(c)) { comm = c; args = kalan.slice(i + 1); break; }
    }
    // Linux procps pads the comm column to a fixed width: drop the padding before args.
    if (comm === null) { const i = kalan.indexOf(' '); comm = i < 0 ? kalan : kalan.slice(0, i); args = i < 0 ? '' : kalan.slice(i + 1).trimStart(); }
    const sn = time ? psTimeSn(m[4]) : null;
    out.push({
      pid: Number(m[1]), ppid: Number(m[2]), name: imageName(comm, args), cmd: args || comm,
      rss: Number(m[3]) * 1024, handles: undefined, cpu100ns: sn === null ? undefined : Math.round(sn * 1e7),
    });
  }
  return out;
}

/** /proc/<pid>/stat -> { pid, name, ppid, cpuTik, rssSayfa }. comm parantez icinde ve ')' icerebilir: son ')' esas alinir. */
export function procStatParse(text) {
  const s = String(text);
  const a = s.indexOf('('), b = s.lastIndexOf(')');
  if (a < 0 || b < a) return null;
  const f = s.slice(b + 2).trim().split(/\s+/); // f[0]=state(3), f[1]=ppid(4), f[11]=utime(14), f[12]=stime(15), f[21]=rss(24)
  return { pid: Number(s.slice(0, a).trim()), name: s.slice(a + 1, b), ppid: Number(f[1]), cpuTik: Number(f[11]) + Number(f[12]), rssSayfa: Number(f[21]) };
}

/** Komut satiri gosterimi icin tirnaklama (yalniz log/ipucu; calistirma execFile ile, kabuk yok). */
export function shellQuote(arg, platform = process.platform) {
  const s = String(arg);
  if (platform === 'win32') {
    if (s && !/[\s"]/.test(s)) return s;
    return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  }
  if (s && /^[\w@%+=:,./-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ---------- Windows `shell: true` steps (cmd.exe) ----------
// One rule for every place that has to run a `.cmd` shim through a shell (plugin installers, harness probes).
// Node joins `command` and `args` with spaces and hands the line to `cmd.exe /d /s /c "<line>"`, so the caller must
// quote. Inside double quotes cmd keeps spaces, `&`, `(`, `)` and `,` literal, but still expands `%NAME%`, lets `"`
// end the quoted part and (with delayed expansion) expands `!NAME!`; `^` is doubled by `call` in some shims and a
// line break ends the command. Those cannot be quoted safely, so such a value is refused instead (fail closed).

/** Characters a cmd.exe step never carries, quoted or not. */
export const CMD_UNSAFE = /["%!^<>|\r\n\0]/;
const CMD_PLAIN = /^[A-Za-z0-9._:/\\@+,=~-]+$/;

/** Thrown for a value that cannot be passed through cmd.exe safely. `key`/`vars` are the i18n message. */
export class ShellArgError extends Error {
  constructor(value, what = 'argument') {
    const shown = String(value).replace(/[\r\n\0]/g, ' ').slice(0, 120);
    super(`${what} ${JSON.stringify(shown)} holds a character that cannot be passed through the Windows shell safely (one of " % ! ^ < > | or a line break)`);
    this.name = 'ShellArgError';
    this.code = 'UNSAFE_SHELL_ARG';
    this.key = 'shell.unsafeArg';
    this.vars = { what, value: shown };
  }
}

/** true when `arg` can be a cmd.exe step value (after cmdShellArg quoting). */
export const cmdShellSafe = (arg) => typeof arg === 'string' && arg.length > 0 && !CMD_UNSAFE.test(arg);

/**
 * One value of a cmd.exe line: unchanged when it holds only plain characters, else wrapped in double quotes (a
 * trailing backslash run is doubled so the program does not read `\"` as an escaped quote). Throws ShellArgError
 * for an empty value or one that holds a CMD_UNSAFE character.
 */
export function cmdShellArg(arg, what = 'argument') {
  const s = String(arg ?? '');
  if (!cmdShellSafe(s)) throw new ShellArgError(s, what);
  if (CMD_PLAIN.test(s)) return s;
  return `"${s.replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * A spawn step `{ command, args, shell? }` that keeps its argument boundaries. Without `shell` the values pass through
 * untouched (no shell parses them). With `shell` (Windows `.cmd` shim) the command path and every argument are quoted
 * with cmdShellArg; an unsafe value throws ShellArgError before anything runs.
 */
export function shellStep(command, args = [], { shell = false } = {}) {
  if (!shell) return { command, args: [...args] };
  return { command: cmdShellArg(command, 'command'), args: args.map((a) => cmdShellArg(a)), shell: true };
}

// Gorev 20 A17: PowerShell tek tirnakli dizgeyi tipografik tirnaklar da (U+2018-U+201B) kapatir; cift tirnak
// esdegerleri (U+201C-U+201F) de atilir.
const temiz = (s) => String(s).replace(/['"`$\r\n\u2018-\u201F]/g, ' ').slice(0, 200);

export function createPlatform({
  platform = process.platform, exec = varsayilanExec, execSync = varsayilanExecSync, spawn = childProcess.spawn,
  kill = (pid, sig) => process.kill(pid, sig), which, env = process.env, fs = nodeFs, sleep = uyuVarsayilan, now = Date.now,
  warn = (m) => console.warn('[mcmate] WARNING:', m), selfPid = process.pid,
} = {}) {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;

  const whichF = which ?? ((cmd) => {
    const dirs = String(env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);
    const exts = win ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : [''];
    for (const d of dirs) for (const e of exts) { const f = P.join(d, cmd + e); try { if (fs.existsSync(f)) return f; } catch {} }
    return null;
  });

  /** Ayrik, gizli, cikti baglanmamis yardimci surec; hata (ENOENT vb.) yutulur. */
  function arkaPlan(file, args) {
    try {
      const c = spawn(file, args, { detached: true, windowsHide: true, stdio: 'ignore' });
      c?.on?.('error', () => {});
      c?.unref?.();
      return c;
    } catch { return null; }
  }

  const exeName = (base) => (win && !/\.exe$/i.test(base) ? `${base}.exe` : base);

  /**
   * Goruntu adi karsilastirmasi: win32 birebir (kucuk harf); posix'te .exe atilir, yalniz surum eki kabul
   * ('python' -> 'python3', 'python3.12'). Gorev 20 A40(5): 'nodemon' / 'node-red' artik 'node' sayilmaz.
   */
  function sameImage(actual, expected) {
    if (!actual || !expected) return false;
    const a = String(actual).toLowerCase(), e = String(expected).toLowerCase();
    if (win) return a === e;
    const ad = a.replace(/\.exe$/, ''), ed = e.replace(/\.exe$/, '');
    if (ad === ed) return true;
    return ad.startsWith(ed) && /^\d+(?:\.\d+)*$/.test(ad.slice(ed.length));
  }

  function isAlive(pid) {
    if (!pid) return false;
    try { kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }

  /** { pid, name } ya da null. win32: tasklist CSV (bugunku goruntuAdi); posix: ps -o comm= (macOS'ta tam yol -> basename). */
  function processInfo(pid) {
    if (!pid) return null;
    try {
      if (win) {
        const o = execSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
        const m = String(o).match(/^"([^"]+)"/m);
        return m ? { pid: Number(pid), name: m[1].toLowerCase() } : null;
      }
      const o = String(execSync('ps', ['-o', 'comm=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] })).trim();
      if (!o) return null;
      let name = path.posix.basename(o).toLowerCase();
      // Görev 27: Node 24+ on Linux renames its main thread ("node-MainThread" / "MainThread"), and comm shows that name, so a
      // running supervisor looked "already stopped". The executable link of the process gives the real image name.
      if (platform === 'linux' && /mainthread$/.test(name)) {
        try { name = path.posix.basename(fs.readlinkSync(`/proc/${pid}/exe`)).toLowerCase(); } catch (e) { warn(`process ${pid}: thread-renamed image, /proc/${pid}/exe unreadable (${e.code ?? e.message})`); }
      }
      return { pid: Number(pid), name };
    } catch { return null; }
  }

  /** Linux'ta ps yoksa (ince Docker imaji) /proc'tan okur. */
  function procListesi() {
    const out = [];
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const st = procStatParse(fs.readFileSync(`/proc/${d}/stat`, 'utf8'));
        if (!st) continue;
        let cmd = '';
        try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0+$/, '').replace(/\0/g, ' '); } catch {}
        out.push({ pid: st.pid, ppid: st.ppid, name: imageName(st.name, cmd), cmd, rss: st.rssSayfa * 4096, handles: undefined, cpu100ns: Math.round(st.cpuTik / 100 * 1e7) });
      } catch {}
    }
    return out;
  }

  /** Windows PowerShell sorgusu (bugunku kodla ayni metin). */
  function cimKomutu({ names, detailed }) {
    const filtre = names?.length ? ` -Filter "${names.map((n) => `Name='${exeName(n)}'`).join(' or ')}"` : '';
    return `Get-CimInstance Win32_Process${filtre} | Select-Object ${detailed ? CIM_AYRINTILI : CIM_KISA} | ConvertTo-Json -Compress`;
  }

  /**
   * Surec listesi: [{ pid, ppid, name, cmd, rss?, handles?, cpu100ns? }]. Hata -> firlatir.
   *   names: tam goruntu adlari (uzantisiz: 'node','python','java'); win32'de CIM -Filter olur (bugunku sorgu).
   *   nameIncludes: ad icinde gecen alt dize (buyuk/kucuk harf duyarsiz; JS tarafinda suzulur).
   *   detailed: RSS/tutamac/CPU alanlari (win: WorkingSetSize/HandleCount/Kernel+UserModeTime; posix: rss+time).
   * KOMUT SATIRI GIZLI DEGER ICEREBILIR: cagiran loglamamali.
   */
  async function listProcesses({ names, nameIncludes, detailed = false, timeoutMs = 30_000 } = {}) {
    let liste;
    if (win) {
      try {
        liste = cimJsonParse(await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', cimKomutu({ names, detailed })], { timeout: timeoutMs }));
      } catch (e1) {
        try {
          liste = wmicCsvParse(await exec('wmic', ['process', 'get', 'ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,HandleCount,KernelModeTime,UserModeTime', '/format:csv'], { timeout: timeoutMs }));
          if (names?.length) liste = liste.filter((s) => names.some((n) => sameImage(s.name, exeName(n))));
        } catch (e2) { throw new Error(`surec listesi alinamadi (powershell: ${String(e1.message).split('\n')[0]}; wmic: ${String(e2.message).split('\n')[0]})`); }
      }
    } else {
      const args = ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'rss=', ...(detailed ? ['-o', 'time='] : []), '-o', 'comm=', '-o', 'args='];
      try { liste = psOutputParse(await exec('ps', args, { timeout: timeoutMs }), { time: detailed }); }
      catch (e1) {
        if (platform !== 'linux') throw new Error(`surec listesi alinamadi (ps: ${String(e1.message).split('\n')[0]})`);
        try { liste = procListesi(); } catch (e2) { throw new Error(`surec listesi alinamadi (ps: ${String(e1.message).split('\n')[0]}; /proc: ${e2.message})`); }
      }
      if (names?.length) liste = liste.filter((s) => names.some((n) => sameImage(s.name, n)));
    }
    if (nameIncludes) { const k = String(nameIncludes).toLowerCase(); liste = liste.filter((s) => String(s.name).toLowerCase().includes(k)); }
    return liste;
  }

  /**
   * Surec agacini kapatir; true = kapandi (ya da zaten yoktu).
   *   win32: taskkill /PID <pid> [/T] /F (bugunku agacKapat); basarisizsa surec hala yasiyor mu bakilir.
   *   posix: surec grubu (bilesenler detached = setsid) -> kill(-pid, SIGTERM); grup yoksa tek pid. graceMs sonra SIGKILL.
   */
  async function killTree(pid, { tree = true, graceMs = 3000 } = {}) {
    if (!pid) return true;
    if (win) {
      try { execSync('taskkill', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], { stdio: 'ignore' }); return true; } catch { return !isAlive(pid); }
    }
    const gonder = (sig) => {
      if (tree) { try { kill(-pid, sig); return 'grup'; } catch (e) { if (e.code === 'EPERM') return 'izin'; } }
      try { kill(pid, sig); return 'tek'; } catch (e) { return e.code === 'ESRCH' ? 'yok' : 'izin'; }
    };
    const ilk = gonder('SIGTERM');
    if (ilk === 'yok') return true;
    if (ilk === 'izin') return !isAlive(pid);
    const t0 = now();
    while (isAlive(pid) && now() - t0 < graceMs) await sleep(100);
    if (!isAlive(pid) && ilk !== 'grup') return true;
    gonder('SIGKILL'); // grup: lider olse bile kalan uyeler icin
    const t1 = now();
    while (isAlive(pid) && now() - t1 < 2000) await sleep(100);
    return !isAlive(pid);
  }

  /** Masaustu bildirimi; MCMATE_NOTIFY=0 kapatir; arac yoksa no-op. Ayrik + unref, hata yutulur. */
  function notify(title, body) {
    if (env.MCMATE_NOTIFY === '0') return false;
    if (win) {
      const ps = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Warning; $n.Visible = $true; $n.ShowBalloonTip(10000, '${temiz(title)}', '${temiz(body)}', 'Warning'); Start-Sleep -Seconds 11; $n.Dispose()`;
      return !!arkaPlan('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps]);
    }
    if (platform === 'darwin') {
      if (!whichF('osascript')) return false;
      const t = (s) => temiz(s).replace(/\\/g, ' ');
      return !!arkaPlan('osascript', ['-e', `display notification "${t(body)}" with title "${t(title)}"`]);
    }
    if (!whichF('notify-send')) return false;
    return !!arkaPlan('notify-send', ['--app-name=mcmate', '--', temiz(title), temiz(body)]);
  }

  /**
   * Sistemin uykuya gecmesini engeller -> { stop(), active, method }. Arac yoksa no-op + uyari.
   *   win32: gizli PowerShell yardimcisi SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED); sure bitince ya da ebeveyn olunce cikar.
   *   linux: systemd-inhibit --what=sleep ... sleep N; sure yoksa ebeveyn olunce biten kabuk dongusu (Gorev 20 A40(4):
   *   eski 'sleep infinity' ebeveyn coktugunde yetim kaliyordu).  darwin: caffeinate -i -t N (sure yoksa -w <ebeveyn pid>).
   */
  function keepAwake({ reason = 'mcmate', durationSec } = {}) {
    const sure = Number(durationSec) > 0 ? Math.ceil(Number(durationSec)) : null;
    const noop = (neden) => { warn(`uyanik tutma kullanilamiyor (${neden}); sistem uykuya gecebilir`); return { active: false, method: null, stop() {} }; };
    let file, args, method;
    if (win) {
      const bitis = sure ? `(Get-Date).AddSeconds(${sure})` : '[datetime]::MaxValue';
      const ps = `$k = Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);' -Name Uyanik -Namespace McAi -PassThru; [void]$k::SetThreadExecutionState([uint32]2147483649); $b = ${bitis}; while ((Get-Date) -lt $b) { if (-not (Get-Process -Id ${selfPid} -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Seconds 5 }; [void]$k::SetThreadExecutionState([uint32]2147483648)`;
      [file, args, method] = ['powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], 'SetThreadExecutionState'];
    } else if (platform === 'darwin') {
      if (!whichF('caffeinate')) return noop('caffeinate yok');
      [file, args, method] = ['caffeinate', sure ? ['-i', '-t', String(sure)] : ['-i', '-w', String(selfPid)], 'caffeinate'];
    } else {
      if (!whichF('systemd-inhibit')) return noop('systemd-inhibit yok');
      const bekle = sure ? ['sleep', String(sure)] : ['sh', '-c', `while kill -0 ${Number(selfPid) | 0} 2>/dev/null; do sleep 5; done`];
      [file, args, method] = ['systemd-inhibit', ['--what=sleep', '--who=mcmate', `--why=${temiz(reason)}`, '--mode=block', ...bekle], 'systemd-inhibit'];
    }
    const c = arkaPlan(file, args);
    if (!c) return noop(`${file} baslatilamadi`);
    let durdu = false;
    return {
      active: true, method, pid: c.pid,
      stop() { if (durdu) return; durdu = true; try { c.kill?.(); } catch {} },
    };
  }

  /** Varsayilan tarayicida acar (kabuk yok). win32: rundll32 url.dll (cmd /c start tirnak sorunu yok). */
  function openUrl(url) {
    const u = String(url);
    if (!/^(https?|file):/i.test(u)) return false;
    if (win) return !!arkaPlan('rundll32', ['url.dll,FileProtocolHandler', u]);
    const opener = platform === 'darwin' ? 'open' : 'xdg-open';
    if (!whichF(opener)) return false;
    return !!arkaPlan(opener, [u]);
  }

  /** venv icindeki python: win <venv>\Scripts\python.exe, posix <venv>/bin/python. */
  const pythonBin = (venvDir) => (win ? P.join(venvDir, 'Scripts', 'python.exe') : P.join(venvDir, 'bin', 'python'));

  /** Sistem Python baslaticisi: MCMATE_PYTHON > win32 `py -3` > posix `python3`. */
  function pythonLauncher() {
    if (env.MCMATE_PYTHON) return { cmd: env.MCMATE_PYTHON, args: [] };
    return win ? { cmd: 'py', args: ['-3'] } : { cmd: 'python3', args: [] };
  }

  /** `npm <args>`: win32'de npm bir .cmd oldugundan cmd.exe uzerinden (bugunku test-hepsi), posix'te dogrudan. */
  function npmCmd(args) {
    return win ? { cmd: 'cmd.exe', args: ['/d', '/s', '/c', `npm ${args.join(' ')}`] } : { cmd: 'npm', args: [...args] };
  }

  /** Port kullanan sureci bulma ipucu (yalniz mesaj). */
  const portIpucu = (p = 'PORT') => (win ? `netstat -ano | findstr :${p}` : platform === 'darwin' ? `lsof -nP -iTCP:${p}` : `ss -ltnp | grep :${p}`);

  return {
    platform, isWindows: win, exeName, sameImage, isAlive, processInfo, listProcesses, killTree, notify, keepAwake, openUrl,
    pythonBin, pythonLauncher, npmCmd, portIpucu, which: whichF, shellQuote: (a) => shellQuote(a, platform),
  };
}

const varsayilan = createPlatform();
export default varsayilan;
export const {
  platform, isWindows, exeName, sameImage, isAlive, processInfo, listProcesses, killTree, notify, keepAwake, openUrl,
  pythonBin, pythonLauncher, npmCmd, portIpucu, which,
} = varsayilan;
