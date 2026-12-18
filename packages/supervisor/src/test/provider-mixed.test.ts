// Task 12 Stage B (EK md. 1): mixed role pairings on the fake provider. Player and advisor run on
// different provider kinds; each role has its own provider instance, its own accounting and its own
// cancellation. No network, no keys.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeProvider, fakeProviderPlugin } from '../provider/fake.js'
import { Registry, type ProviderPlugin } from '../provider/registry.js'
import { createRoleProviders, resolveRoles, type ResolvedRoles } from '../provider/roles.js'
import { ProviderError, type CompleteRequest, type ModelProvider, type Role, type TurnEnd, type Usage } from '../provider/types.js'

function fakeRegistry(): Registry<ProviderPlugin> {
  const r = new Registry<ProviderPlugin>('provider')
  r.register(fakeProviderPlugin)
  return r
}

function mixed(player: string, advisor: string): { resolved: ResolvedRoles; providers: Record<Role, ModelProvider> } {
  const resolved = resolveRoles({
    roles: {
      player: { provider: player, model: `${player}-player-model` },
      advisor: { provider: advisor, model: `${advisor}-advisor-model`, effort: 'medium' },
    },
  })
  return { resolved, providers: createRoleProviders(resolved, fakeRegistry()) }
}

function req(model: string, signal: AbortSignal = new AbortController().signal): CompleteRequest {
  return { system: 's', prompt: 'p', model, signal }
}

/** Budget-style per-role ledger fed only with TurnEnd deltas. */
class Ledger {
  readonly byRole = new Map<Role, { calls: number; usage: Usage; knownUsd: number; unknownCostTurns: number; sources: string[] }>()
  add(role: Role, end: TurnEnd): void {
    let e = this.byRole.get(role)
    if (!e) {
      e = { calls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, knownUsd: 0, unknownCostTurns: 0, sources: [] }
      this.byRole.set(role, e)
    }
    e.calls += end.apiCalls
    e.usage.input += end.usage.input
    e.usage.output += end.usage.output
    e.usage.cacheRead += end.usage.cacheRead
    e.usage.cacheWrite += end.usage.cacheWrite
    if (end.costUsd === null) e.unknownCostTurns++
    else e.knownUsd += end.costUsd
    e.sources.push(end.costSource)
  }
  /** USD limit applies only when every turn of the role has a known cost. */
  usdLimitApplies(role: Role): boolean {
    return (this.byRole.get(role)?.unknownCostTurns ?? 0) === 0
  }
  totalKnownUsd(): number {
    let s = 0
    for (const e of this.byRole.values()) s += e.knownUsd
    return Number(s.toFixed(6))
  }
}

for (const [player, advisor] of [
  ['fake:openai', 'fake:anthropic'],
  ['fake:anthropic', 'fake:openai'],
] as const) {
  test(`mixed: player on ${player} + advisor on ${advisor} get separate provider instances`, () => {
    const { resolved, providers } = mixed(player, advisor)
    assert.equal(resolved.player.provider.id, player)
    assert.equal(resolved.advisor.provider.id, advisor)
    assert.equal(providers.player.id, player)
    assert.equal(providers.advisor.id, advisor)
    assert.equal(providers.player.kind, player.slice(5))
    assert.equal(providers.advisor.kind, advisor.slice(5))
    assert.notEqual(providers.player, providers.advisor)
    // Followers: researcher → advisor, summarizer → player.
    assert.equal(providers.researcher, providers.advisor)
    assert.equal(providers.summarizer, providers.player)
    assert.equal(resolved.researcher.model, `${advisor}-advisor-model`)
    assert.equal(resolved.summarizer.model, `${player}-player-model`)
  })

  test(`mixed: ${player} player / ${advisor} advisor usage and cost are accounted per role`, async () => {
    const { resolved, providers } = mixed(player, advisor)
    const p = providers.player as FakeProvider
    const a = providers.advisor as FakeProvider
    p.push({ text: 'move', usage: { input: 100, output: 10 }, costUsd: 0.001 }, { text: 'mine', usage: { input: 200, output: 20, cacheRead: 50 }, costUsd: 0.002, apiCalls: 2 })
    a.push({ text: '{"plan":1}', usage: { input: 1000, output: 300 }, costUsd: 0.05 })
    const ledger = new Ledger()
    ledger.add('player', (await p.complete(req(resolved.player.model as string))).end)
    ledger.add('advisor', (await a.complete(req(resolved.advisor.model as string))).end)
    ledger.add('player', (await p.complete(req(resolved.player.model as string))).end)
    const pl = ledger.byRole.get('player')!
    const ad = ledger.byRole.get('advisor')!
    assert.deepEqual(pl.usage, { input: 300, output: 30, cacheRead: 50, cacheWrite: 0 })
    assert.equal(pl.calls, 3)
    assert.equal(Number(pl.knownUsd.toFixed(6)), 0.003)
    assert.deepEqual(ad.usage, { input: 1000, output: 300, cacheRead: 0, cacheWrite: 0 })
    assert.equal(ad.calls, 1)
    assert.equal(ad.knownUsd, 0.05)
    assert.equal(ledger.totalKnownUsd(), 0.053)
    // Each provider only saw its own role's requests and model.
    assert.deepEqual(p.calls.map((c) => c.model), [`${player}-player-model`, `${player}-player-model`])
    assert.deepEqual(a.calls.map((c) => c.model), [`${advisor}-advisor-model`])
    assert.equal(p.remaining, 0)
    assert.equal(a.remaining, 0)
  })

  test(`mixed: ${player}/${advisor} cancelling one role does not affect the other`, async () => {
    const { providers } = mixed(player, advisor)
    const p = providers.player as FakeProvider
    const a = providers.advisor as FakeProvider
    p.push({ text: 'player-done', delayMs: 40, usage: { input: 1 }, costUsd: 0.0001 })
    a.push({ text: 'advisor-never', delayMs: 10_000 }, { text: 'advisor-next', usage: { input: 2 }, costUsd: 0.0002 })
    const playerAc = new AbortController()
    const advisorAc = new AbortController()
    const pr = p.complete(req('pm', playerAc.signal))
    const ar = a.complete(req('am', advisorAc.signal))
    setTimeout(() => advisorAc.abort(), 5)
    const [pRes, aRes] = await Promise.allSettled([pr, ar])
    assert.equal(pRes.status, 'fulfilled')
    assert.equal((pRes as PromiseFulfilledResult<{ text: string }>).value.text, 'player-done')
    assert.equal(aRes.status, 'rejected')
    const err = (aRes as PromiseRejectedResult).reason
    assert.ok(err instanceof ProviderError && err.kind === 'aborted')
    assert.equal(playerAc.signal.aborted, false)
    // The advisor keeps working after its own cancel (fresh signal).
    assert.equal((await a.complete(req('am'))).text, 'advisor-next')
  })

  test(`mixed: ${player}/${advisor} a rate limit on the advisor leaves the player running`, async () => {
    const { providers } = mixed(player, advisor)
    const p = providers.player as FakeProvider
    const a = providers.advisor as FakeProvider
    const resetsAt = Date.now() + 60_000
    a.push({ error: { kind: 'rate_limit', message: 'HTTP 429', resetsAt } })
    p.push({ text: 'ok-1' }, { text: 'ok-2' })
    assert.equal((await p.complete(req('pm'))).text, 'ok-1')
    await assert.rejects(a.complete(req('am')), (e: unknown) => e instanceof ProviderError && e.kind === 'rate_limit' && e.resetsAt === resetsAt)
    assert.equal((await p.complete(req('pm'))).text, 'ok-2')
  })
}

test('mixed: budget totals from TurnEnd deltas, with provider / estimated / unknown cost sources', async () => {
  // Built directly so the player side has catalog pricing (estimated) and the advisor reports cost.
  const player = new FakeProvider({ id: 'fake:openai', pricing: { inPerMTok: 1, outPerMTok: 4 } })
  const advisor = new FakeProvider({ id: 'fake:anthropic' })
  player.push(
    { usage: { input: 1_000_000, output: 0 } }, // estimated 1.00
    { usage: { input: 0, output: 250_000 } }, // estimated 1.00
  )
  advisor.push(
    { usage: { input: 10, output: 10 }, costUsd: 0.25 }, // provider
    { usage: { input: 5, output: 5 } }, // no pricing → unknown (null)
  )
  const ledger = new Ledger()
  const ends: TurnEnd[] = []
  for (const [role, prov] of [
    ['player', player],
    ['advisor', advisor],
    ['player', player],
    ['advisor', advisor],
  ] as const) {
    const { end } = await prov.complete(req('m'))
    ends.push(end)
    ledger.add(role, end)
  }
  assert.deepEqual(
    ends.map((e) => [e.costUsd, e.costSource]),
    [
      [1, 'estimated'],
      [0.25, 'provider'],
      [1, 'estimated'],
      [null, 'unknown'],
    ],
  )
  assert.equal(ledger.byRole.get('player')!.knownUsd, 2)
  assert.equal(ledger.byRole.get('advisor')!.knownUsd, 0.25)
  assert.equal(ledger.byRole.get('advisor')!.unknownCostTurns, 1)
  assert.equal(ledger.totalKnownUsd(), 2.25, 'null costs are skipped, never coerced to NaN')
  assert.ok(Number.isFinite(ledger.totalKnownUsd()))
  assert.equal(ledger.usdLimitApplies('player'), true)
  assert.equal(ledger.usdLimitApplies('advisor'), false, 'unknown cost → only call limits apply')
  assert.equal(ledger.byRole.get('advisor')!.calls, 2, 'call counting still works with unknown cost')
  // Usage deltas sum to the per-role totals.
  assert.deepEqual(ledger.byRole.get('player')!.usage, { input: 1_000_000, output: 250_000, cacheRead: 0, cacheWrite: 0 })
  assert.deepEqual(ledger.byRole.get('advisor')!.usage, { input: 15, output: 15, cacheRead: 0, cacheWrite: 0 })
})

test('mixed: researcher shares the advisor instance but is accounted under its own role', async () => {
  const { resolved, providers } = mixed('fake:openai', 'fake:anthropic')
  const adv = providers.advisor as FakeProvider
  adv.push({ text: 'plan', usage: { input: 10 }, costUsd: 0.01 }, { text: 'research', usage: { input: 99 }, costUsd: 0.09 })
  const ledger = new Ledger()
  ledger.add('advisor', (await providers.advisor.complete(req(resolved.advisor.model as string))).end)
  ledger.add('researcher', (await providers.researcher.complete(req(resolved.researcher.model as string))).end)
  assert.equal(ledger.byRole.get('advisor')!.knownUsd, 0.01)
  assert.equal(ledger.byRole.get('researcher')!.knownUsd, 0.09)
  assert.equal(ledger.byRole.get('researcher')!.usage.input, 99)
  assert.equal(ledger.byRole.has('player'), false)
  assert.equal(adv.calls.length, 2)
})

test('mixed: two configured providers on the same adapter stay independent', async () => {
  const resolved = resolveRoles({
    providers: {
      local: { kind: 'ollama', adapter: 'fake' },
      cloud: { kind: 'anthropic', adapter: 'fake' },
    },
    roles: { player: { provider: 'local', model: 'small' }, advisor: { provider: 'cloud', model: 'big' } },
  })
  const ps = createRoleProviders(resolved, fakeRegistry())
  assert.notEqual(ps.player, ps.advisor)
  assert.equal(ps.player.kind, 'ollama')
  assert.equal(ps.advisor.kind, 'anthropic')
  ;(ps.player as FakeProvider).push({ text: 'p' })
  await assert.rejects(ps.advisor.complete(req('big')), /script exhausted/)
  assert.equal((await ps.player.complete(req('small'))).text, 'p')
})
