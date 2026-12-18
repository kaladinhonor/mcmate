// Görev 27 (B3): SIGHUP (closed terminal, ended notebook process group) starts the same safe exit as SIGINT/SIGTERM.
// Pure checks with a fake process object everywhere; one real child process on POSIX (Windows cannot deliver SIGHUP
// with process.kill). Nothing in the supervisor itself is started.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASE_SHUTDOWN_SIGNALS, bindShutdownSignals, shutdownSignals } from '../shutdown-signals.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

test('SIGHUP is a shutdown signal by default; MCMATE_SIGHUP_SHUTDOWN=0 leaves it out', () => {
  assert.deepEqual(shutdownSignals({}), [...BASE_SHUTDOWN_SIGNALS, 'SIGHUP'])
  assert.deepEqual(shutdownSignals({ MCMATE_SIGHUP_SHUTDOWN: '1' }), [...BASE_SHUTDOWN_SIGNALS, 'SIGHUP'])
  assert.deepEqual(shutdownSignals({ MCMATE_SIGHUP_SHUTDOWN: '0' }), [...BASE_SHUTDOWN_SIGNALS])
  for (const s of ['SIGINT', 'SIGTERM', 'SIGBREAK']) assert.ok(shutdownSignals({ MCMATE_SIGHUP_SHUTDOWN: '0' }).includes(s as NodeJS.Signals))
})

test('every bound signal calls the same shutdown with its own name', () => {
  const proc = new EventEmitter()
  const calls: string[] = []
  const bound = bindShutdownSignals(proc, (sig) => void calls.push(sig), {})
  assert.deepEqual(bound, ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'])
  for (const s of bound) proc.emit(s)
  assert.deepEqual(calls, ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'])

  const old = new EventEmitter()
  const oldCalls: string[] = []
  bindShutdownSignals(old, (sig) => void oldCalls.push(sig), { MCMATE_SIGHUP_SHUTDOWN: '0' })
  assert.equal(old.listenerCount('SIGHUP'), 0, 'rollback: no SIGHUP listener')
  old.emit('SIGTERM')
  assert.deepEqual(oldCalls, ['SIGTERM'])
})

test('index.ts binds the shutdown through bindShutdownSignals (no separate per-signal handlers)', () => {
  const src = fs.readFileSync(path.resolve(HERE, '../../src/index.ts'), 'utf8')
  assert.match(src, /bindShutdownSignals\(process, \(sig\) => void shutdown\(sig\)\)/)
  assert.doesNotMatch(src, /process\.on\('SIG(INT|TERM|BREAK|HUP)'/, 'all signals go through the shared list')
})

test('binding SIGHUP on this platform is accepted (Windows included) and the listener can be removed', () => {
  const calls: string[] = []
  const before = process.listenerCount('SIGHUP')
  const handlers: Array<[NodeJS.Signals, () => void]> = []
  const recording = { on: (sig: NodeJS.Signals, fn: () => void) => { handlers.push([sig, fn]); return process.on(sig, fn) } }
  try {
    bindShutdownSignals(recording, (sig) => void calls.push(sig), {})
    assert.equal(process.listenerCount('SIGHUP'), before + 1)
  } finally {
    for (const [sig, fn] of handlers) process.removeListener(sig, fn)
  }
  assert.equal(process.listenerCount('SIGHUP'), before)
  assert.deepEqual(calls, [])
})

test('a real process receiving SIGHUP runs the shutdown and exits 0', { skip: process.platform === 'win32' ? 'Windows cannot deliver SIGHUP with process.kill' : false }, async () => {
  const mod = pathToFileURL(path.resolve(HERE, '../shutdown-signals.js')).href
  const code = `import { bindShutdownSignals } from ${JSON.stringify(mod)}
bindShutdownSignals(process, (sig) => { process.stdout.write('shutdown:' + sig + '\\n'); process.exit(0) })
process.stdout.write('ready\\n')
setInterval(() => {}, 1000)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MCMATE_SIGHUP_SHUTDOWN: '' } })
  let out = ''
  const exited = new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)))
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not start')), 10_000)
    child.stdout.on('data', (d) => {
      out += String(d)
      if (out.includes('ready')) { clearTimeout(timer); resolve() }
    })
  })
  child.kill('SIGHUP')
  const c = await exited
  assert.equal(c, 0)
  assert.match(out, /shutdown:SIGHUP/)
})
