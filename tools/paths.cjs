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
function oturumLog({ kok = KOK, oss = L.OSS, env = process.env } = {}) {
  const acik = String(env.MCMATE_SESSION_SUMMARY_DIR || '').trim();
  if (acik) return path.resolve(kok, acik);
  const sup = String(env.MCMATE_SUPERVISOR_LOG || '').trim();
  if (oss && sup) return path.join(path.dirname(path.resolve(kok, sup)), 'sessions');
  return path.join(kok, 'loglar', 'oturumlar');
}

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
  SUP_LOG: L.SUP_LOG,
  SES: L.SES,
  PAKET_KOK: L.PAKET_KOK,
  MCP_LOG: L.MCP_LOG,
  SUNUCU: L.SUNUCU,
  LOGLAR: yol('loglar'),
  oturumLog,
  NOTLAR: yol('notlar'),
  GERCEK_IZIN: path.join(L.BOT, 'GERCEK-IZIN.txt'),
  OYUN_ADI: L.OYUN_ADI,
  MS_PROFIL: yol('gizli', 'ms-profil'),
  CLAUDE_PROFIL: process.env.MCMATE_CLAUDE_PROFILE ? path.resolve(process.env.MCMATE_CLAUDE_PROFILE) : os.homedir(),
  /** MCP'nin yamali yiginini (node_modules) yuklemek icin. */
  mcpRequire: (ad) => require('module').createRequire(path.join(L.MCP, 'package.json'))(ad),
};
