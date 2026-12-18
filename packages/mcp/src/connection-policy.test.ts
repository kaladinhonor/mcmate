import test from 'node:test'
import assert from 'node:assert/strict'
import { CATEGORY_RETRY, KickRetryBudget, ReconnectPolicy, classifyKick, isPermanentStop } from './kick-policy.js'

// Table-driven kick classification (A04-5, A05-3 b/c/d).
const table: Array<{ reason: unknown; category: string; reconnect: boolean; stopState?: string; minDelayMs?: number }> = [
  // Velocity raw translation keys = someone else is online with the shared account.
  { reason: 'velocity.error.already-connected-proxy', category: 'duplicate_login', reconnect: false, stopState: 'stopped_duplicate_login' },
  { reason: { translate: 'velocity.error.already-connected' }, category: 'duplicate_login', reconnect: false, stopState: 'stopped_duplicate_login' },
  { reason: 'You are already connected to this proxy!', category: 'duplicate_login', reconnect: false, stopState: 'stopped_duplicate_login' },
  // Sonar success: one controlled reconnect after >= 10 s.
  { reason: 'You have successfully passed the verification. You are now able to play on the server when you reconnect.', category: 'verification_passed', reconnect: true, minDelayMs: 10_000 },
  { reason: 'Doğrulamayı başarıyla geçtin. Yeniden bağlandığınızda artık sunucuda oynayabilirsiniz.', category: 'verification_passed', reconnect: true, minDelayMs: 10_000 },
  // Sonar failure (its text also contains "Please wait a few seconds"): stop for good.
  { reason: 'You have failed the bot verification. Please wait a few seconds before trying to verify again.', category: 'verification', reconnect: false, stopState: 'stopped_verification' },
  { reason: 'Doğrulamayı geçemediniz.', category: 'verification', reconnect: false, stopState: 'stopped_verification' },
  // "passed" next to captcha/failed words never counts as a pass.
  { reason: 'Captcha: you have not passed the verification', category: 'verification', reconnect: false, stopState: 'stopped_verification' },
  // Sonar blacklist / bans.
  { reason: 'You are currently denied from entering the server. Please wait a few minutes to be able to join the server again.', category: 'banned', reconnect: false, stopState: 'stopped_banned' },
  { reason: 'IP adresiniz kara listede', category: 'banned', reconnect: false, stopState: 'stopped_banned' },
  // Rate limits: at least 2 min.
  { reason: 'You are reconnecting too fast', category: 'throttle', reconnect: true, minDelayMs: 120_000 },
  { reason: 'You reconnected too fast, try again later.', category: 'throttle', reconnect: true, minDelayMs: 120_000 },
  { reason: 'There are too many players online with your IP address.', category: 'throttle', reconnect: true, minDelayMs: 120_000 },
  { reason: 'Connection throttled! Please wait before reconnecting.', category: 'throttle', reconnect: true, minDelayMs: 120_000 },
  { reason: 'Your connection has not been prepared yet', category: 'throttle', reconnect: true, minDelayMs: 120_000 },
  { reason: 'Çok hızlı yeniden bağlandın, biraz bekle.', category: 'throttle', reconnect: true, minDelayMs: 120_000 },
  // AFK / idle (TR + EN), not a staff kick and not permanent.
  { reason: 'You have been kicked for idling for more than 10 minutes!', category: 'idle', reconnect: true, minDelayMs: 300_000 },
  { reason: 'AFK kaldığınız için sunucudan atıldınız.', category: 'idle', reconnect: true, minDelayMs: 300_000 },
  { reason: { translate: 'multiplayer.disconnect.idling' }, category: 'idle', reconnect: true, minDelayMs: 300_000 },
  // Unchanged behaviour.
  { reason: 'Kicked by an operator.', category: 'kicked_by_staff', reconnect: false, stopState: 'stopped_kicked' },
  { reason: '[Grim] Unfair advantage', category: 'anticheat', reconnect: false, stopState: 'stopped_anticheat' },
  { reason: 'Please verify you are human', category: 'verification', reconnect: false, stopState: 'stopped_verification' },
  { reason: 'Server closed', category: 'transient', reconnect: true },
  { reason: 'Timed out', category: 'transient', reconnect: true }
]

test('kick table: Sonar pass/fail, throttle, idle, Velocity already-connected, blacklist', () => {
  for (const row of table) {
    const result = classifyKick(row.reason)
    const label = JSON.stringify(row.reason)
    assert.equal(result.category, row.category, label)
    assert.equal(result.reconnect, row.reconnect, label)
    assert.equal(result.stopState, row.stopState, label)
    assert.equal(result.minDelayMs, row.minDelayMs, label)
  }
})

test('kick retry budget: verification pass once/h, throttle twice/h, idle once/h, then stop', () => {
  const budget = new KickRetryBudget()
  const t0 = 1_000_000
  const pass = classifyKick('You have successfully passed the verification. You are now able to play on the server when you reconnect.')
  assert.deepEqual(budget.decide(pass, t0), { reconnect: true, minDelayMs: 10_000 })
  budget.record(pass.category, t0)
  assert.deepEqual(budget.decide(pass, t0 + 60_000), { reconnect: false, minDelayMs: 0, stopState: 'stopped_verification' }, 'second pass within the hour stops')
  assert.equal(budget.decide(pass, t0 + 61 * 60_000).reconnect, true, 'a new hour allows one again')

  const throttle = classifyKick('You are reconnecting too fast')
  for (let i = 0; i < 2; i++) {
    const decision = budget.decide(throttle, t0 + i)
    assert.equal(decision.reconnect, true)
    assert.ok(decision.minDelayMs >= 120_000)
    budget.record(throttle.category, t0 + i)
  }
  assert.equal(budget.decide(throttle, t0 + 10).stopState, 'stopped_throttled')

  const idle = classifyKick('You have been kicked for idling')
  assert.ok(budget.decide(idle, t0).minDelayMs >= 300_000)
  budget.record(idle.category, t0)
  assert.equal(budget.decide(idle, t0 + 30 * 60_000).stopState, 'stopped_idle')

  // Plain stops and transients pass through unchanged.
  assert.deepEqual(budget.decide(classifyKick('Server closed'), t0), { reconnect: true, minDelayMs: 0 })
  assert.equal(budget.decide(classifyKick('Kicked by an operator.'), t0).stopState, 'stopped_kicked')
  assert.equal(CATEGORY_RETRY.throttle?.maxPerHour, 2)
})

test('permanent stops: shared-account, ban, captcha, owner account, anti-cheat; not idle/throttle/limit', () => {
  for (const state of ['stopped_duplicate_login', 'stopped_banned', 'stopped_verification', 'stopped_forbidden_account', 'stopped_anticheat', 'stopped_kicked']) {
    assert.equal(isPermanentStop(state), true, state)
  }
  for (const state of ['stopped_idle', 'stopped_throttled', 'stopped_reconnect_limit', 'stopped_version', 'stopped_auth_required', 'reconnecting', 'online', undefined]) {
    assert.equal(isPermanentStop(state), false, String(state))
  }
})

test('reconnect policy: attempts of earlier processes count against the hourly budget', () => {
  const now = 10 * 3_600_000
  const policy = new ReconnectPolicy({ schedule: [10_000, 30_000, 120_000], maxConsecutiveAttempts: 3, maxAttemptsPerWindow: 4, initialAttempts: [now - 50 * 60_000, now - 40 * 60_000, now - 30 * 60_000, now - 2 * 3_600_000] })
  assert.equal(policy.attemptsInWindow(now), 3, 'the two-hour-old attempt is outside the window')
  policy.recordWindowAttempt(now)
  assert.equal(policy.consecutiveAttempts(), 0, 'a first login does not climb the ladder')
  assert.equal(policy.windowAttempts(now).length, 4)
  // Budget used up: the next attempt waits until the oldest leaves the hour.
  assert.ok(policy.nextDelay(now) >= 10 * 60_000 - 1)
})
