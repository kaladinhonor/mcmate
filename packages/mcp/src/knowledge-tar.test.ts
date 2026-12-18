import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { forEachTarEntry, gunzipTar, stripFirstComponent, type TarEntry } from './knowledge/tar.js'

interface BuildOpts { type?: string; prefix?: string; magic?: string; corruptChecksum?: boolean }

function header(name: string, size: number, o: BuildOpts = {}): Buffer {
  const h = Buffer.alloc(512)
  h.write(name, 0, 100, 'utf8')
  h.write('0000644\0', 100, 'ascii')
  h.write('0000000\0', 108, 'ascii')
  h.write('0000000\0', 116, 'ascii')
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  h.write('00000000000\0', 136, 'ascii')
  h.fill(0x20, 148, 156)
  h.write(o.type ?? '0', 156, 'ascii')
  h.write(o.magic ?? 'ustar\0', 257, 'ascii')
  h.write('00', 263, 'ascii')
  if (o.prefix) h.write(o.prefix, 345, 155, 'utf8')
  let sum = 0
  for (const b of h) sum += b
  if (o.corruptChecksum) sum += 7
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  return h
}

function pad(data: Buffer): Buffer {
  const rem = data.length % 512
  return rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem)])
}

function entry(name: string, body: Buffer | string = '', o: BuildOpts = {}): Buffer {
  const data = typeof body === 'string' ? Buffer.from(body) : body
  return Buffer.concat([header(name, data.length, o), pad(data)])
}

function paxRecord(key: string, value: string): string {
  const base = ` ${key}=${value}\n`
  let len = base.length + 1
  while (String(len).length + base.length !== len) len = String(len).length + base.length
  return `${len}${base}`
}

function finish(...parts: Buffer[]): Buffer {
  return Buffer.concat([...parts, Buffer.alloc(1024)])
}

function collect(tar: Buffer): TarEntry[] {
  const out: TarEntry[] = []
  forEachTarEntry(tar, e => { out.push(e) })
  return out
}

test('reads files and directories', () => {
  const tar = finish(entry('top/', '', { type: '5' }), entry('top/a.json', '{"a":1}'), entry('top/b.txt', 'x'.repeat(600)))
  const es = collect(tar)
  assert.deepEqual(es.map(e => [e.path, e.type, e.size]), [['top', 'dir', 0], ['top/a.json', 'file', 7], ['top/b.txt', 'file', 600]])
  assert.equal(es[1]?.data.toString(), '{"a":1}')
  assert.equal(es[2]?.data.length, 600)
  assert.equal(es[0]?.data.length, 0)
})

test('type NUL is a regular file, other types have empty data', () => {
  const tar = finish(entry('f', 'hi', { type: '\0' }), entry('link', '', { type: '2' }))
  const es = collect(tar)
  assert.equal(es[0]?.type, 'file')
  assert.equal(es[0]?.data.toString(), 'hi')
  assert.equal(es[1]?.type, 'other')
  assert.equal(es[1]?.data.length, 0)
})

test('ustar prefix field is joined', () => {
  const es = collect(finish(entry('x.json', 'z', { prefix: 'top/data' })))
  assert.equal(es[0]?.path, 'top/data/x.json')
})

test('pax global header is skipped and pax x path overrides name', () => {
  const g = entry('pax_global_header', paxRecord('comment', 'abc'), { type: 'g' })
  const longPath = 'top/' + 'd/'.repeat(80) + 'file.json'
  const x = entry('PaxHeader/short', paxRecord('path', longPath), { type: 'x' })
  const es = collect(finish(g, x, entry('short', 'data'), entry('next', 'n')))
  assert.deepEqual(es.map(e => e.path), [longPath, 'next'])
  assert.equal(es[0]?.data.toString(), 'data')
})

test('GNU long name header is used', () => {
  const longName = 'top/' + 'n'.repeat(150) + '.json'
  const l = entry('././@LongLink', Buffer.concat([Buffer.from(longName), Buffer.from([0])]), { type: 'L' })
  const es = collect(finish(l, entry('truncated', 'q')))
  assert.equal(es[0]?.path, longName)
})

test('returning false stops early', () => {
  const tar = finish(entry('a', '1'), entry('b', '2'), entry('c', '3'))
  const seen: string[] = []
  forEachTarEntry(tar, e => { seen.push(e.path); return e.path !== 'b' })
  assert.deepEqual(seen, ['a', 'b'])
})

test('bad checksum throws TAR_BAD_CHECKSUM', () => {
  const tar = finish(entry('a', '1', { corruptChecksum: true }))
  assert.throws(() => collect(tar), /TAR_BAD_CHECKSUM/)
})

test('unsafe paths throw TAR_UNSAFE_PATH', () => {
  assert.throws(() => collect(finish(entry('/etc/passwd', 'x'))), /TAR_UNSAFE_PATH/)
  assert.throws(() => collect(finish(entry('top/../../evil', 'x'))), /TAR_UNSAFE_PATH/)
  assert.throws(() => collect(finish(entry('C:/evil', 'x'))), /TAR_UNSAFE_PATH/)
})

test('truncated data throws TAR_TRUNCATED', () => {
  const full = entry('a', 'x'.repeat(2000))
  assert.throws(() => collect(full.subarray(0, 1024)), /TAR_TRUNCATED/)
})

test('empty and end-only archives yield nothing', () => {
  assert.deepEqual(collect(Buffer.alloc(0)), [])
  assert.deepEqual(collect(Buffer.alloc(1024)), [])
})

test('gunzipTar round-trips and enforces the size limit', () => {
  const tar = finish(entry('a', 'hello'))
  const gz = zlib.gzipSync(tar)
  assert.deepEqual(gunzipTar(gz), tar)
  assert.throws(() => gunzipTar(gz, 100), /TAR_TOO_LARGE/)
  assert.throws(() => gunzipTar(Buffer.from('not gzip')))
})

test('stripFirstComponent', () => {
  assert.equal(stripFirstComponent('top/data/x.json'), 'data/x.json')
  assert.equal(stripFirstComponent('top'), null)
  assert.equal(stripFirstComponent('top/'), null)
  assert.equal(stripFirstComponent(''), null)
  assert.equal(stripFirstComponent('top\\a\\b'), 'a/b')
})
