// @ts-check
// Versioned English settings (config.json `version: 1`, schema: supervisor/src/settings/schema.ts).
// The voice bridge only reads: owner, people, botName, voice.{wakeWords,secondaryWakeWords,stt.hints,idleUnloadMin,wake},
// channels.discord. No dependencies; the file is read raw (the supervisor validates it).
//   MCMATE_ROOT    install root (repository checkout)
//   MCAI_KOK       older name of the same root (private tools); used when MCMATE_ROOT is not set
//   MCMATE_CONFIG  explicit config file (resolved against the root); when set it is the only candidate
// Without either variable the root is the checkout that contains this file (same rule as the supervisor's
// settings/paths.ts findCheckoutRoot): private layout `<root>/ses/src`, open-source layout `<root>/packages/voice/src`.
// Görev 30: when this code is a packaged install (npm/npx) the root is the user's data folder instead (defaultRoot).
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG_FILE_NAME = 'config.json';
export const LOCAL_CONFIG_FILE_NAME = 'config.local.json';

/**
 * The checkout root: the nearest ancestor of `here` that holds the supervisor package, either as
 * `packages/supervisor/package.json` (open-source layout, checked first: there `packages/` itself also looks like a
 * private checkout) or `supervisor/package.json` (private layout). Falls back to two levels above this file's folder.
 */
export function findCheckoutRoot(here = fileURLToPath(import.meta.url), exists = existsSync) {
  const ancestors = [];
  for (let dir = path.dirname(here); ;) {
    ancestors.push(dir);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const marker of [['packages', 'supervisor', 'package.json'], ['supervisor', 'package.json']]) {
    const hit = ancestors.find((d) => exists(path.join(d, ...marker)));
    if (hit) return hit;
  }
  return path.resolve(path.dirname(here), '..', '..');
}

// Görev 30: install kind and the default install (data) root. Same rule as tools/install-kind.mjs (contract test:
// tools/test/g30-data-root-contract.test.mjs). A checkout keeps its data in the checkout; a packaged install
// (`npm i -g mcmate`, `npx mcmate`: code inside node_modules, no .git) never writes into its own folder and uses the
// user's data folder. MCMATE_ROOT (then MCAI_KOK) always wins.
export const APP_DIR_NAME = 'mcmate';
/** This voice package's folder (`<checkout>/ses` or `<checkout>/packages/voice`): program files, read-only when packaged. */
export const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The user's data folder for mcmate (Windows %APPDATA%\mcmate, macOS Application Support, Linux XDG data home). */
export function userDataRoot({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const abs = (v) => {
    const s = String(v ?? '').trim();
    return s && p.isAbsolute(s) ? s : '';
  };
  if (platform === 'win32') return p.join(abs(env.APPDATA) || p.join(home, 'AppData', 'Roaming'), APP_DIR_NAME);
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', APP_DIR_NAME);
  return p.join(abs(env.XDG_DATA_HOME) || p.join(home, '.local', 'share'), APP_DIR_NAME);
}

/** How the code folder was installed: 'git' (also `npm link`), 'npx', 'npm' or 'source'. */
export function installKind({ codeRoot = findCheckoutRoot(), exists = existsSync, realpath = (p) => realpathSync.native(p) } = {}) {
  let real = codeRoot;
  try { real = realpath(codeRoot); } catch { /* not there: compare as written */ }
  if (exists(path.join(real, '.git')) || exists(path.join(codeRoot, '.git'))) return 'git';
  const parts = real.split(/[\\/]+/);
  if (!parts.includes('node_modules')) return 'source';
  return parts.includes('_npx') ? 'npx' : 'npm';
}

export const isPackagedKind = (kind) => kind === 'npm' || kind === 'npx';

/** Root used without MCMATE_ROOT / MCAI_KOK: the checkout itself, or the user data folder when packaged. */
export function defaultRoot(probe = {}) {
  const codeRoot = probe.codeRoot ?? findCheckoutRoot();
  if (!isPackagedKind(installKind({ ...probe, codeRoot }))) return codeRoot;
  return userDataRoot(probe);
}

/** True when the voice package at `codeDir` belongs to a packaged install (npm / npx). */
export function isPackagedCode(codeDir = PACKAGE_DIR, probe = {}) {
  return isPackagedKind(installKind({ ...probe, codeRoot: probe.codeRoot ?? findCheckoutRoot(path.join(codeDir, 'src', 'settings.js'), probe.exists ?? existsSync) }));
}

/** Install root: MCMATE_ROOT, then MCAI_KOK, then the checkout that contains this file (user data folder when packaged). */
export function rootDir(env = process.env, here) {
  const e = env.MCMATE_ROOT?.trim() || env.MCAI_KOK?.trim();
  return e ? path.resolve(e) : defaultRoot({ codeRoot: findCheckoutRoot(here) });
}

/**
 * Görev 30: folder of the voice data that is written or installed by the user: speech models (modeller/), the TTS
 * Python environment and log (tts/.venv, tts/tts.log), cached short answers (sesler/) and debug recordings
 * (kayitlar/). In a checkout this is the voice package folder itself (unchanged); in a packaged install it is
 * `<install root>/data/voice` (the program files, src/ and tts/server.py, stay in the package).
 * @param {{ root?: string, env?: NodeJS.ProcessEnv, codeDir?: string, packaged?: boolean }} [opts]
 *   root: install root (default rootDir(env)); packaged: force the packaged or the checkout layout (default: detect from codeDir)
 */
export function voiceDataDir({ root, env = process.env, codeDir = PACKAGE_DIR, packaged } = {}) {
  const p = packaged ?? isPackagedCode(codeDir);
  return p ? path.join(root ?? rootDir(env), 'data', 'voice') : codeDir;
}

/** Config files tried in order. */
export function configCandidates(env = process.env, root = rootDir(env)) {
  const c = env.MCMATE_CONFIG?.trim();
  if (c) return [path.resolve(root, c)];
  return [path.join(root, LOCAL_CONFIG_FILE_NAME), path.join(root, CONFIG_FILE_NAME)];
}

/** First existing config file, or null. */
export function findSettingsFile(env = process.env, root = rootDir(env)) {
  return configCandidates(env, root).find((f) => existsSync(f)) ?? null;
}

let cache = { file: null, stamp: null, value: null };

/**
 * Reads a settings file (BOM tolerant), cached by file identity. Missing or broken file → null. The key is mtime + ctime +
 * size + inode, not mtime alone: on Windows CI a file rewritten within the same timer tick kept its mtimeMs (Görev 17 EK 3).
 */
export function readSettingsFile(file) {
  try {
    const st = statSync(file);
    const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    if (cache.file === file && cache.stamp === stamp) return cache.value;
    const value = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    cache = { file, stamp, value };
    return value;
  } catch {
    return null;
  }
}

/**
 * Private legacy fallback; the open-source export drops private/. Converts the old Turkish-keyed files
 * in memory when no v1 config exists. Returns null when the converter is not present.
 */
export function legacySettings(root = rootDir()) {
  const file = path.join(root, 'private', 'legacy', 'convert-settings.mjs');
  if (!existsSync(file)) return null;
  try {
    const mod = createRequire(import.meta.url)(file);
    return mod.convertLegacy({ root })?.settings ?? null;
  } catch {
    return null;
  }
}

/** Where the bridge gets its settings: `{ file }` (re-read on change) or `{ settings }` (fixed object). */
export function settingsSource(env = process.env, root = rootDir(env)) {
  const file = findSettingsFile(env, root);
  if (file) return { file };
  return { settings: legacySettings(root) ?? {} };
}

/** Settings object for an `ayarlar` value: `ayarlar.settings`, else `ayarlar.settingsFile`, else {}. */
export function settingsOf(ayarlar) {
  if (ayarlar?.settings && typeof ayarlar.settings === 'object') return ayarlar.settings;
  if (ayarlar?.settingsFile) return readSettingsFile(ayarlar.settingsFile) ?? {};
  return {};
}

const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
const people = (s) => (Array.isArray(s?.people) ? s.people.filter((p) => p && typeof p.minecraftName === 'string' && p.minecraftName) : []);

/** Accounts that can never be the bot's name (owner.forbiddenAccounts + owner.minecraftName), lower case. */
export function forbiddenNames(s) {
  const out = [...list(s?.owner?.forbiddenAccounts)];
  if (typeof s?.owner?.minecraftName === 'string' && s.owner.minecraftName) out.push(s.owner.minecraftName);
  return [...new Set(out.map((x) => x.toLowerCase()))];
}

const correctionsCache = new WeakMap();
/** people[].sttAliases → { minecraftName: [aliases] } (people without aliases are left out). Same object per settings object. */
export function sttCorrections(s) {
  if (s && typeof s === 'object' && correctionsCache.has(s)) return correctionsCache.get(s);
  const out = {};
  for (const p of people(s)) {
    const a = list(p.sttAliases);
    if (a.length) out[p.minecraftName] = a;
  }
  if (s && typeof s === 'object') correctionsCache.set(s, out);
  return out;
}

const MEMBER_ROLES = new Set(['owner', 'trusted', 'friend']);

/**
 * Discord ID → { mc, friend } from people[]. Görev 20 A36(3): only owner / trusted / friend (or no role) are friends;
 * "guest", "Guest" and unknown roles are not (allow list, not a single deny value).
 */
export function personByDiscordId(s, discordId) {
  const id = String(discordId ?? '');
  if (!id) return null;
  const p = people(s).find((x) => String(x.discordId ?? '') === id);
  return p ? { mc: p.minecraftName, arkadas: p.role === undefined || p.role === null || MEMBER_ROLES.has(p.role) } : null;
}

/** Names speech-to-text should be biased towards: display names and STT aliases of people. */
export function peopleHints(s) {
  const out = [];
  for (const p of people(s)) {
    if (typeof p.displayName === 'string' && p.displayName.trim()) out.push(p.displayName.trim());
    out.push(...list(p.sttAliases));
  }
  return out;
}

export const botName = (s) => (typeof s?.botName === 'string' && s.botName.trim() ? s.botName.trim() : null);
/** voice.wakeWords, or null when not configured. */
export const wakeWords = (s) => (Array.isArray(s?.voice?.wakeWords) && list(s.voice.wakeWords).length ? list(s.voice.wakeWords) : null);
/** voice.secondaryWakeWords, or null when not configured (an empty list is a valid setting). */
export const secondaryWakeWords = (s) => (Array.isArray(s?.voice?.secondaryWakeWords) ? list(s.voice.secondaryWakeWords) : null);
export const sttHints = (s) => list(s?.voice?.stt?.hints);

/** Görev 22 A: voice.idleUnloadMin (dakika; 0 = hep açık). Yoksa/geçersizse varsayılan 10. */
export const IDLE_UNLOAD_MIN_DEFAULT = 10;
export function idleUnloadMin(s) {
  const v = s?.voice?.idleUnloadMin;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 24 * 60 ? v : IDLE_UNLOAD_MIN_DEFAULT;
}

/**
 * Görev 22 A: bellek kipi. eager (eski davranış: STT/TTS açılışta yüklenir, hiç kapanmaz): MCMATE_VOICE_EAGER=1 ya da
 * voice.idleUnloadMin: 0. Döner: { eager, idleMs } (eager ise idleMs 0).
 */
export function voiceMemoryMode(s, env = process.env) {
  const min = idleUnloadMin(s);
  const eager = env?.MCMATE_VOICE_EAGER === '1' || min === 0;
  return { eager, idleMs: eager ? 0 : Math.round(min * 60_000) };
}

/**
 * Görev 22 B: voice.wake.{mode, model, threshold, score}. Yalnız ham değerler (geçerlilik wake-gate.js / kws.js'te);
 * sayı olmayan threshold/score null.
 */
export function wakeSettings(s) {
  const w = s?.voice?.wake ?? {};
  const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
  return {
    mode: typeof w.mode === 'string' ? w.mode.trim().toLowerCase() : null,
    model: typeof w.model === 'string' && w.model.trim() ? w.model.trim() : null,
    threshold: num(w.threshold, 0, 1),
    score: num(w.score, 0, 10),
  };
}

/** channels.discord → legacy ayarlar keys (only the ones that are set). */
export function discordChannelIds(s) {
  const d = s?.channels?.discord ?? {};
  const out = {};
  if (d.guildId) out.guildId = String(d.guildId);
  if (d.voiceChannelId) out.sesKanaliId = String(d.voiceChannelId);
  if (d.textChannelId) out.yaziKanaliId = String(d.textChannelId);
  return out;
}

/** Görev 22 C: voice.provider (local | cloud-free | cloud-paid). Bilinmeyen/yoksa 'local' (bugünkü davranış). */
export const VOICE_PROVIDERS = ['local', 'cloud-free', 'cloud-paid'];
export function voiceProvider(s) {
  const v = typeof s?.voice?.provider === 'string' ? s.voice.provider.trim().toLowerCase() : 'local';
  return VOICE_PROVIDERS.includes(v) ? v : 'local';
}
/** Görev 22 C: voice.cloud ham nesnesi (doğrulama schema.ts'te; okuyucu yalnız tür süzer). */
export const voiceCloud = (s) => (s?.voice?.cloud && typeof s.voice.cloud === 'object' && !Array.isArray(s.voice.cloud) ? s.voice.cloud : {});
/** Görev 22 C: budgets.voiceUsd (aylık $); yoksa/geçersizse null = sınırsız. */
export function voiceBudgetUsd(s) {
  const v = s?.budgets?.voiceUsd;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Task 26 (B9a): speech language. `voice.language`, else the top-level `language`, else the schema default `en`
 * (supervisor/src/settings/schema.ts). Returns the lower-case primary tag (`en`, `tr`, ...).
 */
export const VOICE_LANGUAGE_DEFAULT = 'en';
export function voiceLanguage(s) {
  for (const v of [s?.voice?.language, s?.language]) {
    const m = typeof v === 'string' ? /^([A-Za-z]{2,3})(?:[-_][A-Za-z]{2,4})?$/.exec(v.trim()) : null;
    if (m) return m[1].toLowerCase();
  }
  return VOICE_LANGUAGE_DEFAULT;
}

const LANGUAGE_CODES = {
  tr: { code: 'tr', locale: 'tr-TR', name: 'Türkçe' },
  en: { code: 'en', locale: 'en-US', name: 'English' },
  de: { code: 'de', locale: 'de-DE', name: 'German' },
  es: { code: 'es', locale: 'es-ES', name: 'Spanish' },
  fr: { code: 'fr', locale: 'fr-FR', name: 'French' },
};
/**
 * Cloud voice defaults for a language: `code` (ElevenLabs language_code), `locale` (Google TTS languageCode) and
 * `name` (used in the Gemini transcription prompt). A full tag in the setting (`en-GB`) is kept as the locale.
 */
export function voiceLanguageCodes(s) {
  const code = voiceLanguage(s);
  const known = LANGUAGE_CODES[code] ?? { code, locale: code, name: code };
  const raw = [s?.voice?.language, s?.language].find((v) => typeof v === 'string' && /^[A-Za-z]{2,3}[-_][A-Za-z]{2,4}$/.test(v.trim()));
  if (raw) { const [a, b] = raw.trim().split(/[-_]/); return { ...known, locale: `${a.toLowerCase()}-${b.length === 2 ? b.toUpperCase() : b}` }; }
  return { ...known };
}
