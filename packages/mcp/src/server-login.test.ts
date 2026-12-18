import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifyLoginText, installServerLogin } from './server-login.js'

test('classifyLoginText: AuthMe en/tr prompts and results', () => {
  assert.equal(classifyLoginText('Please, register to the server with the command: /register <password> <ConfirmPassword>'), 'register')
  assert.equal(classifyLoginText('Lütfen /register <şifre> <şifreTekrar> komutu ile kayıt olun.'), 'register')
  assert.equal(classifyLoginText('Please, login with the command: /login <password>'), 'login')
  assert.equal(classifyLoginText('§cLütfen giriş yapın: /login <şifre>'), 'login')
  assert.equal(classifyLoginText('Successful login!'), 'success')
  assert.equal(classifyLoginText('§2Başarıyla giriş yaptın!'), 'success')
  assert.equal(classifyLoginText('Wrong password!'), 'wrong_password')
  assert.equal(classifyLoginText('Yanlış şifre!'), 'wrong_password')
  assert.equal(classifyLoginText('Alice: /list yazsana'), null)
  assert.equal(classifyLoginText('selam millet'), null)
})

function harness(file: string) {
  const sent: string[] = []
  const events: Array<[string, any]> = []
  let listener: (t: string) => void = () => {}
  const timers: Array<() => void> = []
  installServerLogin({
    passwordFile: file,
    send: (c) => sent.push(c),
    onText: (l) => { listener = l; return () => { listener = () => {} } },
    event: (s, p) => events.push([s, p]),
    delay: () => 0,
    setTimer: (fn) => { timers.push(fn); return 0 }
  })
  return { sent, events, say: (t: string) => listener(t), flush: () => { while (timers.length) timers.shift()!() } }
}

test('register generates a password file and never puts it in events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
  const file = path.join(dir, 'pw.txt')
  const h = harness(file)
  h.say('Please, register to the server with the command: /register <password> <ConfirmPassword>')
  h.say('Please, register to the server with the command: /register <password> <ConfirmPassword>') // repeat while pending: ignored
  h.flush()
  const pw = fs.readFileSync(file, 'utf8').trim()
  assert.match(pw, /^[A-Za-z0-9]{20}$/)
  assert.deepEqual(h.sent, [`/register ${pw} ${pw}`])
  assert.ok(!JSON.stringify(h.events).includes(pw))
  h.say('Successfully registered!')
  assert.equal(h.events.at(-1)![0], 'logged_in')
})

test('login without a password file fails closed; wrong password stops retries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
  const h = harness(path.join(dir, 'yok.txt'))
  h.say('Please, login with the command: /login <password>')
  h.flush()
  assert.deepEqual(h.sent, [])
  assert.equal(h.events[0]![1].reason, 'password_file_missing')
  const file = path.join(dir, 'pw.txt'); fs.writeFileSync(file, 'abcDEF123456\n')
  const h2 = harness(file)
  h2.say('Please, login with the command: /login <password>'); h2.flush()
  h2.say('Wrong password!')
  h2.say('Please, login with the command: /login <password>'); h2.flush()
  assert.deepEqual(h2.sent, ['/login abcDEF123456'])
})

import { encodeCustomClick, loginDialogPlan, parseDialog } from './server-login.js'

test('AuthMe pre-join dialog: parsed, planned, encoded as VarInt-prefixed anonymous NBT', () => {
  const s = (v: string) => ({ type: 'string', value: v })
  const raw = { dialog: { type: 'compound', value: {
    type: s('minecraft:multi_action'), title: { type: 'compound', value: { text: s('Kayıt') } },
    inputs: { type: 'list', value: { type: 'compound', value: [{ key: s('password'), label: { type: 'compound', value: { text: s('Şifre') } }, type: s('minecraft:text') }, { key: s('confirm'), label: { type: 'compound', value: { text: s('Şifreyi onayla') } }, type: s('minecraft:text') }] } },
    actions: { type: 'list', value: { type: 'compound', value: [
      { action: { type: 'compound', value: { type: s('minecraft:dynamic/custom'), id: s('authme:prejoin-register/submit') } }, label: { type: 'compound', value: { text: s('Kaydol') } } },
      { action: { type: 'compound', value: { type: s('minecraft:dynamic/custom'), id: s('authme:prejoin-register/cancel') } }, label: { type: 'compound', value: { text: s('İptal') } } }] } } } } }
  const info = parseDialog(raw)
  assert.equal(info.title, 'Kayıt')
  assert.deepEqual(info.inputs.map((i) => i.key), ['password', 'confirm'])
  assert.deepEqual(loginDialogPlan(info), { kind: 'register', submitId: 'authme:prejoin-register/submit', keys: ['password', 'confirm'] })
  // A rules dialog without a password input is never planned (only reported).
  assert.equal(loginDialogPlan({ title: 'Kurallar', body: 'kabul et', inputs: [], actions: [{ label: 'Kabul', type: 'minecraft:dynamic/custom', id: 'rules:accept' }] }), null)
  const buf = encodeCustomClick(8, 'a:b', { p: { type: 'string', value: 'xy' } })
  assert.equal(buf.toString('hex'), '08' + '03' + Buffer.from('a:b').toString('hex') + '0a' + '0a' + '08' + '0001' + '70' + '0002' + '7879' + '00')
})

test('Gorev 7 M1: a password read error is counted by error code only (no path, no content)', async () => {
  const { passwordReadTag } = await import('./server-login.js')
  const { swallowedCounts } = await import('./mcp-log.js')
  assert.equal(passwordReadTag(Object.assign(new Error('ENOENT: no such file, open C:\\gizli\\pw.txt'), { code: 'ENOENT' })), 'server_login.readPassword:ENOENT')
  assert.equal(passwordReadTag({ code: 'EACCES' }), 'server_login.readPassword:EACCES')
  assert.equal(passwordReadTag({ code: 'C:\\gizli\\pw.txt' }), 'server_login.readPassword:bilinmeyen')
  assert.equal(passwordReadTag(undefined), 'server_login.readPassword:bilinmeyen')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
  const h = harness(path.join(dir, 'missing.txt'))
  h.say('Please, login with the command: /login <password>')
  const bad = path.join(dir, 'bad.txt')
  fs.writeFileSync(bad, 'not a password!\n')
  const h2 = harness(bad)
  h2.say('Please, login with the command: /login <password>')
  const counts = swallowedCounts()
  assert.ok((counts['server_login.readPassword:ENOENT'] ?? 0) >= 1)
  assert.ok((counts['server_login.readPassword:FORMAT'] ?? 0) >= 1)
  assert.ok(!Object.keys(counts).some((k) => k.includes(dir) || k.includes('not a password')))
  assert.equal(h.events.at(-1)?.[0], 'server_login_failed')
  fs.rmSync(dir, { recursive: true, force: true })
})

// Gorev 20 A18(2): player chat cannot steer the AuthMe login, and a password file is never overwritten.
function harness2(file: string) {
  const sent: string[] = []
  const events: Array<[string, any]> = []
  let listener: (t: string, position?: string) => void = () => {}
  const timers: Array<() => void> = []
  installServerLogin({
    passwordFile: file,
    send: (c) => sent.push(c),
    onText: (l) => { listener = l; return () => { listener = () => {} } },
    event: (s, p) => events.push([s, p]),
    delay: () => 0,
    setTimer: (fn) => { timers.push(fn); return 0 }
  })
  return { sent, events, say: (t: string, position?: string) => listener(t, position), flush: () => { while (timers.length) timers.shift()!() } }
}

test('A18(2): a player typing "wrong password" or "logged in successfully" does not stop the real login', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
  const file = path.join(dir, 'pw.txt'); fs.writeFileSync(file, 'abcDEF123456\n')
  const h = harness2(file)
  h.say('<Bob> wrong password lol')
  h.say('Bob: logged in successfully', 'chat')
  h.say('Please, login with the command: /login <password>', 'system'); h.flush()
  assert.deepEqual(h.sent, ['/login abcDEF123456'])
  assert.ok(!h.events.some(([s]) => s === 'server_login_failed' || s === 'logged_in'), JSON.stringify(h.events))
  // A server "wrong password" before anything was sent is not about us either.
  const h2 = harness2(file)
  h2.say('Wrong password!', 'system')
  h2.say('Please, login with the command: /login <password>', 'system'); h2.flush()
  assert.deepEqual(h2.sent, ['/login abcDEF123456'])
})

test('A18(2): an invalid password file is never overwritten by a register prompt (player or server)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
  const file = path.join(dir, 'pw.txt'); fs.writeFileSync(file, 'p@ss!word-123\n')
  const h = harness2(file)
  h.say('<Bob> /register yazsana')
  h.say('Please, register to the server with the command: /register <password> <ConfirmPassword>', 'system'); h.flush()
  assert.equal(fs.readFileSync(file, 'utf8'), 'p@ss!word-123\n')
  assert.deepEqual(h.sent, [])
  assert.ok(h.events.some(([s, p]) => s === 'server_login_failed' && p?.reason === 'password_file_invalid'), JSON.stringify(h.events))
})

test('A18(2): MCAI_SERVER_LOGIN_CHAT_LEGACY=1 keeps reading every line', () => {
  process.env.MCAI_SERVER_LOGIN_CHAT_LEGACY = '1'
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
    const file = path.join(dir, 'pw.txt'); fs.writeFileSync(file, 'abcDEF123456\n')
    const h = harness2(file)
    h.say('<Bob> logged in successfully', 'chat')
    assert.equal(h.events.at(-1)?.[0], 'logged_in')
  } finally { delete process.env.MCAI_SERVER_LOGIN_CHAT_LEGACY }
})

test('A18(2): the dialog path does not overwrite an invalid password file either', async () => {
  const { installDialogLogin } = await import('./server-login.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'))
  const file = path.join(dir, 'pw.txt'); fs.writeFileSync(file, 'p@ss!word-123\n')
  const s = (v: string) => ({ type: 'string', value: v })
  const raw = { dialog: { type: 'compound', value: {
    title: { type: 'compound', value: { text: s('Register') } },
    inputs: { type: 'list', value: { type: 'compound', value: [{ key: s('password'), label: { type: 'compound', value: { text: s('Password') } }, type: s('minecraft:text') }] } },
    actions: { type: 'list', value: { type: 'compound', value: [
      { action: { type: 'compound', value: { type: s('minecraft:dynamic/custom'), id: s('authme:prejoin-register/submit') } }, label: { type: 'compound', value: { text: s('Ok') } } }] } } } } }
  let onPacket: any
  const events: Array<[string, any]> = []
  const clicks: unknown[] = []
  installDialogLogin({
    client: { on: (_e, fn) => { onPacket = fn }, removeListener: () => undefined },
    sendClick: (id, value) => clicks.push([id, value]),
    passwordFile: file,
    event: (st, p) => events.push([st, p]),
    delay: () => 0,
    setTimer: (fn) => { fn(); return 0 }
  })
  onPacket(raw, { name: 'show_dialog', state: 'configuration' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'p@ss!word-123\n')
  assert.deepEqual(clicks, [])
  assert.ok(events.some(([st, p]) => st === 'server_login_failed' && p?.reason === 'password_file_invalid'), JSON.stringify(events))
})

test('classifyLoginText: Turkish commands ending in a non-ASCII letter (/giriş, /kayıt) are recognised (Gorev 20 W11 ek)', () => {
  assert.equal(classifyLoginText('Sunucuya girmek için /giriş <şifre>'), 'login')
  assert.equal(classifyLoginText('Hesap aç: /kayıt <şifre> <şifre>'), 'register')
  // The command must still end at a word boundary: /girişler is not the login command.
  assert.equal(classifyLoginText('Bilgi: /girişler listesi'), null)
  assert.equal(classifyLoginText('/loginx yaz'), null)
  // Old behaviour (ASCII \b only) stays available.
  process.env.MCAI_LOGIN_ASCII_BOUNDARY = '1'
  try {
    assert.equal(classifyLoginText('Sunucuya girmek için /giriş <şifre>'), null)
  } finally {
    delete process.env.MCAI_LOGIN_ASCII_BOUNDARY
  }
})
