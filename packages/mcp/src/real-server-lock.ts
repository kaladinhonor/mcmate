// Real-server lock inside the MCP (A06-8). The supervisor only sets
// MCMATE_REAL_SERVER_PERMIT (older name MCAI_GERCEK_IZIN) after its own `--gercek` flag and the owner-created
// bot/GERCEK-IZIN.txt check; live tests, the agent CLI or a profile typo
// (MINECRAFT_HOST) must never reach a public server on their own. Loopback
// hosts are exempt (local test server).

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isForbiddenAccount } from './account-lock.js'
import { repoRoot } from './patch-integrity.js'
import { dataRoot, isPackagedCode } from './knowledge/paths.js'

/**
 * Default permission file (MCMATE_REAL_SERVER_PERMIT=1): bot/GERCEK-IZIN.txt beside this package. Görev 30: the owner creates
 * it, so a packaged install (npm/npx) looks in its data root instead (`<data root>/bot/GERCEK-IZIN.txt`, the same file
 * the supervisor's GERCEK_IZIN_FILE names there), never in the package folder.
 */
export function defaultPermissionFile(env: NodeJS.ProcessEnv = process.env, packaged = isPackagedCode(), pkgDir = repoRoot): string {
  return packaged ? join(dataRoot(env, pkgDir), 'bot', 'GERCEK-IZIN.txt') : resolve(pkgDir, '..', 'bot', 'GERCEK-IZIN.txt')
}

export const DEFAULT_PERMISSION_FILE = defaultPermissionFile()

export function isLoopbackHost(host: string | undefined): boolean {
  const value = String(host ?? '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return value === 'localhost' || value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value)
}

export interface LockDenial { code: 'REAL_SERVER_LOCKED' | 'FORBIDDEN_ACCOUNT'; message: string }

/**
 * MCMATE_REAL_SERVER_PERMIT is the path of the permission file (or 1/true for the
 * default bot/GERCEK-IZIN.txt); the file must exist at connect time.
 * Gorev 31: the older name MCAI_GERCEK_IZIN is read when the new one is not set. The supervisor blanks both names
 * outside its real-server path, so either name set to an empty value keeps the lock closed (fail closed: a value under
 * the other name cannot open it).
 */
export function realServerPermit(env: NodeJS.ProcessEnv = process.env): string {
  const values = [env.MCMATE_REAL_SERVER_PERMIT, env.MCAI_GERCEK_IZIN].filter((v): v is string => v !== undefined)
  if (values.some((v) => !v.trim())) return ''
  return values[0]?.trim() ?? ''
}

export function realServerLockDenial(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync, defaultFile = DEFAULT_PERMISSION_FILE): LockDenial | undefined {
  const host = env.MINECRAFT_HOST ?? '127.0.0.1'
  if (isLoopbackHost(host)) return undefined
  const raw = realServerPermit(env)
  if (!raw) {
    return { code: 'REAL_SERVER_LOCKED', message: `REAL_SERVER_LOCKED: MINECRAFT_HOST=${host} is not a loopback address and MCMATE_REAL_SERVER_PERMIT is not set; only the supervisor's --gercek path may connect to a real server` }
  }
  const file = ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase()) ? defaultFile : resolve(raw)
  if (!exists(file)) {
    return { code: 'REAL_SERVER_LOCKED', message: `REAL_SERVER_LOCKED: permission file ${file} does not exist (the owner creates it)` }
  }
  return undefined
}

/** Every auth mode: the configured name must not be a forbidden account (offline servers too). */
export function forbiddenUsernameDenial(username: string | undefined, forbidden: string[]): LockDenial | undefined {
  if (!isForbiddenAccount(username, forbidden)) return undefined
  return { code: 'FORBIDDEN_ACCOUNT', message: `FORBIDDEN_ACCOUNT: MINECRAFT_USERNAME "${username}" is on FORBIDDEN_ACCOUNTS (the owner's account); not connecting` }
}
