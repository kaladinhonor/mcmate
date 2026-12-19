// Görev 7 E1 (süpervizör tarafı): kapanışta güvenli çıkış (KARARLAR: "combat tag altındaysa çıkmaz").
// stop() modeli kestikten sonra, MCP sürecini kapatmadan ÖNCE MCP durum ucuna POST /safe-quit gönderir.
// MCP tarafı (M1): işi iptal eder, son ~30 sn'de PvP/savaş hasarı varsa bitene kadar en çok maxBekleSn bekler,
// pencereleri kapatır, sonra çıkar; cevap {ok, bekledMs, neden}. Hata/404/zaman aşımında süpervizör normal
// kapanışa devam eder (kapanış hiçbir durumda takılmaz). MCMATE_SAFE_QUIT=0 (eski adı MCAI_GUVENLI_CIKIS) → atla
// (eski davranış).
// Saf modül: fetch ve saat enjekte edilebilir (birim testli, e1.test.ts).

/** Cancel key header of the MCP status port's POST /cancel and POST /safe-quit. */
export const IPTAL_BASLIK = 'x-mcmate-cancel-key'
/** Görev 31: the header's name before the rename. Sent too for one release, so an MCP server one release older accepts it. */
export const ESKI_IPTAL_BASLIK = 'x-mcai-iptal'
export function iptalBasliklari(anahtar: string): Record<string, string> {
  return { [IPTAL_BASLIK]: anahtar, [ESKI_IPTAL_BASLIK]: anahtar }
}

export const GUVENLI_CIKIS_VARSAYILAN_SN = 60
/** `mcai durdur` 150 sn bütçesine sığsın: maxBekle en çok 120, zaman aşımı maxBekle + 5 sn. */
export const GUVENLI_CIKIS_EN_COK_SN = 120

export type GuvenliCikisSonuc =
  | { durum: 'atlandi'; neden: string }
  | { durum: 'ok'; ok: boolean; bekledMs: number | null; neden: string | null; ms: number }
  | { durum: 'hata'; hata: string; ms: number }

export interface GuvenliCikisGirdi {
  /** MCP profili (gerçek MCP süreci + durum ucu) var mı. */
  mcpProfilli: boolean
  /** Durum ucu portu (STATUS_PORT); 0: yok. */
  port: number
  /** x-mcmate-cancel-key anahtarı (süreç başına rastgele; MCP'ye ortamla verilir). */
  anahtar: string
  /** Son bilinen bağlantı: true/false durum ucundan; null/undefined bilinmiyor (yine denenir, hata ucuzdur). */
  bagli?: boolean | null
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
  simdi?: () => number
}

export function guvenliCikisAcik(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.MCMATE_SAFE_QUIT ?? env.MCAI_GUVENLI_CIKIS) !== '0'
}

/** MCMATE_SAFE_EXIT_MAX_SEC (vars. 60, 0..120). */
export function guvenliCikisMaxSn(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MCMATE_SAFE_EXIT_MAX_SEC)
  if (!env.MCMATE_SAFE_EXIT_MAX_SEC || !Number.isFinite(n)) return GUVENLI_CIKIS_VARSAYILAN_SN
  return Math.max(0, Math.min(GUVENLI_CIKIS_EN_COK_SN, Math.round(n)))
}

/** null: çağrılmalı; aksi hâlde atlama nedeni. */
export function guvenliCikisAtlamaNedeni(g: Pick<GuvenliCikisGirdi, 'mcpProfilli' | 'port' | 'bagli' | 'env'>): string | null {
  if (!guvenliCikisAcik(g.env)) return 'kapali'
  if (!g.mcpProfilli || !g.port) return 'mcp_profili_yok'
  if (g.bagli === false) return 'bagli_degil'
  return null
}

/**
 * POST http://127.0.0.1:<port>/safe-quit, gövde {"maxBekleSn":N}, zaman aşımı (N+5) sn. Asla fırlatmaz.
 * Sonuç `guvenli_cikis` log satırına olduğu gibi yazılır.
 */
export async function guvenliCikis(g: GuvenliCikisGirdi): Promise<GuvenliCikisSonuc> {
  const atla = guvenliCikisAtlamaNedeni(g)
  if (atla) return { durum: 'atlandi', neden: atla }
  const simdi = g.simdi ?? Date.now
  const f = g.fetchFn ?? fetch
  const maxBekleSn = guvenliCikisMaxSn(g.env)
  const t0 = simdi()
  try {
    const res = await f(`http://127.0.0.1:${g.port}/safe-quit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...iptalBasliklari(g.anahtar) },
      body: JSON.stringify({ maxBekleSn }),
      signal: AbortSignal.timeout((maxBekleSn + 5) * 1000),
    })
    const ms = simdi() - t0
    if (!res.ok) return { durum: 'hata', hata: `http_${res.status}`, ms }
    let b: { ok?: unknown; bekledMs?: unknown; neden?: unknown } = {}
    try {
      b = ((await res.json()) ?? {}) as typeof b
    } catch {
      return { durum: 'hata', hata: 'gecersiz_cevap', ms }
    }
    return {
      durum: 'ok',
      ok: b.ok === true,
      bekledMs: typeof b.bekledMs === 'number' && Number.isFinite(b.bekledMs) ? Math.round(b.bekledMs) : null,
      neden: typeof b.neden === 'string' ? b.neden.slice(0, 80) : null,
      ms,
    }
  } catch (err: any) {
    const ad = err?.name
    return { durum: 'hata', hata: ad === 'TimeoutError' || ad === 'AbortError' ? 'zaman_asimi' : 'baglanti_yok', ms: simdi() - t0 }
  }
}
