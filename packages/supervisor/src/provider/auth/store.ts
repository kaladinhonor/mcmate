// Local secrets store location for subscription logins (TASARIM §19, §20.B).
// One JSON file, owner-only permissions (SecretsStore in chatgpt.ts), git-ignored `secrets/` folder of the install
// root. MCMATE_SECRETS_FILE overrides the path (tests, containers). Values are never logged; status helpers only
// report presence.
import path from 'node:path'
import { rootDir } from '../../settings/paths.js'

export { SecretsStore } from './chatgpt.js'

export const SECRETS_DIR_NAME = 'secrets'
export const SECRETS_FILE_NAME = 'subscriptions.json'

/** `<root>/secrets/subscriptions.json`, or MCMATE_SECRETS_FILE (resolved against the root when relative). */
export function defaultSecretsFile(env: NodeJS.ProcessEnv = process.env, root: string = rootDir(env)): string {
  const e = env.MCMATE_SECRETS_FILE?.trim()
  if (e) return path.resolve(root, e)
  return path.join(root, SECRETS_DIR_NAME, SECRETS_FILE_NAME)
}

/** Secrets keys per subscription login. */
export const SECRETS_KEYS = Object.freeze({ chatgpt: 'chatgpt', copilot: 'github-copilot' })
