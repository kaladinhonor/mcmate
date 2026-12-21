// Kick/disconnect classification and the reconnect schedule. Pure logic, so
// the rules can be unit tested without a server.

export type KickCategory =
  | 'duplicate_login'
  | 'banned'
  | 'anticheat'
  | 'version'
  | 'whitelist'
  | 'kicked_by_staff'
  | 'auth_required'
  | 'verification'
  | 'forbidden_account'
  /** Local configuration refuses to log in (real-server lock, missing anti-cheat patches). */
  | 'config'
  /** Sonar-style "you passed the verification, reconnect": one controlled retry. */
  | 'verification_passed'
  /** Proxy/anti-bot rate limit ("reconnecting too fast", "throttled"): slow retry. */
  | 'throttle'
  /** AFK/idle kick: not a punishment, but never a fast rejoin. */
  | 'idle'
  /**
   * The server closed the socket while we were writing ("write ECONNABORTED/ECONNRESET/EPIPE") and no kick packet
   * was parsed. Gorev 9 A2: a Grim "Simulation VL 150" kick raced a movement packet write and was read as transient,
   * the MCP rejoined 10 s later (underwater, drowned). Treated as a possible kick: slow, budgeted retry only.
   */
  | 'suspected_kick'
  /** Gorev 10: the bot logged out by itself before an anti-cheat kick (self-quit.ts). Never rejoins by itself. */
  | 'selfquit'
  /**
   * Görev 44 D1: the hard limit of the wait in a server join queue (MCMATE_QUEUE_WAIT_MIN) is over and the bot never
   * spawned. Never rejoins by itself (a new login starts at the back of the queue, so the wait would be lost); not a
   * permanent stop: a human starting the MCP again (optionally with a longer limit) is the way on.
   */
  | 'queue_timeout'
  | 'transient'

export interface KickClassification {
  category: KickCategory
  reconnect: boolean
  /** Connection state the MCP enters when it does not reconnect. */
  stopState?: string
  text: string
  /** Lower bound for the next reconnect delay (throttle 2 min, idle 5 min). */
  minDelayMs?: number
}

/** Per-category retry rules (rolling hour). Beyond the budget the MCP stops with `stopState`. */
export const CATEGORY_RETRY: Partial<Record<KickCategory, { minDelayMs: number; maxPerHour: number; stopState: string }>> = {
  verification_passed: { minDelayMs: 10_000, maxPerHour: 1, stopState: 'stopped_verification' },
  throttle: { minDelayMs: 120_000, maxPerHour: 2, stopState: 'stopped_throttled' },
  idle: { minDelayMs: 300_000, maxPerHour: 1, stopState: 'stopped_idle' },
  suspected_kick: { minDelayMs: 600_000, maxPerHour: 1, stopState: 'stopped_suspected_kick' }
}

/**
 * Stops that survive a process restart and block every login until a human
 * deletes the connection state file: someone else uses the shared account,
 * bans, captcha/failed bot verification, the owner's account, anti-cheat,
 * staff kicks and whitelists. Rate limits, idle kicks, version or auth
 * problems, the reconnect limit and the queue timeout (stopped_queue_timeout,
 * Görev 44) are not permanent (the login budget still applies across restarts).
 */
export const PERMANENT_STOP_STATES = [
  'stopped_duplicate_login', 'stopped_banned', 'stopped_verification', 'stopped_forbidden_account',
  'stopped_anticheat', 'stopped_kicked', 'stopped_whitelist', 'stopped_selfquit'
] as const

export function isPermanentStop(state: string | undefined): boolean {
  return !!state && (PERMANENT_STOP_STATES as readonly string[]).includes(state)
}

/** Flatten a chat component / JSON string / Error into plain text. */
export function kickText(reason: unknown): string {
  const parts: string[] = []
  const visit = (value: unknown, depth: number): void => {
    if (value == null || depth > 12) return
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try { visit(JSON.parse(trimmed), depth + 1); return } catch { /* plain text */ }
      }
      parts.push(value)
      return
    }
    if (value instanceof Error) { visit(value.message, depth + 1); return }
    if (Array.isArray(value)) { for (const entry of value) visit(entry, depth + 1); return }
    if (typeof value === 'object') {
      const object = value as Record<string, unknown>
      // Typed NBT chat components (prismarine-nbt simplified or raw).
      if ('type' in object && 'value' in object && Object.keys(object).length <= 3) { visit(object.value, depth + 1); return }
      // 26.x sends typed NBT components: translate may be {type:'string', value}.
      if (typeof object.translate === 'string') parts.push(object.translate)
      else if (object.translate != null) visit(object.translate, depth + 1)
      if (object.text != null) visit(object.text, depth + 1)
      if (object[''] != null) visit(object[''], depth + 1)
      if (object.with != null) visit(object.with, depth + 1)
      if (object.extra != null) visit(object.extra, depth + 1)
      if (object.value != null && typeof object.value !== 'object') visit(object.value, depth + 1)
      return
    }
    parts.push(String(value))
  }
  visit(reason, 0)
  return parts.join('').replace(/§[0-9a-fk-orx]/gi, '').replace(/\s+/g, ' ').trim()
}

type StopCategory = Exclude<KickCategory, 'transient' | 'verification_passed' | 'throttle' | 'idle' | 'suspected_kick'>

// Order matters: Sonar's failure text also says "Please wait a few seconds"
// (like its rate-limit text) and its success text says "verification", so the
// failure rule comes before the retry rules and those before the generic
// verification/anti-cheat rules. Sonar texts:
// https://raw.githubusercontent.com/jonesdevelopment/sonar/main/common/src/main/resources/assets/messages/en.yml
const rules: Array<{ category: Exclude<KickCategory, 'transient'>; test: RegExp; unless?: RegExp }> = [
  {
    category: 'forbidden_account',
    test: /FORBIDDEN_ACCOUNT/
  },
  {
    // Görev 44 D1: our own error text (body/connection.ts waitForSpawn), not a server message; first so no server rule reads it.
    category: 'queue_timeout',
    test: /\bQUEUE_TIMEOUT:/
  },
  {
    category: 'duplicate_login',
    test: /duplicate_login|velocity\.error\.already-connected(?:-proxy)?|logged in from another location|another location|already[- ](?:connected|logged in|online|playing)|başka (?:bir )?(?:yer|konum|cihaz|bilgisayar|istemci)(?:den|dan)?(?: giriş| bağlan)|başka yerden|baska yerden|başka bir yerden|farklı bir (?:yer|konum|cihaz)(?:den|dan)|hesabınıza başka|hesabiniza baska|zaten (?:oyunda|bağlı|bagli|çevrimiçi|cevrimici|sunucuda|giriş yapmış)|aynı (?:isimle|hesapla|adla) .*(?:giriş|bağlı|bagli|oyunda)/i
  },
  {
    // Sonar: two failed verifications blacklist the IP for 10 minutes.
    category: 'verification',
    test: /failed the (?:bot )?verification|verification (?:has )?failed|doğrulamayı geçemedi|dogrulamayi gecemedi|doğrulamada başarısız|dogrulamada basarisiz/i
  },
  {
    category: 'banned',
    test: /multiplayer\.disconnect\.banned|\bbanned\b|\bban(?:ned)? (?:from|on|until)|\bip ?ban|you are banned|currently denied from (?:entering|joining)|yasakla(?:n|ndı|ndınız|ndiniz|ma)|banland(?:ı|i)|banlan(?:dınız|diniz)|uzaklaştırıldınız|uzaklastirildiniz|kara ?liste|blacklist|süresiz ceza|cezalısınız|cezalisiniz/i
  },
  {
    category: 'verification_passed',
    test: /successfully passed the (?:bot )?verification|passed the (?:bot )?verification|able to play on the server when you reconnect|doğrulamayı başarıyla geçtin|dogrulamayi basariyla gectin|yeniden bağlandığınızda artık sunucuda oynayabilirsiniz|yeniden baglandiginizda artik sunucuda oynayabilirsiniz/i,
    unless: /captcha|fail|başarısız|basarisiz|geçemedi|gecemedi/i
  },
  {
    category: 'throttle',
    test: /reconnect(?:ed|ing)? too (?:fast|quickly|soon)|connection throttled|\bthrottl|too many (?:connections|logins|login attempts|attempts|joins|players online with your ip)|not been prepared yet|currently (?:being verified|queued)|çok hızlı (?:yeniden )?bağlan|cok hizli (?:yeniden )?baglan/i
  },
  {
    category: 'auth_required',
    test: /AUTH_REQUIRED|invalid session|multiplayer\.disconnect\.(?:unverified_username|invalid_public_key)|failed to verify username|not authenticated with minecraft\.net|oturum (?:geçersiz|gecersiz)|session expired/i
  },
  {
    // Captcha / human verification / rule acceptance: a bot cannot pass these
    // and retrying looks like an attack (Sonar blacklists after 2 failures).
    category: 'verification',
    test: /captcha|doğrula|dogrula|doğrulama|dogrulama|verif(?:y|ied|ication)|human check|insan (?:mısın|misin|olduğunu|oldugunu)|robot değil|robot degil|kuralları kabul|kurallari kabul|accept the rules|register first|please (?:register|login|log in)|kayıt ol|kayit ol|lütfen giriş|lutfen giris|\/register|\/login/i
  },
  {
    // English and Turkish AFK kicks used to differ (staff kick vs transient).
    category: 'idle',
    test: /multiplayer\.disconnect\.idling|\bidling\b|\bidle\b|\bafk\b|hareketsiz|boşta kald|bosta kald/i
  },
  {
    category: 'anticheat',
    test: /grim|vulcan|matrix|spartan|nocheat|\bncp\b|\bverus\b|\bkarhu\b|\bintave\b|\bpolar\b|vulkan|\bthemis\b|anti-?cheat|anti-?bot|antibot|sonar|captcha|bot (?:tespit|algıla|algila|kontrol)|unfair advantage|illegal (?:move|packet|action)|invalid (?:move|packet|position|rotation)|too many packets|packet ?spam|flying is not enabled|uçma|ucma|\bhile\b|hileli|cheat|hack|kill ?aura|\breach\b|\btimer\b|multiplayer\.disconnect\.(?:spam|flying|illegal_characters|invalid_player_movement|invalid_vehicle_movement)|disconnect\.spam|spamming|spam yap|şüpheli hareket|supheli hareket/i
  },
  {
    category: 'version',
    test: /outdated (?:client|server)|incompatible|multiplayer\.disconnect\.(?:outdated|incompatible)|ve üstüyle|ve ustuyle|güncelleyip|guncelleyip|sürümüyle|surumuyle|sürümünü|surumunu|unsupported (?:client|protocol|version)|please use minecraft/i
  },
  {
    category: 'whitelist',
    test: /whitelist|white-listed|beyaz ?liste|izin listesi/i
  },
  {
    // Socket closed by the peer during a write: possibly a kick whose packet was never parsed (see the category
    // comment). A bare read-side "ECONNRESET"/"socketClosed" stays transient. MCAI_SUSPECTED_KICK=0 restores that.
    category: 'suspected_kick',
    test: /\bwrite (?:ECONNABORTED|ECONNRESET|EPIPE)\b/
  },
  {
    category: 'kicked_by_staff',
    test: /multiplayer\.disconnect\.kicked|kicked by an operator|you (?:have been|were) kicked|tarafından (?:atıldınız|atildiniz|kicklendiniz|sunucudan atıldınız)|yetkili tarafından|oyundan atıldınız|oyundan atildiniz/i
  }
]

const stopStates: Record<StopCategory, string> = {
  duplicate_login: 'stopped_duplicate_login',
  banned: 'stopped_banned',
  anticheat: 'stopped_anticheat',
  version: 'stopped_version',
  whitelist: 'stopped_whitelist',
  kicked_by_staff: 'stopped_kicked',
  auth_required: 'stopped_auth_required',
  verification: 'stopped_verification',
  forbidden_account: 'stopped_forbidden_account',
  config: 'stopped_config',
  selfquit: 'stopped_selfquit',
  queue_timeout: 'stopped_queue_timeout'
}

export function classifyKick(reason: unknown): KickClassification {
  const text = kickText(reason)
  for (const rule of rules) {
    if (rule.category === 'suspected_kick' && process.env.MCAI_SUSPECTED_KICK === '0') continue
    if (!rule.test.test(text) || rule.unless?.test(text)) continue
    const retry = CATEGORY_RETRY[rule.category]
    if (retry) return { category: rule.category, reconnect: true, text, minDelayMs: retry.minDelayMs }
    return { category: rule.category, reconnect: false, stopState: stopStates[rule.category as StopCategory], text }
  }
  return { category: 'transient', reconnect: true, text }
}

/**
 * Rolling-hour budget of the special retry categories (verification passed:
 * 1, throttle: 2, idle: 1). `decide` returns the stop state once a category
 * is over budget; `record` notes a retry that is being scheduled.
 */
export class KickRetryBudget {
  private readonly history = new Map<KickCategory, number[]>()
  constructor(private readonly windowMs = 60 * 60_000) {}

  decide(classification: KickClassification, now: number): { reconnect: boolean; minDelayMs: number; stopState?: string } {
    if (!classification.reconnect) return { reconnect: false, minDelayMs: 0, stopState: classification.stopState }
    const retry = CATEGORY_RETRY[classification.category]
    if (!retry) return { reconnect: true, minDelayMs: classification.minDelayMs ?? 0 }
    const recent = (this.history.get(classification.category) ?? []).filter((at) => now - at < this.windowMs)
    this.history.set(classification.category, recent)
    if (recent.length >= retry.maxPerHour) return { reconnect: false, minDelayMs: 0, stopState: retry.stopState }
    return { reconnect: true, minDelayMs: retry.minDelayMs }
  }

  record(category: KickCategory, at: number): void {
    if (!CATEGORY_RETRY[category]) return
    const list = this.history.get(category) ?? []
    list.push(at)
    this.history.set(category, list)
  }
}

export interface ReconnectPolicyOptions {
  baseDelayMs?: number
  maxDelayMs?: number
  maxAttemptsPerWindow?: number
  windowMs?: number
  /** A connection that lasted this long resets the backoff ladder. */
  stableAfterMs?: number
  /**
   * Fixed delay ladder (public_strict: 10 s, 30 s, 2 min, 10 min) instead of
   * exponential backoff. The last entry repeats if more attempts are allowed.
   */
  schedule?: number[]
  /**
   * Consecutive failed attempts after which reconnecting stops for good
   * (public_strict: 3). Reset only by a stable connection.
   */
  maxConsecutiveAttempts?: number
  /** Login attempts of earlier processes (epoch ms), read from the state file. */
  initialAttempts?: number[]
}

/** public_strict reconnect ladder: at least 10 s after a kick, then 30 s, 2 min, 10 min. */
export const STRICT_RECONNECT_SCHEDULE_MS = [10_000, 30_000, 120_000, 600_000]

/**
 * Exponential backoff (30 s, 60 s, 120 s, ...) with at most N attempts per
 * rolling hour. When the hourly budget is used up the next attempt waits until
 * the oldest attempt leaves the window instead of retrying.
 */
export class ReconnectPolicy {
  private readonly attempts: number[] = []
  private ladder = 0
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly maxAttemptsPerWindow: number
  private readonly windowMs: number
  private readonly stableAfterMs: number
  private readonly schedule?: number[]
  private readonly maxConsecutiveAttempts?: number

  constructor(options: ReconnectPolicyOptions = {}) {
    this.schedule = options.schedule?.length ? options.schedule.map((ms) => Math.max(1_000, ms)) : undefined
    this.maxConsecutiveAttempts = options.maxConsecutiveAttempts
    this.baseDelayMs = options.baseDelayMs ?? 30_000
    this.maxDelayMs = options.maxDelayMs ?? 16 * 60_000
    this.maxAttemptsPerWindow = options.maxAttemptsPerWindow ?? 5
    this.windowMs = options.windowMs ?? 60 * 60_000
    this.stableAfterMs = options.stableAfterMs ?? 10 * 60_000
    for (const at of options.initialAttempts ?? []) if (Number.isFinite(at)) this.attempts.push(at)
    this.attempts.sort((a, b) => a - b)
  }

  /** Delay before the next attempt, measured from `now`. */
  nextDelay(now: number): number {
    while (this.attempts.length && now - this.attempts[0]! >= this.windowMs) this.attempts.shift()
    const backoff = this.schedule
      ? this.schedule[Math.min(this.ladder, this.schedule.length - 1)]!
      : Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** this.ladder)
    if (this.attempts.length < this.maxAttemptsPerWindow) return backoff
    const windowFreesAt = this.attempts[this.attempts.length - this.maxAttemptsPerWindow]! + this.windowMs
    return Math.max(backoff, windowFreesAt - now)
  }

  /** Record that an attempt is being made at `at`. */
  recordAttempt(at: number): void {
    this.attempts.push(at)
    this.ladder = Math.min(this.ladder + 1, 10)
  }

  /** A first login of this process: counts against the hourly budget, not the ladder. */
  recordWindowAttempt(at: number): void {
    this.attempts.push(at)
  }

  /** Attempts still inside the rolling window (persisted across processes). */
  windowAttempts(now: number): number[] {
    return this.attempts.filter((at) => now - at < this.windowMs)
  }

  /** The connection was up from `connectedAt` until `endedAt`. */
  recordConnectionEnded(connectedAt: number | undefined, endedAt: number): void {
    if (connectedAt != null && endedAt - connectedAt >= this.stableAfterMs) this.ladder = 0
  }

  /** True once the consecutive-attempt budget is used up (stop for good). */
  exhausted(): boolean {
    return this.maxConsecutiveAttempts !== undefined && this.ladder >= this.maxConsecutiveAttempts
  }

  /** Attempts made since the last stable connection. */
  consecutiveAttempts(): number {
    return this.ladder
  }

  attemptsInWindow(now: number): number {
    return this.attempts.filter((at) => now - at < this.windowMs).length
  }
}
