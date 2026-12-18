// Task 14 item 2: chat channel fields on /event (backward compatible), chat identity, /say replyTo.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  parseEvent,
  formatEvent,
  onek,
  resolveChatIdentity,
  chatPersonFor,
  EventValidationError,
  MAX_REPLY_TO,
  type ChatPerson,
} from '../event-queue.js'
import { startEventApi } from '../http-api.js'
import { sayViaBridge } from '../bot-tools.js'

const T = 1_700_000_000_000

test('channels: old discord body is accepted unchanged (no channel fields added)', () => {
  const e = parseEvent({ source: 'discord_text', user: 'Bob', discordId: '666666666666666666', text: 'selam', kaynak: 'yazi', neden: 'mention', istekId: 'abcd1234' }, T)
  assert.equal(e.source, 'discord_text')
  assert.equal(e.channel, undefined)
  assert.equal(e.userRef, undefined)
  assert.equal(e.replyTo, undefined)
  assert.equal(e.kaynak, 'yazi')
  assert.equal(e.istekId, 'abcd1234')
})

test('channels: chat + userRef accepted, keeps bridge fields, priority capped at next', () => {
  const e = parseEvent(
    { source: 'chat', channel: 'telegram', userRef: 'telegram:123456789', route: 'telegram', replyTo: 'telegram:123456789', user: 'misafir', displayName: 'Ali', text: 'hello', priority: 'now', kaynak: 'stt', istekId: 'ff00aa11' },
    T,
  )
  assert.equal(e.source, 'chat')
  assert.equal(e.channel, 'telegram')
  assert.equal(e.userRef, 'telegram:123456789')
  assert.equal(e.replyTo, 'telegram:123456789')
  assert.equal(e.route, 'telegram')
  assert.equal(e.priority, 'next')
  assert.equal(e.kaynak, 'stt')
  assert.equal(e.displayName, 'Ali')
  assert.equal(e.istekId, 'ff00aa11')
  assert.equal(e.shouldQuery, true)
})

test('channels: invalid chat bodies are rejected', () => {
  const base = { source: 'chat', channel: 'web', userRef: 'web:panel', text: 'x' }
  const bad: Record<string, unknown>[] = [
    { ...base, channel: undefined },
    { ...base, userRef: undefined },
    { ...base, userRef: 'telegram:1' }, // prefix mismatch
    { ...base, userRef: 'web:' },
    { ...base, userRef: 'web:a b' },
    { ...base, channel: 'Web' },
    { ...base, channel: 'discord', userRef: 'discord:1' },
    { ...base, replyTo: 'x'.repeat(MAX_REPLY_TO + 1) },
    { ...base, replyTo: '' },
    { ...base, replyTo: 'a\nb' },
    { ...base, replyTo: 5 },
    { ...base, route: 'BAD ROUTE' },
  ]
  for (const b of bad) assert.throws(() => parseEvent(b, T), EventValidationError, JSON.stringify(b))
  // exactly 256 bytes is fine
  assert.equal(parseEvent({ ...base, replyTo: 'w'.repeat(MAX_REPLY_TO) }, T).replyTo?.length, MAX_REPLY_TO)
})

test('channels: discord events may carry channel "discord" only; game/system ignore the fields', () => {
  const d = parseEvent({ source: 'discord_voice', discordId: '666666666666666666', text: 'a', userRef: 'discord:666666666666666666' }, T)
  assert.equal(d.channel, 'discord')
  assert.equal(d.userRef, 'discord:666666666666666666')
  assert.throws(() => parseEvent({ source: 'discord_text', text: 'a', channel: 'telegram' }, T), EventValidationError)
  const g = parseEvent({ source: 'game', text: 'a', channel: 'telegram', userRef: 'telegram:1', replyTo: 'x' }, T)
  assert.equal(g.channel, undefined)
  assert.equal(g.replyTo, undefined)
})

test('channels: chat prefix uses the channel id; guest label like Discord', () => {
  const e = parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'hi' }, T)
  assert.equal(onek(e), '[web]')
  const guest = resolveChatIdentity({ ...e, displayName: 'Stranger' }, [])
  assert.equal(guest.dogrulandi, false)
  assert.match(formatEvent(guest), /^\[web\] misafir \(Stranger\): hi/)
})

const PEOPLE: ChatPerson[] = [
  { minecraftName: 'Bob', role: 'friend', discordId: '666666666666666666', identities: { telegram: '42' } },
  { minecraftName: 'OwnerMc', role: 'owner', discordId: '777777777777777777' },
  { minecraftName: 'Gus', role: 'guest', identities: { telegram: '99' } },
]

test('channels: identity is an exact identities match; guests and display names never verify', () => {
  assert.equal(chatPersonFor(PEOPLE, 'telegram:42')?.minecraftName, 'Bob')
  assert.equal(chatPersonFor(PEOPLE, 'telegram:420'), undefined)
  assert.equal(chatPersonFor(PEOPLE, 'telegram:4'), undefined)
  assert.equal(chatPersonFor(PEOPLE, 'telegram:99'), undefined) // guest
  assert.equal(chatPersonFor(PEOPLE, 'discord:777777777777777777')?.minecraftName, 'OwnerMc') // legacy discordId
  assert.equal(chatPersonFor(PEOPLE, 'telegram:__proto__'), undefined)
  assert.equal(chatPersonFor(PEOPLE, 'constructor:x'), undefined)
  // web:panel → owner when nobody has a web identity
  assert.equal(chatPersonFor(PEOPLE, 'web:panel')?.minecraftName, 'OwnerMc')
  const withWeb = [...PEOPLE, { minecraftName: 'Alice', role: 'friend', identities: { web: 'panel' } }]
  assert.equal(chatPersonFor(withWeb, 'web:panel')?.minecraftName, 'Alice')
  const e = parseEvent({ source: 'chat', channel: 'telegram', userRef: 'telegram:42', user: 'OwnerMc', text: 'dur' }, T)
  const v = resolveChatIdentity(e, PEOPLE)
  assert.equal(v.user, 'Bob') // the user field from the bridge is not trusted
  assert.equal(v.dogrulandi, true)
  const u = resolveChatIdentity(parseEvent({ source: 'chat', channel: 'telegram', userRef: 'telegram:7', user: 'Bob', text: 'x' }, T), PEOPLE)
  assert.equal(u.user, undefined)
  assert.equal(u.dogrulandi, false)
  assert.equal(u.displayName, 'Bob')
})

test('channels: HTTP /event accepts chat and rejects a userRef/channel mismatch with 400', async () => {
  const got: any[] = []
  const srv = await startEventApi('127.0.0.1', 0, { onEvent: (e) => (got.push(e), { accepted: true }), health: () => ({ ok: true, state: 'idle', model: 'm' }) })
  const base = `http://127.0.0.1:${(srv.address() as any).port}`
  const J = { 'content-type': 'application/json' }
  try {
    const ok = await fetch(`${base}/event`, { method: 'POST', headers: J, body: JSON.stringify({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'hi', replyTo: 'web:panel' }) })
    assert.equal(ok.status, 202)
    const bad = await fetch(`${base}/event`, { method: 'POST', headers: J, body: JSON.stringify({ source: 'chat', channel: 'web', userRef: 'telegram:1', text: 'hi' }) })
    assert.equal(bad.status, 400)
    assert.equal(got.length, 1)
    assert.equal(got[0].replyTo, 'web:panel')
  } finally {
    srv.close()
  }
})

test('channels: sayViaBridge sends replyTo only when given and valid', async () => {
  const bodies: any[] = []
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      bodies.push(JSON.parse(b))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"durum":"yazildi"}')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(srv.address() as any).port}`
  try {
    await sayViaBridge({ url, timeoutMs: 1000 }, 'a', 'text')
    await sayViaBridge({ url, timeoutMs: 1000 }, 'b', 'text', { replyTo: 'telegram:42', istekId: 'abcd1234' })
    await sayViaBridge({ url, timeoutMs: 1000 }, 'c', 'text', { replyTo: 'x'.repeat(300) })
    assert.equal('replyTo' in bodies[0], false)
    assert.equal(bodies[1].replyTo, 'telegram:42')
    assert.equal(bodies[1].istekId, 'abcd1234')
    assert.equal('replyTo' in bodies[2], false)
  } finally {
    srv.close()
  }
})
