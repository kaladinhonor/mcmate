// discord-mcp-vaq v5 bağlantısı (sahibin Discord MCP'si). Varsayılan KAPALI; bot/ayarlar.json → "discordMcp": true ile açılır.
// - Sunucu: node <kurulum kökü>/discord-mcp/baslat-discord-mcp.mjs (token'ı gizli/discord.env'den kendisi okur; burada token yok).
// - Araçlar: yalnız get_messages (okuma) ve send_message (yazma). Sunucu tarafında da DISCORD_MCP_TOOLSETS ile aynı liste;
//   moderasyon/yönetim araçları (üye atma, yasaklama, rol, kanal silme...) kayıtta bile yok.
// - Kanal kısıtı: her iki araçta `channel` tam olarak ses/ayarlar.json → yaziKanaliId olmalı (ad/bulanık eşleşme reddedilir).
import fs from 'node:fs'
import path from 'node:path'
import type { McpServerConfig, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { BOT_DIR, MC_AI_ROOT, installSettings } from './config.js'

export const DISCORD_SERVER = 'discord'
export const DISCORD_TOOL_NAMES = ['get_messages', 'send_message'] as const
export const DISCORD_WRAPPER = path.join(MC_AI_ROOT, 'discord-mcp', 'baslat-discord-mcp.mjs')
const SES_AYARLAR = path.join(MC_AI_ROOT, 'ses', 'ayarlar.json')
const PREFIX = `mcp__${DISCORD_SERVER}__`
const MAX_MESAJ = 1900

function jsonOku(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
  } catch {
    return null
  }
}

/** bot/ayarlar.json → discordMcp === true ve sarmalayıcı mevcutsa açık. */
export function discordMcpAcik(botDir = BOT_DIR): boolean {
  return jsonOku(path.join(botDir, 'ayarlar.json'))?.discordMcp === true && fs.existsSync(DISCORD_WRAPPER)
}

/** İzinli yazı kanalı ID'si (ses/ayarlar.json). Geçersizse null → discord araçlarının hepsi reddedilir. */
export function yaziKanaliId(file = SES_AYARLAR): string | null {
  const id = String(jsonOku(file)?.yaziKanaliId ?? '')
  return /^\d{15,22}$/.test(id) ? id : null
}

export function discordMcpServer(): McpServerConfig {
  return {
    type: 'stdio',
    command: process.execPath,
    args: [DISCORD_WRAPPER],
    env: { MCMATE_DISCORD_TOOLS: DISCORD_TOOL_NAMES.join(',') },
    alwaysLoad: false,
    timeout: 60_000,
  }
}

export function discordAllowedTools(): string[] {
  return DISCORD_TOOL_NAMES.map((t) => PREFIX + t)
}

export const isDiscordTool = (name: string) => name.startsWith(PREFIX)

// V-FIX-YETKI: privacy.coordinates.discord=false must cover this writer too. The voice bridge masks every text it sends
// (ses/src/coords.js), but send_message here goes from the model straight to Discord. Twin of the MCP rule
// (minecraft-agent-mcp/src/chat-safety.ts normalizeChatForSafety + containsCoordinates, current reading) and of the
// bridge copy; tools/test/g31-coords-contract.test.mjs keeps the three equal. Pattern based: a position written out in
// words is not caught.
const NUMBER = String.raw`[-+]?\d{1,8}(?:[.,]\d+)?`
const SEP = String.raw`(?:\s*[,;/|]\s*|\s+)`
const THREE_NUMBERS = new RegExp(String.raw`(?:^|[^\w.])${NUMBER}${SEP}${NUMBER}${SEP}${NUMBER}(?![\w])`)
const AXIS_PAIR = new RegExp(String.raw`\bx\s*[:=]?\s*${NUMBER}\b[\s\S]{0,24}?\bz\s*[:=]?\s*${NUMBER}`, 'i')
const AXIS_PAIR_ZX = new RegExp(String.raw`\bz\s*[:=]?\s*${NUMBER}\b[\s\S]{0,24}?\bx\s*[:=]?\s*${NUMBER}`, 'i')
const KEYWORD_NUMBERS = new RegExp(String.raw`(?:koordinat|kordinat|coord(?:inate)?s?|konum(?:um)?|cords?|xyz)\s*[:=]?\s*${NUMBER}${SEP}${NUMBER}`, 'i')

/** chat-safety.ts normalizeChatForSafety: format codes, control/zero-width/bidi characters, whitespace. */
export function koordinatMetni(metin: string): string {
  return String(metin ?? '')
    .replace(/§./gsu, '')
    .replace(/§/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Metin bir konum taşıyor gibi mi (üç sayı, x/z çifti, anahtar sözcük + iki sayı). chat-safety.ts containsCoordinates ikizi. */
export function koordinatIceriyor(metin: string): boolean {
  const v = koordinatMetni(metin)
  return THREE_NUMBERS.test(v) || AXIS_PAIR.test(v) || AXIS_PAIR_ZX.test(v) || KEYWORD_NUMBERS.test(v)
}

/**
 * privacy.coordinates.discord: yalnız boolean false koordinatı Discord'dan uzak tutar (ses köprüsüyle aynı okuma).
 * Ayar okunamazsa kapalı taraf (koordinat yazılmaz).
 */
export function discordKoordinatIzinli(): boolean {
  try {
    return installSettings().settings.privacy?.coordinates?.discord !== false
  } catch {
    return false
  }
}

/**
 * mcp__discord__* için karar. Discord aracı değilse null (diğer kurallar uygulanır).
 * İzinli ise null döner ki genel kontroller (e-posta, gizli yol) yine çalışsın.
 */
export function decideDiscord(name: string, input: unknown, kanalId = yaziKanaliId(), koordinatIzinli?: boolean): PermissionResult | null {
  if (!isDiscordTool(name)) return null
  const arac = name.slice(PREFIX.length)
  if (!(DISCORD_TOOL_NAMES as readonly string[]).includes(arac))
    return { behavior: 'deny', message: `Discord aracı izinli değil: ${arac}` }
  if (!kanalId) return { behavior: 'deny', message: 'Yazı kanalı ID ayarlı değil.' }
  const g = (input ?? {}) as Record<string, unknown>
  if (g.channel !== kanalId) return { behavior: 'deny', message: `Yalnız yazı kanalı (${kanalId}) kullanılabilir; channel alanına bu ID'yi yaz.` }
  if (arac === 'send_message') {
    const c = g.content
    if (typeof c !== 'string' || !c.trim()) return { behavior: 'deny', message: 'Boş mesaj.' }
    if (c.length > MAX_MESAJ) return { behavior: 'deny', message: `Mesaj en çok ${MAX_MESAJ} karakter.` }
    if (koordinatIceriyor(c) && !(koordinatIzinli ?? discordKoordinatIzinli()))
      return { behavior: 'deny', message: "Koordinat Discord'a yazılmaz (privacy.coordinates.discord kapalı). Yeri adıyla ya da bir yer işaretiyle yaz." }
  }
  if (arac === 'get_messages') {
    const l = g.limit
    if (l !== undefined && (typeof l !== 'number' || l < 1 || l > 50))
      return { behavior: 'deny', message: 'limit 1-50 olmalı.' }
  }
  return null
}
