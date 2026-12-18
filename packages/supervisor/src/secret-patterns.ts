// Gizli bilgi / kişisel bilgi desenleri, süpervizörün tek kaynağı (Görev 20 ortak kod). Bağımlılığı yok: izin
// denetimi (permissions.ts), indirme ve araştırma denetimi (download/checks.ts, advisor-research.ts), günlük maskesi
// (supervisor/setup.ts maskEmail, env.ts üzerinden maskSecrets) aynı desenleri buradan okur.
// Paket dışı kopyalar bilerek ayrı: MCP `minecraft-agent-mcp/src/secrets.ts` (hesap komutu ve token maskesi) ve ses
// köprüsü `ses/src/channels/contract.js maskSecrets` (bilinen değerler listesi) farklı işi yapar.

/** E-posta adresi (kişisel bilgi). Bayraksız: `.test()` durumsuzdur; global gerekirse `new RegExp(EMAIL_PATTERN.source, 'g')`. */
export const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/

/** Discord bot tokenı biçimi (üç parça, noktayla ayrılmış). */
export const DISCORD_TOKEN_PATTERN = /[\w-]{24,}\.[\w-]{6}\.[\w-]{27,}/

/**
 * Sağlayıcı anahtarı / token desenleri (Görev 20 A15(e), A35(2)): günlük maskesi ve araştırma girdisi denetimi tek
 * listeden okur. Anthropic, OpenRouter, OpenAI (proje), genel sk-, Google AIza, GitHub, Slack, Bearer başlığı,
 * Discord bot tokenı.
 */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bsk-ant-[\w-]{8,}/gi,
  /\bsk-or-(?:v1-)?[\w-]{16,}/gi,
  /\bsk-proj-[\w-]{16,}/gi,
  /\bsk-[A-Za-z0-9]{20,}/g,
  /\bAIza[\w-]{30,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abpr]-[\w-]{10,}/g,
  /\bBearer\s+[\w.~+/-]{12,}=*/gi,
  new RegExp(DISCORD_TOKEN_PATTERN.source, 'g'),
])

/** Metindeki anahtar/token değerlerini maskeler (günlük satırı vb.). */
export function maskSecrets(s: string): string {
  let r = s
  for (const re of SECRET_VALUE_PATTERNS) r = r.replace(re, '<gizli-gizlendi>')
  return r
}

/** Metinde anahtar/token değeri var mı. */
export function hasSecretValue(s: string): boolean {
  return SECRET_VALUE_PATTERNS.some((re) => {
    re.lastIndex = 0
    const v = re.test(s)
    re.lastIndex = 0
    return v
  })
}
