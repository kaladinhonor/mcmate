import test from 'node:test'
import assert from 'node:assert/strict'
import { MineflayerBody } from './mineflayer-body.js'

test('pathfinder wrapper stops a hung path and rejects at its deadline', async () => {
  const body = new MineflayerBody({ host: '127.0.0.1', username: 'timeout-test', auth: 'offline' })
  let stopCalls = 0
  const fakeBot = {
    pathfinder: {
      goto: () => new Promise<void>(() => { /* deliberately never settles */ }),
      stop: () => { stopCalls++ }
    }
  }
  const startedAt = Date.now()
  await assert.rejects(
    () => (body as any).pathfinderGoto(fakeBot, {}, new AbortController().signal, 25, 'test_path'),
    (error: unknown) => error instanceof Error && error.name === 'PathfinderTimeoutError' && /25ms/.test(error.message)
  )
  assert.equal(stopCalls, 1)
  assert.ok(Date.now() - startedAt < 500, 'timeout wrapper should settle promptly')
})
