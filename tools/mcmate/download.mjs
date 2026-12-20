// Görev 39: a file download with progress (bytes, total, speed) and an optional size + sha256 check.
// The file is written to `<dest>.part` and renamed only after the check; a failed or interrupted download leaves no
// half file under the real name. No dependencies.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export class DownloadError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DownloadError'
    this.code = code
  }
}

/**
 * Downloads `url` to `dest`. `onProgress({ done, total, rate })` is called at most every `everyMs` (and at the end).
 * `size` / `sha256`: expected values (checked when given). Returns { bytes, sha256 }.
 */
export async function downloadFile({ url, dest, size, sha256, fetchImpl = globalThis.fetch, onProgress = () => {}, everyMs = 200, timeoutMs = 600_000, base = 0, grandTotal } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const part = `${dest}.part`
  let res
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': 'mcmate-setup' }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    throw new DownloadError('network', `${path.basename(dest)}: ${e?.name === 'TimeoutError' ? 'timed out' : 'could not connect'}`)
  }
  if (!res.ok || !res.body) throw new DownloadError('http', `${path.basename(dest)}: HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length')) || size || 0
  const hash = crypto.createHash('sha256')
  // Görev 40 (Codex 9 E03): the write stream's own errors (EISDIR when `.part` is a folder, a full disk, …) are caught
  // here instead of crashing the process; the temp file is removed only after the stream has closed (it is opened
  // asynchronously, so an early removal would leave an empty `.part` behind).
  const out = fs.createWriteStream(part)
  let writeError = null
  out.on('error', (e) => { writeError = e })
  const closed = new Promise((r) => { if (out.closed) r(); else out.once('close', r) })
  let reader = null
  const fail = async (e) => {
    try { reader?.cancel().catch(() => {}) } catch {}
    out.destroy()
    await closed
    try { if (fs.statSync(part).isFile()) fs.rmSync(part, { force: true }) } catch {}
    if (e instanceof DownloadError) return e
    if (writeError) return new DownloadError('write', `${path.basename(dest)}: could not write the file (${writeError.code ?? writeError.name ?? 'error'})`)
    return new DownloadError('network', `${path.basename(dest)}: the download stopped (${e?.name ?? 'error'})`)
  }
  const waitDrain = () => new Promise((resolve, reject) => {
    const ok = () => { out.off('error', bad); resolve() }
    const bad = (e) => { out.off('drain', ok); reject(e) }
    out.once('drain', ok)
    out.once('error', bad)
  })
  const started = Date.now()
  let done = 0
  let last = 0
  const report = (force) => {
    const now = Date.now()
    if (!force && now - last < everyMs) return
    last = now
    const secs = Math.max(0.001, (now - started) / 1000)
    onProgress({ done: base + done, total: grandTotal ?? total, rate: done / secs })
  }
  try {
    reader = res.body.getReader()
    for (;;) {
      if (writeError) throw writeError
      const { done: end, value } = await reader.read()
      if (end) break
      done += value.length
      hash.update(value)
      if (!out.write(value)) await waitDrain()
      report(false)
    }
    if (writeError) throw writeError
    await new Promise((resolve, reject) => { out.once('error', reject); out.end((e) => (e || writeError ? reject(e ?? writeError) : resolve())) })
    await closed
    if (writeError) throw writeError
  } catch (e) {
    throw await fail(e)
  }
  report(true)
  const digest = hash.digest('hex')
  const bad = (size && done !== size) ? `size ${done} != ${size}` : (sha256 && digest !== sha256) ? 'checksum does not match' : null
  if (bad) {
    try { fs.rmSync(part, { force: true }) } catch {}
    throw new DownloadError('check', `${path.basename(dest)}: ${bad}`)
  }
  fs.renameSync(part, dest)
  return { bytes: done, sha256: digest }
}
