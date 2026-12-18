// KWS iş parçacığı (Görev 22 B): anahtar sözcük çözümlemesi ana olay döngüsünü (Discord 20 ms ses döngüsü) tıkamasın.
// Ana taraf: kws-client.js (KwsIsci). Mesajlar: kws-worker-core.js. Yükleme: <- {t:'hazir', ad, lisans, ms} | {t:'hata', mesaj}
import { parentPort, workerData } from 'node:worker_threads';
import { KwsMotoru } from './kws.js';
import { kwsIsleyici } from './kws-worker-core.js';

if (!parentPort) throw new Error('kws-worker.js yalnız worker_threads içinde çalışır');

let kws;
const t0 = performance.now();
try {
  kws = new KwsMotoru(workerData ?? {});
} catch (e) {
  parentPort.postMessage({ t: 'hata', mesaj: String(e?.message ?? e) });
  process.exit(1);
}
const isleyici = kwsIsleyici({ kws, post: (m) => parentPort.postMessage(m), uyar: (m) => console.error('[kws-worker]', m) });
parentPort.on('message', (m) => isleyici.mesaj(m));
setInterval(() => isleyici.temizle(), 30_000).unref();
parentPort.postMessage({ t: 'hazir', ad: kws.ad, lisans: kws.tanim.lisans, ms: Math.round(performance.now() - t0) });
