// mcmate login (tools/mcmate/login.mjs): opt-in gate, ChatGPT PKCE and GitHub Copilot device flow against local fake
// servers (127.0.0.1), Claude Code login presence. Uses the compiled supervisor (supervisor/dist); skipped when it is
// not built. No real network, no real tokens; printed output never contains secrets.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createI18n } from '../i18n.mjs'
import { loadSupervisor, loginKind, runLogin } from '../mcmate/login.mjs'
import { SUP_DIST, supBuilt } from './layout.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const LOCALES = path.join(ROOT, 'locales')
const OPT_IN = { acceptedRisk: true, acceptedAt: '2026-12-16T00:00:00Z' }
const built = supBuilt('provider/subscription-plugins.js')

function setup(providers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-login-'))
  const configFile = path.join(dir, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, providers }))
  const out = []
  const err = []
  const ctx = {
    t: createI18n('en', LOCALES),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    root: dir,
    configFile,
    env: {},
    supervisorDist: SUP_DIST,
    secretsFile: path.join(dir, 'secrets', 'subscriptions.json'),
    fetch: (...a) => globalThis.fetch(...a),
    sleep: async () => {},
    loginPort: 0,
    interactive: true,
    now: () => new Date('2026-12-16T10:00:00Z'),
  }
  return { dir, ctx, out, err, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

async function fakeServer(handler) {
  const reqs = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const ct = req.headers['content-type'] ?? ''
    const body = !raw ? {} : ct.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
    const r = { path: (req.url ?? '').split('?')[0], headers: req.headers, body }
    reqs.push(r)
    const o = handler(r)
    res.writeHead(o.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(o.json ?? {}))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}`
  return { url, reqs, stop: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) }
}

test('login: loginKind by adapter and by legacy preset hint', () => {
  assert.equal(loginKind({ adapter: 'chatgpt-login' }), 'chatgpt')
  assert.equal(loginKind({ adapter: 'copilot-login' }), 'copilot')
  assert.equal(loginKind({ adapter: 'claude-agent' }), 'claude')
  assert.equal(loginKind({ adapter: 'claude-agent', auth: 'api-key' }), null)
  assert.equal(loginKind({ adapter: 'openai-compatible', subscriptionLogin: OPT_IN }, { loginHint: 'copilot' }), 'copilot')
  assert.equal(loginKind({ adapter: 'openai-compatible', apiKeyEnv: 'X' }, { loginHint: 'chatgpt' }), null)
})

test('login: opt-in gate (refused / accepted), unknown provider, API-key provider, legacy adapter upgrade', { skip: !built }, async () => {
  const s = setup({
    cp: { kind: 'custom', adapter: 'copilot-login', loginUrls: { auth: 'http://127.0.0.1:9', exchange: 'http://127.0.0.1:9/x' } },
    oai: { kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'OPENAI_API_KEY' },
    'copilot-subscription': { kind: 'custom', adapter: 'openai-compatible', subscriptionLogin: OPT_IN },
  })
  try {
    s.ctx.fetch = () => assert.fail('no network before the opt-in')
    s.ctx.prompter = { ask: async () => 'sure', close() {} }
    assert.equal(await runLogin(s.ctx, { provider: 'cp' }), 2)
    assert.ok(s.out.some((l) => /may violate the provider's terms of service/.test(l)))
    assert.match(s.err.at(-1), /type "I understand" to accept the risk/)
    assert.equal(JSON.parse(fs.readFileSync(s.ctx.configFile, 'utf8')).providers.cp.subscriptionLogin, undefined)
    assert.equal(await runLogin(s.ctx, { provider: 'nope' }), 2)
    assert.match(s.err.at(-1), /not a configured provider/)
    assert.equal(await runLogin(s.ctx, { provider: 'oai' }), 0)
    assert.match(s.out.at(-1), /uses an API key/)
    // Accepted via flag, no terminal: consent saved, sign-in deferred, still no network.
    s.ctx.interactive = false
    assert.equal(await runLogin(s.ctx, { provider: 'cp', flags: { '--accept-risk': 'I understand' } }), 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(s.ctx.configFile, 'utf8')).providers.cp.subscriptionLogin, { acceptedRisk: true, acceptedAt: '2026-12-16T10:00:00.000Z' })
    assert.match(s.out.at(-1), /interactive terminal/)
    // Legacy preset entry (generic adapter) is switched to the login adapter.
    assert.equal(await runLogin(s.ctx, { provider: 'copilot-subscription' }), 0)
    assert.equal(JSON.parse(fs.readFileSync(s.ctx.configFile, 'utf8')).providers['copilot-subscription'].adapter, 'copilot-login')
    assert.ok(!fs.existsSync(s.ctx.secretsFile))
  } finally {
    s.cleanup()
  }
})

test('login: Copilot device flow prints only the address and user code; token stored; exchange verified', { skip: !built }, async () => {
  let polls = 0
  const srv = await fakeServer((r) => {
    if (r.path === '/login/device/code') return { json: { device_code: 'DEVICE-SECRET', user_code: 'WXYZ-9876', expires_in: 900, interval: 5 } }
    if (r.path === '/login/oauth/access_token') return { json: ++polls < 2 ? { error: 'authorization_pending' } : { access_token: 'gho_LOGIN_SECRET' } }
    if (r.path === '/copilot_internal/v2/token') return { json: { token: 'COPILOT-LOGIN-SECRET', expires_at: Math.floor(Date.now() / 1000) + 1500 } }
    return { status: 404 }
  })
  const s = setup({ cp: { kind: 'custom', adapter: 'copilot-login', loginUrls: { auth: srv.url, exchange: `${srv.url}/copilot_internal/v2/token` }, subscriptionLogin: OPT_IN } })
  try {
    assert.equal(await runLogin(s.ctx, { provider: 'cp' }), 0, s.err.join('\n'))
    assert.ok(s.out.some((l) => l.includes(`${srv.url}/login/device`) && l.includes('WXYZ-9876')))
    assert.match(s.out.at(-1), /Signed in for cp/)
    const printed = [...s.out, ...s.err].join('\n')
    assert.ok(!/SECRET/.test(printed), printed)
    assert.match(fs.readFileSync(s.ctx.secretsFile, 'utf8'), /gho_LOGIN_SECRET/)
    assert.ok(!fs.readFileSync(s.ctx.secretsFile, 'utf8').includes('COPILOT-LOGIN-SECRET'), 'short-lived Copilot token stays in memory')
  } finally {
    await srv.stop()
    s.cleanup()
  }
})

test('login: Copilot without Copilot access fails with status only', { skip: !built }, async () => {
  const srv = await fakeServer((r) => {
    if (r.path === '/login/device/code') return { json: { device_code: 'D', user_code: 'AAAA-1111', expires_in: 900, interval: 5 } }
    if (r.path === '/login/oauth/access_token') return { json: { access_token: 'gho_NOACCESS_SECRET' } }
    return { status: 403, json: { message: 'gho_NOACCESS_SECRET has no copilot' } }
  })
  const s = setup({ cp: { kind: 'custom', adapter: 'copilot-login', loginUrls: { auth: srv.url, exchange: `${srv.url}/copilot_internal/v2/token` }, subscriptionLogin: OPT_IN } })
  try {
    assert.equal(await runLogin(s.ctx, { provider: 'cp' }), 1)
    assert.match(s.err.at(-1), /Login for cp failed: .*HTTP 403/)
    assert.ok(!/SECRET/.test(s.err.join('\n')))
  } finally {
    await srv.stop()
    s.cleanup()
  }
})

test('login: Sign in with ChatGPT (PKCE) prints the address, stores tokens, prints no secret', { skip: !built }, async () => {
  const srv = await fakeServer((r) => {
    if (r.path === '/oauth/token' && r.body.grant_type === 'authorization_code' && r.body.code === 'CODE-1')
      return { json: { access_token: 'ACCESS-LOGIN-SECRET', refresh_token: 'REFRESH-LOGIN-SECRET', expires_in: 3600 } }
    return { status: 400, json: { error: 'invalid_grant' } }
  })
  const s = setup({ gpt: { kind: 'openai', adapter: 'chatgpt-login', loginUrls: { auth: srv.url }, subscriptionLogin: OPT_IN } })
  try {
    s.ctx.openUrl = async (url) => {
      const u = new URL(url)
      const cb = new URL(u.searchParams.get('redirect_uri').replace('localhost', '127.0.0.1'))
      cb.searchParams.set('code', 'CODE-1')
      cb.searchParams.set('state', u.searchParams.get('state'))
      assert.equal((await fetch(cb)).status, 200)
    }
    assert.equal(await runLogin(s.ctx, { provider: 'gpt' }), 0, s.err.join('\n'))
    assert.ok(s.out[0].startsWith('Open this address in your browser and sign in with ChatGPT: '))
    assert.ok(!/SECRET/.test([...s.out, ...s.err].join('\n')))
    const sup = await loadSupervisor(ROOT)
    const st = sup.status.subscriptionLoginStatus({ adapter: 'chatgpt-login', subscriptionLogin: OPT_IN }, s.ctx.secretsFile)
    assert.equal(st.loggedIn, true)
  } finally {
    await srv.stop()
    s.cleanup()
  }
})

test('login: Claude subscription reports found / not found without reading the token', { skip: !built }, async () => {
  const s = setup({})
  try {
    const profile = path.join(s.dir, 'profile')
    fs.writeFileSync(s.ctx.configFile, JSON.stringify({ version: 1, providers: { claude: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', claudeProfileDir: profile, subscriptionLogin: OPT_IN } } }))
    assert.equal(await runLogin(s.ctx, { provider: 'claude' }), 0)
    if (process.platform !== 'darwin') assert.match(s.out.at(-1), /No Claude Code login found for claude/)
    fs.mkdirSync(path.join(profile, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(profile, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"CLAUDE-SECRET"}}')
    assert.equal(await runLogin(s.ctx, { provider: 'claude' }), 0)
    assert.match(s.out.at(-1), /Claude Code login found for claude/)
    assert.ok(!/SECRET/.test(s.out.join('\n')))
  } finally {
    s.cleanup()
  }
})
