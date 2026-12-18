// Release fix 26, provider side (classes 3 and 5, A40 remainder).
//  - A harness permission hook that throws DENIES the tool call (it decided nothing) and is logged.
//  - Operating system helpers started by the provider layer (taskkill, icacls) get the `helper` environment:
//    no model keys, no channel tokens.
//  - The login store and zip extraction survive a short Windows file lock on rename (EPERM / EBUSY / EACCES).
// No network, no real key: fake fetch, temporary folders under os.tmpdir(), fake secret names built at run time.
import './fixtures/settings-fixture.js'
import { test, mock, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { sdkToolGuard } from '../provider/harness/query-adapter.js'
import { taskkillSpec } from '../provider/cli-subprocess.js'
import { SecretsStore, restrictToOwner } from '../provider/auth/chatgpt.js'
import { atomicWriteFileSync, renameWithRetrySync } from '../atomic-write.js'
import { Indirici } from '../download.js'

/** A secret-shaped variable name and value assembled at run time (nothing key-like sits in the source). */
const FAKE_NAME = ['G26', 'FAKE', 'API', 'KEY'].join('_')
const FAKE_VALUE = ['fake', 'value', 'g26'].join('-')

function gecici(t: TestContext, ad: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `g26-${ad}-`))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
function ortamla<T>(vars: Record<string, string | undefined>, f: () => T): T {
  const eski: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    eski[k] = process.env[k]
    if (vars[k] === undefined) delete process.env[k]
    else process.env[k] = vars[k]
  }
  const geri = () => {
    for (const k of Object.keys(vars)) {
      if (eski[k] === undefined) delete process.env[k]
      else process.env[k] = eski[k]
    }
  }
  let r: T
  try {
    r = f()
  } catch (e) {
    geri()
    throw e
  }
  if (r && typeof (r as any).then === 'function') return (r as any).finally(geri) as T
  geri()
  return r
}
const kilit = (kod: string) => Object.assign(new Error(`${kod}: locked`), { code: kod })

// ---- class 5: harness permission chain ----

test('class 5: a PreToolUse hook that throws denies the call (fail closed) and is logged', async () => {
  const loglar: any[] = []
  const options = {
    allowedTools: ['mcp__minecraft__run_skill'],
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async () => {
              throw new Error('hook exploded')
            },
          ],
        },
      ],
    },
  } as unknown as Options
  const g = sdkToolGuard(options, { sessionId: () => 's', cwd: '.', signal: new AbortController().signal, log: (o) => loglar.push(o) })
  const r = await ortamla({ MCMATE_HARNESS_HOOK_THROW: undefined }, () => g.before('mcp__minecraft__run_skill', { skillId: 'x' }, 'c1'))
  assert.equal(r.allow, false, 'an allowed tool is still refused when its permission hook failed')
  assert.match((r as { reason: string }).reason, /permission hook failed/)
  assert.deepEqual(
    loglar.map((l) => [l.t, l.hook, l.tool]),
    [['harness_hook_hata', 'PreToolUse', 'mcp__minecraft__run_skill']],
  )
  assert.match(loglar[0].msg, /hook exploded/)
  // Rollback flag: the exception surfaces as before (the gateway turns it into a denial one level up).
  await assert.rejects(async () => ortamla({ MCMATE_HARNESS_HOOK_THROW: '1' }, () => g.before('mcp__minecraft__run_skill', {}, 'c2')), /hook exploded/)
})

test('class 5: a canUseTool callback that throws denies the call; a clean chain still allows', async () => {
  const loglar: any[] = []
  const firlatan = {
    canUseTool: async () => {
      throw new Error('decision failed')
    },
  } as unknown as Options
  const g = sdkToolGuard(firlatan, { sessionId: () => 's', cwd: '.', signal: new AbortController().signal, log: (o) => loglar.push(o) })
  const r = await ortamla({ MCMATE_HARNESS_HOOK_THROW: undefined }, () => g.before('Read', { file_path: 'x' }, 'c1'))
  assert.equal(r.allow, false)
  assert.match((r as { reason: string }).reason, /permission check failed/)
  assert.equal(loglar[0]?.hook, 'canUseTool')
  const temiz = sdkToolGuard({ canUseTool: async () => ({ behavior: 'allow', updatedInput: { a: 1 } }) } as unknown as Options, { sessionId: () => 's', cwd: '.', signal: new AbortController().signal })
  assert.deepEqual(await temiz.before('Read', {}, 'c2'), { allow: true, input: { a: 1 } })
})

// ---- class 3: operating system helpers ----

test('class 3: taskkill gets the helper environment (PATH stays, secret-shaped names do not)', () => {
  const base = { PATH: 'p', SystemRoot: 'r', [FAKE_NAME]: FAKE_VALUE, DISCORD_TOKEN: FAKE_VALUE }
  const t = taskkillSpec(4242, base)
  assert.equal(t.file, 'taskkill')
  assert.deepEqual(t.args, ['/pid', '4242', '/T', '/F'])
  assert.equal(t.options.env.PATH, 'p')
  assert.equal(t.options.env.SystemRoot, 'r')
  assert.equal(FAKE_NAME in t.options.env, false)
  assert.equal('DISCORD_TOKEN' in t.options.env, false)
  assert.equal(JSON.stringify(t.options.env).includes(FAKE_VALUE), false)
  // Rollback flag (shared with every other child): the full inherited environment.
  const eski = taskkillSpec(1, { ...base, MCMATE_CHILD_ENV_LEGACY: '1' })
  assert.equal(eski.options.env[FAKE_NAME], FAKE_VALUE)
})

test('class 3: icacls (restrictToOwner) is started without the supervisor secrets', () => {
  const cagrilar: { cmd: string; args: string[]; env: Record<string, string> | undefined }[] = []
  const run = ((cmd: string, args: string[], o: { env?: Record<string, string> }) => {
    cagrilar.push({ cmd, args, env: o?.env })
    return { status: 0 }
  }) as any
  const ok = ortamla({ [FAKE_NAME]: FAKE_VALUE, USERNAME: 'someone', USERDOMAIN: undefined, MCMATE_CHILD_ENV_LEGACY: undefined }, () => restrictToOwner('store.json', 'win32', run))
  assert.equal(ok, true)
  assert.equal(cagrilar.length, 1)
  assert.equal(cagrilar[0]!.cmd, 'icacls')
  assert.ok(cagrilar[0]!.env, 'an explicit environment is passed (not the inherited one)')
  assert.equal(FAKE_NAME in cagrilar[0]!.env!, false)
  assert.equal(JSON.stringify(cagrilar[0]!.env).includes(FAKE_VALUE), false)
  // Elsewhere nothing is started at all.
  assert.equal(restrictToOwner('store.json', 'linux', run), true)
  assert.equal(cagrilar.length, 1)
})

// ---- A40 remainder: rename under a short file lock ----

test('A40: renameWithRetrySync retries transient lock codes, gives up on others and after the limit', () => {
  let n = 0
  renameWithRetrySync('a', 'b', {
    delayMs: 0,
    renameSync: () => {
      if (++n <= 3) throw kilit(['EPERM', 'EBUSY', 'EACCES'][n - 1]!)
    },
  })
  assert.equal(n, 4)
  let m = 0
  assert.throws(
    () =>
      renameWithRetrySync('a', 'b', {
        delayMs: 0,
        renameSync: () => {
          m++
          throw kilit('ENOENT')
        },
      }),
    /ENOENT/,
  )
  assert.equal(m, 1, 'a non-transient error is not retried')
  let k = 0
  assert.throws(
    () =>
      renameWithRetrySync('a', 'b', {
        delayMs: 0,
        retries: 2,
        renameSync: () => {
          k++
          throw kilit('EPERM')
        },
      }),
    /EPERM/,
  )
  assert.equal(k, 3)
})

test('A40: atomicWriteFileSync honours `mode` and leaves no temporary file behind when the rename fails', (t) => {
  const d = gecici(t, 'atomic')
  const f = path.join(d, 'x.json')
  atomicWriteFileSync(f, '{"a":1}', { mode: 0o600 })
  assert.equal(fs.readFileSync(f, 'utf8'), '{"a":1}')
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600)
  assert.throws(
    () =>
      atomicWriteFileSync(f, 'NEW', {
        delayMs: 0,
        retries: 1,
        renameSync: () => {
          throw kilit('EBUSY')
        },
      }),
    /EBUSY/,
  )
  assert.equal(fs.readFileSync(f, 'utf8'), '{"a":1}', 'the old content is intact')
  assert.deepEqual(fs.readdirSync(d), ['x.json'])
})

test('A40: the login store is written although the first renames hit a file lock; no temporary copy is left', (t) => {
  const d = gecici(t, 'store')
  const file = path.join(d, 'logins.json')
  const uyarilar: string[] = []
  const store = new SecretsStore(file, (m) => uyarilar.push(m))
  const gercek = fs.renameSync
  let dusen = 0
  const m = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === file && dusen < 2) {
      dusen++
      throw kilit(dusen === 1 ? 'EPERM' : 'EBUSY')
    }
    return gercek(from, to)
  })
  try {
    store.set('entry', { v: 1 })
  } finally {
    m.mock.restore()
  }
  assert.equal(dusen, 2, 'the lock was hit twice (before the fix the first one failed the login)')
  assert.deepEqual(store.get('entry'), { v: 1 })
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith('.tmp')), [])
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  // A lock that never clears: the write fails loudly, the previous store is intact and no token copy stays behind.
  const m2 = mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === file) throw kilit('EPERM')
  })
  try {
    assert.throws(() => store.set('entry', { v: 2 }), /EPERM/)
  } finally {
    m2.mock.restore()
  }
  assert.deepEqual(store.get('entry'), { v: 1 })
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith('.tmp')), [])
})

test('A40: a zip entry is extracted although its rename hit a file lock (before: the entry was dropped)', async (t) => {
  const kok = gecici(t, 'zip')
  const url = 'https://files.example.com/pack/ev.zip'
  const zip = zipSync({ 'a.txt': strToU8('first'), 'b.txt': strToU8('second') })
  const fetchImpl = (async (input: string | URL | Request) =>
    String(input) === url ? new Response(Buffer.from(zip) as unknown as BodyInit, { status: 200 }) : new Response('none', { status: 404 })) as typeof fetch
  const ind = new Indirici({
    kok,
    yaz: () => {},
    fetchImpl,
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    saat: () => Date.UTC(2026, 0, 1, 12, 0, 0),
  })
  const gercek = fs.renameSync
  let dusen = 0
  const m = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (dusen < 2) {
      dusen++
      throw kilit('EPERM')
    }
    return gercek(from, to)
  })
  let r: Awaited<ReturnType<Indirici['indir']>>
  try {
    r = await ind.indir({ url, isteyen: 'test' })
  } finally {
    m.mock.restore()
  }
  assert.ok(r.ok, JSON.stringify(r))
  assert.ok(dusen >= 1, 'the extraction rename went through the patched fs')
  const adlar = (r.ok ? (r.zip?.cikarilan ?? []) : []).map((c) => path.basename(c.ad)).sort()
  assert.deepEqual(adlar, ['a.txt', 'b.txt'])
  assert.equal(fs.readFileSync(path.join(kok, 'ev', 'a.txt'), 'utf8'), 'first')
  assert.equal(fs.readFileSync(path.join(kok, 'ev', 'b.txt'), 'utf8'), 'second')
  assert.equal(fs.readdirSync(kok, { recursive: true }).map(String).some((n) => n.endsWith('.part')), false)
})
