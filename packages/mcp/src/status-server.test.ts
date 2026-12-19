// Gorev 5 P1: status endpoint hardening (A06-2), model-free cancel route (A02-9), job-first activity (A02-4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { startStatusServer, statusActivity, type StatusBody } from './status-server.js'

const body = (): StatusBody => ({
  connected: true, username: 'Bot', health: 20, food: 18, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', activity: 'idle',
  inventorySummary: [], nearbyPlayers: [], time: { epochMs: 1, timeOfDay: 1000, dayPhase: 'day' }
})

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as any).port; s.close(() => resolve(port)) }) })
}

function req(port: number, options: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
    })
    r.on('error', reject)
    if (options.body) r.write(options.body)
    r.end()
  })
}

test('status endpoint: foreign Host and any Origin are refused; local fetch still works', async () => {
  const port = await freePort()
  const server = startStatusServer(port, body)!
  await new Promise((resolve) => server.once('listening', resolve))
  assert.equal((await req(port, { path: '/status', headers: { host: 'evil.example' } })).status, 403)
  assert.equal((await req(port, { path: '/status', headers: { host: `127.0.0.1:${port + 1}` } })).status, 403)
  assert.equal((await req(port, { path: '/status', headers: { origin: 'http://evil.example' } })).status, 403)
  assert.equal((await req(port, { path: '/status', headers: { host: `localhost:${port}` } })).status, 200)
  const fetched = await fetch(`http://127.0.0.1:${port}/status`)
  assert.equal(fetched.status, 200)
  assert.equal(((await fetched.json()) as any).connected, true)
  assert.equal((await req(port, { method: 'POST', path: '/cancel', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404, 'no cancel handler -> no write route')
  server.close()
})

test('status endpoint: POST /cancel needs JSON, the key and a local Host; calls the handler once', async () => {
  const port = await freePort()
  let cancels = 0
  const server = startStatusServer(port, body, () => undefined, { cancel: () => { cancels++; return { cancelled: true } }, cancelKey: 'k123' })!
  await new Promise((resolve) => server.once('listening', resolve))
  const J = { 'content-type': 'application/json' }
  assert.equal((await req(port, { method: 'POST', path: '/cancel', headers: { 'content-type': 'text/plain', 'x-mcmate-cancel-key': 'k123' }, body: '{}' })).status, 415)
  assert.equal((await req(port, { method: 'POST', path: '/cancel', headers: { ...J, 'x-mcmate-cancel-key': 'wrong' }, body: '{}' })).status, 403)
  assert.equal((await req(port, { method: 'POST', path: '/cancel', headers: { ...J, 'x-mcmate-cancel-key': 'k123', origin: 'http://evil.example' }, body: '{}' })).status, 403)
  assert.equal(cancels, 0)
  const ok = await fetch(`http://127.0.0.1:${port}/cancel`, { method: 'POST', headers: { ...J, 'x-mcmate-cancel-key': 'k123' }, body: '{}' })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, result: { cancelled: true } })
  assert.equal(cancels, 1)
  assert.equal((await req(port, { method: 'POST', path: '/status', headers: J, body: '{}' })).status, 404)
  server.close()
})

test('statusActivity: a running background job wins over its current skill id', () => {
  assert.equal(statusActivity({ jobRunning: true, jobSkillId: 'resource.branch_mine', activeSkillId: 'navigation.travel', reflex: false, loginQuiet: false }), 'job:resource.branch_mine')
  assert.equal(statusActivity({ jobRunning: false, activeSkillId: 'navigation.travel', reflex: true, loginQuiet: false }), 'navigation.travel')
  assert.equal(statusActivity({ jobRunning: false, reflex: true, loginQuiet: true }), 'reflex')
  assert.equal(statusActivity({ jobRunning: false, reflex: false, loginQuiet: true }), 'login_quiet')
  assert.equal(statusActivity({ jobRunning: false, reflex: false, loginQuiet: false }), 'idle')
})

test('A46(3): an oversized /safe-quit body is answered with 413 at once, without reading the rest', async () => {
  const port = await freePort()
  let called = 0
  const server = startStatusServer(port, body, () => undefined, { cancelKey: 'k'.repeat(32), safeQuit: async () => { called++; return { ok: true, bekledMs: 0, neden: 'x' } } })!
  await new Promise((resolve) => server.once('listening', resolve))
  try {
    const status = await new Promise<number>((resolve) => {
      const r = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/safe-quit', headers: { 'content-type': 'application/json', 'x-mcmate-cancel-key': 'k'.repeat(32), 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      r.on('error', () => resolve(-1))
      // 8 KiB now, never finished: the old code waited for the end of the body.
      r.write('x'.repeat(8192))
      setTimeout(() => { resolve(0); r.destroy() }, 1500).unref()
    })
    assert.equal(status, 413)
    assert.equal(called, 0)
  } finally { server.close() }
})
