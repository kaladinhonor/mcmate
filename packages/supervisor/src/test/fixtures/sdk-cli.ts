// Shared helpers of the contract tests that start the REAL Agent SDK CLI (bundled Claude Code binary) against
// loopback fakes. No network, no real key.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

/**
 * Why a real-SDK test must be skipped, or false when it can run.
 *
 * Release fix 26 (B3): an unresolved platform package used to mean "run anyway"; the SDK then failed at once and the
 * test hung until its timeout. It is now an explicit skip with the reason in the test output.
 * MCMATE_SKIP_SDK_IT=1 skips on purpose (machines without the binary, quick local runs).
 *
 * MCMATE_TEST_REQUIRE_BUILD=1 (release and CI runs): a missing binary is an ERROR, not a skip. These tests are the
 * only header-level proof of which login the Claude child uses; a release run that silently skips them proves
 * nothing. The deliberate MCMATE_SKIP_SDK_IT=1 still skips.
 */
export function sdkCliSkipReason(env: NodeJS.ProcessEnv = process.env, target: { platform?: string; arch?: string } = {}): string | false {
  if (env.MCMATE_SKIP_SDK_IT === '1') return 'MCMATE_SKIP_SDK_IT=1'
  const req = createRequire(import.meta.url)
  // `target` is for the test of this function (a platform that has no package).
  const platform = target.platform ?? process.platform
  const bin = platform === 'win32' ? 'claude.exe' : 'claude'
  const base = `@anthropic-ai/claude-agent-sdk-${platform}-${target.arch ?? process.arch}`
  // Linux ships two builds (glibc and musl); either one is enough.
  const candidates = platform === 'linux' ? [base, `${base}-musl`] : [base]
  const tried: string[] = []
  for (const pkg of candidates) {
    let dir: string
    try {
      dir = path.dirname(req.resolve(`${pkg}/package.json`))
    } catch {
      tried.push(`${pkg}: not installed`)
      continue
    }
    if (fs.existsSync(path.join(dir, bin))) return false
    tried.push(`${pkg}: ${bin} not found`)
  }
  const reason = `Agent SDK CLI binary is not available (${tried.join('; ')})`
  if (env.MCMATE_TEST_REQUIRE_BUILD === '1')
    throw new Error(`${reason}. MCMATE_TEST_REQUIRE_BUILD=1 does not allow skipping the real-CLI tests: install the dependencies (npm ci) or set MCMATE_SKIP_SDK_IT=1 on purpose.`)
  return reason
}

/** A throw-away OS profile that holds a FAKE Claude subscription login. See fakeLoginProfile(). */
export interface FakeLoginProfile {
  /** The profile folder (stands in for the user's home folder). */
  dir: string
  /** The fake access token, to compare a caught header against. Never print it. */
  token: string
  /** HOME / USERPROFILE / APPDATA / LOCALAPPDATA of a child that runs "as" this profile. */
  env: Record<string, string>
}

/**
 * Why a fake file login cannot be used on this platform, or false. macOS keeps the Claude login in the Keychain:
 * a file in a temp profile does not stand in for it, and the user's real entry must not be touched by a test.
 */
export function fakeLoginSkipReason(platform: NodeJS.Platform = process.platform): string | false {
  return platform === 'darwin' ? 'macOS keeps the Claude login in the Keychain; a fake file login cannot stand in for it' : false
}

/**
 * Creates a temp profile with a made-up `claudeAiOauth` login in `.claude/.credentials.json` (the place the CLI
 * reads on Windows and Linux). With HOME / USERPROFILE pointed here a Claude child has "another login" to fall back
 * to, so a test can show which credential it really sends, on any machine, without reading the user's own profile.
 * Every value is generated here at run time; nothing is a real credential and nothing is valid for any service.
 */
export function fakeLoginProfile(): FakeLoginProfile {
  const dir = sdkTempDir('g26-fake-profile-')
  const fake = (kind: string, fill: string) => `${['sk', 'ant', kind].join('-')}-fakeG26${fill.repeat(80)}`
  const token = fake('oat01', 'A')
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true })
  const login = { accessToken: token, refreshToken: fake('ort01', 'B'), expiresAt: Date.now() + 365 * 86_400_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }
  fs.writeFileSync(path.join(dir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: login }))
  const env = { HOME: dir, USERPROFILE: dir, APPDATA: path.join(dir, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(dir, 'AppData', 'Local') }
  return { dir, token, env }
}

/** Fresh temp folder (isolated CLAUDE_CONFIG_DIR, working directory, ...). */
export function sdkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Removes a temp folder; the CLI child may still hold a file for a moment on Windows. */
export function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    /* temp folder: the OS cleans it up */
  }
}
