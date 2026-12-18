// Görev 12 B1-B: sağlayıcıdan bağımsız model bilgisi tipi. Katalog (catalog.ts), keşif (discovery/*)
// ve sağlayıcı arayüzü (types.ts) bu dosyayı paylaşır. Alanlar bilinmiyorsa yoktur (undefined) ya da
// açıkça `null`dır: `null` = "kaynak bu yeteneği bildirmedi / çelişkili", `false` = "kaynak destek yok dedi".

/** Sağlayıcı türü (yapılandırmadaki `kind`). */
export type ProviderKind = 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'ollama' | 'custom'

export const PROVIDER_KINDS: readonly ProviderKind[] = ['anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'custom']

/** Fiyat, milyon token başına USD. */
export interface ModelPricing {
  inPerMTok: number
  outPerMTok: number
  cacheReadPerMTok?: number
  cacheWritePerMTok?: number
}

export interface ModelInfo {
  /** Sağlayıcının API'sine gönderilecek model kimliği (ör. `claude-haiku-5-5`, `openai/gpt-6-luna`). */
  id: string
  /** Yapılandırmadaki sağlayıcı adı (çoğunlukla `kind` ile aynı; ör. `anthropic`, `opencodex`). */
  provider: string
  displayName?: string
  /** Bağlam penceresi (girdi token sınırı). */
  contextWindow?: number
  /** En fazla çıktı token sayısı. */
  maxOutput?: number
  toolCalling?: boolean | null
  reasoning?: boolean | null
  structuredOutput?: boolean | null
  pricing?: ModelPricing | null
  /** ISO 8601 tarih (sağlayıcının oluşturma ya da models.dev `release_date`). */
  createdAt?: string
  deprecated?: boolean
  family?: string
  /** Bu bilginin sağlayıcıdan çekildiği an (ISO 8601). */
  fetchedAt: string
}

export function isProviderKind(value: unknown): value is ProviderKind {
  return typeof value === 'string' && (PROVIDER_KINDS as readonly string[]).includes(value)
}
