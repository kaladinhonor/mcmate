// Yapılandırma şeması (A10-2): bot/ayarlar.json, kisiler.json, notifications.json, mcp-profiles.json
// açılışta doğrulanır. Hata mesajı dosya + alan + beklenen değeri söyler. Tip ataması (readJson<T>)
// doğrulama değildi: eksik saatlikTurSiniri maliyet frenini sessizce kapatıyordu.
// Bilinmeyen ek alanlara izin verilir (ayarlar.json'u ses köprüsü de okur: uyandirmaKelimeleri vb.).
import fs from 'node:fs'
import { ProviderSettingsSchema, bridgeUrlProblem, cloudEndpointProblem, type Settings } from './settings/schema.js'
import path from 'node:path'
import { z } from 'zod'
import { BOT_DIR, botDosyasi, forbiddenAccounts, installSettings } from './config.js'
import { parseTablo } from './notifications.js'
import { playerRoleNotice, playerRoleProblem, resolveRoles } from './provider/roles.js'
import { harnessBinaryProblem } from './provider/harness/index.js'
import type { ProviderConfig, RolesConfig } from './provider/types.js'

const pozitifTam = z.number().int().positive()

/** Görev 12 B1: `providers.<id>` (provider/types.ts ProviderConfig). Gizli değer yazılmaz; yalnız env adı. */
export const SaglayiciSemasi = ProviderSettingsSchema

/** Görev 12 B1: `roles.<rol>` (provider/types.ts RoleConfig). */
export const RolSemasi = z
  .object({
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    autoUpgrade: z.boolean().optional(),
  })
  .loose()

export const RollerSemasi = z
  .object({ player: RolSemasi.optional(), advisor: RolSemasi.optional(), researcher: RolSemasi.optional(), summarizer: RolSemasi.optional() })
  .strict()

/** Rolün sağlayıcı kimliği tanımlı mı: providers'ta, ya da örtük 'anthropic' / 'fake[:tür]' (provider/roles.ts). */
const ORTUK_SAGLAYICI = /^(anthropic|fake(:(anthropic|openai|openrouter|gemini|ollama|custom))?)$/

export const AyarlarSemasi = z
  .object({
    model: z.string().min(1),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
    yedekModel: z.string().min(1).optional(),
    altAjanModeli: z.string().min(1),
    olayApi: z.object({ host: z.string().min(1), port: z.number().int().min(1).max(65535) }).loose(),
    sesKoprusu: z.object({ url: z.url(), zamanAsimiMs: pozitifTam }).loose(),
    hafizaKlasoru: z.string().min(1),
    yerelHafizaKlasoru: z.string().min(1).optional(),
    notBoyutSiniriBayt: pozitifTam,
    /** Saatlik model API çağrısı sınırı (A02-10). Zorunlu: eksikse sınır sessizce kapanmasın. */
    saatlikTurSiniri: pozitifTam,
    /** İsteğe bağlı saatlik $ tavanı (SDK tahmini, API eşdeğeri). */
    saatlikUsdSiniri: z.number().positive().optional(),
    /** CLI'ın kabul ettiği en küçük değer 100000; büyüğü Haiku'nun >100K fiyat kademesine sokar. */
    otomatikSikistirmaPenceresi: z.number().int().min(100_000).max(200_000).optional(),
    otonom: z
      .object({ acik: z.boolean(), boslukSn: z.number().int().min(5).max(3600), hedefler: z.array(z.string()) })
      .loose()
      .optional(),
    discordMcp: z.boolean().optional(),
    providers: z.record(z.string().min(1), SaglayiciSemasi).optional(),
    roles: RollerSemasi.optional(),
  })
  .loose()
  .superRefine((d, ctx) => {
    const roller = (d.roles ?? {}) as Record<string, { provider?: string } | undefined>
    for (const [rol, r] of Object.entries(roller)) {
      const id = r?.provider
      if (!id || ORTUK_SAGLAYICI.test(id) || (d.providers && Object.prototype.hasOwnProperty.call(d.providers, id))) continue
      ctx.addIssue({ code: 'custom', path: ['roles', rol, 'provider'], message: `'${id}' providers içinde tanımlı değil` })
    }
  })

/**
 * Görev 7: `danisman` bloğu (B', advisor.ts). Sınırlar `danismanAyari`nın kırptığı aralıklarla aynı
 * (s5-validate.test.ts eşitliği denetler). Çalışma anında geçersiz değer varsayılana/sınıra düştüğü için
 * ihlal açılışı durdurmaz, UYARI olur: ama görünür olmalı (ör. `acik: "false"` metni danışmanı açık bırakır).
 */
export const DanismanSemasi = z
  .object({
    acik: z.boolean().optional(),
    model: z.string().trim().min(1).optional(),
    effort: z.enum(['low', 'medium', 'high']).optional(),
    saatlikEnCok: z.number().int().min(0).max(30).optional(),
    aralikSn: z.number().min(0).max(3600).optional(),
    zamanAsimiSn: z.number().min(5).max(180).optional(),
    periyodikDk: z.number().min(5).max(240).optional(),
    planOmruDk: z.number().min(1).max(120).optional(),
    sikismaDk: z.number().min(2).max(120).optional(),
    // Görev 8: araştırmalı danışma (advisor.ts danismanAyari ile aynı sınırlar)
    arastirmaAcik: z.boolean().optional(),
    arastirmaZamanAsimiSn: z.number().min(30).max(300).optional(),
    arastirmaEnCokTur: z.number().int().min(2).max(40).optional(),
  })
  .loose()

/** Görev 7 Ö2: saatlik sınırda insan istisnasının toplam tavanı. Eksik/geçersizse 1,5 × saatlik sınır (UYARI). */
export const SaatlikInsanSemasi = z
  .object({
    saatlikInsanCagriSiniri: pozitifTam.optional(),
    saatlikInsanUsdSiniri: z.number().positive().optional(),
  })
  .loose()

function zodUyarilari(onEk: string, r: { success: boolean; error?: z.ZodError }, sonEk: string): string[] {
  if (r.success || !r.error) return []
  return r.error.issues.map((i) => `bot/ayarlar.json: ${[onEk, ...i.path.map(String)].filter((x) => x !== '').join('.') || '(kök)'}: ${i.message} (${sonEk})`)
}

/** `danisman` ve `saatlikInsan*` için uyarılar (açılışı durdurmaz). */
export function ayarUyarilari(veri: unknown): string[] {
  if (!veri || typeof veri !== 'object') return []
  const a = veri as Record<string, unknown>
  const u: string[] = []
  if (a.danisman === undefined) u.push('bot/ayarlar.json: danisman bloğu yok (danışman varsayılanlarla açık: 6/sa, 120 sn aralık)')
  else u.push(...zodUyarilari('danisman', DanismanSemasi.safeParse(a.danisman), 'çalışırken varsayılan/sınır değeri kullanılır'))
  const insan = SaatlikInsanSemasi.safeParse(a)
  u.push(...zodUyarilari('', insan, 'çalışırken 1,5 × saatlik sınır kullanılır'))
  for (const [k, taban] of [
    ['saatlikInsanCagriSiniri', 'saatlikTurSiniri'],
    ['saatlikInsanUsdSiniri', 'saatlikUsdSiniri'],
  ] as const) {
    if (a[k] === undefined) {
      if (a[taban] !== undefined) u.push(`bot/ayarlar.json: ${k} yok (çalışırken 1,5 × ${taban} kullanılır)`)
    } else if (a[taban] === undefined && k === 'saatlikInsanUsdSiniri')
      u.push(`bot/ayarlar.json: ${k} etkisiz (${taban} yok; $ tavanı kapalı)`)
    else if (typeof a[k] === 'number' && typeof a[taban] === 'number' && a[k] < a[taban])
      u.push(`bot/ayarlar.json: ${k} ${a[k]} < ${taban} ${a[taban]} (çalışırken ${taban} kullanılır)`)
  }
  return u
}

export const KisilerSemasi = z
  .object({
    kisiler: z.array(
      z
        .object({
          mc: z.string().regex(/^[A-Za-z0-9_]{3,16}$/, 'Minecraft adı (3-16, harf/rakam/_)'),
          gercekAd: z.string().optional(),
          discordId: z.union([z.string().regex(/^\d{15,22}$/, 'Discord ID (15-22 rakam)'), z.null()]).optional(),
          arkadas: z.boolean().optional(),
          rol: z.string().optional(),
        })
        .loose(),
    ),
  })
  .loose()

export const ProfillerSemasi = z
  .object({
    varsayilan: z.string().min(1),
    komut: z.string().min(1),
    argumanlar: z.array(z.string()),
    profiller: z.record(z.string(), z.record(z.string(), z.string())),
  })
  .loose()
  .superRefine((d, ctx) => {
    if (!d.profiller[d.varsayilan]) ctx.addIssue({ code: 'custom', path: ['varsayilan'], message: `profiller içinde '${d.varsayilan}' yok` })
    if (d.varsayilan === 'gercek') ctx.addIssue({ code: 'custom', path: ['varsayilan'], message: "'gercek' varsayılan olamaz (yalnız --gercek bayrağıyla)" })
    const g = d.profiller.gercek
    if (g) {
      // Gerçek sunucu profili gevşetilemez (KARARLAR.md).
      if (g.SERVER_PROFILE !== 'public_strict') ctx.addIssue({ code: 'custom', path: ['profiller', 'gercek', 'SERVER_PROFILE'], message: "'public_strict' olmalı" })
      if (g.MINECRAFT_AUTH !== 'microsoft') ctx.addIssue({ code: 'custom', path: ['profiller', 'gercek', 'MINECRAFT_AUTH'], message: "'microsoft' olmalı" })
      const yasak = (g.FORBIDDEN_ACCOUNTS ?? '').split(',').map((s) => s.trim().toLowerCase())
      for (const y of forbiddenAccounts())
        if (!yasak.includes(y.toLowerCase()))
          ctx.addIssue({ code: 'custom', path: ['profiller', 'gercek', 'FORBIDDEN_ACCOUNTS'], message: `${y} içermeli` })
      if (!g.MINECRAFT_PROFILES_FOLDER) ctx.addIssue({ code: 'custom', path: ['profiller', 'gercek', 'MINECRAFT_PROFILES_FOLDER'], message: 'gerekli' })
    }
  })

export interface DogrulamaSonucu {
  hatalar: string[]
  uyarilar: string[]
}

function oku(dosya: string): { veri?: unknown; hata?: string; yok?: boolean } {
  let raw: string
  try {
    raw = fs.readFileSync(dosya, 'utf8').replace(/^﻿/, '')
  } catch (e: any) {
    return e?.code === 'ENOENT' ? { yok: true } : { hata: String(e?.message ?? e) }
  }
  try {
    return { veri: JSON.parse(raw) }
  } catch (e: any) {
    return { hata: `bozuk JSON (${String(e?.message ?? e)})` }
  }
}

function zodHatalari(ad: string, r: { success: boolean; error?: z.ZodError }): string[] {
  if (r.success || !r.error) return []
  return r.error.issues.map((i) => `bot/${ad}: ${i.path.length ? i.path.join('.') : '(kök)'}: ${i.message}`)
}

/**
 * Release fix 26: MCMATE_TIMEZONE is set but is not an IANA zone. play-hours.ts policyTimeZone then silently falls back
 * to the system zone, so play hours, the spend ledger's day/month keys and the log day run in a zone the owner did
 * not choose. Returns the start-up warning, or null when the variable is unset or valid. (The MCP prints the same
 * notice in plugin mode.)
 */
export function timeZoneProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const tz = env.MCMATE_TIMEZONE?.trim()
  if (!tz) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return null
  } catch {
    return `MCMATE_TIMEZONE "${tz.replace(/[^\w/+-]/g, '?').slice(0, 40)}" is not a valid IANA time zone (example: Europe/Istanbul); play hours and the daily/monthly budget use the system time zone`
  }
}

/**
 * Release fix 26: start-up notices for settings whose value is valid but easy to get wrong. Never blocks the start.
 * - session.maxTurnsPerQuery = 0 removes the per-turn model-turn limit (only the hourly/daily budgets stop a runaway turn);
 * - a plain-http cloud voice endpoint that only passes because MCMATE_VOICE_CLOUD_ALLOW_HTTP=1 is set;
 * - a plain-http voice bridge address that only passes because MCMATE_BRIDGE_URL_ALLOW_HTTP=1 is set;
 * - a cloud-provider switch (CLAUDE_CODE_USE_BEDROCK / _VERTEX / _FOUNDRY) in the environment, which the Claude child does not receive;
 * - play hours or a daily/monthly budget together with an invalid MCMATE_TIMEZONE (timeZoneProblem).
 */
export function settingsNotices(s: Pick<Settings, 'session' | 'voice'>, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = []
  if (s.session?.maxTurnsPerQuery === 0)
    out.push('session.maxTurnsPerQuery is 0: one player turn has no model-turn limit; only budgets.* stop a runaway turn (unset it for the default of 200)')
  const strict = { ...env, MCMATE_VOICE_CLOUD_ALLOW_HTTP: undefined }
  for (const [k, v] of Object.entries(s.voice?.cloud?.endpoints ?? {}))
    if (typeof v === 'string' && !cloudEndpointProblem(v, env) && cloudEndpointProblem(v, strict))
      out.push(`voice.cloud.endpoints.${k} is plain http to a non-loopback host (allowed by MCMATE_VOICE_CLOUD_ALLOW_HTTP=1): the API key and the speech travel unencrypted`)
  const bridge = s.voice?.bridge?.url
  if (typeof bridge === 'string' && !bridgeUrlProblem(bridge, env) && bridgeUrlProblem(bridge, { ...env, MCMATE_BRIDGE_URL_ALLOW_HTTP: undefined }))
    out.push('voice.bridge.url is plain http to a non-loopback host (allowed by MCMATE_BRIDGE_URL_ALLOW_HTTP=1): the bridge key and what the bot says travel unencrypted')
  // Second review: an inherited cloud-provider switch is removed from the Claude child's environment without a
  // word; someone who set it on purpose would land on the configured login unnoticed. Names only, never values.
  if (env.MCMATE_CHILD_HOST_ENV !== 'inherit') {
    const cloud = Object.keys(env).filter((k) => /^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$/i.test(k) && String(env[k] ?? '').trim() !== '' && env[k] !== '0')
    if (cloud.length)
      out.push(`${cloud.sort().join(', ')} is set in the environment but is not passed to the Claude process of the player or the advisor: they use the provider and login from the settings (MCMATE_CHILD_HOST_ENV=inherit passes the host's variables through)`)
  }
  const tz = timeZoneProblem(env)
  if (tz) out.push(tz)
  return out
}

function varsayilanAyarNotlari(): string[] {
  return settingsNotices(installSettings().settings)
}

function varsayilanKurulumKaynagi(): string {
  try {
    return installSettings().source
  } catch (e: any) {
    return `error:${String(e?.message ?? e).slice(0, 200)}`
  }
}

/** Dört dosyayı doğrular. Hata = açılış durmalı; uyarı = loglanır. */
/**
 * Görev 14: player role check (playerRoleProblem). The player loop runs through the Claude Agent SDK; another adapter
 * (or a claude-login player without the subscription opt-in) is a start-blocking error, never a silent fallback.
 */
function varsayilanOyuncuKontrolu(): string | null {
  const s = installSettings().settings
  if (!s.roles?.player) return null
  try {
    const r = resolveRoles({ roles: s.roles as RolesConfig, providers: s.providers as Record<string, ProviderConfig> })
    // Görev 15 EK 1: a harness player also needs its binary (opencode / codex) to answer --version.
    return playerRoleProblem(r) ?? harnessBinaryProblem(r.player.provider)
  } catch (e: any) {
    return `roles: ${String(e?.message ?? e)}`
  }
}

/** Görev 15: non-blocking player notice (non-Anthropic player via the translation gateway is experimental). */
function varsayilanOyuncuNotu(): string | null {
  const s = installSettings().settings
  if (!s.roles?.player) return null
  try {
    return playerRoleNotice(resolveRoles({ roles: s.roles as RolesConfig, providers: s.providers as Record<string, ProviderConfig> }))
  } catch {
    return null
  }
}

export function dogrulaHepsi(
  dir = BOT_DIR,
  kurulumKaynagi: () => string = varsayilanKurulumKaynagi,
  oyuncuKontrolu: () => string | null = varsayilanOyuncuKontrolu,
  oyuncuNotu: () => string | null = varsayilanOyuncuNotu,
  ayarNotlari: () => string[] = varsayilanAyarNotlari,
): DogrulamaSonucu {
  const hatalar: string[] = []
  const uyarilar: string[] = []
  // Release fix 26: the install settings are checked once, first. A settings file that cannot be read or parsed
  // (kaynak 'error:...') used to be reported only when bot/ayarlar.json was missing; with that legacy file present the
  // three catch blocks below swallowed the same error and the start went on to fail later with a bare stack trace.
  const kaynak = kurulumKaynagi()
  const ayarBozuk = kaynak.startsWith('error:')
  if (ayarBozuk) hatalar.push(`config.json: ${kaynak.slice(6)}`)
  else {
    // Role and notice checks read the same settings; they run only when the settings loaded (a load error is above).
    try {
      const o = oyuncuKontrolu()
      if (o) hatalar.push(o)
      const n = oyuncuNotu()
      if (n) uyarilar.push(n)
    } catch (e: any) {
      hatalar.push(`roles: ${String(e?.message ?? e).slice(0, 300)}`)
    }
    try {
      uyarilar.push(...ayarNotlari())
    } catch (e: any) {
      uyarilar.push(`settings notices unavailable: ${String(e?.message ?? e).slice(0, 200)}`)
    }
  }
  const ayar = oku(path.join(dir, 'ayarlar.json'))
  // Open-source install: settings come from config.json (v1); the old bot/ayarlar.json is private-only.
  if (ayar.yok) {
    if (kaynak !== 'file' && !ayarBozuk) hatalar.push('no settings: neither config.json nor bot/ayarlar.json found; run `mcmate setup`')
  }
  else if (ayar.hata) hatalar.push(`bot/ayarlar.json: ${ayar.hata}`)
  else {
    hatalar.push(...zodHatalari('ayarlar.json', AyarlarSemasi.safeParse(ayar.veri)))
    const p = (ayar.veri as Record<string, unknown>)?.otomatikSikistirmaPenceresi
    if (typeof p === 'number' && p > 100_000)
      uyarilar.push(`bot/ayarlar.json: otomatikSikistirmaPenceresi ${p} > 100000 (Haiku >100K istem fiyat kademesi)`)
    uyarilar.push(...ayarUyarilari(ayar.veri))
  }
  const kisi = oku(path.join(dir, 'kisiler.json'))
  // Release fix 26: with settings from config.json (no legacy bot/ayarlar.json) people come from `people[]`; the old
  // "friend list is empty" warning was false there. It is kept for the legacy layout.
  if (kisi.yok) {
    if (!(ayar.yok && kaynak === 'file')) uyarilar.push('bot/kisiler.json: dosya yok (arkadaş listesi boş; Discord kimliği doğrulanamaz)')
  }
  else if (kisi.hata) hatalar.push(`bot/kisiler.json: ${kisi.hata}`)
  else hatalar.push(...zodHatalari('kisiler.json', KisilerSemasi.safeParse(kisi.veri)))
  const bil = oku(botDosyasi('notifications.json', dir))
  if (bil.yok) uyarilar.push('bot/notifications.json: dosya yok (varsayılan tablo)')
  else if (bil.hata) hatalar.push(`bot/notifications.json: ${bil.hata}`)
  else
    try {
      parseTablo(bil.veri)
    } catch (e: any) {
      hatalar.push(String(e?.message ?? e).replace(/^notifications\.json/, 'bot/notifications.json'))
    }
  const prof = oku(botDosyasi('mcp-profiles.json', dir))
  if (prof.yok) hatalar.push('bot/mcp-profiles.json: dosya yok')
  else if (prof.hata) hatalar.push(`bot/mcp-profiles.json: ${prof.hata}`)
  else hatalar.push(...zodHatalari('mcp-profiles.json', ProfillerSemasi.safeParse(prof.veri)))
  return { hatalar, uyarilar }
}
