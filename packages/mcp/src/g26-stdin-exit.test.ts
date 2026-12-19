// Gorev 26, wave 3 (K7, class 8a): the MCP server ends on its own when its stdio client goes away.
// The SDK's stdio transport does not report the end of stdin, so a server that was in the game kept running after
// its harness (or `mcmate mcp`) closed the pipe, until something killed it: no safe quit, no session summary.
// These tests run the REAL compiled server (dist/mcp-server.js next to this file) against a loopback listener that
// stands in for a Minecraft server (it accepts the connection and never answers). No game, no outside network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { stdinExitEnabled, stdinIsChannel, watchStdinEnd } from './mcp-server.js'

const SERVER = fileURLToPath(new URL('./mcp-server.js', import.meta.url))
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (fn: () => boolean, ms: number): Promise<boolean> => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50) }
  return fn()
}
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'g26-stdin', version: '0' } } }) + '\n'

/** Loopback listener that accepts connections and never answers (a server the bot is "joining"). */
async function fakeGame (): Promise<{ port: number; sockets: Set<net.Socket>; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((s) => { sockets.add(s); s.resume(); s.on('error', () => undefined); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as net.AddressInfo).port, sockets, close: async () => { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)) } }
}

/** Environment of the child: only what a process needs to start, plus the server settings of this test. */
function childEnv (dir: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'LANG']) if (process.env[k]) env[k] = process.env[k]
  return {
    ...env,
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'StdinProbe', MINECRAFT_VERSION: '1.21.4', SERVER_PROFILE: 'local',
    AGENT_DB: path.join(dir, 'agent.sqlite'), MCMATE_STATE_FILE: path.join(dir, 'state.json'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    ...extra
  }
}

interface Running { child: ChildProcess; out: () => string; err: () => string; code: () => number | string | null }
async function start (t: { after: (fn: () => unknown) => void }, extra: Record<string, string>, stdin: 'pipe' | 'ignore' = 'pipe'): Promise<Running> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-mcp-stdin-'))
  const child = spawn(process.execPath, [SERVER, '--fast'], { cwd: path.dirname(path.dirname(SERVER)), env: childEnv(dir, extra), stdio: [stdin, 'pipe', 'pipe'], windowsHide: true })
  let out = ''; let err = ''; let code: number | string | null = null
  child.stdout!.on('data', (d) => { out += d }); child.stderr!.on('data', (d) => { err += d })
  child.on('exit', (c, s) => { code = c ?? `signal:${s}` })
  child.stdin?.on('error', () => undefined)
  t.after(async () => {
    if (code === null) { child.kill(); await waitFor(() => code !== null, 5_000) }
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* the database file may still be held for a moment */ }
  })
  const r: Running = { child, out: () => out, err: () => err, code: () => code }
  assert.ok(await waitFor(() => /MCP server connected/.test(err) || code !== null, 40_000), `server did not start: ${err.slice(-400)}`)
  assert.equal(code, null, `server exited while starting: ${err.slice(-400)}`)
  return r
}

test('8a: the real server, in the game (live socket), exits 0 by itself when its stdin closes', async (t) => {
  const game = await fakeGame()
  t.after(() => game.close())
  const s = await start(t, { MINECRAFT_PORT: String(game.port) })
  s.child.stdin!.write(INIT)
  assert.ok(await waitFor(() => s.out().includes('"id":1'), 10_000), 'initialize answered')
  assert.ok(await waitFor(() => game.sockets.size > 0, 15_000), 'the bot holds a live connection (this is what kept the old server alive)')
  const t0 = Date.now()
  s.child.stdin!.end()
  assert.ok(await waitFor(() => s.code() !== null, 20_000), `server still running ${Date.now() - t0} ms after stdin closed (before the fix: until killed)`)
  assert.equal(s.code(), 0, 'a clean exit of its own, not a kill')
  assert.match(s.err(), /stdin closed \(the client is gone\): shutting down/)
  assert.ok(await waitFor(() => game.sockets.size === 0, 5_000), 'the game connection was closed by the shutdown')
})

test('8a rollback: MCMATE_MCP_STDIN_EXIT=0 restores the old behaviour (the server outlives its stdin)', async (t) => {
  const game = await fakeGame()
  t.after(() => game.close())
  const s = await start(t, { MINECRAFT_PORT: String(game.port), MCMATE_MCP_STDIN_EXIT: '0' })
  s.child.stdin!.write(INIT)
  assert.ok(await waitFor(() => s.out().includes('"id":1'), 10_000))
  assert.ok(await waitFor(() => game.sockets.size > 0, 15_000))
  s.child.stdin!.end()
  await sleep(4_000)
  assert.equal(s.code(), null, 'still running: this is the behaviour the default now closes')
  assert.doesNotMatch(s.err(), /stdin closed/)
})

// The live game socket is what keeps the process running in these cases too: without any handle a Node process
// ends by itself at the end of stdin, which would hide what is being checked.
test('8a: a stdin that was never open (stdio "ignore") does not stop the server', async (t) => {
  const game = await fakeGame()
  t.after(() => game.close())
  const s = await start(t, { MINECRAFT_PORT: String(game.port) }, 'ignore')
  assert.ok(await waitFor(() => game.sockets.size > 0, 15_000))
  await sleep(4_000)
  assert.doesNotMatch(s.err(), /stdin closed/, 'the immediate end of the null device is not "the client is gone"')
  assert.equal(s.code(), null, 'still in the game')
})

test('8a: a pipe that closes before any request (the client died while starting) also ends the server', async (t) => {
  const game = await fakeGame()
  t.after(() => game.close())
  const s = await start(t, { MINECRAFT_PORT: String(game.port) })
  assert.ok(await waitFor(() => game.sockets.size > 0, 15_000))
  s.child.stdin!.end()
  assert.ok(await waitFor(() => s.code() !== null, 20_000), 'server exits without having received a byte')
  assert.equal(s.code(), 0)
  assert.match(s.err(), /stdin closed \(the client is gone\): shutting down/, 'ended by the stdin rule (a pipe is a real channel), not by chance')
})

test('8a unit: watchStdinEnd fires once, only for a real channel or after data, never for a terminal', () => {
  const run = (opts: { channel: boolean; tty?: boolean; data?: boolean; events?: string[] }): number => {
    const stdin = Object.assign(new PassThrough(), opts.tty ? { isTTY: true } : {})
    let fired = 0
    const stop = watchStdinEnd(stdin, () => { fired++ }, { channel: opts.channel })
    if (opts.data) stdin.emit('data', Buffer.from('x'))
    for (const e of opts.events ?? ['end', 'close']) stdin.emit(e)
    stop()
    return fired
  }
  assert.equal(run({ channel: true }), 1, 'pipe: end without data counts; end + close fire once')
  assert.equal(run({ channel: true, events: ['close'] }), 1, 'close alone is enough')
  assert.equal(run({ channel: false }), 0, 'not a channel and no data (null device): ignored')
  assert.equal(run({ channel: false, data: true }), 1, 'a file with requests: data, then end')
  assert.equal(run({ channel: true, tty: true, data: true }), 0, 'a terminal never stops the server')
  assert.equal(run({ channel: true, events: [] }), 0, 'nothing happens while stdin stays open')
  // the stop function removes the listeners
  const stdin = new PassThrough()
  let fired = 0
  watchStdinEnd(stdin, () => { fired++ }, { channel: true })()
  stdin.emit('end')
  assert.equal(fired, 0)
  assert.equal(stdin.listenerCount('data') + stdin.listenerCount('close'), 0)
})

test('8a unit: the switch and the channel detection', () => {
  assert.equal(stdinExitEnabled({}), true)
  assert.equal(stdinExitEnabled({ MCMATE_MCP_STDIN_EXIT: '1' }), true)
  assert.equal(stdinExitEnabled({ MCMATE_MCP_STDIN_EXIT: ' 0 ' }), false)
  const pipe = new net.Socket()
  assert.equal(stdinIsChannel(pipe), true, 'pipe or socket: a net.Socket')
  assert.equal(stdinIsChannel(Object.assign(new net.Socket(), { isTTY: true })), false, 'a terminal is a Socket subclass, but not a channel')
  assert.equal(stdinIsChannel(new PassThrough()), false, 'a file or the null device (an fs.ReadStream) is not')
  // watchStdinEnd without an explicit answer asks about the stream it was given
  let fired = 0
  watchStdinEnd(pipe, () => { fired++ })
  pipe.emit('end')
  assert.equal(fired, 1)
  pipe.destroy()
})
