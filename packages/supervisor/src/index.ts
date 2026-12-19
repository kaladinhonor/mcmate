// Giriş: node dist/index.js [--gercek] [--mcpsiz] [--sahte-mcp <js>] [--sync-yok] [--sure-dk N]
import './env-migrate.js' // first: legacy env names → MCMATE_* before other modules read env (Görev 14 B4)
import path from 'node:path'
import { BILINMIYOR, BOT_DIR, MC_AI_ROOT, INSTALL_ROOT, botDosyasi, ensureBotDir, ossDuzeni, installSettings, loadAyarlar, oyunAdiDosyasiEtiketi, ProfilHatasi, profilBotAdi, readBotName, readJson, type McpProfilDosyasi } from './config.js'
import { connectionPlan, useSettingsServerDefault } from './settings/connection.js'
import { unappliedSettings } from './settings/runtime.js'
import { RuntimePolicy, attachRuntimePolicy, ownerDiscordId, policyOptionsFrom } from './runtime-policy.js'
import { policyTimeZone } from './play-hours.js'
import { setEventLabelLanguage } from './event-queue.js'
import { dogrulaHepsi } from './validate-config.js'
import { olayAnahtariHazirla, startEventApi } from './http-api.js'
import { Supervisor, type SupervisorConfig } from './supervisor.js'
import { startPlayerGateway, type SpendCheck } from './provider/player-gateway.js'
import { selectAdvisorCaller } from './advisor/caller-select.js'
import { isHarnessAdapter } from './provider/harness/index.js'
import { danismanZamanAsimiSn, oyuncuTemposu } from './provider/pace.js'
import { OTURUM_DOSYASI_ADI } from './player-session.js'
import { bindShutdownSignals } from './shutdown-signals.js'
import type { RolesSource } from './provider/roles.js'
import { cacheCatalogLookup, resolveAutoModels } from './provider/auto-model.js'

async function main() {
  ensureBotDir() // Görev 30 (review A): packaged install: the model processes' working folder exists (config.ts)
  const argv = process.argv.slice(2)
  const has = (f: string) => argv.includes(f)
  const val = (f: string) => {
    const i = argv.indexOf(f)
    return i >= 0 ? argv[i + 1] : undefined
  }
  // --sure-dk N (A10-8; argument check before the config check): the launcher passes it and also starts its own
  // timer process; the supervisor's timer is the second layer (the run ends on time even if that process dies).
  const sureHam = val('--sure-dk')
  const sureDk = sureHam !== undefined ? Number(sureHam) : null
  if (sureDk !== null && !(sureDk > 0 && sureDk <= 24 * 60)) {
    console.error('--sure-dk 0-1440 arası dakika olmalı (ör. --sure-dk 10)')
    process.exit(2)
  }
  // A10-2: yapılandırma şeması. Hata → açılış durur (dosya + alan). Geçiş için MCMATE_CONFIG_CHECK=warn
  // hataları yalnız uyarı yapar (eksik saatlikTurSiniri yine de sınırı kapatmaz: 400 varsayılan).
  const dogrulama = dogrulaHepsi()
  for (const u of dogrulama.uyarilar) console.warn(`UYARI: ${u}`)
  if (dogrulama.hatalar.length) {
    for (const h of dogrulama.hatalar) console.error(`YAPILANDIRMA HATASI: ${h}`)
    if (process.env.MCMATE_CONFIG_CHECK !== 'warn') process.exit(2)
  }
  // Görev 14 B4: model-facing event labels follow the install language (private 'tr' unchanged, open-source default 'en').
  setEventLabelLanguage(installSettings().settings.language)
  const ayarlar = loadAyarlar()
  // Görev 27: claude-agent "auto" → cached catalog recommendation or the role default (never the literal "auto").
  const otoModel = await resolveAutoModels(installSettings().settings as RolesSource, cacheCatalogLookup(installSettings().root))
  if (ayarlar.altAjanModeli === 'auto') ayarlar.altAjanModeli = otoModel.advisor?.model ?? otoModel.player?.model ?? ayarlar.altAjanModeli
  if (otoModel.player) {
    ayarlar.model = otoModel.player.model
    console.warn(`model: roles.player auto -> ${otoModel.player.model} (${otoModel.player.source === 'catalog' ? 'model catalog' : 'built-in default; `mcmate models` fills the catalog'}${otoModel.player.note ? `; ${otoModel.player.note}` : ''})`)
  }
  if (otoModel.advisor && ayarlar.danisman) {
    ayarlar.danisman.model = otoModel.advisor.model
    console.warn(`model: roles.advisor auto -> ${otoModel.advisor.model} (${otoModel.advisor.source === 'catalog' ? 'model catalog' : 'built-in default'}${otoModel.advisor.note ? `; ${otoModel.advisor.note}` : ''})`)
  }
  const dosyaBotAdi = readBotName()
  let mcp: SupervisorConfig['mcp']
  if (has('--mcpsiz')) mcp = null
  else if (val('--sahte-mcp')) mcp = { sahte: { command: process.execPath, args: [val('--sahte-mcp')!] } }
  else {
    try {
      // Görev 20 C01: tek bağlantı planı (doctor ve eklenti de aynı işlevi kullanır): açık kaynak düzeninde kurulumun
      // kaydettiği sunucu/port/bot adı; uzak sunucu --gercek + sahip onayı + public_strict ister.
      const i = installSettings()
      const profiles = readJson<McpProfilDosyasi>(botDosyasi('mcp-profiles.json'))
      const plan = connectionPlan({
        profiles,
        server: i.settings.server,
        real: has('--gercek'),
        useSettingsServer: useSettingsServerDefault(ossDuzeni(i.root)),
        root: MC_AI_ROOT,
        installRoot: i.root, // Görev 27: Microsoft cache folder relative to the checkout, like `mcmate login`
        ...(i.file ? { approvalFile: i.file } : {}),
        botName: dosyaBotAdi,
      })
      const { source, host, port, username, remote, ...profil } = plan
      mcp = { profil }
      console.log(`bağlantı: ${host}:${port} kullanıcı=${username || '?'} kaynak=${source}${remote ? ' (uzak)' : ''}`)
    } catch (e) {
      if (e instanceof ProfilHatasi) {
        console.error(`Profil reddedildi${e.code ? ` [${e.code}]` : ''}: ${e.message}`)
        process.exit(2)
      }
      throw e
    }
  }
  // Yerel profillerde ad profilden (MINECRAFT_USERNAME); gercek'te girişten öğrenilen oyun-adi.txt.
  const botAdi = profilBotAdi(mcp && 'profil' in mcp ? mcp.profil : null, dosyaBotAdi)
  if (botAdi === BILINMIYOR) console.warn(`UYARI: botun oyun adı bilinmiyor (${oyunAdiDosyasiEtiketi()} yok ya da geçersiz).`)
  if (mcp && 'profil' in mcp && mcp.profil.ad !== 'gercek' && ayarlar.yerelHafizaKlasoru) {
    ayarlar.hafizaKlasoru = ayarlar.yerelHafizaKlasoru
    console.log(`yerel profil: notlar ${ayarlar.hafizaKlasoru}`)
  }
  // Görev 20: şemada olup bu modda uygulanmayan, varsayılan dışı ayarlar açıkça söylenir (settings/runtime.ts tablosu).
  for (const u of unappliedSettings(installSettings().settings, 'standalone')) console.warn(`UYARI: setting not applied: ${u.field} (${u.note})`)
  if (!useSettingsServerDefault(ossDuzeni(installSettings().root)) && installSettings().settings.server)
    console.warn('UYARI: settings `server` is not used in this layout; bot/mcp-profiles.json decides (MCMATE_SETTINGS_SERVER=1 to use it)')
  // Ö10: /event anahtarı (MCP'ye ortamla, araçlara/köprüye .runtime/olay-anahtari ile). Loglanmaz.
  const olay = olayAnahtariHazirla(INSTALL_ROOT) // Görev 20 (W12 kontratı): kurulum kökünün .runtime'ı; mcmate stop, hub, köprü ve send-event oradan okur (OSS'te packages/ değil)
  // Görev 15: player model routing: claude-agent auth env, or the loopback translation gateway (other providers).
  // Release fix 26 (Y13): the gateway asks the day/month budget before every upstream call. The policy and the
  // supervisor exist only later, so the check is bound late; until then the gateway admits (nothing runs yet).
  let gecitButceDenetimi: SpendCheck | undefined
  const oyuncuGecidi = await startPlayerGateway(installSettings().settings as RolesSource, process.env, { spendCheck: (usd) => gecitButceDenetimi?.(usd) ?? null })
  // Görev 17: harness oyuncuları (OpenCode/Codex) MCP sonucunun yalnız metnini görür; fast profilin özet metni
  // ("status{...}") onlara bilgi vermez. Bu durumda MCP tam JSON metni üretir (profil açıkça verdiyse dokunulmaz).
  const ayarDosyasi = installSettings().settings as { roles?: { player?: { provider?: string } }; providers?: Record<string, { adapter?: string }> }
  const oyuncuSaglayici = ayarDosyasi.roles?.player?.provider
  if (mcp && 'profil' in mcp && oyuncuSaglayici && isHarnessAdapter(ayarDosyasi.providers?.[oyuncuSaglayici]?.adapter) && mcp.profil.env.MCP_TEXT_MIRROR === undefined)
    mcp.profil.env.MCP_TEXT_MIRROR = 'full'
  if (oyuncuGecidi.mode === 'gateway') console.warn(`UYARI: experimental: non-Anthropic player via translation gateway (${oyuncuGecidi.gateway?.url})`)
  // Görev 19 B: Anthropic dışı oyuncunun temposu (acil kesme, tur sınırları) ve danışman zaman aşımı (ön ayardan).
  const tempoKaynak = installSettings().settings as Parameters<typeof oyuncuTemposu>[0]
  const tempo = oyuncuTemposu(tempoKaynak)
  // Anthropic dışı danışmanda açık `advisor.timeoutSec` taban sayılır (kurulum 45 yazar; DeepSeek high 41-45 s düşünür).
  const tempoSn = ayarlar.danisman ? danismanZamanAsimiSn(tempoKaynak) : undefined
  const danismanSn = tempoSn !== undefined ? Math.max(ayarlar.danisman?.zamanAsimiSn ?? 0, tempoSn) : undefined
  if (danismanSn !== undefined && ayarlar.danisman) ayarlar.danisman.zamanAsimiSn = danismanSn
  // Görev 19 A4: araştırmalı danışma (WebSearch/WebFetch + indirme) yalnız claude-agent danışmanda var. Danışman
  // Anthropic dışı bir sağlayıcıdaysa (complete() yolu, web aracı yok) araştırma tetikleri hızlı yola düşer; yoksa
  // model "WebSearch aracın var" istemiyle araçsız kalıp kaynak uydurabilirdi. Oyuncu modeli bunu etkilemez.
  const danismanSecimi = selectAdvisorCaller(installSettings().settings as RolesSource, { cwd: BOT_DIR })
  if (danismanSecimi.kind === 'provider' && ayarlar.danisman && ayarlar.danisman.arastirmaAcik !== false) {
    ayarlar.danisman.arastirmaAcik = false
    console.warn('UYARI: danışman Anthropic dışı sağlayıcıda: araştırmalı danışma (web/indirme) kapalı, hızlı plan yolu kullanılıyor.')
  }
  // Görev 7 B': gerçek Sonnet danışman çağırıcısı yalnız burada verilir (testler vermez → kapalı). MCMATE_ADVISOR=0: A kolu.
  const sup = new Supervisor({
    ayarlar,
    mcp,
    syncOnExit: !has('--sync-yok'),
    botAdi,
    olayAnahtari: olay.anahtar,
    danismanCagirici: danismanSecimi.caller,
    // S4 devri: kol başına jsonl klasörü (izle.cjs/olcum.cjs ile aynı ad). Yoksa LOG_DIR (MCAI_KOK/supervisor/loglar).
    logDir: process.env.MCMATE_SUPERVISOR_LOG || undefined,
    extraEnv: { ...oyuncuGecidi.env },
    // Görev 21 EK 4: oyuncu oturum kimliği diskte; yeniden başlayınca resume (session.resume=false kapatır).
    oturumDosyasi: path.join(INSTALL_ROOT, '.runtime', OTURUM_DOSYASI_ADI),
    ...(oyuncuGecidi.playerCost ? { playerCost: oyuncuGecidi.playerCost } : {}),
    tempo,
  })
  sup.write({ t: 'tempo', ...tempo, danismanYolu: danismanSecimi.kind, ...(danismanSn !== undefined ? { danismanZamanAsimiSn: danismanSn } : {}) })
  const profilAd = mcp && 'profil' in mcp ? mcp.profil.ad : mcp ? 'sahte' : 'yok'
  sup.write({ t: 'basla', profil: profilAd, model: ayarlar.model, pid: process.pid, botAdi, danisman: sup.danisman.acik ? sup.danisman.ayar.model : 'kapali', ...(sureDk ? { sureDk } : {}) })
  if (dogrulama.hatalar.length || dogrulama.uyarilar.length) sup.write({ t: 'yapilandirma', hatalar: dogrulama.hatalar, uyarilar: dogrulama.uyarilar })
  let stopping = false
  const server = await startEventApi(ayarlar.olayApi.host, ayarlar.olayApi.port, {
    onEvent: (e) => sup.pushEvent(e),
    health: () => sup.health(),
    shutdown: () => void shutdown('http /shutdown'),
  }, { anahtar: olay.anahtar })
  if (!olay.dosya) console.warn('UYARI: .runtime/olay-anahtari yazılamadı; araçlar ve ses köprüsü MCAI_OLAY_ANAHTARI ortamıyla çalışmalı.')
  if (process.env.MCMATE_EVENT_NO_KEY === '1') console.warn('UYARI: MCMATE_EVENT_NO_KEY=1: /event anahtarsız kabul ediliyor (eski davranış).')
  console.log(`süpervizör hazır: http://${ayarlar.olayApi.host}:${ayarlar.olayApi.port} profil=${profilAd} bot=${botAdi} pid=${process.pid}`)

  const shutdown = async (sig: string) => {
    if (stopping) return
    stopping = true
    console.log(`kapanıyor (${sig})`)
    server.close()
    await sup.stop()
    await oyuncuGecidi.close().catch(() => {})
    process.exit(0)
  }
  // Görev 20: oyun saatleri, günlük/aylık bütçe, danışman USD tavanı, transkript gizliliği, günlük seviyesi.
  // Eski davranış (bu ayarların hiçbiri uygulanmaz, uyarı yine yazılır): MCMATE_RUNTIME_POLICY=0.
  if (process.env.MCMATE_RUNTIME_POLICY !== '0') {
    const politika = new RuntimePolicy(policyOptionsFrom(installSettings().settings, path.join(installSettings().root, 'data', 'spend-ledger.json')))
    // Görev 21 EK 2: günlük/aylık sınır ilk dolduğunda sahibe modelsiz bildirim (kota bildirimiyle aynı yol: ses köprüsü
    // /say; yazı + ses). onLimit=stop'ta kapanış bildirimden sonra (en çok POLICY_NOTIFY_TIMEOUT_MS beklenir).
    // Release fix 26 (Y10): the text with the amount goes to the owner only (Discord private message, when an owner
    // Discord id is configured in people[]); the shared channel gets the short text without amounts.
    const sahipKimligi = ownerDiscordId(installSettings().settings)
    attachRuntimePolicy(sup, politika, {
      onStop: (neden) => void shutdown(neden),
      notify: (metin, ayrinti) => sup.notifyOwner(metin, ayrinti.owner, process.env.MCMATE_BUDGET_NOTICE_LEGACY === '1' ? undefined : sahipKimligi),
    })
    // Y13: gateway player → un-booked gateway cost counts against the day/month budget; a hit cuts the running turn.
    gecitButceDenetimi = (usd) => {
      const neden = sup.turIciButceDenetimi('gecit', usd)
      return neden ? { message: `player spend limit reached (${neden})`, retryAfterSec: 60 } : null
    }
  }
  // Görev 13: doğrulanmış arkadaşın "oyundan çık"ı (supervisor.acilCikis) aynı kapanış yolunu kullanır.
  sup.acilCikisKancasi = (neden) => void shutdown(neden)
  if (sureDk) {
    const bitis = Date.now() + sureDk * 60_000
    sup.sureBitis = bitis
    setTimeout(() => void shutdown(`--sure-dk ${sureDk} doldu`), sureDk * 60_000)
    console.log(`süre sınırı: ${sureDk} dk (${new Date(bitis).toLocaleTimeString('tr-TR', { timeZone: policyTimeZone() })})`)
  }
  // SIGINT / SIGTERM / SIGBREAK and (Görev 27) SIGHUP: the same safe exit (shutdown-signals.ts; MCMATE_SIGHUP_SHUTDOWN=0 keeps the old SIGHUP).
  bindShutdownSignals(process, (sig) => void shutdown(sig))
  // Kapatma için stdin'e "dur" yazılabilir (Windows'ta sinyal gönderimi zor olduğundan).
  process.stdin.on('data', (d) => {
    if (/^\s*(dur|stop|q)\s*$/i.test(String(d))) void shutdown('stdin')
  })
  await sup.run()
  await shutdown('run bitti')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
