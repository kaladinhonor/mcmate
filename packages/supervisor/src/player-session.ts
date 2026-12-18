// Görev 21 EK 4: oyuncu oturum kimliği diskte (.runtime/player-session.json, atomik yazım). Süreç yeniden başlayınca
// aynı SDK oturumu resume edilir. Süpervizörün mevcut korumaları aynen kalır (art arda 3 açılamama → oturum_sifirla,
// sonuçla sayaç sıfırlanır, privacy.persistModelTranscripts=false → resume yok); bu modül yalnız başlangıç kararını verir:
//  - kayıt yok / bozuk / başka çalışma klasörü ya da model → yeni oturum,
//  - transkript (çocuğun profilinde <profil>/.claude/projects/*/<id>.jsonl) yok → yeni oturum (silinmiş/temizlenmiş),
//  - transkript `enCokBayt`'ı aşıyor → yeni oturum (büyük/bozuk transkript döngüsü ve yavaş açılış yok).
// Kayıt son kümülatif total_cost_usd ve modelUsage'ı da tutar: SDK resume edilen oturumda toplamı transkriptten sürdürür,
// süpervizörün fark sayaçları bu tabandan başlamazsa önceki sürecin harcaması bütçede ikinci kez sayılırdı.
//
// Release fix 26:
//  - B1 layer 2: a key / gateway player keeps its transcripts in the isolated Claude config folder
//    (`<configDir>/projects`), not in the OS profile. The transcript lookup takes that folder.
//  - Y14: the record (v2) carries a digest of the context the session was created under (server, bot, owner,
//    provider, login mode, static system prompt, ...). A different context starts a new session ('baglam_farkli'):
//    the SDK reuses the stored conversation, and with it the stored system prompt, on resume. A v1 record has no digest
//    and therefore starts one new session. Rollback: MCMATE_SESSION_CONTEXT_CHECK=0.
//  - A record that exists but cannot be used is reported (`kayitSorunu`) instead of looking like "no record".
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'

export const OTURUM_DOSYASI_ADI = 'player-session.json'
/** Gerçek bot transkriptleri (61 dosya, 17.12): p50 509 KB, p90 2,3 MB, en büyük 3,6 MB. */
export const TRANSKRIPT_VARSAYILAN_MB = 8

export interface OyuncuOturumKaydi {
  /** 1: written before release fix 26 (no context digest). 2: current. */
  v: 1 | 2
  sessionId: string
  cwd: string
  model: string
  savedAt: string
  /** Son result'taki kümülatif total_cost_usd (resume tabanı). */
  totalCostUsd?: number
  /** Son result'taki kümülatif modelUsage (resume tabanı). */
  modelUsage?: Record<string, unknown>
  /** v2: sha256 digest of the context the session was created under (sessionContextDigest). Absent: unknown context. */
  baglam?: string
  /** v2: short per-field digests of the same context; only used to name the changed fields in the log. */
  baglamAlanlari?: Record<string, string>
}

/** Yalnız UUID benzeri kimlik (transkript yolu araması için; yol enjeksiyonu yok). */
export const OTURUM_KIMLIGI = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/

// ---- Y14: session context ----

/**
 * What a stored player session is bound to. Every value is a plain name, host or digest: no key, no token and no
 * per-start value (session start time, gateway port) belongs here.
 */
export interface SessionContext {
  /** MCP profile name ('yok' without an MCP). */
  profile: string
  serverHost: string
  serverPort: string
  botName: string
  /** Owner's Minecraft name. */
  ownerName: string
  /** roles.player.provider id. */
  provider: string
  adapter: string
  /** Login mode of the player's provider (claude-login, api-key, ...). */
  auth: string
  /** Host of the model endpoint (urlHost); '' for the default endpoint. */
  baseUrlHost: string
  /** Claude config folder of the player child; '' for the OS profile's own folder. */
  configDir: string
  /** sha256 of the static part of the system prompt (the part before the dynamic boundary). */
  promptDigest: string
}

export interface SessionContextDigest {
  digest: string
  fields: Record<string, string>
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
const DIGEST = /^[0-9a-f]{64}$/

/** Old behaviour (resume decided by folder + model + transcript only): MCMATE_SESSION_CONTEXT_CHECK=0. */
export function sessionContextCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCMATE_SESSION_CONTEXT_CHECK !== '0'
}

/**
 * Host part of an endpoint URL for the context ('' when not set). User info, path and query never enter the digest,
 * so a token embedded in a URL cannot end up in it; an unparsable value is reduced to a fixed marker.
 * `port: false` drops the port (loopback gateways listen on a new port at every start).
 */
export function urlHost(url: string | undefined, o: { port?: boolean } = {}): string {
  const u = url?.trim()
  if (!u) return ''
  try {
    const p = new URL(u)
    return (o.port === false ? p.hostname : p.host).toLowerCase()
  } catch {
    return 'invalid-url'
  }
}

/** Digest of the canonical JSON of the context (keys sorted, values as strings) plus a short digest per field. */
export function sessionContextDigest(c: SessionContext): SessionContextDigest {
  const pairs = Object.keys(c)
    .sort()
    .map((k) => [k, String((c as unknown as Record<string, unknown>)[k] ?? '')] as [string, string])
  const fields: Record<string, string> = {}
  for (const [k, v] of pairs) fields[k] = sha256(`${k}\n${v}`).slice(0, 12)
  return { digest: sha256(JSON.stringify(pairs)), fields }
}

/** Names of the context fields that differ between a stored record and the current context (for the log line). */
function changedFields(k: OyuncuOturumKaydi, now: SessionContextDigest | null): string[] {
  if (k.v === 1) return ['record-v1']
  if (!now) return ['context-unknown']
  if (!k.baglam) return ['record-without-context']
  const old = k.baglamAlanlari ?? {}
  const out = [...new Set([...Object.keys(now.fields), ...Object.keys(old)])].filter((f) => old[f] !== now.fields[f]).sort()
  return out.length ? out : ['digest']
}

// ---- record ----

/** Why an existing record file cannot be used (a missing file is not a problem). */
export type KayitSorunu = 'unreadable' | 'corrupt' | 'invalid-shape'

/** Reads the record and says why an existing file was rejected. A missing file: `{ kayit: null }`. */
export function oturumKaydiDurumu(file: string): { kayit: OyuncuOturumKaydi | null; sorun?: KayitSorunu } {
  let metin: string
  try {
    metin = fs.readFileSync(file, 'utf8')
  } catch (e) {
    // ENOTDIR: a parent of the path is not a folder, so there is no such file either.
    const kod = (e as NodeJS.ErrnoException)?.code
    return kod === 'ENOENT' || kod === 'ENOTDIR' ? { kayit: null } : { kayit: null, sorun: 'unreadable' }
  }
  let o: any
  try {
    o = JSON.parse(metin)
  } catch {
    return { kayit: null, sorun: 'corrupt' }
  }
  if (!o || typeof o !== 'object' || (o.v !== 1 && o.v !== 2) || typeof o.sessionId !== 'string' || !OTURUM_KIMLIGI.test(o.sessionId) || typeof o.cwd !== 'string' || typeof o.model !== 'string')
    return { kayit: null, sorun: 'invalid-shape' }
  // A digest of the wrong shape counts as "no digest": the context check then refuses the resume.
  if (o.v === 1 || typeof o.baglam !== 'string' || !DIGEST.test(o.baglam)) delete o.baglam
  if (!o.baglam || !o.baglamAlanlari || typeof o.baglamAlanlari !== 'object' || Array.isArray(o.baglamAlanlari)) delete o.baglamAlanlari
  return { kayit: o as OyuncuOturumKaydi }
}

export function oturumKaydiOku(file: string): OyuncuOturumKaydi | null {
  return oturumKaydiDurumu(file).kayit
}

/**
 * Writes the record (v2, atomic). Returns false, writing nothing, when the session id does not have the expected
 * shape (the caller reports it: such a session cannot be resumed). Throws when the file cannot be written.
 */
export function oturumKaydiYaz(file: string, k: Omit<OyuncuOturumKaydi, 'v' | 'savedAt'>, now = new Date()): boolean {
  if (!OTURUM_KIMLIGI.test(k.sessionId)) return false
  const kayit: OyuncuOturumKaydi = { ...k, v: 2, savedAt: now.toISOString() }
  if (!kayit.baglam || !DIGEST.test(kayit.baglam)) {
    delete kayit.baglam
    delete kayit.baglamAlanlari
  }
  atomicWriteFileSync(file, `${JSON.stringify(kayit)}\n`)
  return true
}

/** Deletes the record. Returns null when the file is gone, else the error text (the stale record is still there). */
export function oturumKaydiSil(file: string): string | null {
  try {
    fs.rmSync(file, { force: true })
    return null
  } catch (e) {
    return String((e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e)
  }
}

/**
 * Çocuk sürecin transkript boyutu (bayt); bulunamazsa null.
 * `configDir` (CLAUDE_CONFIG_DIR of the child, release fix 26 B1): transcripts are in `<configDir>/projects`.
 * Without it: the OS profile's `<profilDir>/.claude/projects` (subscription login).
 */
export function transkriptBoyutu(sessionId: string, profilDir: string, configDir?: string): number | null {
  if (!OTURUM_KIMLIGI.test(sessionId)) return null
  const kok = configDir ? path.join(configDir, 'projects') : path.join(profilDir, '.claude', 'projects')
  let dizinler: string[]
  try {
    dizinler = fs.readdirSync(kok)
  } catch {
    // No such folder (or not readable): no transcript to resume from. The caller logs 'transkript_yok'.
    return null
  }
  for (const d of dizinler) {
    try {
      const st = fs.statSync(path.join(kok, d, `${sessionId}.jsonl`))
      if (st.isFile()) return st.size
    } catch {
      // Not in this project folder: look in the next one.
    }
  }
  return null
}

export type DevamNedeni = 'tamam' | 'kayit_yok' | 'cwd_farkli' | 'model_farkli' | 'baglam_farkli' | 'transkript_yok' | 'transkript_buyuk'

export interface DevamKarari {
  neden: DevamNedeni
  /** Yalnız neden 'tamam' iken. */
  kayit?: OyuncuOturumKaydi
  bayt?: number
  /** neden 'kayit_yok' and the file exists: why it was rejected. */
  kayitSorunu?: KayitSorunu
  /** neden 'baglam_farkli': names of the context fields that changed (never their values). */
  degisen?: string[]
}

export interface DevamSecenekleri {
  cwd: string
  model: string
  profilDir: string
  /** CLAUDE_CONFIG_DIR of the player child (undefined: the OS profile's own folder). */
  configDir?: string
  enCokBayt: number
  /**
   * Y14: current context. undefined: no context check (MCMATE_SESSION_CONTEXT_CHECK=0 and callers from before the
   * check). null: the check is on but the context could not be worked out; no record is resumed then (fail closed).
   */
  baglam?: SessionContextDigest | null
}

/** Başlangıçta resume edilecek oturum (yoksa neden). */
export function devamKarari(file: string, o: DevamSecenekleri): DevamKarari {
  const d = oturumKaydiDurumu(file)
  const k = d.kayit
  if (!k) return { neden: 'kayit_yok', ...(d.sorun ? { kayitSorunu: d.sorun } : {}) }
  if (path.resolve(k.cwd).toLowerCase() !== path.resolve(o.cwd).toLowerCase()) return { neden: 'cwd_farkli' }
  if (k.model !== o.model) return { neden: 'model_farkli' }
  if (o.baglam !== undefined && (!o.baglam || !k.baglam || k.baglam !== o.baglam.digest)) return { neden: 'baglam_farkli', degisen: changedFields(k, o.baglam) }
  const bayt = transkriptBoyutu(k.sessionId, o.profilDir, o.configDir)
  if (bayt === null) return { neden: 'transkript_yok' }
  if (o.enCokBayt > 0 && bayt > o.enCokBayt) return { neden: 'transkript_buyuk', bayt }
  return { neden: 'tamam', kayit: k, bayt }
}
