// MCP start without a Minecraft server (A05-1, A05-2, A06-8): the handshake
// and the status endpoint come up first, tools answer NOT_CONNECTED, the
// persisted stop/budget and the real-server lock are honoured. Only local
// TCP ports are used (a refused port and a counting listener); no game server.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'

const freePort = (): Promise<number> => new Promise((resolve) => {
  const server = createServer()
  server.listen(0, '127.0.0.1', () => { const port = (server.address() as any).port; server.close(() => resolve(port)) })
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function start(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'mcai-start-'))
  const base: Record<string, string> = {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'StartProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: join(dir, 'log'),
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCP_RECONNECT_BASE_MS: '600000'
  }
  for (const key of ['MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'MCMATE_CONNECTION_LOCK', 'MCAI_BAGLANTI_KILIDI', 'FORBIDDEN_ACCOUNTS']) delete process.env[key]
  Object.assign(process.env, base, env)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const started = Date.now()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true })
  const client = new Client({ name: 'startup-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const handshakeMs = Date.now() - started
  const call = async (name: string) => {
    const response: any = await client.callTool({ name, arguments: {} })
    return response.structuredContent ?? JSON.parse(response.content?.[0]?.text ?? '{}')
  }
  const stateFile = `${process.env.AGENT_DB}.baglanti.json`
  return {
    dir, handshakeMs, call, stateFile,
    raw: (name: string) => client.callTool({ name, arguments: {} }) as Promise<any>,
    state: () => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined,
    close: async () => { await client.close().catch(() => undefined); await running.shutdown() }
  }
}

function countingListener(): Promise<{ port: number; count: () => number; close: () => Promise<void> }> {
  let connections = 0
  const server: Server = createServer((socket) => { connections++; socket.destroy() })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: (server.address() as any).port,
    count: () => connections,
    close: () => new Promise<void>((done) => server.close(() => done()))
  })))
}

test('MCP handshake before the Minecraft login; tools say NOT_CONNECTED; login failure does not exit', async () => {
  const port = await freePort() // nothing listens: ECONNREFUSED
  const mcp = await start({ MINECRAFT_PORT: String(port) })
  try {
    assert.ok(mcp.handshakeMs < 10_000, `handshake took ${mcp.handshakeMs} ms`)
    const quick = await mcp.raw('quick_status')
    assert.equal(quick.isError, true)
    const payload = JSON.parse(quick.content[0].text)
    assert.equal(payload.code, 'NOT_CONNECTED')
    // The background login fails (refused) and is classified like a reconnect.
    for (let i = 0; i < 50 && (await mcp.call('connection_status')).state !== 'reconnecting'; i++) await sleep(100)
    const status = await mcp.call('connection_status')
    assert.equal(status.state, 'reconnecting')
    assert.equal(status.version, '26.3', 'knowledge starts with the configured version')
    const persisted = mcp.state()
    assert.equal(persisted.state, 'reconnecting')
    assert.equal(persisted.permanent, false)
    assert.equal(persisted.loginAttempts.length, 1)
    // Offline tools still work.
    assert.ok(Array.isArray((await mcp.call('list_permissions')).permissions))
  } finally {
    await mcp.close()
  }
})

test('persisted permanent stop: strict profile never logs in again after a restart', async () => {
  const listener = await countingListener()
  const dir = mkdtempSync(join(tmpdir(), 'mcai-stop-'))
  const stateFile = join(dir, 'baglanti.json')
  writeFileSync(stateFile, JSON.stringify({ state: 'stopped_duplicate_login', reason: 'duplicate_login: logged in from another location', at: new Date().toISOString(), permanent: true, loginAttempts: [] }))
  const mcp = await start({ MINECRAFT_PORT: String(listener.port), SERVER_PROFILE: 'public_strict', MCMATE_CONNECTION_LOCK: '1', MCMATE_STATE_FILE: stateFile })
  try {
    await sleep(500)
    const status = await mcp.call('connection_status')
    assert.equal(status.state, 'stopped_duplicate_login')
    assert.equal(status.persisted.enforced, true)
    const quick = JSON.parse((await mcp.raw('quick_status')).content[0].text)
    assert.equal(quick.code, 'NOT_CONNECTED')
    assert.match(quick.message, /will not log in by itself/)
    assert.equal(listener.count(), 0, 'no TCP connection to the server')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).state, 'stopped_duplicate_login', 'file untouched')
  } finally {
    await mcp.close()
    await listener.close()
  }
})

test('persisted login budget: 4 logins in the last hour delay the first login (strict, enforced)', async () => {
  const listener = await countingListener()
  const dir = mkdtempSync(join(tmpdir(), 'mcai-budget-'))
  const stateFile = join(dir, 'baglanti.json')
  const now = Date.now()
  const attempts = [50, 40, 30, 20].map((min) => new Date(now - min * 60_000).toISOString())
  writeFileSync(stateFile, JSON.stringify({ state: 'reconnecting', reason: 'x', at: new Date(now - 60_000).toISOString(), permanent: false, loginAttempts: attempts }))
  const mcp = await start({ MINECRAFT_PORT: String(listener.port), SERVER_PROFILE: 'public_strict', MCMATE_CONNECTION_LOCK: '1', MCMATE_STATE_FILE: stateFile })
  try {
    await sleep(500)
    const status = await mcp.call('connection_status')
    assert.equal(status.state, 'reconnecting')
    assert.ok(status.nextReconnectAt - Date.now() > 9 * 60_000, 'waits until the oldest attempt leaves the hour (~10 min)')
    assert.equal(listener.count(), 0)
  } finally {
    await mcp.close()
    await listener.close()
  }
})

test('real-server lock and the owner account: no connection without MCMATE_REAL_SERVER_PERMIT, a FORBIDDEN_ACCOUNTS name refused offline', async () => {
  const locked = await start({ MINECRAFT_HOST: 'mc.example.invalid', MINECRAFT_PORT: '25565' })
  try {
    await sleep(300)
    const status = await locked.call('connection_status')
    assert.equal(status.state, 'stopped_real_server_locked')
    assert.match(status.lastIssue.text, /REAL_SERVER_LOCKED/)
  } finally {
    await locked.close()
  }
  const listener = await countingListener()
  const owner = await start({ MINECRAFT_PORT: String(listener.port), MINECRAFT_USERNAME: 'OwnerMc', FORBIDDEN_ACCOUNTS: 'ownermc' })
  try {
    await sleep(300)
    assert.equal((await owner.call('connection_status')).state, 'stopped_forbidden_account')
    assert.equal(listener.count(), 0)
  } finally {
    await owner.close()
    await listener.close()
  }
})
