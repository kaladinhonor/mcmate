import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DISCORD_WRAPPER, decideDiscord, discordMcpAcik, yaziKanaliId } from '../discord-mcp.js'
import { decide, isToolAllowed, allowedToolList } from '../permissions.js'
import { buildMcpServers } from '../supervisor.js'

const K = '222222222222222222'
const S = 'mcp__discord__send_message'
const G = 'mcp__discord__get_messages'

test('discord: discord dışı araçlara karışmaz', () => {
  assert.equal(decideDiscord('mcp__minecraft__quick_status', {}, K), null)
})

test('discord: yalnız get_messages ve send_message izinli', () => {
  for (const a of ['ban_member', 'kick_member', 'delete_channel', 'assign_role', 'delete_message', 'bulk_delete_messages', 'send_dm', 'list_channels'])
    assert.equal(decideDiscord(`mcp__discord__${a}`, { channel: K }, K)?.behavior, 'deny', a)
  assert.equal(isToolAllowed('mcp__discord__ban_member'), false)
  assert.equal(isToolAllowed(S), true)
  assert.equal(isToolAllowed(G), true)
  assert.ok(allowedToolList().includes(S))
  assert.ok(!allowedToolList().some((t) => t === 'mcp__discord__*'))
})

test('discord: kanal tam olarak yazı kanalı ID olmalı', () => {
  assert.equal(decideDiscord(S, { channel: K, content: 'selam' }, K), null)
  assert.equal(decideDiscord(G, { channel: K, limit: 10 }, K), null)
  assert.equal(decideDiscord(S, { channel: 'genel', content: 'selam' }, K)?.behavior, 'deny')
  assert.equal(decideDiscord(S, { channel: '333333333333333333', content: 'selam' }, K)?.behavior, 'deny')
  assert.equal(decideDiscord(G, {}, K)?.behavior, 'deny')
  assert.equal(decideDiscord(G, { channel: K }, null)?.behavior, 'deny')
})

test('discord: mesaj ve limit sınırları', () => {
  assert.equal(decideDiscord(S, { channel: K, content: '  ' }, K)?.behavior, 'deny')
  assert.equal(decideDiscord(S, { channel: K, content: 'x'.repeat(1901) }, K)?.behavior, 'deny')
  assert.equal(decideDiscord(G, { channel: K, limit: 100 }, K)?.behavior, 'deny')
})

test('discord: decide() genel kontrolleri de uygular (gerçek ses/ayarlar.json kanalıyla)', { skip: !yaziKanaliId() && 'private ses/ayarlar.json absent (open-source layout)' }, () => {
  const k = yaziKanaliId()
  assert.ok(k, 'ses/ayarlar.json yaziKanaliId geçerli olmalı')
  assert.equal(decide(S, { channel: k, content: 'merhaba' }).behavior, 'allow')
  assert.equal(decide(S, { channel: k, content: 'bak C:\\mcmate\\gizli\\discord.env' }).behavior, 'deny')
  assert.equal(decide(S, { channel: k, content: 'a@b.com' }).behavior, 'deny')
  assert.equal(decide('mcp__discord__timeout_member', { channel: k }).behavior, 'deny')
})

test('discord: MCP sunucusu varsayılan kapalı, ayarla açılır, MCP\'siz çalışmada eklenmez', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-dmcp-'))
  const bot = { type: 'sdk', name: 'bot', instance: {} } as any
  const profil = { mcp: { profil: { komut: 'node', argumanlar: ['x.js'], env: { FRIENDS: 'a' } } } } as any
  fs.writeFileSync(path.join(dir, 'ayarlar.json'), JSON.stringify({ model: 'm' }))
  assert.equal(discordMcpAcik(dir), false)
  assert.equal(buildMcpServers({ ayarlar: {} as any, botDir: dir, ...profil }, bot).discord, undefined)
  fs.writeFileSync(path.join(dir, 'ayarlar.json'), JSON.stringify({ model: 'm', discordMcp: true }))
  if (!fs.existsSync(DISCORD_WRAPPER)) {
    // The private discord-mcp/ wrapper is not part of the open-source layout: the server stays off even when enabled.
    assert.equal(discordMcpAcik(dir), false)
    t.skip('private discord-mcp/ wrapper absent (open-source layout)')
    return
  }
  assert.equal(discordMcpAcik(dir), true)
  const s = buildMcpServers({ ayarlar: {} as any, botDir: dir, ...profil }, bot) as any
  assert.equal(s.discord.type, 'stdio')
  assert.ok(String(s.discord.args[0]).endsWith('baslat-discord-mcp.mjs'))
  assert.ok(!JSON.stringify(s.discord).includes('DISCORD_TOKEN'), 'token yapılandırmaya girmez')
  assert.equal(buildMcpServers({ ayarlar: {} as any, botDir: dir, mcp: null }, bot).discord, undefined)
})
