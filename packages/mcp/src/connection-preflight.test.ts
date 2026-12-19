// Gorev 20 A30+C19 (1)(2), A46(4): the Grim patch check fails closed on the strict profile, an error
// inside the "connected" handler does not leave an unhandled rejection, and the fix hint names the
// patch script of the layout in use (private or open source).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createConnection } from './mcp/connection.js'
import { patchFixCommand, type PatchStatus } from './patch-integrity.js'

const ENV_KEYS = ['MINECRAFT_HOST', 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MINECRAFT_USERNAME', 'FORBIDDEN_ACCOUNTS', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'MCMATE_CONNECTION_LOCK', 'MCAI_BAGLANTI_KILIDI']

function fakeCtx (strict: boolean, overrides: { registrySnapshot?: () => any } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-conn-'))
  for (const k of ENV_KEYS) delete process.env[k]
  process.env.MINECRAFT_HOST = '127.0.0.1'
  process.env.MINECRAFT_USERNAME = 'Probe'
  process.env.MCMATE_STATE_FILE = path.join(dir, 'state.json')
  const calls = { connect: 0, markConnected: 0, events: [] as string[] }
  const ctx: any = {
    serverProfile: { strict, name: strict ? 'public_strict' : 'local', limits: { reconnectScheduleMs: [10_000, 30_000], reconnectMaxConsecutive: 3 } },
    patchStatus: undefined,
    connectionState: 'idle',
    stopping: false,
    reconnecting: false,
    connectPromise: undefined,
    reconnectTimer: undefined,
    runtimeVersion: '26.3',
    notifier: { markConnected: () => { calls.markConnected++ } },
    body: { connect: async () => { calls.connect++ } },
    rawBody: {
      setConnectionState: () => undefined,
      emitSystemEvent: (type: string, subject: string) => { calls.events.push(`${type}:${subject}`) },
      registrySnapshot: overrides.registrySnapshot ?? (() => ({ version: '26.3' })),
      onLifecycle: () => undefined,
      lastDisconnectInfo: () => undefined,
      getConnectionState: () => 'connected'
    }
  }
  return { ctx, calls, cleanup: () => { if (ctx.reconnectTimer) clearTimeout(ctx.reconnectTimer); for (const k of ENV_KEYS) delete process.env[k] } }
}

test('C19(1): strict profile refuses to log in when the patch list cannot be read', async () => {
  const { ctx, calls, cleanup } = fakeCtx(true)
  try {
    const conn = createConnection(ctx, { checkPatches: () => { throw new Error('patch list empty') } })
    conn.startConnection()
    await ctx.connectPromise
    assert.equal(calls.connect, 0)
    assert.equal(ctx.connectionState, 'stopped_patches_missing')
    assert.equal((ctx.patchStatus as PatchStatus).ok, false)
    assert.equal((ctx.patchStatus as PatchStatus).problems[0]?.status, 'unreadable')
  } finally { cleanup() }
})

test('C19(1): local profile only warns on an unreadable patch list', async () => {
  const { ctx, calls, cleanup } = fakeCtx(false)
  try {
    const conn = createConnection(ctx, { checkPatches: () => { throw new Error('patch list empty') } })
    conn.startConnection()
    await ctx.connectPromise
    assert.equal(calls.connect, 1)
  } finally { cleanup() }
})

test('A30(2): an error inside the connected handler is caught (no unhandled rejection)', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const { ctx, calls, cleanup } = fakeCtx(false, { registrySnapshot: () => { throw new Error('registry not ready') } })
  try {
    const conn = createConnection(ctx, { checkPatches: () => ({ ok: true, checked: 1, problems: [] }) })
    conn.startConnection()
    await (ctx.connectPromise as Promise<unknown>).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [])
    assert.equal(ctx.connectionState, 'connected')
    assert.equal(calls.markConnected, 1)
  } finally { process.off('unhandledRejection', onUnhandled); cleanup() }
})

test('A46(4): the patch fix hint follows the layout (open source vs private)', () => {
  const oss = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-oss-'))
  fs.writeFileSync(path.join(oss, 'vendor-patches.json'), '{"yamalar":[]}')
  const priv = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-priv-'))
  assert.equal(patchFixCommand(oss), 'node scripts/apply-vendor-patches.cjs')
  assert.equal(patchFixCommand(priv), 'node scripts-mcai-yamalar.cjs')
})
