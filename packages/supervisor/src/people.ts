// bot/kisiler.json: arkadaş listesi (MC adı → gerçek ad, Discord ID). Yalnız okunur.
import fs from 'node:fs'
import path from 'node:path'
import { BOT_DIR, installSettings, peopleAsKisi } from './config.js'

export interface Kisi {
  mc: string
  gercekAd?: string
  discordId?: string | null
  arkadas?: boolean
  rol?: string
}

/** Biçim: {kisiler:[{mc, gercekAd, discordId, arkadas}]}. Eski biçim {"McAdi":{ad,...}} de okunur. */
export function parseKisiler(v: unknown): Kisi[] {
  if (!v || typeof v !== 'object') return []
  const o = v as Record<string, unknown>
  if (Array.isArray(o.kisiler)) {
    return (o.kisiler as Record<string, unknown>[])
      .filter((k) => k && typeof k.mc === 'string' && k.mc)
      .map((k) => ({
        mc: String(k.mc),
        gercekAd: typeof k.gercekAd === 'string' ? k.gercekAd : undefined,
        discordId: typeof k.discordId === 'string' ? k.discordId : null,
        arkadas: k.arkadas !== false,
        rol: typeof k.rol === 'string' ? k.rol : undefined,
      }))
  }
  const out: Kisi[] = []
  for (const [mc, k] of Object.entries(o)) {
    if (mc.startsWith('_') || !k || typeof k !== 'object') continue
    const r = k as Record<string, unknown>
    out.push({ mc, gercekAd: typeof r.ad === 'string' ? r.ad : undefined, discordId: null, arkadas: r.arkadas !== false })
  }
  return out
}

/**
 * People list. Default: settings people[] (Task 12 B3a). An explicit `dir` reads that folder's kisiler.json.
 * Dosya YOKSA []. Bozuksa hata atar (A10-2: arkadaş listesi sessizce boşalmasın; mesajda dosya adı).
 */
export function loadKisiler(dir?: string): Kisi[] {
  if (dir === undefined || dir === BOT_DIR) return peopleAsKisi(installSettings().settings.people)
  const f = path.join(dir, 'kisiler.json')
  let raw: string
  try {
    raw = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')
  } catch (e: any) {
    if (e?.code === 'ENOENT') return []
    throw new Error(`bot/kisiler.json okunamadı: ${String(e?.message ?? e)}`)
  }
  try {
    return parseKisiler(JSON.parse(raw))
  } catch (e: any) {
    throw new Error(`bot/kisiler.json bozuk JSON: ${String(e?.message ?? e)}`)
  }
}

/**
 * Discord kimliği → arkadaş (A06-1). Yalnız kisiler.json'da discordId'si tam eşleşen ve arkadas !== false
 * olan kişi döner; görünen ad / user alanı kimlik için kullanılmaz.
 */
export function discordIdIleArkadas(kisiler: Kisi[], discordId: string | undefined | null): Kisi | undefined {
  if (!discordId || !/^\d{5,25}$/.test(discordId)) return undefined
  return kisiler.find((k) => k.arkadas !== false && !!k.discordId && k.discordId === discordId)
}

/** Büyük/küçük harf duyarsız arkadaş adları kümesi (küçük harf). */
export function arkadasKumesi(kisiler: Kisi[]): Set<string> {
  return new Set(kisiler.filter((k) => k.arkadas !== false).map((k) => k.mc.toLowerCase()))
}
