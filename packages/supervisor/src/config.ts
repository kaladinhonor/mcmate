// Yapılandırma: yollar, ayarlar, MCP profili seçimi (gercek kilidi dahil).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { ProviderConfig, RolesConfig } from './provider/types.js'
import { loadInstallSettings, type InstallSettings } from './settings/load.js'
import { defaultRoot, findCheckoutRoot, isOssLayout, isPackagedCode, packageRoot, resolveConfigPath } from './settings/paths.js'
import type { Person, Settings } from './settings/schema.js'

/**
 * Paket kökü (bot/, supervisor/, gizli/, .runtime/ burada). Görev 20 A1: önce MCMATE_ROOT (kurulum kökü; `mcmate start`
 * bunu verir), sonra eski MCAI_KOK (özel deneylerin gölge kökü), yoksa bu dosyayı içeren checkout (findCheckoutRoot).
 * Açık kaynak düzeninde (packages/supervisor) paket kökü `<checkout>/packages`, özel düzende checkout'un kendisi.
 */
export function kokBul(env: NodeJS.ProcessEnv = process.env, dosya = fileURLToPath(import.meta.url)): string {
  return packageRoot(kurulumKokuBul(env, dosya))
}

/**
 * Kurulum kökü (checkout; Görev 20 A1): MCMATE_ROOT > MCAI_KOK > bu dosyayı içeren checkout. Açık kaynak düzeninde
 * paket kökünün (`packages/`) bir üstü. ms-login (`tools/ms-login.cjs`) ve ses köprüsü `gizli/oyun-adi.txt`'yi burada
 * kullanır; süpervizör de aynı dosyayı okur (oyunAdiDosyasi).
 */
export function kurulumKokuBul(env: NodeJS.ProcessEnv = process.env, dosya = fileURLToPath(import.meta.url)): string {
  const e = env.MCMATE_ROOT?.trim() || env.MCAI_KOK?.trim()
  // Görev 30: without a root variable a packaged install (npm/npx) uses the user's data folder (settings/paths.ts defaultRoot).
  return e ? path.resolve(e) : defaultRoot({ codeRoot: kodKokuBul(dosya) })
}

/** Görev 30: the checkout / package folder this code runs from (holds tools/ and the packages; read-only when packaged). */
export function kodKokuBul(dosya = fileURLToPath(import.meta.url)): string {
  return findCheckoutRoot(path.join(path.dirname(dosya), 'settings', 'x.js'))
}

export const MC_AI_ROOT = kokBul()
export const INSTALL_ROOT = kurulumKokuBul()
/** Görev 30: code checkout and its package root (where the shipped bot files, MCP build and presets are). */
export const CODE_ROOT = kodKokuBul()
export const CODE_PACKAGE_ROOT = packageRoot(CODE_ROOT)
/** Görev 30: true for an npm/npx install: every write goes under INSTALL_ROOT, nothing into CODE_ROOT. */
export const PACKAGED = isPackagedCode({ codeRoot: CODE_ROOT })
/** The bot folder of the install root: bot data (profile AGENT_DB), the owner's GERCEK-IZIN.txt, the model's working folder. */
export const BOT_DIR = path.join(MC_AI_ROOT, 'bot')
/** Görev 30: the bot folder shipped with the code (rules, MCP profiles, notification table); same as BOT_DIR in a checkout. */
export const BOT_CODE_DIR = path.join(CODE_PACKAGE_ROOT, 'bot')
export const SUPERVISOR_DIR = path.join(MC_AI_ROOT, 'supervisor')
/** Supervisor log folder: <package root>/supervisor/loglar in a checkout, <install root>/data/logs/supervisor when packaged. */
export const LOG_DIR = supervisorLogDir()
export const SECRET_DIR = path.join(INSTALL_ROOT, 'gizli')
export const GERCEK_IZIN_FILE = path.join(BOT_DIR, 'GERCEK-IZIN.txt')
// Görev 30: a packaged install starts with an empty data root. The bot folder there is the working folder of every
// model process (player, advisor; also in the plugin-mode event hub), which cannot start in a missing folder.
// Review A: only a process that was handed its root creates it while this module loads (the supervisor and the event
// hub that `mcmate` starts get MCMATE_ROOT). The CLI imports this module too (settings/connection.js): a read-only
// command, or a run whose --root names another root, must not create folders in the default data folder. The
// supervisor's entry (index.ts) calls ensureBotDir() itself, also when it was started without a root variable.
export function ensureBotDir(dir = BOT_DIR, packaged = PACKAGED): void {
  if (!packaged) return
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
}
if (PACKAGED && (process.env.MCMATE_ROOT?.trim() || process.env.MCAI_KOK?.trim())) ensureBotDir()

/** Görev 30: default supervisor log folder (MCMATE_SUPERVISOR_LOG still moves it, index.ts). */
export function supervisorLogDir(packaged = PACKAGED, kurulum = INSTALL_ROOT, paket = MC_AI_ROOT): string {
  return packaged ? path.join(kurulum, 'data', 'logs', 'supervisor') : path.join(paket, 'supervisor', 'loglar')
}

/**
 * Görev 30: a shipped bot file (CLAUDE.md, mcp-profiles.json, notifications.json, ...). `dir` is the folder asked for.
 * In a packaged install, when `dir` is the install's bot folder and the file is not there, the copy shipped with the
 * code is used (the data root holds no program files; a user copy in <root>/bot still wins). A checkout (also with
 * MCMATE_ROOT) reads `dir` only, as before.
 */
export function botDosyasi(ad: string, dir = BOT_DIR, exists: (p: string) => boolean = fs.existsSync, kodDir = BOT_CODE_DIR, packaged = PACKAGED): string {
  const f = path.join(dir, ad)
  if (!packaged || dir !== BOT_DIR || kodDir === dir || exists(f)) return f
  const k = path.join(kodDir, ad)
  return exists(k) ? k : f
}

/** Görev 30: the open-source layout test for an install root; a packaged install (always that layout) answers true. */
export function ossDuzeni(root: string, exists: (p: string) => boolean = fs.existsSync, packaged = PACKAGED, kod = CODE_ROOT): boolean {
  return isOssLayout(root, exists) || (packaged && isOssLayout(kod, exists))
}

/** Open-source name file: `mcmate login` writes the learned in-game name here (no trailing newline). */
export const NAME_FILE_REL = path.join('data', 'minecraft-name.txt')
/** Older name file (private tools and earlier releases). */
export const LEGACY_NAME_FILE_REL = path.join('gizli', 'oyun-adi.txt')

/**
 * The bot's in-game name file. Release fix 26: the first existing file of
 *   1. `<install root>/data/minecraft-name.txt` (written by `mcmate login`),
 *   2. `<install root>/gizli/oyun-adi.txt` (private tools, earlier releases),
 *   3. `<package root>/gizli/oyun-adi.txt` (oldest open-source place, Görev 20 A1).
 * Before this fix only 2 and 3 were read, so a fresh open-source install never learned the name its own login wrote.
 * When none exists the path a login would create is returned: 1 in the open-source layout, 2 otherwise.
 * Old order (2, then 3): MCMATE_NAME_FILE_LEGACY=1.
 */
export function oyunAdiDosyasi(
  kurulum = INSTALL_ROOT,
  paket = MC_AI_ROOT,
  exists: (p: string) => boolean = fs.existsSync,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const veri = path.join(kurulum, NAME_FILE_REL)
  const yeni = path.join(kurulum, LEGACY_NAME_FILE_REL)
  const eski = path.join(paket, LEGACY_NAME_FILE_REL)
  if (env.MCMATE_NAME_FILE_LEGACY === '1') return exists(yeni) || !exists(eski) ? yeni : eski
  for (const f of [veri, yeni, eski]) if (exists(f)) return f
  return ossDuzeni(kurulum, exists) ? veri : yeni
}

/** The name file as shown in messages: relative to the install root, forward slashes. */
export function oyunAdiDosyasiEtiketi(file = oyunAdiDosyasi(), kurulum = INSTALL_ROOT): string {
  const rel = path.relative(kurulum, file)
  return (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file).split(path.sep).join('/')
}
/** Botun gerçek oyun adı (girişten sonra yazılır). Gizli değil; gizli/ altında yalnız bu dosya okunur. */
export const OYUN_ADI_FILE = oyunAdiDosyasi()
export const BILINMIYOR = 'bilinmiyor'

// ---------------------------------------------------------------------------------------------
// Install settings (Task 12 B3a): versioned English config (settings/), personal data lives only there.
// ---------------------------------------------------------------------------------------------

/**
 * PRIVATE LEGACY FALLBACK — the open-source export drops private/, so this returns null there.
 * When no config.local.json / config.json exists, converts this install's old files in memory with
 * private/legacy/convert-settings.mjs (no writes). Remove together with private/legacy/.
 */
export function privateLegacySettings(root: string): { settings: unknown; warnings?: string[] } | null {
  const file = path.join(root, 'private', 'legacy', 'convert-settings.mjs')
  if (!fs.existsSync(file)) return null
  const mod = createRequire(import.meta.url)(file) as { convertLegacy(o: { root: string }): { settings: unknown; warnings: string[] } }
  return mod.convertLegacy({ root })
}

let aktifAyarlar: InstallSettings | null = null

/** Loaded once per process: MCMATE_CONFIG > config.local.json > config.json > private fallback > defaults. */
export function installSettings(): InstallSettings {
  if (!aktifAyarlar) {
    const i = loadInstallSettings({ fallback: privateLegacySettings })
    aktifAyarlar = { ...i, settings: withOwnerPerson(i.settings) }
  }
  return aktifAyarlar
}

/**
 * Tests: use a fixed settings object (null → load again from disk on next use).
 * Release fix 26 (Y02): the default root is the INSTALL root, the same value `installSettings()` returns in
 * production (settings/load.ts). It used to be the package root, which is `<checkout>/packages` in the open-source
 * layout, so every test that resolved a path from `installSettings().root` looked in the wrong folder there.
 */
export function setInstallSettings(s: Settings | null, root = INSTALL_ROOT): void {
  aktifAyarlar = s ? { settings: withOwnerPerson(s), source: 'file', root, notes: [] } : null
}

/**
 * Görev 20 C11: `owner.minecraftName` alone makes the owner a person (role owner), so every people[] reader
 * (verified in-game whisper/mention, chat identities, FRIENDS for the MCP, prompts) knows the owner. An existing
 * row with the owner's name becomes role owner. Old behaviour (owner only in people[] when listed): MCMATE_OWNER_IMPLICIT=0.
 */
export function withOwnerPerson(s: Settings, env: NodeJS.ProcessEnv = process.env): Settings {
  const name = s.owner.minecraftName
  if (!name || env.MCMATE_OWNER_IMPLICIT === '0') return s
  const n = name.toLowerCase()
  const i = s.people.findIndex((p) => p.minecraftName.toLowerCase() === n)
  if (i >= 0 && s.people[i]!.role === 'owner') return s
  const people = [...s.people]
  if (i >= 0) people[i] = { ...people[i]!, role: 'owner' }
  else people.push({ minecraftName: name, ...(s.owner.displayName ? { displayName: s.owner.displayName } : {}), role: 'owner', sttAliases: [], permissions: [] })
  return { ...s, people }
}

/** Accounts the bot must never log in as: owner.forbiddenAccounts + owner.minecraftName (empty by default). */
export function forbiddenAccounts(s: Settings = installSettings().settings): string[] {
  const out = [...s.owner.forbiddenAccounts, ...(s.owner.minecraftName ? [s.owner.minecraftName] : [])]
  return [...new Map(out.map((n) => [n.toLowerCase(), n])).values()]
}

/**
 * OS profile whose Claude login the claude-agent provider uses (env.ts): providers.<id>.claudeProfileDir of the
 * first claude-login provider, else the current user's home.
 */
export function userProfileDir(s: Settings = installSettings().settings): string {
  for (const p of Object.values(s.providers)) {
    const d = (p as { claudeProfileDir?: string }).claudeProfileDir
    if (p.adapter === 'claude-agent' && d) return d
  }
  return os.homedir()
}

/** Owner's name for user-facing text (displayName, else Minecraft name, else ''). */
export function ownerName(s: Settings = installSettings().settings): string {
  return s.owner.displayName ?? s.owner.minecraftName ?? ''
}

/**
 * Release fix 26 (Y10): the owner's Discord user id for private notices (budget numbers go to a DM, not the shared
 * channel). Source: the first `people[]` row with role `owner` that has a `discordId` (the row named by
 * `owner.minecraftName` is role owner after withOwnerPerson). Undefined when no owner row carries an id: callers
 * must then keep amounts out of shared channels.
 */
export function ownerDiscordId(s: Settings = installSettings().settings): string | undefined {
  return s.people.find((p) => p.role === 'owner' && typeof p.discordId === 'string' && p.discordId.length > 0)?.discordId
}

/** people[] → the legacy Kisi shape used by people.ts (guests are not friends). */
export function peopleAsKisi(people: Person[]): { mc: string; gercekAd?: string; discordId: string | null; arkadas: boolean; rol?: string }[] {
  return people.map((p) => ({ mc: p.minecraftName, gercekAd: p.displayName, discordId: p.discordId ?? null, arkadas: p.role !== 'guest', rol: p.role }))
}

/** Friends' Minecraft names for prompts (owner and friends; guests excluded). */
export function friendNames(s: Settings = installSettings().settings): string[] {
  return s.people.filter((p) => p.role !== 'guest').map((p) => p.minecraftName)
}

export interface Ayarlar {
  /** Eski alan; kullanılmaz. Botun adı OYUN_ADI_FILE'dan okunur. */
  oyunAdi?: string
  model: string
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  yedekModel?: string
  altAjanModeli: string
  olayApi: { host: string; port: number }
  sesKoprusu: { url: string; zamanAsimiMs: number }
  hafizaKlasoru: string
  /** Yerel (gercek olmayan) profillerde not klasörü: test oyunları gerçek notları kirletmesin. */
  yerelHafizaKlasoru?: string
  notBoyutSiniriBayt: number
  /** Saatlik model API çağrısı (benzersiz assistant mesajı) sınırı (A02-10; eskiden SDK result sayılıyordu). */
  saatlikTurSiniri: number
  /** İsteğe bağlı saatlik $ tavanı (SDK total_cost_usd farkı; API eşdeğeri tahmin). */
  saatlikUsdSiniri?: number
  /**
   * Ö2 (Görev 7): saatlik sınır dolunca dürtü/iş olayları durur ama doğrulanmış insan isteği bu daha yüksek
   * tavana kadar (saatin TOPLAM API çağrısı / $) modele gider. Eksikse 1,5 × saatlik sınır.
   */
  saatlikInsanCagriSiniri?: number
  saatlikInsanUsdSiniri?: number
  /** CLAUDE_CODE_AUTO_COMPACT_WINDOW (env.ts); en az 100000. */
  otomatikSikistirmaPenceresi?: number
  /** Boşta sürücü: istek yokken modele "hedeflerine devam et" dürtüsü (survival oynasın). */
  otonom?: { acik: boolean; boslukSn: number; hedefler: string[] }
  /**
   * Sonnet danışman (B', Görev 7; advisor.ts). Eksik alan varsayılanı alır, değerler sınırlanır
   * (danismanAyari). MCMATE_ADVISOR=0 tümüyle kapatır (deneyin A kolu).
   */
  danisman?: {
    acik?: boolean
    model?: string
    effort?: 'low' | 'medium' | 'high'
    /** Kayan 60 dk içinde en çok danışma (varsayılan 6). */
    saatlikEnCok?: number
    /** Ardışık iki danışma arası en az sn (varsayılan 120; olum/karmasik_istek atlar). */
    aralikSn?: number
    zamanAsimiSn?: number
    periyodikDk?: number
    planOmruDk?: number
    sikismaDk?: number
    /** Görev 22 D: danışman isteminde oyuncunun son N turu (vars. 6; 0 kapalı). MCMATE_ADVISOR_RECENT_TURNS önce gelir. */
    sonTurSayisi?: number
    /** Görev 8: araştırmalı danışma (web + indirme; vars. true). MCMATE_ADVISOR_RESEARCH=0 kapatır. */
    arastirmaAcik?: boolean
    /** Araştırmalı danışma zaman aşımı sn (vars. 180; 30-300). */
    arastirmaZamanAsimiSn?: number
    /** Araştırma query() maxTurns (vars. 16; 2-40). */
    arastirmaEnCokTur?: number
    /** Görev 20: advisor.maxUsdPerHour, kayan 60 dk danışman harcaması tavanı (runtime-policy.ts uygular). */
    saatlikUsdSiniri?: number
    /** Görev 21 EK 2: advisor.structuredOutput (hızlı plan SDK outputFormat ile; vars. false). */
    yapilandirilmisCikti?: boolean
    /** Görev 21 EK 3: advisor.maxUsdPerCall (hızlı danışma maxBudgetUsd; vars. 0,10). */
    cagriUsdTavani?: number
    /** Görev 21 EK 3: advisor.research.maxUsdPerCall (araştırmalı danışma maxBudgetUsd; vars. 0,50). */
    arastirmaUsdTavani?: number
  }
  /** Görev 20: privacy.persistModelTranscripts (false → SDK persistSession:false, resume yok, jsonl'de model metni yok). */
  transkriptSakla?: boolean
  /** Görev 21 EK 4: session.resume (vars. true): süreç yeniden başlayınca kayıtlı oyuncu oturumu resume edilir. */
  oturumDevam?: boolean
  /** Release fix 26 (Y13): session.maxTurnsPerQuery (unset: 200; 0: no limit). */
  maxTurnsPerQuery?: number
  /** Görev 21 EK 4: session.resumeMaxTranscriptMb (vars. 8): transkript bundan büyükse resume yok, yeni oturum. */
  devamTranskriptMb?: number
  /** Görev 21 EK 6: session.promptCache1h (yalnız auth: api-key; oyuncu + claude-agent danışman). Varsayılan false. */
  promptOnbellek1sa?: boolean
  /** Görev 20: channels.discord.mcpTools (true/false ayarlıysa bot/ayarlar.json "discordMcp" yerine geçer). */
  discordMcpAraclari?: boolean
  /**
   * Görev 12 B1: rol başına sağlayıcı + model (isteğe bağlı). Yoksa eski alanlardan türetilir
   * (provider/roles.ts resolveRoles: model/effort → player, danisman → advisor, sağlayıcı 'anthropic' claude-login).
   */
  roles?: RolesConfig
  providers?: Record<string, ProviderConfig>
  /** hooks.onSessionEnd: command run once when the session ends (e.g. a notes-vault sync). */
  oturumSonuKancasi?: { command: string; args: string[]; cwd?: string; timeoutSec: number }
}

const DANISMAN_EFFORT = new Set(['low', 'medium', 'high'])

/**
 * English settings → the supervisor's internal settings shape (internal names stay; TASARIM §5.0 md.5).
 * `root` resolves relative paths (notes folders); production passes the install root (loadAyarlar), and the default
 * is the same root (release fix 26: it was the package root, which differs in the open-source layout).
 */
export function settingsToAyarlar(s: Settings, root = INSTALL_ROOT): Ayarlar {
  const p = s.roles.player
  const adv = s.roles.advisor
  const a = s.advisor
  const r = a.research
  const notes = resolveConfigPath(s.memory.notesDir, root) ?? path.join(root, 'data', 'notes')
  const out: Ayarlar = {
    model: p?.model ?? '',
    effort: p?.effort ?? 'medium',
    altAjanModeli: s.session.subagentModel ?? adv?.model ?? p?.model ?? '',
    olayApi: { host: s.eventApi.host, port: s.eventApi.port },
    sesKoprusu: { url: s.voice.bridge.url, zamanAsimiMs: s.voice.bridge.timeoutMs },
    hafizaKlasoru: notes,
    notBoyutSiniriBayt: s.memory.maxNoteBytes,
    saatlikTurSiniri: s.budgets.player.maxCallsPerHour,
    otonom: { acik: s.autonomy.enabled, boslukSn: s.autonomy.idleSec, hedefler: [...s.autonomy.goals] },
    danisman: {
      acik: a.enabled,
      ...(adv?.model ? { model: adv.model } : {}),
      ...(adv?.effort && DANISMAN_EFFORT.has(adv.effort) ? { effort: adv.effort as 'low' | 'medium' | 'high' } : {}),
      ...(a.budgetPerHour !== undefined ? { saatlikEnCok: a.budgetPerHour } : {}),
      ...(a.minIntervalSec !== undefined ? { aralikSn: a.minIntervalSec } : {}),
      ...(a.timeoutSec !== undefined ? { zamanAsimiSn: a.timeoutSec } : {}),
      ...(a.periodicMin !== undefined ? { periyodikDk: a.periodicMin } : {}),
      ...(a.planTtlMin !== undefined ? { planOmruDk: a.planTtlMin } : {}),
      ...(a.stuckMin !== undefined ? { sikismaDk: a.stuckMin } : {}),
      ...(a.recentTurns !== undefined ? { sonTurSayisi: a.recentTurns } : {}),
      ...(r?.enabled !== undefined ? { arastirmaAcik: r.enabled } : {}),
      ...(r?.timeoutSec !== undefined ? { arastirmaZamanAsimiSn: r.timeoutSec } : {}),
      ...(r?.maxTurns !== undefined ? { arastirmaEnCokTur: r.maxTurns } : {}),
      ...(a.maxUsdPerHour !== undefined ? { saatlikUsdSiniri: a.maxUsdPerHour } : {}),
      ...(a.structuredOutput !== undefined ? { yapilandirilmisCikti: a.structuredOutput } : {}),
      ...(a.maxUsdPerCall !== undefined ? { cagriUsdTavani: a.maxUsdPerCall } : {}),
      ...(r?.maxUsdPerCall !== undefined ? { arastirmaUsdTavani: r.maxUsdPerCall } : {}),
    },
    transkriptSakla: s.privacy.persistModelTranscripts,
    roles: s.roles as RolesConfig,
    providers: s.providers as Record<string, ProviderConfig>,
  }
  const local = resolveConfigPath(s.memory.localNotesDir, root)
  if (local) out.yerelHafizaKlasoru = local
  if (s.session.fallbackModel) out.yedekModel = s.session.fallbackModel
  if (s.session.autoCompactWindow !== undefined) out.otomatikSikistirmaPenceresi = s.session.autoCompactWindow
  if (s.session.promptCache1h !== undefined) out.promptOnbellek1sa = s.session.promptCache1h
  if (s.session.resume !== undefined) out.oturumDevam = s.session.resume
  if (s.session.maxTurnsPerQuery !== undefined) out.maxTurnsPerQuery = s.session.maxTurnsPerQuery
  if (s.session.resumeMaxTranscriptMb !== undefined) out.devamTranskriptMb = s.session.resumeMaxTranscriptMb
  if (s.budgets.player.maxUsdPerHour !== undefined) out.saatlikUsdSiniri = s.budgets.player.maxUsdPerHour
  if (s.budgets.human.maxCallsPerHour !== undefined) out.saatlikInsanCagriSiniri = s.budgets.human.maxCallsPerHour
  if (s.budgets.human.maxUsdPerHour !== undefined) out.saatlikInsanUsdSiniri = s.budgets.human.maxUsdPerHour
  if (typeof s.channels.discord?.mcpTools === 'boolean') out.discordMcpAraclari = s.channels.discord.mcpTools
  const h = s.hooks.onSessionEnd
  if (h) out.oturumSonuKancasi = { command: h.command, args: [...h.args], ...(h.cwd ? { cwd: h.cwd } : {}), timeoutSec: h.timeoutSec }
  return out
}

export interface McpProfilDosyasi {
  varsayilan: string
  komut: string
  argumanlar: string[]
  profiller: Record<string, Record<string, string>>
}

export function readJson<T>(file: string): T {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw) as T
}

/** Supervisor settings from the install settings (English v1 file, private fallback, or defaults). */
export function loadAyarlar(): Ayarlar {
  const i = installSettings()
  return settingsToAyarlar(i.settings, i.root)
}

export class ProfilHatasi extends Error {
  constructor(
    message: string,
    readonly code?: 'FORBIDDEN_ACCOUNT' | 'OYUN_ADI_YOK' | 'REMOTE_NEEDS_REAL' | 'OWNER_PERMISSION' | 'NOT_STRICT' | 'NO_PROFILE',
  ) {
    super(message)
  }
}

export function isForbiddenAccount(name: string | undefined | null, list: string[] = forbiddenAccounts()): boolean {
  if (!name) return false
  const n = name.trim().toLowerCase()
  return list.some((y) => y.toLowerCase() === n)
}

/**
 * Oyun adı dosyası (oyunAdiDosyasi) → botun oyun adı. Yoksa/boşsa/geçersizse 'bilinmiyor'.
 * Yalnız ilk satır, yalnız Minecraft ad karakterleri (3-16, harf/rakam/_).
 * Release fix 26: a file that exists but cannot be read (permissions, a folder in its place) is reported once per
 * file instead of looking exactly like "not logged in yet"; the result is still 'bilinmiyor' (fail closed).
 */
export function readBotName(file = oyunAdiDosyasi(), warn: (m: string) => void = (m) => console.warn(m)): string {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && !okunamayanAdDosyalari.has(file)) {
      okunamayanAdDosyalari.add(file)
      warn(`UYARI: name file cannot be read (${code ?? 'error'}): ${oyunAdiDosyasiEtiketi(file)}; the bot name stays unknown`)
    }
    return BILINMIYOR
  }
  const first = (raw.split(/\r?\n/)[0] ?? '').trim()
  return /^[A-Za-z0-9_]{3,16}$/.test(first) ? first : BILINMIYOR
}

const okunamayanAdDosyalari = new Set<string>()

export interface ProfilSecimi {
  ad: string
  komut: string
  argumanlar: string[]
  env: Record<string, string>
  /** Görev 20 C01: MCP gerçek sunucu kilidinin dosyası (açık kaynak düzeninde onayı tutan ayar dosyası). Yoksa GERCEK_IZIN_FILE. */
  izinDosyasi?: string
}

/**
 * Profil seçimi. 'gercek' yalnız --gercek bayrağı VE onay dosyası varsa seçilir.
 * Bayraksız çağrı her zaman varsayılan ('yerel') profili verir; dosyadaki
 * varsayılan 'gercek' yazılsa bile bayrak yoksa reddedilir.
 */
/** Profile env keys that hold file/folder paths; relative values are resolved against the install root. */
export const PROFIL_YOL_ANAHTARLARI = ['AGENT_DB', 'MINECRAFT_PROFILES_FOLDER', 'MCMATE_LOG_DIR', 'MCMATE_STATE_FILE', 'MCAI_LOG_DIR', 'MCAI_STATE_FILE', 'SERVER_LOGIN_PASSWORD_FILE']

/**
 * Relative paths in a profile (script arguments such as `mcp/dist/mcp-server.js`, and the path keys above) are
 * resolved against the install root, so a checked-in profile needs no absolute paths. Absolute values and
 * option flags (`--fast`) stay as they are.
 */
export function profilYollariniCoz(
  argumanlar: string[],
  env: Record<string, string>,
  kok: string,
  kodKok: string | null = PACKAGED ? CODE_PACKAGE_ROOT : null,
  exists: (p: string) => boolean = fs.existsSync,
): { argumanlar: string[]; env: Record<string, string> } {
  const yolMu = (a: string) => !a.startsWith('-') && !path.isAbsolute(a) && /[\\/]|\.[cm]?js$/i.test(a)
  const out = { ...env }
  for (const k of PROFIL_YOL_ANAHTARLARI) {
    const v = out[k]
    if (v && v.trim() && !path.isAbsolute(v)) out[k] = path.resolve(kok, v)
  }
  // Görev 30: in a packaged install the script arguments (`mcp/dist/mcp-server.js`) are program files: they resolve
  // against the code's package root when the install root has no such file. Data paths (the keys above) stay under kok.
  const argYolu = (a: string) => {
    const p = path.resolve(kok, a)
    return kodKok && kodKok !== kok && !exists(p) ? path.resolve(kodKok, a) : p
  }
  return { argumanlar: argumanlar.map((a) => (yolMu(a) ? argYolu(a) : a)), env: out }
}

export function selectProfile(
  dosya: McpProfilDosyasi,
  opts: { gercek: boolean; izinDosyasi?: string; exists?: (p: string) => boolean; botAdi?: string; kok?: string },
): ProfilSecimi {
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p))
  const izin = opts.izinDosyasi ?? GERCEK_IZIN_FILE
  const ad = opts.gercek ? 'gercek' : dosya.varsayilan || 'yerel'
  if (ad === 'gercek') {
    if (!opts.gercek) throw new ProfilHatasi("'gercek' profili yalnız --gercek bayrağıyla seçilebilir")
    if (!exists(izin)) throw new ProfilHatasi(`'gercek' profili için onay dosyası yok: ${izin}`)
  }
  const env = dosya.profiller[ad]
  if (!env) throw new ProfilHatasi(`Profil bulunamadı: ${ad}`)
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') throw new ProfilHatasi(`Profil değeri metin olmalı: ${k}`)
  }
  // Forbidden-account lock: neither the profile user name nor (for 'gercek') the learned game name may be a forbidden account.
  if (isForbiddenAccount(env.MINECRAFT_USERNAME))
    throw new ProfilHatasi(`FORBIDDEN_ACCOUNT: '${ad}' profili yasak hesap adını kullanıyor`, 'FORBIDDEN_ACCOUNT')
  // Görev 13: gerçek profil, Microsoft girişinin öğrendiği oyun adı olmadan açılmaz (adı bilinmeyen hesap yasak hesap
  // denetiminden geçmiş sayılamaz; eskiden yalnız doktor yakalıyordu). Eski: MCMATE_REQUIRE_GAME_NAME=0.
  if (ad === 'gercek' && opts.botAdi === BILINMIYOR && process.env.MCMATE_REQUIRE_GAME_NAME !== '0')
    throw new ProfilHatasi(`'gercek' profili için oyun adı bilinmiyor: ${oyunAdiDosyasiEtiketi()} yok ya da geçersiz (önce Microsoft girişi)`, 'OYUN_ADI_YOK')
  if (ad === 'gercek' && isForbiddenAccount(opts.botAdi))
    throw new ProfilHatasi(
      `FORBIDDEN_ACCOUNT: ${oyunAdiDosyasiEtiketi()} sahibin kendi hesabını gösteriyor; 'gercek' profili reddedildi`,
      'FORBIDDEN_ACCOUNT',
    )
  return { ad, komut: dosya.komut, ...profilYollariniCoz(dosya.argumanlar, env, opts.kok ?? MC_AI_ROOT) }
}

export function loadProfile(gercek: boolean, dir = BOT_DIR, botAdi = readBotName()): ProfilSecimi {
  return selectProfile(readJson<McpProfilDosyasi>(botDosyasi('mcp-profiles.json', dir)), { gercek, botAdi })
}

/**
 * Botun adı (A10-14a, P5 devri): yerel profillerde (offline test hesabı) profilin MINECRAFT_USERNAME'i;
 * 'gercek' profilinde girişten öğrenilen gizli/oyun-adi.txt (microsoft hesabında profil adı oyun adı değildir).
 */
export function profilBotAdi(profil: Pick<ProfilSecimi, 'ad' | 'env'> | null | undefined, dosyadan: string): string {
  // Görev 20 C01: uzak offline sunucu (ayar planı, ad 'gercek') kendi kullanıcı adını kullanır; Microsoft hesabı öğrenilen adı.
  if (!profil || (profil.ad === 'gercek' && profil.env.MINECRAFT_AUTH !== 'offline')) return dosyadan
  const u = profil.env.MINECRAFT_USERNAME?.trim()
  return u && /^[A-Za-z0-9_]{3,16}$/.test(u) && !isForbiddenAccount(u) ? u : dosyadan
}
