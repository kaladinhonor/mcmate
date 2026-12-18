
// postinstall: Grim/anti-cheat uyum yamalari (Gorev 4, 2026-12-14). Ayrinti: ../vendor/yamalar/BENIOKU.md
// Liste: mcai-yamalar.json (MCP de calisma aninda ayni listeyle dogrular: src/patch-integrity.ts).
// Hedef dosya orijinal surumse (ya da 'onceki' listesindeki eski bir yamaysa) yamali kopya yazilir; zaten yamaliysa
// atlanir; baska surumse HATA (elle incele).
// Kaynak yama dosyasinin hash'i kopyalamadan once, hedefin hash'i kopyaladiktan sonra dogrulanir:
// vendor/yamalar altindaki dosya degismisse sessizce farkli kod yazilmaz.
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
// Iki duzen: ozel (minecraft-agent-mcp/scripts-mcai-yamalar.cjs, ../vendor/yamalar, mcai-yamalar.json) ve acik kaynak
// (packages/mcp/scripts/apply-vendor-patches.cjs, <kok>/vendor-patches, vendor-patches.json; npm workspaces bagimliliklari
// koke tasiyabilir, bu yuzden hedef require.resolve ile bulunur).
const { createRequire } = require('module');
const PKG = path.basename(__dirname) === 'scripts' ? path.join(__dirname, '..') : __dirname;
const ossDir = path.join(PKG, '..', '..', 'vendor-patches');
const Y = fs.existsSync(ossDir) ? ossDir : path.join(PKG, '..', 'vendor', 'yamalar');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const listeDosyasi = fs.existsSync(path.join(PKG, 'vendor-patches.json')) ? path.join(PKG, 'vendor-patches.json') : path.join(PKG, 'mcai-yamalar.json');
const list = JSON.parse(fs.readFileSync(listeDosyasi, 'utf8')).yamalar;
const hedefYolu = (y) => {
  try {
    const kok = createRequire(path.join(PKG, 'package.json'));
    const from = y.kimden ? createRequire(kok.resolve(`${y.kimden}/package.json`)) : kok;
    return path.join(path.dirname(from.resolve(`${y.paket}/package.json`)), y.dosya);
  } catch { return path.join(PKG, 'node_modules', y.paket, y.dosya); }
};
let hata = 0;
for (const y of list) {
  const t = hedefYolu(y);
  const ad = path.relative(PKG, t).replace(/\\/g, '/');
  if (!fs.existsSync(t)) { console.error('[mcai-yama] yok:', ad); hata++; continue; }
  const h = sha(t);
  if (h === y.yamali) { console.log('[mcai-yama] zaten yamali:', ad); continue; }
  // onceki: bu yamanin eski surumlerinin hash'leri (Gorev 5'te yama degisti); onlarin uzerine yeni yama yazilir.
  const eskiYama = Array.isArray(y.onceki) && y.onceki.includes(h);
  if (h !== y.orijinal && !eskiYama) { console.error('[mcai-yama] BEKLENMEYEN SURUM, yama uygulanmadi:', ad); hata++; continue; }
  const kaynak = path.join(Y, y.yama);
  if (!fs.existsSync(kaynak) || sha(kaynak) !== y.yamali) { console.error('[mcai-yama] KAYNAK YAMA HASH UYUSMUYOR, yazilmadi:', y.yama); hata++; continue; }
  fs.copyFileSync(kaynak, t);
  if (sha(t) !== y.yamali) { console.error('[mcai-yama] YAZILAN DOSYA HASH UYUSMUYOR:', ad); hata++; continue; }
  console.log(eskiYama ? '[mcai-yama] eski yama guncellendi:' : '[mcai-yama] uygulandi:', ad);
}
if (hata) process.exitCode = 1;
