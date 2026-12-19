// Görev 35 E10 (Codex 5): a provider request is never followed to another address. A 307 from the first server
// used to carry the session header and the key to the second one (fetch follows redirects by default).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { ChatClient, COMMANDCODE_SESSION_HEADER } from '../provider/openai-compatible/http.js'
import { ProviderError } from '../provider/types.js'

type Seen = { url: string; headers: http.IncomingHttpHeaders }

async function server(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = []
  const s = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers })
    req.resume()
    req.on('end', () => handler(req, res))
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  const { port } = s.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((r) => s.close(() => r())) }
}

const KEY_ENV = 'G35_SYNTHETIC_KEY'
const KEY = 'synthetic-value-g35-e10'

for (const status of [307, 308, 302, 301]) {
  test(`E10: a ${status} redirect is an error; the key and the session header never reach the second address`, async () => {
    const target = await server((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"message":{"content":"x"}}]}') })
    const first = await server((_req, res) => { res.writeHead(status, { location: `${target.url}/v1/chat/completions` }); res.end() })
    try {
      const c = new ChatClient({ baseUrl: `${first.url}/v1`, apiKeyEnv: KEY_ENV, env: { [KEY_ENV]: KEY }, retry: { max: 2, baseDelayMs: 1, maxDelayMs: 1 } })
      await assert.rejects(
        c.post({ model: 'm', messages: [] }, new AbortController().signal, undefined, { [COMMANDCODE_SESSION_HEADER]: 'sess-1' }),
        (e: unknown) => e instanceof ProviderError && /redirect/i.test(e.message) && !e.message.includes(KEY),
      )
      assert.equal(first.seen.length, 1, 'no retry after a redirect')
      assert.equal(first.seen[0]?.headers[COMMANDCODE_SESSION_HEADER.toLowerCase()], 'sess-1')
      assert.equal(target.seen.length, 0, 'the second address got nothing')
    } finally {
      await first.close()
      await target.close()
    }
  })
}

test('E10: getJson does not follow a redirect either', async () => {
  const target = await server((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}') })
  const first = await server((_req, res) => { res.writeHead(307, { location: `${target.url}/v1/models` }); res.end() })
  try {
    const c = new ChatClient({ baseUrl: `${first.url}/v1`, apiKeyEnv: KEY_ENV, env: { [KEY_ENV]: KEY } })
    await assert.rejects(c.getJson('/models'), (e: unknown) => e instanceof ProviderError && /redirect/i.test(e.message))
    assert.equal(target.seen.length, 0)
  } finally {
    await first.close()
    await target.close()
  }
})
