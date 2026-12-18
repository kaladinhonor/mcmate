// Gorev 7 M1 (E13): MCAI_LOOK_DEBUG yazicisi; tamponlu, boyut sinirli, halka kipi.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DebugTrace, debugTraceOptionsFromEnv } from './debug-trace.js'

const tmp = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-')), 'trace.txt')
const read = (f: string): string => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }

test('stream mode: nothing written synchronously per line; flush keeps order; close writes the rest', async () => {
  const file = tmp()
  const t = new DebugTrace({ file, flushMs: 0 })
  for (let i = 0; i < 100; i++) t.line(`${i} position`)
  assert.equal(read(file), '', 'no sync write per packet')
  const pending = t.flush()
  t.line('100 late')
  await pending
  await t.flush()
  t.line('101 at exit')
  t.close()
  const lines = read(file).trim().split('\n')
  assert.equal(lines.length, 102)
  assert.deepEqual(lines.map((l) => Number(l.split(' ')[0])), Array.from({ length: 102 }, (_, i) => i))
})

test('size cap: the file rotates to .1, disk use stays under 2x the cap', async () => {
  const file = tmp()
  const t = new DebugTrace({ file, flushMs: 0, maxBytes: 2048 })
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 20; i++) t.line(`${round}-${i} ${'x'.repeat(40)}`)
    await t.flush()
  }
  t.close()
  const size = fs.statSync(file).size
  const old = fs.statSync(`${file}.1`).size
  assert.ok(size <= 2048 && old <= 2048, `${size} / ${old}`)
  assert.ok(t.stats.rotations >= 3)
  assert.match(read(file), /9-19 x+/, 'newest lines kept')
})

test('ring mode: only the last N lines, written when triggered (setback/kick)', async () => {
  const file = tmp()
  const t = new DebugTrace({ file, ringLines: 5 })
  for (let i = 0; i < 50; i++) t.line(`${i} position`)
  assert.equal(read(file), '')
  t.trigger('setback')
  await t.flush()
  const lines = read(file).trim().split('\n')
  assert.equal(lines.length, 5)
  assert.equal(lines[0], '46 position')
  assert.match(lines[4]!, /RING_DUMP setback/)
  t.line('50 after')
  t.trigger('end')
  await t.flush()
  assert.equal(read(file).trim().split('\n').length, 7, 'dumped lines are not repeated')
  t.close()
})

test('old behaviour MCAI_LOOK_DEBUG_SENKRON=1: one sync append per line; env parsing', () => {
  const file = tmp()
  const opts = debugTraceOptionsFromEnv(file, { MCAI_LOOK_DEBUG_SENKRON: '1' })
  const t = new DebugTrace(opts)
  t.line('1 a'); t.line('2 b')
  assert.equal(read(file), '1 a\n2 b\n')
  t.close()
  assert.deepEqual(debugTraceOptionsFromEnv('f', { MCAI_LOOK_DEBUG_MAX_MB: '2', MCAI_LOOK_DEBUG_HALKA: '3000' }), { file: 'f', maxBytes: 2 * 1024 * 1024, ringLines: 3000, sync: false })
  assert.deepEqual(debugTraceOptionsFromEnv('f', { MCAI_LOOK_DEBUG_MAX_MB: 'x' }), { file: 'f', maxBytes: undefined, ringLines: 0, sync: false })
})
