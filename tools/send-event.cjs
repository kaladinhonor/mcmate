// Süpervizör olay API'sine (POST 127.0.0.1:47811/event) anahtarlı olay gönderen tek yardımcı (Görev 7 Ö10).
// Deney/ölçüm betikleri ve sahte ses/yazı istekleri bunu kullanır; anahtarı kendisi bulur, ASLA yazdırmaz.
//
// Modül:
//   const { olayGonder, sesIstegi, anahtarBul } = require('./send-event.cjs')
//   await olayGonder({ source: 'discord_voice', discordId, text, priority: 'now' }, { url, anahtar, zamanAsimiMs })
//     -> { ok, status, veri, ms }   (ağ hatasında atmaz: ok:false, status:0, hata)
//   await sesIstegi('Alice', 'botley odun getir')   // discordId: ayar dosyası people[] (yoksa kisiler.json); kaynak 'stt', neden 'uyandirma'
// Komut satırı:
//   node tools/send-event.cjs --ses Alice "botley odun getir"
//   node tools/send-event.cjs --yazi Alice "neredesin"
//   node tools/send-event.cjs --json '{"source":"system","text":"..."}'
// Anahtar sırası: opts.anahtar > <kök>/.runtime/olay-anahtari (süpervizör yazar; eski OSS yeri <kök>/packages/.runtime de
// okunur, geçerli dosyaların en yenisi) > MCMATE_EVENT_KEY (eski adı MCAI_OLAY_ANAHTARI). Kök (Görev 20 A1, ses köprüsü
// ve süpervizörle aynı kural): MCMATE_ROOT > MCAI_KOK > bu deponun kökü (paketli kurulumda kullanıcı veri klasörü, Görev 30).
// URL: opts.url > MCMATE_EVENT_URL (eski adı MCAI_OLAY_URL) > http://127.0.0.1:${MCAI_PORT_SUP||47811}/event
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { KOK, BOT, veriKoku } = require('./paths.cjs');

const BASLIK = 'x-mcmate-event-key';
/** Görev 31: başlığın eski adı; bir sürüm o da gönderilir (bir sürüm eski süpervizör de kabul etsin). */
const ESKI_BASLIK = 'x-mcai-olay';
const KALIP = /^[A-Za-z0-9_-]{24,128}$/;

/**
 * Kurulum kökü: MCMATE_ROOT > MCAI_KOK > depo kökü (paths.cjs). Görev 30: paketli kurulumda (npm/npx) depo kökü yerine
 * kullanıcı veri klasörü (paths.cjs veriKoku; kaynak kurulumunda sonuç aynı).
 */
function kokBul(env = process.env) {
  return veriKoku(env);
}

/** Anahtar dosyası adayları: <kök>/.runtime, eski OSS yeri <kök>/packages/.runtime. */
function anahtarAdaylari(kok = kokBul()) {
  return [path.join(kok, '.runtime', 'olay-anahtari'), path.join(kok, 'packages', '.runtime', 'olay-anahtari')];
}

function anahtarBul({ env = process.env, dosya, kok } = {}) {
  let en = null;
  for (const f of dosya ? [dosya] : anahtarAdaylari(kok || kokBul(env))) {
    try {
      const a = fs.readFileSync(f, 'utf8').trim();
      if (!KALIP.test(a)) continue;
      const t = fs.statSync(f).mtimeMs;
      if (!en || t > en.t) en = { a, t };
    } catch { /* yok */ }
  }
  if (en) return en.a;
  const e = (env.MCMATE_EVENT_KEY ?? env.MCAI_OLAY_ANAHTARI ?? '').trim();
  return KALIP.test(e) ? e : null;
}

function varsayilanUrl(env = process.env) {
  return env.MCMATE_EVENT_URL || env.MCAI_OLAY_URL || `http://127.0.0.1:${env.MCAI_PORT_SUP || 47811}/event`;
}

async function olayGonder(govde, { url = varsayilanUrl(), anahtar = anahtarBul(), zamanAsimiMs = 3000, fetchFn = fetch } = {}) {
  const t0 = Date.now();
  try {
    const r = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(anahtar ? { [BASLIK]: anahtar, [ESKI_BASLIK]: anahtar } : {}) },
      body: JSON.stringify(govde),
      signal: AbortSignal.timeout(zamanAsimiMs),
    });
    let veri = null;
    try { veri = await r.json(); } catch { /* gövdesiz */ }
    return { ok: r.status === 202 || r.ok, status: r.status, veri, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, status: 0, hata: (e && e.name) || 'hata', ms: Date.now() - t0 };
  }
}

const DISCORD_ID = /^\d{15,22}$/;
const bomsuz = (s) => s.replace(/^\uFEFF/, '');

/** Settings file of an install root: MCMATE_CONFIG (resolved against the root), else config.local.json, else config.json. */
function ayarDosyasi(kok = kokBul(), env = process.env) {
  const c = String(env.MCMATE_CONFIG || '').trim();
  if (c) return path.resolve(kok, c);
  const yerel = path.join(kok, 'config.local.json');
  return fs.existsSync(yerel) ? yerel : path.join(kok, 'config.json');
}

/** discordId of a person in the settings file (people[]: minecraftName, discordId); null when not there. */
function ayardanDiscordId(mcAdi, dosya) {
  try {
    const j = JSON.parse(bomsuz(fs.readFileSync(dosya, 'utf8')));
    const ad = String(mcAdi).toLowerCase();
    const k = (Array.isArray(j.people) ? j.people : [])
      .find((x) => x && String(x.minecraftName || '').toLowerCase() === ad && DISCORD_ID.test(String(x.discordId || '')));
    return k ? String(k.discordId) : null;
  } catch {
    return null;
  }
}

/** The older list file (kisiler.json: { kisiler: [{ mc, discordId }] }): MC name -> discordId, or null. */
function dosyadanDiscordId(mcAdi, kisilerYolu) {
  try {
    const j = JSON.parse(bomsuz(fs.readFileSync(kisilerYolu, 'utf8')));
    const k = (j.kisiler || []).find((x) => String(x.mc).toLowerCase() === String(mcAdi).toLowerCase());
    return k && DISCORD_ID.test(String(k.discordId || '')) ? String(k.discordId) : null;
  } catch {
    return null;
  }
}

/**
 * MC name -> discordId (null when unknown).
 * Release fix 26: the default was <root>/bot/kisiler.json, a file of the private layout only (the open-source tree
 * keeps the bot under packages/ and the people in the settings). Now, like the supervisor (people.ts):
 *   1. the install's settings file (people[]);
 *   2. kisiler.json in the bot folder paths.cjs resolves for this checkout (both layouts): the old default.
 * An explicit `kisilerYolu` reads that file only, as before.
 */
function discordIdBul(mcAdi, kisilerYolu, { kok = kokBul(), env = process.env, botDizini = BOT } = {}) {
  if (kisilerYolu) return dosyadanDiscordId(mcAdi, kisilerYolu);
  return ayardanDiscordId(mcAdi, ayarDosyasi(kok, env)) || dosyadanDiscordId(mcAdi, path.join(botDizini, 'kisiler.json'));
}

/** Sahte Discord isteği (köprü sözleşmesi). istekId ölçüm için (ilk say gecikmesi eşleşmesi). */
function istekGovdesi(kaynak, mcAdi, text, { discordId = discordIdBul(mcAdi), istekId = crypto.randomBytes(5).toString('hex') } = {}) {
  if (!discordId) throw new Error(`discordId bulunamadı: ${mcAdi} (ayar dosyası people[] / kisiler.json)`);
  const ses = kaynak === 'ses';
  return { source: ses ? 'discord_voice' : 'discord_text', user: mcAdi, discordId, text, priority: 'now', kaynak: ses ? 'stt' : 'yazi', neden: ses ? 'uyandirma' : 'mention', istekId };
}
const sesIstegi = (mcAdi, text, opts = {}) => olayGonder(istekGovdesi('ses', mcAdi, text, opts), opts);
const yaziIstegi = (mcAdi, text, opts = {}) => olayGonder(istekGovdesi('yazi', mcAdi, text, opts), opts);

module.exports = { BASLIK, ESKI_BASLIK, kokBul, anahtarAdaylari, anahtarBul, varsayilanUrl, olayGonder, discordIdBul, ayarDosyasi, istekGovdesi, sesIstegi, yaziIstegi, KOK };

if (require.main === module) {
  (async () => {
    const a = process.argv.slice(2);
    let r;
    if (a[0] === '--json') r = await olayGonder(JSON.parse(a[1]));
    else if (a[0] === '--ses' || a[0] === '--yazi') r = await olayGonder(istekGovdesi(a[0].slice(2), a[1], a.slice(2).join(' ')));
    else {
      console.error('kullanım: node tools/send-event.cjs --ses <McAdi> "<metin>" | --yazi <McAdi> "<metin>" | --json \'{...}\'');
      process.exit(2);
    }
    console.log(JSON.stringify({ ok: r.ok, status: r.status, ms: r.ms, ...(r.veri ? { veri: r.veri } : {}), ...(r.hata ? { hata: r.hata } : {}) }));
    process.exit(r.ok ? 0 : 1);
  })();
}
