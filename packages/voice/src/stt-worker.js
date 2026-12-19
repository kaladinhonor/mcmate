// @ts-check
// STT iş parçacığı (A07-3): sherpa çözümlemesi ana olay döngüsünü tıkamasın (@discordjs/voice 20 ms ses döngüsü).
// Ana taraf: stt-client.js (SttIsci). Mesajlar:
//   -> {t:'besle', id, f: Float32Array}   16 kHz mono parça (akış yoksa açılır)
//   -> {t:'bitir', id}                    cümleyi kapat; <- {t:'metin', id, metin, ms}
//   -> {t:'iptal', id}
//   <- {t:'hazir', ad, ipucu, lisans, ms}  |  <- {t:'hata', mesaj} (yükleme hatası; çıkış kodu 1)
import { parentPort, workerData } from 'node:worker_threads';
import { SttMotoru } from './stt.js';
import { isciIsleyici } from './stt-worker-core.js';

if (!parentPort) throw new Error('stt-worker.js yalnız worker_threads içinde çalışır');

let stt;
const t0 = performance.now();
try {
  stt = new SttMotoru(workerData ?? {});
} catch (e) {
  parentPort.postMessage({ t: 'hata', mesaj: String(e?.message ?? e) });
  process.exit(1);
}
// Görev 20 A41(5): hata yakalama ve akış TTL'i stt-worker-core.js içinde (birim testli).
const isleyici = isciIsleyici({ stt, post: (m) => parentPort.postMessage(m), uyar: (m) => console.error('[stt-worker]', m) });
parentPort.on('message', (m) => isleyici.mesaj(m));
setInterval(() => isleyici.temizle(), 30_000).unref();

parentPort.postMessage({ t: 'hazir', ad: stt.ad, ipucu: stt.ipucu, lisans: stt.tanim.lisans, ms: Math.round(performance.now() - t0) });
