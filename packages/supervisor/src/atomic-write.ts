// Görev 20 A40(2): tek atomik dosya yazımı (tmp + rename). Windows'ta virüs tarayıcı / indeksleyici / eşitleme aracı
// hedefi kısa süre kilitleyince renameSync EPERM/EBUSY/EACCES verir; birkaç kez kısa beklemeyle yeniden denenir.
// Başarısızlıkta geçici dosya silinir. (MCP deposunda aynı işin kopyası ayrı tutulur.)
import fs from 'node:fs'
import path from 'node:path'

const GECICI_KODLAR = new Set(['EPERM', 'EBUSY', 'EACCES'])

export interface AtomicWriteOptions {
  /** Yeniden deneme sayısı (ilk denemeden sonra). Varsayılan 5. */
  retries?: number
  /** Denemeler arası bekleme (ms). Varsayılan 50. */
  delayMs?: number
  /** Klasörü oluştur (varsayılan true). */
  mkdir?: boolean
  /** Test: rename uygulaması. */
  renameSync?: (from: string, to: string) => void
  /**
   * POSIX mode of the temporary file (and so of the target after the rename), e.g. 0o600 for a credential store.
   * Without it the file gets the process default; Windows ignores the value.
   */
  mode?: number
}

function uyu(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Release fix 26 (A40 remainder): rename with the same short retry on transient Windows locks (EPERM / EBUSY / EACCES).
 * For callers that already produced the source file themselves (a finished download, a file being set aside). The last
 * error is thrown; the source file is left in place for the caller to clean up or keep.
 */
export function renameWithRetrySync(from: string, to: string, o: Pick<AtomicWriteOptions, 'retries' | 'delayMs' | 'renameSync'> = {}): void {
  const rename = o.renameSync ?? fs.renameSync
  const deneme = Math.max(0, o.retries ?? 5)
  for (let i = 0; ; i++) {
    try {
      rename(from, to)
      return
    } catch (e: any) {
      if (i < deneme && GECICI_KODLAR.has(e?.code)) {
        uyu(o.delayMs ?? 50)
        continue
      }
      throw e
    }
  }
}

/** Dosyayı atomik yazar; geçici kilit hatalarında rename yeniden denenir, son hata fırlatılır. */
export function atomicWriteFileSync(file: string, data: string | Uint8Array, o: AtomicWriteOptions = {}): void {
  if (o.mkdir !== false) fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, data, {
    ...(typeof data === 'string' ? { encoding: 'utf8' as const } : {}),
    ...(typeof o.mode === 'number' ? { mode: o.mode } : {}),
  })
  try {
    renameWithRetrySync(tmp, file, o)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* best effort: the temporary file may already be gone */
    }
    throw e
  }
}
