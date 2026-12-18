// Minimal .tar / .tar.gz reader for GitHub codeload tarballs (ustar + pax 'g'/'x' headers + GNU 'L' long names).
import zlib from 'node:zlib'

export interface TarEntry { path: string; type: 'file' | 'dir' | 'other'; size: number; data: Buffer }

const BLOCK = 512
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024

function readString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8')
}

function readOctal(buf: Buffer, start: number, len: number, field: string, offset: number): number {
  const first = buf[start] ?? 0
  if (first & 0x80) throw new Error(`TAR_UNSUPPORTED_BASE256 ${field} at offset ${offset} (entries larger than 8 GiB are not supported)`)
  const text = readString(buf, start, len).trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`TAR_BAD_NUMBER ${field}='${text}' at offset ${offset}`)
  return parseInt(text, 8)
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = offset; i < offset + BLOCK; i++) if (buf[i] !== 0) return false
  return true
}

function checksumOk(buf: Buffer, offset: number): boolean {
  const stored = readOctal(buf, offset + 148, 8, 'chksum', offset)
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < BLOCK; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : (buf[offset + i] ?? 0)
    unsigned += b
    signed += b > 127 ? b - 256 : b
  }
  return stored === unsigned || stored === signed
}

/** Parses pax records ("<len> key=value\n"). */
function parsePax(data: Buffer, offset: number): Map<string, string> {
  const out = new Map<string, string>()
  let pos = 0
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos)
    if (space < 0) break
    const len = parseInt(data.subarray(pos, space).toString('ascii'), 10)
    if (!Number.isFinite(len) || len <= 0 || pos + len > data.length) throw new Error(`TAR_BAD_PAX record at offset ${offset}`)
    const record = data.subarray(space + 1, pos + len).toString('utf8').replace(/\n$/, '')
    const eq = record.indexOf('=')
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1))
    pos += len
  }
  return out
}

function normalizePath(raw: string): string {
  const p = raw.replace(/\\/g, '/')
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) throw new Error(`TAR_UNSAFE_PATH absolute path '${raw}'`)
  const parts = p.split('/').filter(s => s !== '' && s !== '.')
  if (parts.includes('..')) throw new Error(`TAR_UNSAFE_PATH parent segment in '${raw}'`)
  return parts.join('/')
}

/** Calls onEntry for every entry in order; `data` is only filled for regular files (typeflag '0' or '\0'), empty Buffer otherwise. Return false from onEntry to stop early. */
export function forEachTarEntry(tar: Buffer, onEntry: (entry: TarEntry) => boolean | void): void {
  let offset = 0
  let paxPath: string | null = null
  let paxSize: number | null = null
  let longName: string | null = null
  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) return
    if (!checksumOk(tar, offset)) throw new Error(`TAR_BAD_CHECKSUM at offset ${offset}`)
    const typeflag = String.fromCharCode(tar[offset + 156] ?? 0)
    let size = readOctal(tar, offset + 124, 12, 'size', offset)
    if (paxSize !== null && !'xgLK'.includes(typeflag)) size = paxSize
    const dataStart = offset + BLOCK
    if (dataStart + size > tar.length) throw new Error(`TAR_TRUNCATED entry at offset ${offset} needs ${size} bytes`)
    const body = tar.subarray(dataStart, dataStart + size)
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK

    if (typeflag === 'g') { offset = next; continue }
    if (typeflag === 'x') {
      const pax = parsePax(body, offset)
      const p = pax.get('path')
      if (p !== undefined) paxPath = p
      const s = pax.get('size')
      if (s !== undefined) {
        if (!/^\d+$/.test(s)) throw new Error(`TAR_BAD_PAX size='${s}' at offset ${offset}`)
        paxSize = Number(s)
      }
      offset = next
      continue
    }
    if (typeflag === 'L') { longName = readString(body, 0, body.length); offset = next; continue }
    if (typeflag === 'K') { offset = next; continue }

    let name = readString(tar, offset, 100)
    const magic = readString(tar, offset + 257, 6)
    if (magic.startsWith('ustar')) {
      const prefix = readString(tar, offset + 345, 155)
      if (prefix) name = `${prefix}/${name}`
    }
    const rawPath = paxPath ?? longName ?? name
    paxPath = null
    paxSize = null
    longName = null

    const type: TarEntry['type'] = typeflag === '0' || typeflag === '\0' ? 'file' : typeflag === '5' ? 'dir' : 'other'
    const entry: TarEntry = { path: normalizePath(rawPath), type, size, data: type === 'file' ? body : Buffer.alloc(0) }
    offset = next
    if (onEntry(entry) === false) return
  }
}

export function gunzipTar(gz: Buffer, maxBytes: number = DEFAULT_MAX_BYTES): Buffer {
  try {
    return zlib.gunzipSync(gz, { maxOutputLength: maxBytes })
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new Error(`TAR_TOO_LARGE decompressed size exceeds ${maxBytes} bytes`)
    throw err
  }
}

/** 'top/data/x.json' -> 'data/x.json'; null for the top folder itself. */
export function stripFirstComponent(p: string): string | null {
  const parts = p.replace(/\\/g, '/').split('/').filter(s => s !== '')
  if (parts.length <= 1) return null
  return parts.slice(1).join('/')
}
