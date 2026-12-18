// yerler.md üretimi: MCP'nin SQLite dosyası (AGENT_DB) SALT-OKUNUR açılır, `locations` tablosu okunur.
// Şema: minecraft-agent-mcp/src/memory.ts (ensureSafetySchema → locations; exportLocationsMarkdown ile aynı biçim).
// Süpervizör MCP aracını (export_locations_markdown) kendisi çağıramadığı için bu yol kullanılır.
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { atomicWriteFileSync } from './atomic-write.js'

export interface Yer {
  name: string
  kind: string
  dimension: string
  x: number
  y: number
  z: number
  owner?: string
  note?: string
}

const TURLER: [string, string][] = [
  ['base', 'Üsler'],
  ['chest', 'Sandıklar / depolar'],
  ['farm', 'Çiftlikler'],
  ['portal', 'Portallar'],
  ['poi', 'Diğer yerler'],
]

/** SQLite'tan yerleri okur. Dosya yoksa null; tablo yoksa []. Kilitliyse en çok `zamanAsimiMs` bekler. */
export function yerleriOku(dbYolu: string, zamanAsimiMs = 1500): Yer[] | null {
  if (!fs.existsSync(dbYolu)) return null
  const db = new DatabaseSync(dbYolu, { readOnly: true, timeout: zamanAsimiMs })
  try {
    const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='locations'").get()
    if (!t) return []
    const rows = db
      .prepare('SELECT name, kind, dimension, x, y, z, owner, note FROM locations ORDER BY kind, name LIMIT 5000')
      .all() as Record<string, unknown>[]
    return rows.map((r) => ({
      name: String(r.name),
      kind: String(r.kind),
      dimension: String(r.dimension),
      x: Number(r.x),
      y: Number(r.y),
      z: Number(r.z),
      owner: r.owner == null ? undefined : String(r.owner),
      note: r.note == null ? undefined : String(r.note),
    }))
  } finally {
    db.close()
  }
}

const hucre = (v: unknown) => String(v ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()

export function yerlerMarkdown(yerler: Yer[], baslik = 'Yerler', zaman = new Date(), profil?: string): string {
  const satir = [
    `# ${baslik}`,
    '',
    `_MCP hafızasından üretildi (süpervizör, SQLite salt-okunur${profil ? `, profil: ${profil}` : ''}): ${zaman.toISOString()} · ${yerler.length} kayıt. ` +
      "Koordinatlar SQLite'tan gelir; bu dosyayı elle düzenleme, mark_location kullan. Koordinatlar oyun içi sohbete yazılmaz._",
    '',
  ]
  const bilinen = new Set(TURLER.map(([k]) => k))
  const gruplar: [string, string][] = [...TURLER]
  for (const y of yerler) if (!bilinen.has(y.kind)) (bilinen.add(y.kind), gruplar.push([y.kind, y.kind]))
  for (const [kind, ad] of gruplar) {
    const g = yerler.filter((y) => y.kind === kind)
    if (!g.length) continue
    satir.push(`## ${ad}`, '', '| Ad | Boyut | X | Y | Z | Sahibi | Not |', '|---|---|---|---|---|---|---|')
    for (const y of g) satir.push(`| ${hucre(y.name)} | ${hucre(y.dimension)} | ${y.x} | ${y.y} | ${y.z} | ${hucre(y.owner)} | ${hucre(y.note)} |`)
    satir.push('')
  }
  if (!yerler.length) satir.push('_Henüz kayıtlı yer yok._', '')
  return satir.join('\n')
}

/** Profil adına göre hedef dosya: gercek → yerler.md; diğerleri (test) → yerler-<profil>.md. */
export function yerlerDosyaAdi(profil: string): string {
  return profil === 'gercek' ? 'yerler.md' : `yerler-${profil.replace(/[^a-z0-9-]/gi, '')}.md`
}

/** Üretir ve atomik yazar. Değişiklik yoksa (zaman damgası hariç) yazmaz. */
export function yerlerDisaAktar(o: { dbYolu: string; hedef: string; profil?: string; zaman?: Date }):
  | { durum: 'yazildi' | 'degismedi'; sayi: number }
  | { durum: 'db_yok' } {
  const yerler = yerleriOku(o.dbYolu)
  if (yerler === null) return { durum: 'db_yok' }
  const md = yerlerMarkdown(yerler, 'Yerler', o.zaman ?? new Date(), o.profil)
  const govde = (s: string) => s.split('\n').filter((l) => !l.startsWith('_MCP hafızasından')).join('\n')
  let eski = ''
  try {
    eski = fs.readFileSync(o.hedef, 'utf8')
  } catch {}
  if (eski && govde(eski) === govde(md)) return { durum: 'degismedi', sayi: yerler.length }
  atomicWriteFileSync(o.hedef, md) // Görev 20 A40(2): rename kilit hatasında yeniden dener
  return { durum: 'yazildi', sayi: yerler.length }
}
