// Görev 19 B: kendi başına modda (süpervizör) Anthropic dışı oyuncunun tepki hızı ayarları ("tempo").
// K4 ölçümü (notlar/g17/KIYAS.md, notlar/g19/B-HIZ.md): DeepSeek bir turda 10-56 araç çağırıyor (Haiku p90 ~9),
// tur p50 95-249 s; danışman effort=high ile 41-45 s düşünüyor (45 s zaman aşımı). Üç ayar:
//   urgentPreempt   : tur sürerken gelen doğrulanmış arkadaş mesajı 'now' önceliğiyle turu keser (SDK yolu; harness
//                     yolunda kesip gönderir). Kapalıyken 'next': SDK mesajı bir sonraki araç sonucuna ekler.
//   maxToolsPerTurn : bu kadar araç çağrısından sonra PostToolUse bağlamında "turu kısa bitir" ipucu (yumuşak sınır).
//   maxTurnSec      : tur bu kadar sürerse süpervizör turu 'now' devam olayıyla keser (sert sınır; ≥2 araçtan sonra).
// advisorTimeoutSec: danışman Anthropic dışıysa `advisor.timeoutSec` verilmemişse bu kullanılır.
// Anthropic oyuncuda (claude-agent; roller yoksa eski Haiku yolu) hepsi KAPALI: Haiku davranışı değişmez.
// Öncelik: ortam (MCMATE_PACE=0 hepsini kapatır; MCMATE_URGENT_PREEMPT, MCMATE_TURN_MAX_TOOLS, MCMATE_TURN_MAX_SEC,
// MCMATE_ADVISOR_TIMEOUT_SEC) > ayar `session.pace` > sağlayıcı ön ayarı `pace` > Anthropic dışı varsayılan.
import { resolveRoles, type RolesSource } from './roles.js'
import { findProviderPreset, loadProviderPresets, type ProviderPreset } from './presets.js'

export interface PaceSettings {
  urgentPreempt?: boolean
  maxToolsPerTurn?: number
  maxTurnSec?: number
  advisorTimeoutSec?: number
}

export interface Tempo {
  /** 'anthropic': oyuncu claude-agent (hepsi kapalı); 'diger': Anthropic dışı; 'kapali': MCMATE_PACE=0. */
  kaynak: 'anthropic' | 'diger' | 'kapali'
  acilKesme: boolean
  /** 0: kapalı. */
  turAracSiniri: number
  /** 0: kapalı. */
  turSureSn: number
}

/**
 * Anthropic dışı oyuncu varsayılanı (ölçüme göre): Haiku'nun tur başına araç p90'ı ~9, en çoğu 18 → 12 araçta ipucu;
 * DeepSeek'te model çağrısı p50 4,5-6,3 s, 12 araç ≈ 90-120 s → 150 s'de sert kesme. Danışman 41-45 s → 90 s.
 */
export const ANTHROPIC_DISI_TEMPO: Required<PaceSettings> = Object.freeze({
  urgentPreempt: true,
  maxToolsPerTurn: 12,
  maxTurnSec: 150,
  advisorTimeoutSec: 90,
})

const ANTHROPIC_ADAPTERLER = new Set(['claude-agent'])

type PaceSource = RolesSource & { session?: { pace?: PaceSettings } }

function rolSaglayici(source: PaceSource, rol: 'player' | 'advisor'): { adapter: string; preset?: string } | null {
  if (!source.roles?.player) return null
  try {
    const p = resolveRoles(source)[rol].provider as { adapter: string; preset?: string }
    const id = (p as { id?: string }).id
    const preset = p.preset ?? id
    return { adapter: p.adapter, ...(preset ? { preset } : {}) }
  } catch {
    return null
  }
}

function presetPace(id: string | undefined, presets?: Map<string, ProviderPreset>): PaceSettings {
  if (!id) return {}
  try {
    // Görev 20: provider id `command-code` (setup) finds the `commandcode` preset (findProviderPreset aliases).
    return (findProviderPreset(id, presets ?? loadProviderPresets()) as { pace?: PaceSettings } | undefined)?.pace ?? {}
  } catch {
    return {}
  }
}

function tamSayi(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : undefined
}

/** Oyuncu temposu (süpervizör açılışında bir kez). */
export function oyuncuTemposu(source: PaceSource, env: NodeJS.ProcessEnv = process.env, presets?: Map<string, ProviderPreset>): Tempo {
  if (env.MCMATE_PACE === '0') return { kaynak: 'kapali', acilKesme: false, turAracSiniri: 0, turSureSn: 0 }
  const s = rolSaglayici(source, 'player')
  const anthropic = !s || ANTHROPIC_ADAPTERLER.has(s.adapter)
  const taban: PaceSettings = anthropic ? { urgentPreempt: false, maxToolsPerTurn: 0, maxTurnSec: 0 } : { ...ANTHROPIC_DISI_TEMPO, ...presetPace(s?.preset, presets) }
  const a = { ...taban, ...(source.session?.pace ?? {}) }
  const acilEnv = env.MCMATE_URGENT_PREEMPT
  return {
    kaynak: anthropic ? 'anthropic' : 'diger',
    acilKesme: acilEnv === '1' ? true : acilEnv === '0' ? false : a.urgentPreempt === true,
    turAracSiniri: tamSayi(env.MCMATE_TURN_MAX_TOOLS, 0, 500) ?? tamSayi(a.maxToolsPerTurn, 0, 500) ?? 0,
    turSureSn: tamSayi(env.MCMATE_TURN_MAX_SEC, 0, 3600) ?? tamSayi(a.maxTurnSec, 0, 3600) ?? 0,
  }
}

/**
 * Danışman zaman aşımı (sn). Anthropic danışmanda undefined (ayar/45 s varsayılanı kalır); Anthropic dışında ön ayar
 * `pace.advisorTimeoutSec` (ayar `session.pace` ile değişir), yoksa 90 s. index.ts açık `advisor.timeoutSec`'i taban
 * sayar (büyük olan). MCMATE_ADVISOR_TIMEOUT_SEC her danışmanda geçerlidir.
 */
export function danismanZamanAsimiSn(source: PaceSource, env: NodeJS.ProcessEnv = process.env, presets?: Map<string, ProviderPreset>): number | undefined {
  const e = tamSayi(env.MCMATE_ADVISOR_TIMEOUT_SEC, 5, 180)
  if (e !== undefined) return e
  if (env.MCMATE_PACE === '0') return undefined
  const s = rolSaglayici(source, 'advisor')
  if (!s || ANTHROPIC_ADAPTERLER.has(s.adapter) || s.adapter === 'cli-subprocess') return undefined
  const p = { ...presetPace(s.preset, presets), ...(source.session?.pace ?? {}) }
  return tamSayi(p.advisorTimeoutSec, 5, 180) ?? ANTHROPIC_DISI_TEMPO.advisorTimeoutSec
}
