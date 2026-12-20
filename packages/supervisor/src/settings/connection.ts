// Görev 20 C01: the effective connection plan — ONE pure function that `mcmate start` (supervisor index.ts),
// `mcmate mcp` (tools/mcmate/mcp-launch.mjs, plugin mode) and `mcmate doctor` use, so the server, port and bot name
// the setup wizard saved (settings `server`) are the ones the MCP connects to.
//
// Open-source layout: settings.server overrides the base profile of bot/mcp-profiles.json (host, port, auth, user
// name, version, server rules profile, Microsoft token folder). A non-loopback host needs ALL of: the --real flag,
// server.ownerPermission confirmed for that host, the public_strict rules profile and a settings file to record the
// approval (the MCP real-server lock MCMATE_REAL_SERVER_PERMIT points at it). The private layout keeps the profile-only
// behaviour ('gercek' profile + bot/GERCEK-IZIN.txt) unless MCMATE_SETTINGS_SERVER=1.
// Old behaviour in the open-source layout (profile only, settings.server ignored): MCMATE_PROFILE_ONLY=1.
import path from 'node:path'
import { BILINMIYOR, ProfilHatasi, isForbiddenAccount, profilYollariniCoz, selectProfile, type McpProfilDosyasi, type ProfilSecimi } from '../config.js'
import { isOssLayout } from './paths.js'

/** settings.server (parsed or raw config.json). */
export interface ServerTarget {
  host?: string
  port?: number
  version?: string
  auth?: string
  profile?: string
  username?: string
  microsoftLogin?: { cacheDir?: string }
  ownerPermission?: { confirmed?: boolean; host?: string; port?: number }
}

export interface ConnectionPlanInput {
  profiles: McpProfilDosyasi
  /** settings.server; null/undefined → the profile alone. */
  server?: ServerTarget | null
  /** --real (--gercek). */
  real: boolean
  /** Apply settings.server (useSettingsServerDefault). */
  useSettingsServer: boolean
  /** Package root: relative profile paths resolve against it. */
  root: string
  /**
   * Install root (the checkout; `mcmate login` resolves the Microsoft cache folder against it). Default: the parent of
   * `root` when `root` is the open-source `packages/` folder, else `root`.
   */
  installRoot?: string
  /** Explicit base profile name (plugin `--profile`); default: the file's `varsayilan`. */
  profile?: string
  /** Settings file that holds server.ownerPermission; required for a remote target (MCP lock file). */
  approvalFile?: string
  /** Learned in-game name (the name file, config.ts oyunAdiDosyasi); checked for Microsoft accounts on a remote target. */
  botName?: string
  /** Private 'gercek' profile: legacy approval file and its existence check (selectProfile defaults). */
  legacyApprovalFile?: string
  exists?: (p: string) => boolean
  env?: NodeJS.ProcessEnv
}

export interface ConnectionPlan extends ProfilSecimi {
  source: 'profile' | 'settings'
  host: string
  port: string
  username: string
  remote: boolean
}

export function isLoopbackHost(host: string | undefined): boolean {
  const v = String(host ?? '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return v === 'localhost' || v === '::1' || /^127(?:\.\d{1,3}){3}$/.test(v)
}

/** Open-source layout applies settings.server; private only with MCMATE_SETTINGS_SERVER=1; MCMATE_PROFILE_ONLY=1 never. */
/**
 * Görev 40 (Codex 9 E02): the one rule for a recorded owner permission, used by the connection plan, `mcmate doctor`
 * and `mcmate start` (the CLI loads this compiled file). The permission belongs to a target: host + port.
 *   'ok'       confirmed for exactly this host and port: `mcmate start` may imply --real
 *   'unbound'  confirmed, but the record does not name the whole target (older settings: no host or no port); an
 *              explicit --real still connects, nothing is implied: confirm again (`mcmate setup` or `--real`)
 *   'mismatch' confirmed for another host or port: never valid, not even with --real
 *   'none'     not confirmed
 * `port`: the port that will be used (default: server.port, else 25565).
 */
export type OwnerPermissionStatus = 'ok' | 'unbound' | 'mismatch' | 'none'
export const DEFAULT_MC_PORT = 25565
export function ownerPermissionStatus(server: ServerTarget | null | undefined, port?: number | string): OwnerPermissionStatus {
  const p = server?.ownerPermission
  if (!p || typeof p !== 'object' || p.confirmed !== true) return 'none'
  const host = String(server?.host ?? '').trim().toLowerCase()
  const usePort = Number(port ?? server?.port ?? DEFAULT_MC_PORT)
  const hasHost = typeof p.host === 'string' && p.host.trim() !== ''
  const hasPort = p.port !== undefined && p.port !== null
  if (hasHost && String(p.host).trim().toLowerCase() !== host) return 'mismatch'
  if (hasPort && Number(p.port) !== usePort) return 'mismatch'
  return hasHost && hasPort ? 'ok' : 'unbound'
}

export function useSettingsServerDefault(oss: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MCMATE_PROFILE_ONLY === '1') return false
  return oss || env.MCMATE_SETTINGS_SERVER === '1'
}

const view = (p: ProfilSecimi, source: ConnectionPlan['source']): ConnectionPlan => {
  const host = p.env.MINECRAFT_HOST ?? '127.0.0.1'
  return { ...p, source, host, port: p.env.MINECRAFT_PORT ?? '25565', username: p.env.MINECRAFT_USERNAME ?? '', remote: !isLoopbackHost(host) }
}

/** Görev 27: the default Microsoft cache key of `mcmate login` (tools/mcmate/ms-login.mjs DEFAULT_USER_KEY). */
export const MS_DEFAULT_USER_KEY = 'mcmate-bot'
/** Cache folder override shared with `mcmate login` (tools/mcmate/ms-login.mjs MS_CACHE_ENV). */
export const MS_CACHE_ENV = 'MCMATE_MS_CACHE_DIR'

/** `root` is the package root; the install root is its parent in the open-source layout. */
export function installRootOf(root: string, exists?: (p: string) => boolean): string {
  const up = path.dirname(root)
  return path.basename(root) === 'packages' && isOssLayout(up, exists) ? up : root
}

/**
 * Görev 27: where `mcmate login` (tools/mcmate/ms-login.mjs resolveMsPaths) writes the Microsoft token cache, and the
 * key it names the files with. The MCP opens the cache with Authflow(MINECRAFT_USERNAME, MINECRAFT_PROFILES_FOLDER)
 * (minecraft-protocol src/client/microsoftAuth.js), so the plan hands it exactly these two values. Before this the plan
 * set the folder only for an explicit `server.microsoftLogin.cacheDir` (resolved against packages/, not the checkout)
 * and kept the profile's user name, so a fresh open-source install never found the cache it had just logged in to.
 * Folder: MCMATE_MS_CACHE_DIR > server.microsoftLogin.cacheDir > data/ms-cache; relative → against the install root.
 * Key: server.username when set, else MS_DEFAULT_USER_KEY.
 */
export function msLoginCache(server: ServerTarget, installRoot: string, env: NodeJS.ProcessEnv = process.env): { folder: string; userKey: string } {
  const raw = env[MS_CACHE_ENV]?.trim() || server.microsoftLogin?.cacheDir || path.join('data', 'ms-cache')
  return {
    folder: path.isAbsolute(raw) ? raw : path.resolve(installRoot, raw),
    userKey: typeof server.username === 'string' && server.username ? server.username : MS_DEFAULT_USER_KEY,
  }
}

const safeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'server'

/** The effective connection plan. Throws ProfilHatasi (with a code) when the target is refused. Nothing is written. */
export function connectionPlan(i: ConnectionPlanInput): ConnectionPlan {
  const env = i.env ?? process.env
  const srv = i.server && typeof i.server === 'object' ? i.server : null
  if (!i.useSettingsServer || !srv) {
    if (i.real && !i.profiles.profiller?.gercek)
      throw new ProfilHatasi("--real: no 'gercek' profile and no `server` in the settings (run `mcmate setup` to save the server)", 'NO_PROFILE')
    const dosya = i.profile ? { ...i.profiles, varsayilan: i.profile } : i.profiles
    return view(selectProfile(dosya, { gercek: i.real, izinDosyasi: i.legacyApprovalFile, exists: i.exists, botAdi: i.botName, kok: i.root }), 'profile')
  }
  let baseName = i.profile || i.profiles.varsayilan || 'yerel'
  if (baseName === 'gercek') baseName = 'yerel'
  const base = i.profiles.profiller?.[baseName]
  if (!base) throw new ProfilHatasi(`Profil bulunamadı: ${baseName}`, 'NO_PROFILE')
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') throw new ProfilHatasi(`Profil değeri metin olmalı: ${k}`)
    out[k] = v
  }
  const host = (srv.host ?? '').trim() || '127.0.0.1'
  const sameHost = host.toLowerCase() === (base.MINECRAFT_HOST ?? '').toLowerCase()
  const port = srv.port !== undefined ? String(srv.port) : sameHost && base.MINECRAFT_PORT ? base.MINECRAFT_PORT : '25565'
  const auth = srv.auth === 'microsoft' ? 'microsoft' : 'offline'
  const remote = !isLoopbackHost(host)
  out.MINECRAFT_HOST = host
  out.MINECRAFT_PORT = port
  out.MINECRAFT_AUTH = auth
  if (srv.username) out.MINECRAFT_USERNAME = srv.username
  if (srv.version) out.MINECRAFT_VERSION = srv.version
  if (auth === 'microsoft' && env.MCMATE_MS_CACHE_LEGACY !== '1') {
    // Görev 27: the folder and key `mcmate login` used (msLoginCache). Old behaviour: MCMATE_MS_CACHE_LEGACY=1.
    const ms = msLoginCache(srv, i.installRoot ?? installRootOf(i.root), env)
    out.MINECRAFT_PROFILES_FOLDER = ms.folder
    out.MINECRAFT_USERNAME = ms.userKey
  } else if (srv.microsoftLogin?.cacheDir) out.MINECRAFT_PROFILES_FOLDER = srv.microsoftLogin.cacheDir
  const rules = srv.profile === 'local' || srv.profile === 'public_strict' ? srv.profile : remote ? 'public_strict' : (base.SERVER_PROFILE ?? 'local')
  out.SERVER_PROFILE = rules
  // Another world → its own place memory (the base profile's database belongs to the base server).
  if (out.AGENT_DB && !(sameHost && port === (base.MINECRAFT_PORT ?? '25565')))
    out.AGENT_DB = out.AGENT_DB.replace(/[^\\/]+$/, `agent-${safeName(host)}-${port}.sqlite`)
  let izinDosyasi: string | undefined
  if (remote) {
    if (!i.real) throw new ProfilHatasi(`REMOTE_NEEDS_REAL: ${host} is not a local server; start with --real`, 'REMOTE_NEEDS_REAL')
    // Görev 40 (E02): explicit --real accepts a confirmed record that names this target or no full target (older
    // settings); a record for another host or port never counts.
    const perm = ownerPermissionStatus(srv, port)
    if (perm === 'mismatch')
      throw new ProfilHatasi(`OWNER_PERMISSION: the recorded owner permission is for another server, not ${host}:${port}; confirm again (mcmate setup)`, 'OWNER_PERMISSION')
    if (perm === 'none')
      throw new ProfilHatasi(`OWNER_PERMISSION: the server owner's permission for ${host} is not recorded (mcmate setup)`, 'OWNER_PERMISSION')
    if (!i.approvalFile) throw new ProfilHatasi(`OWNER_PERMISSION: no settings file records the permission for ${host}`, 'OWNER_PERMISSION')
    if (rules !== 'public_strict') throw new ProfilHatasi(`NOT_STRICT: a remote server needs server.profile public_strict (or auto), not ${rules}`, 'NOT_STRICT')
    if (auth === 'microsoft') {
      if (i.botName === BILINMIYOR && env.MCMATE_REQUIRE_GAME_NAME !== '0')
        throw new ProfilHatasi('OYUN_ADI_YOK: the in-game name of the Microsoft account is not known yet (mcmate login first)', 'OYUN_ADI_YOK')
      if (isForbiddenAccount(i.botName)) throw new ProfilHatasi("FORBIDDEN_ACCOUNT: the learned in-game name is the owner's own account", 'FORBIDDEN_ACCOUNT')
    }
    izinDosyasi = i.approvalFile
  }
  if (isForbiddenAccount(out.MINECRAFT_USERNAME)) throw new ProfilHatasi('FORBIDDEN_ACCOUNT: the bot user name is a forbidden account', 'FORBIDDEN_ACCOUNT')
  const ad = remote ? 'gercek' : baseName
  return view({ ad, komut: i.profiles.komut, ...profilYollariniCoz(i.profiles.argumanlar, out, i.root), ...(izinDosyasi ? { izinDosyasi } : {}) }, 'settings')
}
