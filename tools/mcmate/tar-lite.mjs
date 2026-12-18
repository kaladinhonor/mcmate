// Task 27 (Colab mode): a small ustar writer and reader for the state snapshots (no child process, no dependency).
// Only regular files are written and read. Entry paths are relative, use '/' and are checked on both sides: '..',
// '.', empty segments, absolute paths, drive letters, backslashes and NUL are refused. Compression (gzip) is the
// caller's job (node:zlib).
// Format: POSIX ustar (512-byte header + data padded to 512, two zero blocks at the end). Names longer than 100 bytes
// use the 155-byte prefix field; a name that fits neither way is a TypeError (no pax extension headers).

const BLOCK = 512
const MAX_SIZE = 0o77777777777 // 11 octal digits (8 GiB - 1)
const MAX_MTIME = 0o77777777777

/**
 * Throws a TypeError unless `p` is a safe relative archive path ('a/b/c.txt'). Exported for the snapshot module,
 * which applies the same rule before it writes anything under the install root.
 */
export function checkEntryPath(p) {
  if (typeof p !== 'string' || p === '') throw new TypeError('tar entry path must be a non-empty string')
  if (p.includes('\0')) throw new TypeError(`tar entry path contains NUL: ${JSON.stringify(p)}`)
  if (p.includes('\\')) throw new TypeError(`tar entry path contains a backslash: ${JSON.stringify(p)}`)
  if (p.startsWith('/')) throw new TypeError(`tar entry path is absolute: ${JSON.stringify(p)}`)
  if (/^[A-Za-z]:/.test(p)) throw new TypeError(`tar entry path has a drive letter: ${JSON.stringify(p)}`)
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') throw new TypeError(`tar entry path has an empty, '.' or '..' segment: ${JSON.stringify(p)}`)
  }
  return p
}

function writeString(buf, off, len, value) {
  const b = Buffer.from(value, 'utf8')
  if (b.length > len) throw new TypeError(`tar header field too long (${b.length} > ${len})`)
  b.copy(buf, off)
}

function writeOctal(buf, off, len, value) {
  // len - 1 octal digits, then NUL
  const s = Math.trunc(value).toString(8).padStart(len - 1, '0')
  if (s.length > len - 1) throw new TypeError(`tar numeric field overflow (${value})`)
  buf.write(s, off, len - 1, 'ascii')
  buf[off + len - 1] = 0
}

/** Splits a path into ustar (prefix, name). TypeError when it does not fit. */
function splitName(p) {
  const bytes = Buffer.byteLength(p, 'utf8')
  if (bytes <= 100) return { prefix: '', name: p }
  // Try every '/' from the right: name must be 1..100 bytes, prefix at most 155 bytes.
  for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) {
    const prefix = p.slice(0, i)
    const name = p.slice(i + 1)
    const nb = Buffer.byteLength(name, 'utf8')
    if (nb === 0) continue
    if (nb > 100) break // moving left only makes the name longer
    if (Buffer.byteLength(prefix, 'utf8') <= 155) return { prefix, name }
  }
  throw new TypeError(`tar entry path does not fit the ustar name and prefix fields: ${JSON.stringify(p)}`)
}

function checksum(header) {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]
  return sum
}

function header({ path: p, size, mode, mtimeMs }) {
  const h = Buffer.alloc(BLOCK)
  const { prefix, name } = splitName(p)
  writeString(h, 0, 100, name)
  writeOctal(h, 100, 8, mode & 0o7777)
  writeOctal(h, 108, 8, 0) // uid
  writeOctal(h, 116, 8, 0) // gid
  writeOctal(h, 124, 12, size)
  writeOctal(h, 136, 12, Math.max(0, Math.min(MAX_MTIME, Math.floor(mtimeMs / 1000))))
  h[156] = 0x30 // '0' regular file
  writeString(h, 257, 6, 'ustar') // "ustar\0"
  writeString(h, 263, 2, '00')
  writeString(h, 345, 155, prefix)
  const sum = checksum(h)
  h.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  h[154] = 0
  h[155] = 0x20
  return h
}

/**
 * Builds an uncompressed ustar archive.
 * entries: [{ path, data: Buffer|Uint8Array, mode?, mtimeMs? }] → Buffer. Duplicate paths are a TypeError.
 */
export function packTar(entries) {
  if (!Array.isArray(entries)) throw new TypeError('packTar expects an array of entries')
  const parts = []
  const seen = new Set()
  for (const e of entries) {
    if (!e || typeof e !== 'object') throw new TypeError('tar entry must be an object')
    checkEntryPath(e.path)
    if (seen.has(e.path)) throw new TypeError(`duplicate tar entry path: ${JSON.stringify(e.path)}`)
    seen.add(e.path)
    if (!(e.data instanceof Uint8Array)) throw new TypeError(`tar entry data must be a Buffer: ${JSON.stringify(e.path)}`)
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength)
    if (data.length > MAX_SIZE) throw new TypeError(`tar entry too large: ${JSON.stringify(e.path)}`)
    const mode = Number.isInteger(e.mode) ? e.mode : 0o644
    const mtimeMs = Number.isFinite(e.mtimeMs) ? e.mtimeMs : 0
    parts.push(header({ path: e.path, size: data.length, mode, mtimeMs }), data)
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK
    if (pad) parts.push(Buffer.alloc(pad))
  }
  parts.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(parts)
}

function readString(buf, off, len) {
  let end = off
  while (end < off + len && buf[end] !== 0) end++
  return buf.toString('utf8', off, end)
}

function readOctal(buf, off, len, field) {
  if (buf[off] & 0x80) throw new Error(`tar header: base-256 ${field} is not supported`)
  const s = buf.toString('ascii', off, off + len).replace(/\0.*$/s, '').trim()
  if (s === '') return 0
  if (!/^[0-7]+$/.test(s)) throw new Error(`tar header: invalid ${field} field ${JSON.stringify(s)}`)
  return parseInt(s, 8)
}

const isZeroBlock = (buf, off) => {
  for (let i = off; i < off + BLOCK; i++) if (buf[i] !== 0) return false
  return true
}

/**
 * Reads an uncompressed ustar archive produced by packTar (or a compatible writer).
 * → [{ path, data: Buffer, mode, mtimeMs }]. Throws on a truncated archive, a bad checksum or magic, a non-regular
 * entry (directory, link, device, pax/GNU extension), an unsafe path or a duplicate path.
 */
export function unpackTar(buf) {
  if (!Buffer.isBuffer(buf)) throw new TypeError('unpackTar expects a Buffer')
  const out = []
  const seen = new Set()
  let off = 0
  for (;;) {
    if (off + BLOCK > buf.length) throw new Error('tar archive truncated: no end-of-archive marker')
    if (isZeroBlock(buf, off)) {
      // End marker: two zero blocks; a lone trailing zero block at the very end is tolerated.
      if (off + 2 * BLOCK <= buf.length && !isZeroBlock(buf, off + BLOCK)) throw new Error(`tar archive: zero block followed by data at offset ${off}`)
      return out
    }
    const stored = readOctal(buf, off + 148, 8, 'checksum')
    let sum = 0
    let signed = 0
    for (let i = 0; i < BLOCK; i++) {
      const b = i >= 148 && i < 156 ? 0x20 : buf[off + i]
      sum += b
      signed += b > 127 ? b - 256 : b
    }
    if (stored !== sum && stored !== signed) throw new Error(`tar header checksum mismatch at offset ${off}`)
    const magic = buf.toString('ascii', off + 257, off + 262)
    if (magic !== 'ustar') throw new Error(`tar header at offset ${off} is not ustar`)
    const type = buf[off + 156]
    const name = readString(buf, off, 100)
    const prefix = readString(buf, off + 345, 155)
    const p = prefix ? `${prefix}/${name}` : name
    if (type !== 0x30 && type !== 0) throw new Error(`tar entry ${JSON.stringify(p)} is not a regular file (type ${JSON.stringify(String.fromCharCode(type))})`)
    try {
      checkEntryPath(p)
    } catch (err) {
      throw new Error(`unsafe tar entry path: ${err.message}`)
    }
    if (seen.has(p)) throw new Error(`duplicate tar entry path: ${JSON.stringify(p)}`)
    seen.add(p)
    const size = readOctal(buf, off + 124, 12, 'size')
    const mode = readOctal(buf, off + 100, 8, 'mode')
    const mtime = readOctal(buf, off + 136, 12, 'mtime')
    const start = off + BLOCK
    if (start + size > buf.length) throw new Error(`tar archive truncated inside ${JSON.stringify(p)}`)
    out.push({ path: p, data: Buffer.from(buf.subarray(start, start + size)), mode, mtimeMs: mtime * 1000 })
    off = start + Math.ceil(size / BLOCK) * BLOCK
  }
}
