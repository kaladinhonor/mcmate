// Gorev 13: the Microsoft sign-in title must match the one the cached tokens were issued to.
//
// tools/ms-login.cjs signs in as the official Minecraft Java (PC launcher) client with Xbox title
// authentication off (that client gets 403 on title auth). minecraft-protocol falls back to the Nintendo
// Switch title when `authTitle` is not given, so the bot used the cached Minecraft token for its first ~24 h
// and would then try to refresh a Java-issued Live token as the Switch client (expected: AUTH_REQUIRED and
// stopped_auth_required on the real server). The bot now passes the same title as the login tool.
// MCAI_MS_BASLIK=switch / MCMATE_MS_TITLE=switch keep the old Switch title on both sides (the login tools read them).

import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

export interface MsTitleOptions {
  authTitle: string
  deviceType: string
  flow: 'live'
  /** false: no Xbox title token (Java client); true: title token (Switch). */
  doTitleAuth: boolean
  title: 'java' | 'switch'
}

export function msTitleOptions(env: NodeJS.ProcessEnv = process.env, titles?: Record<string, string>): MsTitleOptions {
  const t = titles ?? (nodeRequire('prismarine-auth') as { Titles: Record<string, string> }).Titles
  // MCMATE_MS_TITLE: tools/mcmate/ms-login.mjs (Gorev 14); MCAI_MS_BASLIK: tools/ms-login.cjs. Both default to java.
  if ((env.MCMATE_MS_TITLE || env.MCAI_MS_BASLIK || 'java').trim().toLowerCase() === 'switch') {
    return { authTitle: t.MinecraftNintendoSwitch!, deviceType: 'Nintendo', flow: 'live', doTitleAuth: true, title: 'switch' }
  }
  return { authTitle: t.MinecraftJava!, deviceType: 'Win32', flow: 'live', doTitleAuth: false, title: 'java' }
}

/**
 * minecraft-protocol creates `client.authflow` synchronously inside createClient (before its first await), and
 * prismarine-auth reads `doTitleAuth` only when the cached Minecraft token has to be renewed. Setting it right
 * after createBot therefore covers every refresh.
 */
export function applyMsTitleToClient(client: { authflow?: { doTitleAuth?: boolean } } | undefined, options: MsTitleOptions): boolean {
  if (!client?.authflow) return false
  client.authflow.doTitleAuth = options.doTitleAuth
  return true
}
