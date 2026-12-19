#!/usr/bin/env node
// Görev 13: oturum sonrası otomatik özet (gerçek sunucunun ilk oturumu için; yerelde de çalışır).
// Kaynaklar: süpervizör jsonl (tur, maliyet, danışma, dur/acil çıkış, güvenli çıkış) olcum.cjs üzerinden,
// MCP dosya logu (bağlantı kaybı/kick nedeni, kalıcı durdurma, geri çekme fırtınası, kendi çıkış, giriş denemeleri),
// bağlantı durum dosyası (bot/veri/agent-<profil>.sqlite.baglanti.json). Gizli değer okunmaz/yazılmaz; koordinat yazılmaz.
//
// Kullanım:
//   node tools/session-summary.cjs [--bas ISO] [--bit ISO] [--profil gercek|yerel] [--bot ad] [--yaz] [--json]
//   --bas yoksa: bugünkü süpervizör logundaki son 'basla' satırı. --yaz: loglar/oturumlar/<bas>.md dosyasına da yazar.
//   Folder of --yaz: --out-dir > MCMATE_SESSION_SUMMARY_DIR > (open-source layout with MCMATE_SUPERVISOR_LOG: <its parent>/sessions) > loglar/oturumlar.
//   Gerçek profilde yerel test sunucusunun Grim veritabanı/logu KARIŞTIRILMAZ (yalnız MCP logu ve süpervizör).
// Süpervizör gerçek profilde kapanırken bunu kendisi çalıştırır (MCMATE_SESSION_SUMMARY=0 kapatır, =1 her profilde açar).
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Y = require('./paths.cjs');

const argv = process.argv.slice(2);
const deger = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const PROFIL = deger('--profil') || 'gercek';
const GERCEK = PROFIL === 'gercek';
const SUP_LOG = deger('--sup-log') || process.env.MCMATE_SUPERVISOR_LOG || process.env.MCAI_SUP_LOG || Y.SUP_LOG;
// Task 26 (class 2): the MCP log folder follows the MCP server's own rule (MCMATE_LOG_DIR, older name MCAI_LOG_DIR, else
// <mcp package>/../loglar/mcp), so the open-source layout (packages/mcp) resolves too.
const mcpLogEnv = (process.env.MCMATE_LOG_DIR ?? process.env.MCAI_LOG_DIR ?? '').trim();
const MCP_LOG = deger('--mcp-log') || (mcpLogEnv && !['0', 'off', 'false', 'no'].includes(mcpLogEnv.toLowerCase()) ? path.resolve(mcpLogEnv) : Y.MCP_LOG);

function oyunAdi() {
  try { const ad = fs.readFileSync(Y.OYUN_ADI, 'utf8').trim(); return /^[A-Za-z0-9_]{3,16}$/.test(ad) ? ad : undefined; } catch { return undefined; }
}
// Görev 18: lazy, so requiring this module (plugin hub: mcpOzet/temiz) never reads the game-name file.
let botAdi;
const bot = () => (botAdi ??= deger('--bot') || process.env.BOT_ADI || (GERCEK ? oyunAdi() : undefined) || 'Botley');

function supSatirlari(bas, bit) {
  const out = [];
  if (!fs.existsSync(SUP_LOG)) return out;
  for (const f of fs.readdirSync(SUP_LOG).filter((f) => /^supervisor-.*\.jsonl$/.test(f)).sort()) {
    for (const l of fs.readFileSync(path.join(SUP_LOG, f), 'utf8').split('\n')) {
      try { const o = JSON.parse(l); const t = Date.parse(o.ts); if (t >= bas && t <= bit) out.push(o); } catch {}
    }
  }
  return out;
}

/** --bas verilmezse: son 'basla' satırı (bugün ve dün). */
function sonBaslangic() {
  const simdi = Date.now();
  const satirlar = supSatirlari(simdi - 36 * 3600_000, simdi).filter((o) => o.t === 'basla');
  const son = satirlar[satirlar.length - 1];
  return son ? Date.parse(son.ts) : simdi - 3600_000;
}

function mcpSatirlari(bas, bit) {
  const out = [];
  if (!fs.existsSync(MCP_LOG)) return out;
  for (const f of fs.readdirSync(MCP_LOG).filter((f) => /^mcp-.*\.jsonl$/.test(f)).sort()) {
    const tam = path.join(MCP_LOG, f);
    try { if (fs.statSync(tam).mtimeMs < bas) continue; } catch { continue; }
    for (const l of fs.readFileSync(tam, 'utf8').split('\n')) {
      try { const o = JSON.parse(l); const t = Date.parse(o.t); if (t >= bas && t <= bit) out.push(o); } catch {}
    }
  }
  return out;
}

const KOORD = /-?\d{2,6}(?:\.\d+)?\s*[, ]\s*-?\d{1,3}(?:\.\d+)?\s*[, ]\s*-?\d{2,6}/g;
const temiz = (s, n = 160) => String(s ?? '').replace(KOORD, '<koordinat>').replace(/ey[A-Za-z0-9._-]{20,}/g, '<gizli>').slice(0, n);

function mcpOzet(L) {
  const say = (ev) => L.filter((o) => o.ev === ev).length;
  const kayiplar = L.filter((o) => o.ev === 'conn_lost').map((o) => ({ t: o.t, kategori: o.category ?? null, yenidenBaglan: o.reconnect ?? null, neden: temiz(o.reason), beceri: o.skill ?? null }));
  const durdurmalar = L.filter((o) => o.ev === 'conn_stop').map((o) => ({ t: o.t, durum: o.state ?? null, kalici: o.permanent ?? null, neden: temiz(o.reason) }));
  const bitisler = L.filter((o) => o.ev === 'mcp-conn' && /\bend reason=/.test(String(o.msg)))
    .map((o) => ({ t: o.t, neden: temiz(String(o.msg).match(/end reason=(.*?) up=/)?.[1] ?? ''), olum: String(o.msg).match(/death=(\S+)/)?.[1] ?? null }));
  return {
    girisDenemesi: say('login_attempt'),
    girisBasarili: L.filter((o) => o.ev === 'mcp' && /logged in to Minecraft/.test(String(o.msg))).length,
    yenidenBaglanmaPlani: say('reconnect_scheduled'),
    baglantiKaybi: kayiplar,
    kaliciDurdurma: durdurmalar,
    oturumBitisleri: bitisler,
    geriCekmeFirtinasi: say('setback_storm'),
    kendiCikis: L.filter((o) => o.ev === 'self_quit').map((o) => temiz(o.msg, 200)),
    guvenliCikis: L.filter((o) => o.ev === 'safe_quit').length,
    dongüTakilmasi: say('loop_stall'),
    yamaEksik: L.filter((o) => o.ev === 'mcp-patch').map((o) => temiz(o.msg)),
  };
}

function supOzet(L) {
  const say = (t) => L.filter((o) => o.t === t).length;
  return {
    basla: L.filter((o) => o.t === 'basla').map((o) => ({ ts: o.ts, profil: o.profil, model: o.model })),
    acilCikis: L.filter((o) => o.t === 'acil_cikis').map((o) => ({ ts: o.ts, kim: o.kim, kaynak: o.source })),
    modelsizDur: say('modelsiz_dur'),
    guvenliCikis: L.filter((o) => o.t === 'guvenli_cikis').map((o) => ({ ts: o.ts, durum: o.durum, ok: o.ok ?? null, bekledMs: o.bekledMs ?? null, neden: o.neden ?? o.hata ?? null })),
    durduruluyor: say('durduruluyor'),
  };
}

function baglantiDurumu() {
  // Profilin AGENT_DB yolundan türetilir (MCP durum dosyasını <AGENT_DB>.baglanti.json olarak yazar).
  let db = null;
  try { const pr = JSON.parse(fs.readFileSync(path.join(Y.BOT, 'mcp-profiles.json'), 'utf8').replace(/^\uFEFF/, '')); db = (pr.profiller?.[PROFIL] ?? pr[PROFIL])?.AGENT_DB ?? null; } catch {}
  // Profile paths resolve against the folder that holds bot/ (the checkout root, or packages/ in the open-source layout).
  const f = db ? path.resolve(Y.PAKET_KOK, db) + '.baglanti.json' : path.join(Y.BOT, 'veri', `agent-${GERCEK ? 'gercek' : 'yerel'}.sqlite.baglanti.json`);
  try { const o = JSON.parse(fs.readFileSync(f, 'utf8')); return { dosya: path.relative(Y.KOK, f), durum: o.state ?? null, kalici: o.permanent ?? null, neden: temiz(o.reason ?? o.text ?? '') }; }
  catch { return { dosya: path.relative(Y.KOK, f), durum: 'yok' }; }
}

// Task 26 (class 2): the measurement tool is not part of the open-source tree. Without it that section is left out
// (no error line); the MCP and supervisor digests below do not need it.
const OLCUM_ARACI = path.join(__dirname, 'olcum.cjs');
const olcumVar = () => fs.existsSync(OLCUM_ARACI);

function olcum(bas, bit) {
  if (!olcumVar()) return { yok: true };
  const args = [OLCUM_ARACI, new Date(bas).toISOString(), new Date(bit).toISOString(), '--json', '--bot', bot(), '--sup-log', SUP_LOG, '--mcp-log', MCP_LOG];
  // Gerçek sunucuda yerel test sunucusunun Grim DB'si ve logu bu oturuma ait değildir.
  if (GERCEK) args.push('--grim-db', path.join(Y.KOK, '.runtime', 'yok-grim.db'), '--log-dir', path.join(Y.KOK, '.runtime', 'yok-log'));
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  try { return JSON.parse(r.stdout); } catch { return { hata: temiz(r.stderr || 'olcum calismadi', 200) }; }
}

function ozet(bas, bit) {
  const o = olcum(bas, bit);
  return {
    aralik: { bas: new Date(bas).toISOString(), bit: new Date(bit).toISOString(), dakika: Math.round((bit - bas) / 60000) },
    profil: PROFIL,
    bot: bot(),
    olcum: o.yok ? null : o.hata ? { hata: o.hata } : {
      olum: o.olum, olumSebepleri: o.olumSebepleri, kick: o.kick, kickler: o.kickler, grim: GERCEK ? 'gerçek sunucuda Grim verisi yok (MCP geri çekme sayısına bakın)' : o.grim,
      modelTur: o.modelTur, maliyetUsd: o.maliyetUsd, saatlikUsd: o.saatlikUsd, beceri: o.beceri, beceriOk: o.beceriOk, basariOrani: o.basariOrani,
      hataKodlari: o.hataKodlari, danisma: o.g7?.danisma ?? null, insanCevap: o.g7?.insanCevap ?? null, takilma: o.g7?.takilma ?? null, sonRateLimit: o.sonRateLimit ?? null,
    },
    mcp: mcpOzet(mcpSatirlari(bas, bit)),
    supervizor: supOzet(supSatirlari(bas, bit)),
    baglantiDurumu: baglantiDurumu(),
    yollar: { mcpLog: MCP_LOG, supLog: SUP_LOG },
  };
}

function md(z) {
  const m = z.mcp, s = z.supervizor, o = z.olcum;
  const satir = [];
  satir.push(`# Oturum özeti (${z.profil}) — ${z.aralik.bas} → ${z.aralik.bit} (${z.aralik.dakika} dk)`, '');
  satir.push(`- Bot: ${z.bot}`);
  satir.push(`- Giriş: ${m.girisBasarili} başarılı / ${m.girisDenemesi} deneme; yeniden bağlanma planı ${m.yenidenBaglanmaPlani}`);
  if (!o) { /* measurement tool not installed: section left out */ }
  else if (o.hata) satir.push(`- Ölçüm aracı hatası: ${o.hata}`);
  else {
    satir.push(`- Ölüm: ${o.olum}${o.olumSebepleri?.length ? ` (${o.olumSebepleri.join('; ')})` : ''}`);
    satir.push(`- Kick (sunucu logu): ${o.kick}${o.kickler?.length ? ` (${o.kickler.join('; ')})` : ''}`);
    satir.push(`- Model turu: ${o.modelTur}, maliyet $${o.maliyetUsd} (saatlik $${o.saatlikUsd}); beceri ${o.beceriOk}/${o.beceri} (%${o.basariOrani})`);
    if (o.danisma) satir.push(`- Danışma: ${o.danisma.toplam ?? 0} (ok ${o.danisma.ok ?? 0})`);
    if (o.insanCevap) satir.push(`- İnsan isteği: ${o.insanCevap.istek}, cevaplanan ${o.insanCevap.cevaplanan}, p50 ${o.insanCevap.p50Ms ?? '-'} ms`);
    satir.push(`- Grim: ${typeof o.grim === 'string' ? o.grim : JSON.stringify(o.grim)}`);
  }
  satir.push(`- Geri çekme fırtınası (MCP): ${m.geriCekmeFirtinasi}; kendi çıkış: ${m.kendiCikis.length}; güvenli çıkış: ${m.guvenliCikis}; döngü takılması: ${m.dongüTakilmasi}`);
  if (m.baglantiKaybi.length) satir.push(`- Bağlantı kayıpları: ${m.baglantiKaybi.map((k) => `${k.t.slice(11, 19)} ${k.kategori} (${k.neden})`).join('; ')}`);
  if (m.kaliciDurdurma.length) satir.push(`- Kalıcı durdurma: ${m.kaliciDurdurma.map((k) => `${k.durum} (${k.neden})`).join('; ')}`);
  if (m.oturumBitisleri.length) satir.push(`- Oyun oturumu bitişleri: ${m.oturumBitisleri.map((b) => `${b.t.slice(11, 19)} ${b.neden} ölüm=${b.olum}`).join('; ')}`);
  if (s.acilCikis.length) satir.push(`- Acil çıkış komutu: ${s.acilCikis.map((a) => `${a.ts.slice(11, 19)} ${a.kim} (${a.kaynak})`).join('; ')}`);
  satir.push(`- Modelsiz "dur": ${s.modelsizDur}; kapanışta güvenli çıkış: ${s.guvenliCikis.map((g) => `${g.durum}${g.neden ? ` (${g.neden})` : ''}`).join(', ') || '-'}`);
  if (m.yamaEksik.length) satir.push(`- UYARI yama: ${m.yamaEksik.join('; ')}`);
  satir.push(`- Bağlantı durum dosyası: ${z.baglantiDurumu.durum}${z.baglantiDurumu.kalici ? ' (kalıcı)' : ''}${z.baglantiDurumu.neden ? ` — ${z.baglantiDurumu.neden}` : ''}`);
  const uyarilar = [];
  if (o && !o.hata && o.olum) uyarilar.push('ölüm var');
  if (o && !o.hata && o.kick) uyarilar.push('kick var');
  if (m.baglantiKaybi.length) uyarilar.push('bağlantı kaybı var');
  if (m.geriCekmeFirtinasi) uyarilar.push('geri çekme fırtınası (anti-cheat) var');
  if (m.kendiCikis.length) uyarilar.push('kendi çıkış tetiklendi');
  if (m.girisDenemesi > 0 && m.girisBasarili === 0) uyarilar.push('oyuna hiç girilemedi');
  satir.push('', uyarilar.length ? `**Dikkat:** ${uyarilar.join(', ')}. MCP logu: ${z.yollar?.mcpLog ?? MCP_LOG}, süpervizör: ${z.yollar?.supLog ?? SUP_LOG}.` : '**Temiz:** giriş var; ölüm, kick, bağlantı kaybı ve geri çekme fırtınası yok.');
  return satir.join('\n') + '\n';
}

if (require.main === module) {
  const bas = deger('--bas') ? Date.parse(deger('--bas')) : sonBaslangic();
  const bit = deger('--bit') ? Date.parse(deger('--bit')) : Date.now();
  if (!Number.isFinite(bas) || !Number.isFinite(bit) || bit < bas) { console.error('Gecersiz aralik'); process.exit(2); }
  const z = ozet(bas, bit);
  if (argv.includes('--json')) console.log(JSON.stringify(z, null, 2));
  else console.log(md(z));
  if (argv.includes('--yaz')) {
    // Release fix 26: the folder follows paths.cjs oturumLog (beside a moved supervisor log in the open-source
    // layout; --out-dir names it outright). A failed write is said on stderr with the folder, and the exit code is 1.
    const dir = deger('--out-dir') ? path.resolve(deger('--out-dir')) : Y.oturumLog();
    const ad = `${z.aralik.bas.replace(/[:.]/g, '-')}-${PROFIL}`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${ad}.md`), md(z));
      fs.writeFileSync(path.join(dir, `${ad}.json`), JSON.stringify(z, null, 2));
      console.error(`[oturum-ozeti] yazildi: ${path.join(dir, `${ad}.md`)}`);
    } catch (e) {
      console.error(`[oturum-ozeti] yazilamadi (${(e && e.code) || 'hata'}): ${dir} (MCMATE_SESSION_SUMMARY_DIR ile yazilabilir bir klasor verin)`);
      process.exitCode = 1;
    }
  }
}

module.exports = { mcpOzet, mcpSatirlari, supOzet, md, temiz, KOORD, olcum, ozet, MCP_LOG, SUP_LOG, OLCUM_ARACI };
