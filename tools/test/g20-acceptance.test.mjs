// Görev 20 W12: offline acceptance test (Codex review: "Sürümden önce çevrimdışı kabul testleri").
// A temporary install root: `mcmate setup --answers` -> `mcmate doctor` -> `mcmate start --dry-run` -> a real `mcmate start`
// whose supervisor child is a small script built from the REAL compiled supervisor pieces (event API, event queue,
// identity resolver; supervisor/dist) -> the first chat event reaches the queue with the right identity -> `mcmate stop`
// shuts it down with the event key. No Minecraft server, no model, no MCP, no network: globalThis.fetch only reaches 127.0.0.1.
// Skipped (with the reason) when the supervisor is not built; MCMATE_TEST_REQUIRE_BUILD=1 turns that into an error.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { main } from '../cli.mjs'
import { SUP_DIST, supBuilt, importVoice } from './layout.mjs'

const { chatEventBody } = await importVoice('event.js')

const require = createRequire(import.meta.url)
const sendEvent = require('../send-event.cjs')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-accept-'))

// ---- network guard: only loopback addresses; every other attempt is counted and fails.
const realFetch = globalThis.fetch
const blocked = []
globalThis.fetch = (url, opts) => {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(String(url))) { blocked.push(String(url)); throw new Error(`network is not allowed in tests: ${url}`) }
  return realFetch(url, { ...opts, headers: { ...(opts?.headers ?? {}), connection: 'close' } })
}

async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const p = s.address().port
  await new Promise((r) => s.close(r))
  return p
}

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null,
    portCheck: async () => true, now: () => new Date('2026-12-17T10:00:00.000Z'),
    ...io,
    env: { ...process.env, MCMATE_LANG: 'en', ...(io.env ?? {}) },
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

/** Supervisor stand-in: real http-api / event-queue / config modules from supervisor/dist, nothing else. */
const supervisorScript = (dist) => `'use strict'
const fs = require('fs')
const { pathToFileURL } = require('url')
const imp = (f) => import(pathToFileURL(${JSON.stringify(dist)} + '/' + f).href)
;(async () => {
  const [api, eq, cfgMod] = await Promise.all([imp('http-api.js'), imp('event-queue.js'), imp('config.js')])
  const cfg = JSON.parse(fs.readFileSync(process.env.MCMATE_CONFIG, 'utf8'))
  const key = api.olayAnahtariHazirla(cfgMod.kokBul(process.env), process.env)
  const queue = new eq.EventQueue()
  const seen = []
  const server = await api.startEventApi('127.0.0.1', cfg.eventApi.port, {
    onEvent: (e0) => {
      const e = e0.source === 'chat' ? eq.resolveChatIdentity(e0, cfg.people) : e0
      const r = queue.push(e)
      seen.push({ source: e.source, channel: e.channel, user: e.user, dogrulandi: e.dogrulandi, text: e.text, replyTo: e.replyTo, accepted: r.accepted })
      return { accepted: r.accepted }
    },
    health: () => ({ ok: true, state: 'idle', model: 'fake-model', pid: process.pid, queued: queue.size, seen }),
    shutdown: () => { try { fs.rmSync(key.dosya, { force: true }) } catch {} ; server.close(); process.exit(0) },
  }, { anahtar: key.anahtar })
})().catch((e) => { console.error(e); process.exit(1) })
`

const ANSWERS = {
  language: 'en',
  providers: [{ preset: 'ollama' }],
  roles: { player: { provider: 'ollama', model: 'qwen3:8b' } },
  server: { host: '127.0.0.1', port: 25565, auth: 'offline', username: 'MateBot' },
  botName: 'Mate',
  owner: { minecraftName: 'OwnerMc' },
}

async function waitFor(fn, ms = 15000, step = 100) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, step))
  }
}

const health = async (port) => { try { const r = await fetch(`http://127.0.0.1:${port}/health`); return await r.json() } catch { return null } }

test('acceptance: setup -> doctor -> start --dry-run -> start -> first chat event reaches the queue -> stop (offline)', async (t) => {
  if (!supBuilt('http-api.js') || !supBuilt('event-queue.js') || !supBuilt('config.js')) return t.skip(`supervisor not built (${SUP_DIST}); run the supervisor build to enable this test`)
  const root = tmp()
  const port = await freePort()
  const children = []
  t.after(() => { for (const c of children) { try { c.kill() } catch {} } })

  // The fake install: only the entry file the CLI launches.
  const sup = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.mkdirSync(path.dirname(sup), { recursive: true })
  fs.writeFileSync(sup, supervisorScript(SUP_DIST.replace(/\\/g, '/')))
  fs.writeFileSync(path.join(root, 'answers.json'), JSON.stringify(ANSWERS))

  // 1. setup --answers
  const setup = await run(['--root', root, 'setup', '--answers', path.join(root, 'answers.json')])
  assert.equal(setup.code, 0, setup.err)
  const configFile = path.join(root, 'config.json')
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  assert.equal(cfg.server.host, '127.0.0.1')
  // Test-only edits: a free event port, and a chat identity for the owner.
  cfg.eventApi = { ...(cfg.eventApi ?? {}), port }
  cfg.people = cfg.people.map((p) => (p.role === 'owner' ? { ...p, identities: { telegram: '555' } } : p))
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2))

  // 2. doctor
  const doc = await run(['--root', root, 'doctor', '--quick', '--json'])
  const report = JSON.parse(doc.out)
  assert.equal(doc.code, 0, doc.out + doc.err)
  assert.ok(report.ok !== false)
  assert.ok(report.checks.every((c) => c.level !== 'error'), JSON.stringify(report.checks.filter((c) => c.level === 'error')))

  // 3. start --dry-run: prints the command, starts nothing.
  const dry = await run(['--root', root, 'start', '--dry-run'], { spawn: () => { throw new Error('dry run must not spawn') } })
  assert.equal(dry.code, 0, dry.err)
  assert.match(dry.out, /index\.js/)
  assert.equal(await health(port), null, 'nothing is listening after the dry run')

  // 4. start (foreground, real child process). Output of the child is discarded.
  const realSpawn = (file, args, opts) => { const c = spawn(file, args, { ...opts, stdio: 'ignore', windowsHide: true }); children.push(c); return c }
  const started = run(['--root', root, 'start', '--force'], { spawn: realSpawn })
  const h = await waitFor(() => health(port))
  assert.equal(h.ok, true)
  assert.equal(h.state, 'idle')
  assert.equal(h.queued, 0)

  // 5. the first events: keyed, from the bridge's event builder, through send-event.cjs.
  const keyFile = path.join(root, '.runtime', 'olay-anahtari')
  assert.ok(fs.existsSync(keyFile), 'the supervisor wrote the event key')
  const key = sendEvent.anahtarBul({ env: {}, kok: root })
  assert.ok(key)
  const url = `http://127.0.0.1:${port}/event`
  const noKey = await sendEvent.olayGonder({ source: 'system', text: 'x' }, { url, anahtar: null, fetchFn: fetch })
  assert.equal(noKey.status, 401, 'an event without the key is refused')
  const owner = await sendEvent.olayGonder(chatEventBody({ channel: 'telegram', userRef: 'telegram:555', text: 'bot, where are you', replyTo: 'telegram:555' }), { url, anahtar: key, fetchFn: fetch })
  assert.equal(owner.status, 202, JSON.stringify(owner))
  const stranger = await sendEvent.olayGonder(chatEventBody({ channel: 'telegram', userRef: 'telegram:999', text: 'hello', replyTo: 'telegram:999', displayName: 'Stranger' }), { url, anahtar: key, fetchFn: fetch })
  assert.equal(stranger.status, 202, JSON.stringify(stranger))
  const h2 = await health(port)
  assert.equal(h2.queued, 2)
  assert.deepEqual(h2.seen.map((e) => [e.source, e.channel, e.user ?? null, e.dogrulandi, e.replyTo]), [
    ['chat', 'telegram', 'OwnerMc', true, 'telegram:555'],
    ['chat', 'telegram', null, false, 'telegram:999'],
  ])

  // 6. stop: the CLI finds the process, sends /shutdown with the key, the foreground start returns.
  const stop = await run(['--root', root, 'stop'])
  assert.equal(stop.code, 0, stop.err + stop.out)
  const result = await Promise.race([started, new Promise((_, rej) => setTimeout(() => rej(new Error('start did not return after stop')), 15000))])
  assert.equal(result.code, 0, result.err)
  assert.equal(await health(port), null, 'the supervisor is gone')
  assert.equal(fs.existsSync(keyFile), false, 'the event key file is removed on a clean shutdown')
  assert.deepEqual(blocked, [], 'no request left 127.0.0.1')
})

test('acceptance: the network guard blocks everything but loopback', async () => {
  assert.throws(() => globalThis.fetch('https://example.com/'), /network is not allowed/)
  assert.throws(() => globalThis.fetch('http://localhost:1/'), /network is not allowed/)
  blocked.length = 0
})
