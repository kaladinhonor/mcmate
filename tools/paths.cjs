// mc-ai araclari icin tek kok: tum yollar bu dosyanin konumundan turetilir (A10-11).
// MCAI_KOK ortam degiskeni verilirse o kullanilir (testler ve tasinmis kopya icin).
// Claude profil klasoru: MCMATE_CLAUDE_PROFILE, yoksa isletim sisteminin kullanici klasoru.
//
// Task 26 (class 2): both checkout layouts resolve. The private layout keeps its packages at the root (bot,
// minecraft-agent-mcp, supervisor, ses); the open-source layout keeps them under packages/ (bot, mcp, supervisor,
// voice). The private name wins when it exists, so nothing changes there; `layout(root)` is exported for tests.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const KOK = process.env.MCAI_KOK ? path.resolve(process.env.MCAI_KOK) : path.resolve(__dirname, '..');
const yol = (...p) => path.join(KOK, ...p);

// Görev 30: install kind and the default install (data) root, the same rule as tools/install-kind.mjs (a CommonJS copy:
// this file is required synchronously; contract test tools/test/g30-data-root-contract.test.mjs). KOK above stays the
// code checkout (program files). A packaged install (npm/npx: code inside node_modules, no .git) writes only below its
// data root: MCMATE_ROOT, then MCAI_KOK, else the user's data folder. A checkout is unchanged.
const KOD_KOKU = path.resolve(__dirname, '..');
const APP_DIR_NAME = 'mcmate';

function userDataRoot({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const abs = (v) => {
    const s = String(v == null ? '' : v).trim();
    return s && p.isAbsolute(s) ? s : '';
  };
  if (platform === 'win32') return p.join(abs(env.APPDATA) || p.join(home, 'AppData', 'Roaming'), APP_DIR_NAME);
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', APP_DIR_NAME);
  return p.join(abs(env.XDG_DATA_HOME) || p.join(home, '.local', 'share'), APP_DIR_NAME);
}

function installKind({ codeRoot = KOD_KOKU, exists = fs.existsSync, realpath = (x) => fs.realpathSync.native(x) } = {}) {
  let real = codeRoot;
  try { real = realpath(codeRoot); } catch (_) { /* compare as written */ }
  if (exists(path.join(real, '.git')) || exists(path.join(codeRoot, '.git'))) return 'git';
  const parts = real.split(/[\\/]+/);
  if (!parts.includes('node_modules')) return 'source';
  return parts.includes('_npx') ? 'npx' : 'npm';
}

const isPackagedKind = (kind) => kind === 'npm' || kind === 'npx';

/** Root without MCMATE_ROOT / MCAI_KOK: the checkout, or the user's data folder when the code is packaged. */
function defaultRoot(probe = {}) {
  const codeRoot = probe.codeRoot || KOD_KOKU;
  return isPackagedKind(installKind(Object.assign({}, probe, { codeRoot }))) ? userDataRoot(probe) : codeRoot;
}

const PAKETLI = isPackagedKind(installKind());

/** Data (install) root: MCMATE_ROOT > MCAI_KOK > the checkout (KOK, as before), or the user's data folder when packaged. */
function veriKoku(env = process.env, { paketli = PAKETLI } = {}) {
  const e = String(env.MCMATE_ROOT || '').trim() || String(env.MCAI_KOK || '').trim();
  return e ? path.resolve(e) : paketli ? userDataRoot({ env }) : KOK;
}

/** Package folders and derived paths of a checkout root (private names first, then packages/...). */
function layout(kok, exists = fs.existsSync) {
  const y = (...p) => path.join(kok, ...p);
  const sec = (ozel, acik) => (exists(ozel) || !exists(acik) ? ozel : acik);
  const MCP = sec(y('minecraft-agent-mcp'), y('packages', 'mcp'));
  const OSS = MCP === y('packages', 'mcp');
  const BOT = sec(y('bot'), y('packages', 'bot'));
  const SUP = sec(y('supervisor'), y('packages', 'supervisor'));
  const SES = sec(y('ses'), y('packages', 'voice'));
  return {
    OSS,
    BOT,
    MCP,
    MCP_NM: path.join(MCP, 'node_modules'),
    SUP,
    SUP_LOG: path.join(SUP, 'loglar'),
    SES,
    /** The folder profile-relative paths (AGENT_DB, script arguments) resolve against: the one that holds bot/. */
    PAKET_KOK: path.dirname(BOT),
    /** MCP file log default, the same rule as the MCP server (<mcp package>/../loglar/mcp). */
    MCP_LOG: path.resolve(MCP, '..', 'loglar', 'mcp'),
    /** In-game name file: `mcmate login` writes <root>/data/minecraft-name.txt in the open-source layout. */
    OYUN_ADI: OSS ? sec(y('data', 'minecraft-name.txt'), y('gizli', 'oyun-adi.txt')) : y('gizli', 'oyun-adi.txt'),
    /** Local test server folder. It is part of the private layout only: null in the open-source layout. */
    SUNUCU: OSS ? null : y('test-sunucu'),
  };
}

const L = layout(KOK);

/**
 * Folder the session summaries are written to (tools/session-summary.cjs --yaz).
 * Default: <root>/loglar/oturumlar, as before.
 * Release fix 26: in the open-source layout, when the supervisor log was moved with MCMATE_SUPERVISOR_LOG (the
 * container image moves it to the data volume), the summaries go beside it: <parent of that folder>/sessions.
 * The default folder is not writable in the container and was outside the volume; the write failed without a trace.
 * MCMATE_SESSION_SUMMARY_DIR names the folder outright in any layout (also the way back to the old place).
 */
function oturumLog({ kok = KOK, oss = L.OSS, env = process.env, paketli = PAKETLI } = {}) {
  // Görev 30: a packaged install has no writable checkout: its folder is <data root>/data/logs/sessions (relative
  // values resolve against the data root as well).
  if (paketli) kok = veriKoku(env, { paketli });
  const acik = String(env.MCMATE_SESSION_SUMMARY_DIR || '').trim();
  if (acik) return path.resolve(kok, acik);
  const sup = String(env.MCMATE_SUPERVISOR_LOG || '').trim();
  if ((oss || paketli) && sup) return path.join(path.dirname(path.resolve(kok, sup)), 'sessions');
  if (paketli) return path.join(kok, 'data', 'logs', 'sessions');
  return path.join(kok, 'loglar', 'oturumlar');
}

/**
 * Görev 30: default log folders the helpers read (session-summary.cjs): the checkout's folders (layout), or the data
 * root's data/logs/{supervisor,mcp} in a packaged install (same places as the supervisor's LOG_DIR and the MCP's
 * DEFAULT_LOG_DIR there).
 */
function logYollari({ env = process.env, paketli = PAKETLI } = {}) {
  if (!paketli) return { SUP_LOG: L.SUP_LOG, MCP_LOG: L.MCP_LOG };
  const v = veriKoku(env, { paketli });
  return { SUP_LOG: path.join(v, 'data', 'logs', 'supervisor'), MCP_LOG: path.join(v, 'data', 'logs', 'mcp') };
}
const LOGS = logYollari();

module.exports = {
  KOK,
  yol,
  layout,
  OSS: L.OSS,
  BOT: L.BOT,
  GIZLI: yol('gizli'),
  MCP: L.MCP,
  MCP_NM: L.MCP_NM,
  SUP: L.SUP,
  SUP_LOG: LOGS.SUP_LOG,
  SES: L.SES,
  PAKET_KOK: L.PAKET_KOK,
  MCP_LOG: LOGS.MCP_LOG,
  SUNUCU: L.SUNUCU,
  LOGLAR: yol('loglar'),
  oturumLog,
  logYollari,
  KOD_KOKU,
  PAKETLI,
  userDataRoot,
  installKind,
  isPackagedKind,
  defaultRoot,
  veriKoku,
  NOTLAR: yol('notlar'),
  GERCEK_IZIN: path.join(L.BOT, 'GERCEK-IZIN.txt'),
  OYUN_ADI: L.OYUN_ADI,
  MS_PROFIL: yol('gizli', 'ms-profil'),
  CLAUDE_PROFIL: process.env.MCMATE_CLAUDE_PROFILE ? path.resolve(process.env.MCMATE_CLAUDE_PROFILE) : os.homedir(),
  /** MCP'nin yamali yiginini (node_modules) yuklemek icin. */
  mcpRequire: (ad) => require('module').createRequire(path.join(L.MCP, 'package.json'))(ad),
};
