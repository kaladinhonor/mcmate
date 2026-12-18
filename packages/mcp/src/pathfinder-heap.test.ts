// Gorev 16 (upstream mineflayer-pathfinder #369): A* open-set heap pop() must always return the smallest f.
// The vendored heap skipped the right child when it was the last element (smallerChild < size - 1).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const HEAP = require.resolve('mineflayer-pathfinder/lib/heap.js')

function loadHeap(legacy: boolean): new () => { push(v: { f: number }): void; pop(): { f: number }; update(v: { f: number }): void; isEmpty(): boolean } {
  delete require.cache[HEAP]
  const prev = process.env.MCAI_ASTAR_HEAP_LEGACY
  if (legacy) process.env.MCAI_ASTAR_HEAP_LEGACY = '1'
  else delete process.env.MCAI_ASTAR_HEAP_LEGACY
  try {
    return require(HEAP)
  } finally {
    if (prev === undefined) delete process.env.MCAI_ASTAR_HEAP_LEGACY
    else process.env.MCAI_ASTAR_HEAP_LEGACY = prev
    delete require.cache[HEAP]
  }
}

/** Seeded PRNG so a failure is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

/** Number of rounds (out of `rounds`) in which some pop() did not return the current minimum. */
function badRounds(Heap: ReturnType<typeof loadHeap>, rounds: number, seed = 2026): number {
  const r = rng(seed)
  let bad = 0
  for (let k = 0; k < rounds; k++) {
    const h = new Heap()
    const live: { f: number }[] = []
    let broken = false
    for (let i = 0; i < 40; i++) {
      const op = r()
      if (op < 0.55 || live.length === 0) {
        const v = { f: Math.floor(r() * 50) }
        h.push(v)
        live.push(v)
      } else if (op < 0.7) {
        const v = live[Math.floor(r() * live.length)]!
        v.f = Math.max(0, v.f - Math.floor(r() * 10))
        h.update(v)
      } else {
        const min = Math.min(...live.map((v) => v.f))
        const got = h.pop()
        live.splice(live.indexOf(got), 1)
        if (got.f !== min) broken = true
      }
    }
    if (broken) bad++
  }
  return bad
}

test('pathfinder heap: pop() returns the smallest f when the right child is the last element (#369)', () => {
  const Heap = loadHeap(false)
  const h = new Heap()
  for (const f of [1, 5, 3, 4]) h.push({ f })
  assert.equal(h.pop().f, 1)
  assert.equal(h.pop().f, 3, 'right child (last element) must be compared')
  assert.equal(h.pop().f, 4)
  assert.equal(h.pop().f, 5)
  assert.ok(h.isEmpty())
})

test('pathfinder heap: 2000 random push/update/pop rounds never pop a non-minimum; MCAI_ASTAR_HEAP_LEGACY=1 brings the bug back', () => {
  assert.equal(badRounds(loadHeap(false), 2000), 0)
  assert.ok(badRounds(loadHeap(true), 2000) > 0, 'legacy flag must reproduce the upstream bug (sensitivity)')
})
