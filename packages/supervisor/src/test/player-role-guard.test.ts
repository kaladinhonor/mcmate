// Görev 14: the player role refuses non-claude-agent adapters and claude-login without the opt-in (no silent fallback).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { playerRoleNotice, playerRoleProblem, resolveRoles } from '../provider/roles.js'
import { dogrulaHepsi } from '../validate-config.js'

test('player guard: openai-compatible player allowed via the gateway (experimental notice); fake / cli refused', () => {
  const r = resolveRoles({
    roles: { player: { provider: 'local', model: 'm' }, advisor: { provider: 'local', model: 'm' } },
    providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' } },
  })
  assert.equal(playerRoleProblem(r), null)
  assert.match(playerRoleNotice(r) ?? '', /experimental: non-Anthropic player via translation gateway/)
  assert.match(playerRoleProblem(resolveRoles({ roles: { player: { provider: 'fake', model: 'm' } } })) ?? '', /adapter fake/)
  const cli = resolveRoles({ roles: { player: { provider: 'c', model: 'm' } }, providers: { c: { kind: 'custom', adapter: 'cli-subprocess', preset: 'x' } } })
  assert.match(playerRoleProblem(cli) ?? '', /cannot drive the in-game player/)
  const auto = resolveRoles({ roles: { player: { provider: 'local', model: 'auto' } }, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' } } })
  assert.match(playerRoleProblem(auto) ?? '', /concrete model/)
})

test('player guard: subscription-login gateway player still needs the opt-in', () => {
  const no = resolveRoles({ roles: { player: { provider: 'g', model: 'gpt-5.5' } }, providers: { g: { kind: 'openai', adapter: 'chatgpt-login' } } })
  assert.match(playerRoleProblem(no) ?? '', /opt-in/)
  const yes = resolveRoles({ roles: { player: { provider: 'g', model: 'gpt-5.5' } }, providers: { g: { kind: 'openai', adapter: 'chatgpt-login', subscriptionLogin: { acceptedRisk: true } } } })
  assert.equal(playerRoleProblem(yes), null)
  assert.ok(playerRoleNotice(yes))
})

test('player guard: claude-agent api-key ok; claude-login needs acceptedRisk', () => {
  const ok = resolveRoles({
    roles: { player: { provider: 'a', model: 'm' }, advisor: { provider: 'local', model: 'x' } },
    providers: { a: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, local: { kind: 'custom', adapter: 'openai-compatible' } },
  })
  assert.equal(playerRoleProblem(ok), null)
  const noRisk = resolveRoles({ roles: { player: { provider: 'a', model: 'm' } }, providers: { a: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login' } } })
  assert.match(playerRoleProblem(noRisk) ?? '', /opt-in/)
  const risk = resolveRoles({ roles: { player: { provider: 'a', model: 'm' } }, providers: { a: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } } } })
  assert.equal(playerRoleProblem(risk), null)
})

test('player guard: config validation reports the problem as a start-blocking error, the gateway notice as a warning', () => {
  const r = dogrulaHepsi(undefined, () => 'file', () => 'roles.player: provider x cannot drive', () => null)
  assert.ok(r.hatalar.some((h) => h.startsWith('roles.player:')))
  const w = dogrulaHepsi(undefined, () => 'file', () => null, () => 'roles.player: experimental: non-Anthropic player via translation gateway')
  assert.ok(w.uyarilar.some((u) => u.includes('experimental')))
  assert.ok(!w.hatalar.some((h) => h.includes('experimental')))
})
