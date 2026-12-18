// discord-mcp-vaq v5 bağlantısı (sahibin Discord MCP'si). Varsayılan KAPALI; bot/ayarlar.json → "discordMcp": true ile açılır.
// - Sunucu: node <kurulum kökü>/discord-mcp/baslat-discord-mcp.mjs (token'ı gizli/discord.env'den kendisi okur; burada token yok).
// - Araçlar: yalnız get_messages (okuma) ve send_message (yazma). Sunucu tarafında da DISCORD_MCP_TOOLSETS ile aynı liste;
//   moderasyon/yönetim araçları (üye atma, yasaklama, rol, kanal silme...) kayıtta bile yok.
// - Kanal kısıtı: her iki araçta `channel` tam olarak ses/ayarlar.json → yaziKanaliId olmalı (ad/bulanık eşleşme reddedilir).
import fs from 'node:fs'
import path from 'node:path'
import type { McpServerConfig, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import { BOT_DIR, MC_AI_ROOT } from './config.js'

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

/**
 * mcp__discord__* için karar. Discord aracı değilse null (diğer kurallar uygulanır).
 * İzinli ise null döner ki genel kontroller (e-posta, gizli yol) yine çalışsın.
 */
export function decideDiscord(name: string, input: unknown, kanalId = yaziKanaliId()): PermissionResult | null {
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
  }
  if (arac === 'get_messages') {
    const l = g.limit
    if (l !== undefined && (typeof l !== 'number' || l < 1 || l > 50))
      return { behavior: 'deny', message: 'limit 1-50 olmalı.' }
  }
  return null
}
