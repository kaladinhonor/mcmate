// @ts-check
// Ayarlar: ses/ayarlar.json (gizli değil), sürümlü İngilizce ayarlar (settings.js: botName, voice.*, people[],
// owner, channels.discord; yalnız okunur), Discord token'ı: ortam (channels.discord.tokenEnv, yoksa DISCORD_TOKEN),
// yoksa <kök>/gizli/discord.env (yalnız DISCORD_TOKEN okunur). Kök: settings.js rootDir (MCMATE_ROOT > MCAI_KOK >
// depo kökü arama; özel `ses/` ve OSS `packages/voice/` yerleşiminde aynı kök, süpervizör ve ms-login ile aynı dosyalar).
import { readFileSync, existsSync, statSync, appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { settingsOf, settingsSource, forbiddenNames, personByDiscordId, botName, wakeWords, secondaryWakeWords, discordChannelIds, rootDir, voiceDataDir } from './settings.js';

export const SES_KOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Kurulum kökü (A1: ortam ve depo kökü arama; eskiden yalnız ses/ klasörünün bir üstü). */
export const MCAI_KOK = rootDir();
/**
 * Görev 30: written / user-installed voice data (sesler/, kayitlar/, modeller/, tts/.venv, tts/tts.log). Same as SES_KOK
 * in a checkout; `<install root>/data/voice` in a packaged install, whose package folder is never written to.
 */
export const SES_VERI = voiceDataDir({ root: MCAI_KOK });

/**
 * Task 26: files that can hold the bot's Minecraft name, in reading order. The open-source `mcmate login` writes
 * `<root>/data/minecraft-name.txt`; the private tools write `<root>/gizli/oyun-adi.txt`. Before Task 26 the bridge read
 * only the second one, so an open-source install never learned the bot's name (no name wake word).
 */
export function oyunAdiAdaylari(kok = MCAI_KOK) {
  return [path.join(kok, 'data', 'minecraft-name.txt'), path.join(kok, 'gizli', 'oyun-adi.txt')];
}

/** Kökten türeyen yollar (gizli/oyun-adi.txt, gizli/discord.env, SORULAR.md). */
export function kokYollari(kok = MCAI_KOK) {
  return {
    oyunAdiYolu: path.join(kok, 'gizli', 'oyun-adi.txt'),
    oyunAdiYollari: oyunAdiAdaylari(kok),
    tokenYolu: path.join(kok, 'gizli', 'discord.env'),
    sorularYolu: path.join(kok, 'SORULAR.md'),
  };
}

export const VARSAYILAN_UYANDIRMA = ['bot', 'botum'];

export const VARSAYILAN_AYARLAR = {
  guildId: '',
  sesKanaliId: '',
  yaziKanaliId: '',
  apiPort: 47812,
  supervisorUrl: 'http://127.0.0.1:47811',
  ttsUrl: 'http://127.0.0.1:47813',
  sttModeli: 'seda-v0.2',
  sttThreads: 1,
  sttIsci: true, // A07-3: STT worker_threads içinde (false: eski ana iş parçacığı yolu)
  discordSessizlikMs: 800,
  enerjiEsigi: 0.012,
  enerjiSessizlikMs: 700,
  enAzKonusmaMs: 300,
  konusmaPenceresiSn: 20,
  maxSayKarakter: 300,
  onaySesiBeklemeSn: 4,
  durumUrl: 'http://127.0.0.1:47814',
  durumZamanAsimiMs: 700,
  hizliCevap: true,
  // A07-5: açılışta ses kanalına girme (KARARLAR.md); kanalda insan kalmayınca bu kadar sn sonra çık
  acilistaSeseGir: false,
  bosKanalCikisSn: 30,
  // A07-1: STT ipucu (hotword) listesi; kişilerin adları ve STT takma adları (people[]) ile botun adı varyantları köprüde eklenir.
  sttIpucu: true,
  sttIpucuSkoru: 1.5,
  sttIpuclari: ['creeper', 'netherite', 'redstone', 'enderman', 'ender'],
  // KARARLAR.md:80 düzeltme sözlüğü (text.js STT_DUZELTME)
  sttDuzeltme: true,
  oyunAdiYolu: kokYollari().oyunAdiYolu,
  // İsteğe bağlı ek kişi dosyası (esnek biçim, kisiKaydiBul); varsayılan yok: kişiler ayarların people[] listesinden gelir.
  kisilerYolu: null,
  tokenYolu: kokYollari().tokenYolu,
  sorularYolu: kokYollari().sorularYolu,
};

function jsonOku(yol) {
  return JSON.parse(readFileSync(yol, 'utf8').replace(/^\uFEFF/, ''));
}

/**
 * ses/ayarlar.json + sürümlü ayarlar. Ayar dosyası varsa `settingsFile` (değişince yeniden okunur), yoksa özel
 * dönüştürücünün çıktısı `settings` olarak eklenir. Discord kimlikleri ses/ayarlar.json'da yoksa channels.discord'dan.
 */
export function ayarlariYukle(yol = path.join(SES_KOK, 'ayarlar.json'), env = process.env) {
  let dosya = {};
  if (existsSync(yol)) dosya = jsonOku(yol);
  const kok = rootDir(env);
  const kaynak = settingsSource(env, kok);
  const kimlikler = discordChannelIds(kaynak.file ? settingsOf({ settingsFile: kaynak.file }) : kaynak.settings);
  for (const k of Object.keys(kimlikler)) if (dosya[k]) delete kimlikler[k];
  return { ...VARSAYILAN_AYARLAR, ...kokYollari(kok), ...kimlikler, ...dosya, ...(kaynak.file ? { settingsFile: kaynak.file } : { settings: kaynak.settings }) };
}

/**
 * Dosya kimliği önbellekli JSON okuyucu; dosya yoksa/bozuksa null. Anahtar yalnız mtime değil (G17 EK 3: Windows CI'da
 * aynı zaman diliminde yeniden yazılan dosyanın mtimeMs'i değişmedi, eski içerik döndü): mtime + ctime + boyut + inode.
 */
export function dosyaDamgasi(st) {
  return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
}

function onbellekliOkuyucu() {
  let son = { yol: null, damga: null, veri: null };
  return (yol) => {
    try {
      const damga = dosyaDamgasi(statSync(yol));
      if (son.yol === yol && son.damga === damga) return son.veri;
      const veri = jsonOku(yol);
      son = { yol, damga, veri };
      return veri;
    } catch {
      return null;
    }
  };
}

const kisiOku = onbellekliOkuyucu();

/** Sahibin hesabı ve yasak hesaplar (owner.minecraftName + owner.forbiddenAccounts): botun adı olamaz, uyandırma kelimesi de yapılmaz. */
const yasakAdlar = (ayarlar) => forbiddenNames(settingsOf(ayarlar));

/**
 * gizli/oyun-adi.txt -> botun oyun adı (yalnız bu gizli dosya okunur; içerik gizli değil).
 * Yoksa/geçersizse ya da yasak adsa null.
 */
export function botAdiOku(ayarlar) {
  // An explicitly configured `oyunAdiYolu` (voice settings file, tests) is the only file read; otherwise the
  // candidates of the install root in order (first file with a valid, allowed name wins).
  const varsayilan = ayarlar.oyunAdiYollari?.[1];
  const adaylar = Array.isArray(ayarlar.oyunAdiYollari) && (!ayarlar.oyunAdiYolu || ayarlar.oyunAdiYolu === varsayilan)
    ? ayarlar.oyunAdiYollari : [ayarlar.oyunAdiYolu];
  for (const yol of adaylar) {
    if (!yol) continue;
    try {
      const ilk = readFileSync(yol, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
      if (!/^[A-Za-z0-9_]{3,16}$/.test(ilk)) continue;
      if (yasakAdlar(ayarlar).includes(ilk.toLowerCase())) continue;
      return ilk;
    } catch { /* missing file: next candidate */ }
  }
  return null;
}

/**
 * Oyun adından STT'nin yazabileceği uyandırma varyantları (sezgisel):
 * küçük harf; rakam/alt çizgi atılmış; CamelCase/_ ile bölünmüş ifade; rakamların harf karşılığı (0->o, 4->a...);
 * İngilizce yazımın Türkçe okunuşu (w->v, q->k, x->ks, ph->f, th->t, ee->i, oo->u, c+e/i->s).
 * Eşleştirici ayrıca 5+ harfte 1 harf hatası tolere eder (text.js).
 */
export function adVaryantlari(ad, yasak = []) {
  if (!ad || !/^[A-Za-z0-9_]{3,16}$/.test(ad) || yasak.includes(ad.toLowerCase())) return [];
  const v = new Set();
  const kucuk = ad.toLowerCase();
  v.add(kucuk);
  const leet = kucuk.replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/_/g, '');
  v.add(leet);
  v.add(kucuk.replace(/[0-9_]+/g, ''));
  const bolunmus = ad.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Za-z])([0-9])/g, '$1 $2').replace(/_+/g, ' ').toLowerCase().replace(/[0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (bolunmus.includes(' ') && bolunmus.split(' ').every((p) => p.length >= 3)) v.add(bolunmus);
  const okunus = (s) => s.replace(/ph/g, 'f').replace(/th/g, 't').replace(/ee/g, 'i').replace(/oo/g, 'u')
    .replace(/c(?=[eiy])/g, 's').replace(/w/g, 'v').replace(/q/g, 'k').replace(/x/g, 'ks');
  v.add(okunus(leet));
  v.add(okunus(kucuk.replace(/[0-9_]+/g, '')));
  return [...v].filter((x) => x.replace(/\s/g, '').length >= 3);
}

/**
 * Görev 7 md.7: "bot"/"botum" tek başına uyandırmaz (Minecraft Türkçesinde çizme/sandal; gerçek ses verisi yok,
 * karar ihtiyatlı). Yalnız "ikincil": aynı cümlede birincil bir kelime (botun adı...) varsa zaten uyanılır ve ikincil
 * kelime komuttan ayıklanır; tek istisna kısa "bot dur" (modelsiz dur). Eski davranış: MCMATE_BOT_NAME_WAKES=1.
 */
export const IKINCIL_UYANDIRMA_VARSAYILAN = ['bot', 'botum'];

/** voice.secondaryWakeWords (yoksa varsayılan). */
export function ikincilUyandirma(ayarlar) {
  return secondaryWakeWords(settingsOf(ayarlar)) ?? [...IKINCIL_UYANDIRMA_VARSAYILAN];
}

/** botName (ayarlar) + gizli/oyun-adi.txt adının STT varyantları (yasak adlar hariç). */
export function botAdiVaryantlari(ayarlar) {
  const s = settingsOf(ayarlar);
  const yasak = forbiddenNames(s);
  return [...new Set([...adVaryantlari(botName(s), yasak), ...adVaryantlari(botAdiOku(ayarlar), yasak)])];
}

/** Uyandıran (birincil) kelimeler: uyandirmaKelimeleri eksi ikinciller (MCMATE_BOT_NAME_WAKES=1: eski, hepsi). */
export function birincilUyandirma(ayarlar, env = process.env) {
  const tum = uyandirmaKelimeleri(ayarlar);
  if (env.MCMATE_BOT_NAME_WAKES === '1') return [...new Set([...tum, ...ikincilUyandirma(ayarlar)])];
  const ik = new Set(ikincilUyandirma(ayarlar).map((x) => x.toLocaleLowerCase('tr-TR')));
  const b = tum.filter((x) => !ik.has(x.toLocaleLowerCase('tr-TR')));
  if (b.length) return b;
  // Hepsi ikincilse: botun adı varyantları, o da yoksa yapılandırılmış kelimeler (ikinciller dahil), yoksa boş.
  const ad = botAdiVaryantlari(ayarlar);
  return ad.length ? ad : wakeWords(settingsOf(ayarlar)) ?? [];
}

/** voice.wakeWords (yoksa varsayılan) + botun adı ve varyantları (botName / oyun adı biliniyorsa). */
export function uyandirmaKelimeleri(ayarlar) {
  const temel = wakeWords(settingsOf(ayarlar)) ?? [...VARSAYILAN_UYANDIRMA];
  for (const x of botAdiVaryantlari(ayarlar)) if (!temel.includes(x)) temel.push(x);
  return temel;
}

/**
 * Discord ID -> kişi kaydı {mc, arkadas}. Önce ayarların people[] listesi; yoksa isteğe bağlı kisilerYolu dosyası.
 * Dosya biçimleri esnek:
 * - [{discordId, mc|mcAdi|minecraft|ad, arkadas?}, ...]  veya {kisiler: [...]}
 * - {"<discordId>": "McAdi"} veya {"<discordId>": {mc: "McAdi"}}
 * - {"McAdi": {discordId: "..."}}
 * arkadas alanı yoksa arkadaş sayılır; açıkça false ise arkadaş değildir.
 */
export function kisiKaydiBul(ayarlar, discordId) {
  if (!discordId) return null;
  const p = personByDiscordId(settingsOf(ayarlar), discordId);
  if (p) return p;
  if (!ayarlar.kisilerYolu) return null;
  const v = kisiOku(ayarlar.kisilerYolu);
  if (!v) return null;
  const adAl = (o) => o?.mc ?? o?.mcAdi ?? o?.mc_adi ?? o?.minecraft ?? o?.oyunAdi ?? null;
  const idAl = (o) => String(o?.discordId ?? o?.discord_id ?? o?.discord ?? '');
  const kayit = (mc, o) => (mc ? { mc: String(mc), arkadas: o?.arkadas !== false } : null);
  const liste = Array.isArray(v) ? v : Array.isArray(v.kisiler) ? v.kisiler : null;
  if (liste) {
    const k = liste.find((o) => idAl(o) === String(discordId));
    return k ? kayit(adAl(k) ?? k.ad, k) : null;
  }
  const dogrudan = v[String(discordId)];
  if (typeof dogrudan === 'string') return kayit(dogrudan, null);
  if (dogrudan && typeof dogrudan === 'object') return kayit(adAl(dogrudan) ?? dogrudan.ad, dogrudan);
  for (const [ad, o] of Object.entries(v)) {
    if (o && typeof o === 'object' && idAl(o) === String(discordId)) return kayit(adAl(o) ?? ad, o);
  }
  return null;
}

/** Discord ID -> MC adı (eşleşme yoksa null). */
export function mcAdiBul(ayarlar, discordId) {
  return kisiKaydiBul(ayarlar, discordId)?.mc ?? null;
}

const ENV_ADI = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Discord bot token'ı; içerik asla yazdırılmaz. A45(4): önce ortam (channels.discord.tokenEnv, yoksa DISCORD_TOKEN;
 * kurulum sihirbazı token'ı bu adla .env'e yazar), yoksa gizli/discord.env içindeki DISCORD_TOKEN satırı.
 */
export function tokenOku(ayarlar, env = process.env) {
  const ad = settingsOf(ayarlar)?.channels?.discord?.tokenEnv;
  const envAdi = typeof ad === 'string' && ENV_ADI.test(ad.trim()) ? ad.trim() : 'DISCORD_TOKEN';
  const e = typeof env?.[envAdi] === 'string' ? env[envAdi].trim() : '';
  if (e) return e;
  if (!ayarlar.tokenYolu || !existsSync(ayarlar.tokenYolu)) return null;
  const satirlar = readFileSync(ayarlar.tokenYolu, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const s of satirlar) {
    const m = s.match(/^\s*DISCORD_TOKEN\s*=\s*(.*)\s*$/);
    if (m) {
      const t = m[1].replace(/^["']|["']$/g, '').trim();
      return t || null;
    }
  }
  return null;
}

const SORU_ISARET = '<!-- ses-kopru: discord -->';

const SAGLAYICI_ADI = { 'cloud-free': 'Google (Gemini + Cloud TTS)', 'cloud-paid': 'ElevenLabs' };

/**
 * Task 26 (Y18 + B17a): the "what the owner still has to provide" text, generated for THIS install: real paths from
 * the resolved install root (no fixed developer path), the token variable that is actually read, and a consent line
 * that matches the selected voice provider (local processing vs. audio sent to a cloud provider).
 * @param {object} [o]
 * @param {string} [o.kok]            install root
 * @param {string} [o.sesKok]        voice package directory
 * @param {string} [o.tokenEnv]      token variable name (channels.discord.tokenEnv, default DISCORD_TOKEN)
 * @param {string} [o.tokenYolu]     legacy token file (private layout)
 * @param {string|null} [o.settingsFile]  config file in use (null: none found)
 * @param {'local'|'cloud-free'|'cloud-paid'} [o.provider]
 * @param {boolean} [o.bulutStt]     speech-to-text really runs in the cloud (keys present)
 * @param {'kws'|'text'|'both'} [o.wakeMod]
 * @param {string} [o.dil]           'tr' | 'en' | ...
 */
export function soruMetni({ kok = MCAI_KOK, sesKok = SES_KOK, tokenEnv = 'DISCORD_TOKEN', tokenYolu, settingsFile = null, provider = 'local', bulutStt = false, wakeMod = 'kws', dil = 'tr' } = {}) {
  const ayarDosyasi = settingsFile ?? path.join(kok, 'config.json');
  const envDosyasi = path.join(kok, '.env');
  const eskiToken = tokenYolu ?? path.join(kok, 'gizli', 'discord.env');
  const eskiAyar = path.join(sesKok, 'ayarlar.json');
  const saglayici = SAGLAYICI_ADI[provider] ?? null;
  const tr = String(dil).toLowerCase().startsWith('tr');
  const k = (s) => `\`${s}\``;
  if (tr) {
    const riza = bulutStt && saglayici
      ? (wakeMod === 'kws'
        ? `Bot ses kanalını dinler. Uyandırma sözcüğü bu bilgisayarda aranır; botun adı duyulan cümleler ve ardından açılan kısa konuşma penceresindeki sözler yazıya çevrilmek üzere **${saglayici}** bulut servisine gönderilir (seçili sağlayıcı: ${k(provider)}). Köprü ses kaydı tutmaz. Arkadaşlara haber verin.`
        : `Bot ses kanalını dinler ve kanaldaki TÜM konuşma yazıya çevrilmek üzere **${saglayici}** bulut servisine gönderilir (seçili sağlayıcı: ${k(provider)}, uyandırma kipi ${k(wakeMod)}). Köprü ses kaydı tutmaz. Arkadaşlara haber verin.`)
      : 'Bot ses kanalını dinleyip yazıya çeviriyor (bu bilgisayarda, kayıt tutmadan; ses başka bir servise gönderilmez). Arkadaşlara haber verin.';
    return `
## Discord ses köprüsü için gerekenler ${SORU_ISARET}

Köprü (${k(sesKok)}) hazır ama Discord'a bağlanmak için şunlar lazım:

1. **Discord bot token'ı** — ${k(envDosyasi)} dosyasına tek satır: ${k(`${tokenEnv}=...`)} (sohbete/rapora yazmayın). Eski özel kurulumda ${k(eskiToken)} içindeki ${k('DISCORD_TOKEN=...')} satırı da okunur.
   - https://discord.com/developers/applications → **New Application** → **Bot** sekmesi → **Reset Token** → kopyala.
   - Aynı sayfada **Privileged Gateway Intents**:
     - **Message Content Intent**: AÇ (yazılı kanalda mention'sız çağrıyı okumak için).
     - **Server Members Intent**: açılması önerilir; köprü şu an zorunlu tutmuyor, tek üye adını REST ile alıyor.
     - **Presence Intent**: gerekmez (kapalı kalabilir).
   - "Public Bot" kapalı olabilir (yalnız siz davet edin).
2. **Botu sunucuya davet** — şu linkte ${k('<APP_ID>')} yerine **General Information → Application ID** yazın:
   ${k('https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot%20applications.commands&permissions=3214336')}
   - İzinler (3214336): View Channel, Send Messages, Read Message History, Connect, Speak.
   - Ses kanalı kısıtlıysa bota/rolüne o kanalda da Connect + Speak verin.
3. **ID'ler** — Discord'da Ayarlar → Gelişmiş → **Geliştirici Modu** açın, sonra sağ tık → "ID'yi Kopyala":
   - Sunucu (guild) ID: ____
   - Ses kanalı ID: ____
   - Yazılı kanal ID (botun yazacağı kanal): ____
   - Bunlar gizli değil; ${k(ayarDosyasi)} içinde ${k('channels.discord.guildId')}, ${k('voiceChannelId')}, ${k('textChannelId')} olarak girilecek (eski özel kurulum: ${k(eskiAyar)} içinde ${k('guildId')}, ${k('sesKanaliId')}, ${k('yaziKanaliId')}).
4. **Arkadaşların Discord kullanıcı ID'leri** (MC adı ↔ Discord eşlemesi, ayarlarda ${k('people[].discordId')}):
   - <MC adı> (<ad>): ____
5. **Rıza notu:** ${riza}
`;
  }
  const consent = bulutStt && saglayici
    ? (wakeMod === 'kws'
      ? `The bot listens to the voice channel. The wake word is detected on this computer; sentences in which the bot's name is heard, and what is said in the short conversation window that follows, are sent to the **${saglayici}** cloud service for transcription (selected provider: ${k(provider)}). The bridge keeps no recordings. Tell your friends.`
      : `The bot listens to the voice channel and ALL speech in the channel is sent to the **${saglayici}** cloud service for transcription (selected provider: ${k(provider)}, wake mode ${k(wakeMod)}). The bridge keeps no recordings. Tell your friends.`)
    : 'The bot listens to the voice channel and transcribes speech on this computer, without keeping recordings; audio is not sent to any other service. Tell your friends.';
  return `
## What the Discord voice bridge still needs ${SORU_ISARET}

The bridge (${k(sesKok)}) is installed but cannot connect to Discord yet:

1. **Discord bot token** — one line in ${k(envDosyasi)}: ${k(`${tokenEnv}=...`)} (never paste it into a chat or report).
   - https://discord.com/developers/applications → **New Application** → **Bot** tab → **Reset Token** → copy.
   - On the same page, **Privileged Gateway Intents**:
     - **Message Content Intent**: ON (to read messages without a mention in the text channel).
     - **Server Members Intent**: recommended; not required today.
     - **Presence Intent**: not needed.
   - "Public Bot" may stay off (only you invite it).
2. **Invite the bot** — replace ${k('<APP_ID>')} with **General Information → Application ID**:
   ${k('https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot%20applications.commands&permissions=3214336')}
   - Permissions (3214336): View Channel, Send Messages, Read Message History, Connect, Speak.
   - If the voice channel is restricted, also give the bot or its role Connect + Speak there.
3. **IDs** — in Discord turn on Settings → Advanced → **Developer Mode**, then right-click → "Copy ID":
   - Server (guild) ID: ____
   - Voice channel ID: ____
   - Text channel ID (where the bot writes): ____
   - They are not secret; put them in ${k(ayarDosyasi)} as ${k('channels.discord.guildId')}, ${k('voiceChannelId')}, ${k('textChannelId')}.
4. **Your friends' Discord user IDs** (Minecraft name ↔ Discord, ${k('people[].discordId')} in the settings):
   - <Minecraft name> (<name>): ____
5. **Consent note:** ${consent}
`;
}

/**
 * The text for a private-layout install with the local provider, in Turkish (kept for callers that imported the old
 * constant). Paths come from the resolved install root, not from a fixed developer path.
 */
export const SORU_METNI = soruMetni();

/** SORULAR.md'ye Discord bölümünü bir kez ekler (yoksa dosyayı oluşturur, varsa sona ekler). `metin`: soruMetni(...) çıktısı. */
export function sorulariYaz(ayarlar, metin = SORU_METNI) {
  const yol = ayarlar.sorularYolu;
  if (existsSync(yol)) {
    const icerik = readFileSync(yol, 'utf8');
    if (icerik.includes(SORU_ISARET)) return false;
    appendFileSync(yol, (icerik.endsWith('\n') ? '' : '\n') + metin, 'utf8');
  } else {
    writeFileSync(yol, (/^\s*## What/.test(metin) ? '# QUESTIONS — what the owner still has to provide\n' : '# SORULAR — sahipten gerekenler\n') + metin, 'utf8');
  }
  return true;
}
