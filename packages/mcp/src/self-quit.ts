// Gorev 10 (sahibin karari, minimal emniyet): anti-cheat uyari patlamasi kritik seviyeye gelince bot, sunucu onu
// atmadan kendisi guvenli cikis yoluyla (safe-quit.ts, savas etiketi bekleme) oyundan cikar ve kendiliginden geri
// girmez (stopped_selfquit, kalici). Asil cozum kok neden yamalaridir (vendor/yamalar/BENIOKU.md Gorev 10); bu yalniz
// yamalarin kapatamadigi bir durumda kick'i (gercek sunucuda kayit, belki ban) onler.
//
// Iki kural (ikisi de Grim kick siniri Simulation 150 VL'nin guvenli altinda):
//  1. Kritik firtina: 5 sn icinde ikinci geri cekme firtinasi (setback-storm.ts budget 'critical'). Gorev 7 B'/A1'de
//     ikinci firtina birinciden 1,7 sn sonra geldi, kick 3-6 sn sonra. Tek firtinada (tek kucuk patlama) cikilmaz.
//  2. VL butcesi: Grim'in ihlal silme penceresi (punishments.yml remove-violations-after 300 sn) icinde sayilan
//     geri cekme >= 100. Her Grim geri cekmesi en az 1 VL'dir (setback-violation-threshold 1), yani bu VL'nin alt
//     siniri: 100 geri cekme = en az 100/150. Geri cekmesiz kucuk ihlaller istemciden gorunmez (kalan risk).
// Saf mantik; mcp-server.ts baglar. Kapatma: MCMATE_SELF_QUIT=0. Esikler: MCMATE_SELF_QUIT_BUDGET (100),
// MCMATE_SELF_QUIT_WINDOW_SEC (300), MCMATE_SELF_QUIT_CRITICAL=0 (yalniz butce), MCMATE_SELF_QUIT_WAIT_SEC (15).
// Gorev 31: eski adlar (MCAI_KENDI_CIKIS, MCAI_KENDI_CIKIS_BUTCE, _PENCERE_SN, _KRITIK, _BEKLE_SN) bir surum okunur.

import type { SetbackStormInfo } from './setback-storm.js'

export const SELF_QUIT_STATE = 'stopped_selfquit'

export interface SelfQuitOptions {
  enabled: boolean
  /** Quit on a critical storm (second storm within the detector's budget window). */
  onCriticalStorm: boolean
  /** Counted setbacks inside budgetWindowMs that trigger a quit. */
  budgetCorrections: number
  budgetWindowMs: number
  /** Combat-tag wait for this quit (shorter than the 60 s of a normal stop: a kick is near). */
  maxWaitSec: number
}

export const DEFAULT_SELF_QUIT_OPTIONS: SelfQuitOptions = {
  enabled: true,
  onCriticalStorm: true,
  budgetCorrections: 100,
  budgetWindowMs: 300_000,
  maxWaitSec: 15
}

export function selfQuitOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): SelfQuitOptions {
  const d = DEFAULT_SELF_QUIT_OPTIONS
  // Gorev 31: new name first, the older name as a fallback for one release.
  const num = (key: string, legacy: string, fallback: number, min: number, max: number): number => {
    const raw = env[key] ?? env[legacy]
    const v = Number(raw)
    return raw !== undefined && raw !== '' && Number.isFinite(v) && v >= min && v <= max ? v : fallback
  }
  return {
    enabled: (env.MCMATE_SELF_QUIT ?? env.MCAI_KENDI_CIKIS) !== '0',
    onCriticalStorm: (env.MCMATE_SELF_QUIT_CRITICAL ?? env.MCAI_KENDI_CIKIS_KRITIK) !== '0',
    // Upper bound 140: a budget at or above Grim's 150 would mean "wait for the kick".
    budgetCorrections: num('MCMATE_SELF_QUIT_BUDGET', 'MCAI_KENDI_CIKIS_BUTCE', d.budgetCorrections, 10, 140),
    budgetWindowMs: num('MCMATE_SELF_QUIT_WINDOW_SEC', 'MCAI_KENDI_CIKIS_PENCERE_SN', d.budgetWindowMs / 1000, 30, 600) * 1000,
    maxWaitSec: num('MCMATE_SELF_QUIT_WAIT_SEC', 'MCAI_KENDI_CIKIS_BEKLE_SN', d.maxWaitSec, 0, 60)
  }
}

export type SelfQuitReason = 'kritik_firtina' | 'vl_butcesi'

export type SelfQuitDecision =
  | { quit: false }
  | { quit: true; reason: SelfQuitReason; detail: string }

/**
 * storm: the storm that just fired (if any). recentCorrections: counted setbacks in the last budgetWindowMs
 * (SetbackStormDetector.recentCorrections). Pure.
 */
export function selfQuitDecision(input: { storm?: SetbackStormInfo; recentCorrections: number }, options: SelfQuitOptions): SelfQuitDecision {
  if (!options.enabled) return { quit: false }
  if (options.onCriticalStorm && input.storm?.budget === 'critical') {
    return { quit: true, reason: 'kritik_firtina', detail: `5 sn icinde ikinci geri cekme firtinasi (${input.storm.count} duzeltme, ${input.storm.rule}); son ${Math.round(options.budgetWindowMs / 1000)} sn'de ${input.recentCorrections} geri cekme` }
  }
  if (input.recentCorrections >= options.budgetCorrections) {
    return { quit: true, reason: 'vl_butcesi', detail: `son ${Math.round(options.budgetWindowMs / 1000)} sn'de ${input.recentCorrections} geri cekme (esik ${options.budgetCorrections}; Grim kick 150 VL)` }
  }
  return { quit: false }
}

/**
 * Short friend-facing text (Discord text + voice, no coordinates). ownerName: the owner's display name, passed by
 * the supervisor as MCMATE_OWNER_NAME (settings `owner.displayName`); empty → a neutral phrase.
 */
export function selfQuitFriendText(reason: SelfQuitReason, ownerName: string | undefined = process.env.MCMATE_OWNER_NAME): string {
  const owner = ownerName?.trim()
  const who = owner ? `${owner} bakmalı.` : 'sahibim bakmalı.'
  return reason === 'kritik_firtina'
    ? `Anti-cheat uyarıları birden arttı; atılmadan önce oyundan kendim çıktım. Kendiliğinden geri girmeyeceğim, ${who}`
    : `Anti-cheat uyarıları birikti; atılmadan önce oyundan kendim çıktım. Kendiliğinden geri girmeyeceğim, ${who}`
}
