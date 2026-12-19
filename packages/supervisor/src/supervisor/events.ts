// Süpervizör olay girişi: kimlik, kuyruk, modelsiz dur/acil çıkış, roller, oyun olayı yönlendirme (supervisor.ts'ten bölündü).
import path from 'node:path'
import { installSettings } from '../config.js'
import { discordIdIleArkadas } from '../people.js'
import { grantLimits, guestPolicy, permissionsOf, roleOf, type AccessRole } from '../access.js'
import { isOlayiMetni, type YonlendirmeSonucu } from '../notifications.js'
import { yerleriOku, yerlerDisaAktar, yerlerDosyaAdi } from '../places.js'
import { grantPlaceIn, isGrantSentence, type GrantPlace } from '../grant-intent.js'
import { ayniOlay, parseEvent, resolveChatIdentity, type BotEvent } from '../event-queue.js'
import { cikisIstegiMi, durAdlari, durCevabi, durIstegiMi, sesDurumOzeti } from '../status.js'
import { noteHumanRequest, setTurnBinding, turnAddEvent, turnBegin } from '../permissions.js'
import { sayViaBridge, type Channel } from '../bot-tools.js'
import { iptalBasliklari } from '../safe-exit.js'
import { planaBagliEki } from '../advisor.js'
import { danismaBeklemeEki, durumEkiTazelikMs, type SupervisorConfig } from './setup.js'
import { SupervisorBase } from './base.js'

/**
 * Task 26 C13: an action call that passed the permission chain this shortly before a stop may not have started on
 * the MCP server yet when the first cancel arrives; the cancel is sent once more after the delay.
 */
const STOP_GATE_RECANCEL_WINDOW_MS = 2000
const STOP_GATE_RECANCEL_DELAY_MS = 400

/**
 * Task 26 Y10: the voice bridge lists what it can do in its /health body (`caps`). 'say-dm' means it sends a /say
 * with `dmUserId` as a private message. A bridge without it ignores the field and posts the text to the shared channel.
 */
const BRIDGE_CAP_SAY_DM = 'say-dm'
/** How long a /health answer is trusted, and the most a notice waits for that answer. */
const BRIDGE_CAPS_TTL_MS = 60_000
const BRIDGE_CAPS_TIMEOUT_MS = 1500

export abstract class SupervisorEvents extends SupervisorBase {
  // Alt sınıflarda (turns/jobs/Supervisor) tanımlı, burada kullanılan üyeler.
  protected abstract kotaDoluysaBildir(e: BotEvent): void
  abstract stop(): Promise<void>
  abstract isSonucYaz(r: { ok: boolean; skill?: string; code?: string; sureSn?: number; jobId?: string; kaynak: 'mcp' | 'yoklama' }): void
  protected abstract isBildirildi(jobId: string, now?: number): void

  /** Görev 20 C22b: bu olay izin/eşya penceresi açar (olay kimliği → modele verilince tura yazılır). */
  /** Window events by id: when, whether it is an explicit permission sentence (Görev 33 D01) and the place it named. */
  protected readonly pencereOlaylari = new Map<string, { at: number; grant: boolean; place?: GrantPlace }>()
  /** Task 26 Y10: the last /health `caps` answer of the voice bridge (see bridgeCaps). */
  private kopruYetenekleri: { at: number; caps: ReadonlySet<string> } | undefined

  constructor(cfg: SupervisorConfig) {
    super(cfg)
    // Görev 20 A2(2)(3)/C22a: izin kilitleri aktif turun doğrulanmış göndericilerine bağlı (permissions.ts).
    setTurnBinding({ guestPolicy: () => guestPolicy(), grantLimits: () => grantLimits(), isOwner: (u) => this.rolBul(u) === 'owner' })
  }

  /**
   * Discord kaynaklı olayda kimlik YALNIZ discordId → kisiler.json eşleşmesinden türetilir (A06-1).
   * `user` alanına güvenilmez. Eşleşen arkadaş: user = MC adı, izin penceresi açılır. Eşleşmeyen: misafir,
   * izin penceresi açmaz, modele "misafir (<ad>)" diye gider.
   */
  kimlikBelirle(e: BotEvent): BotEvent {
    // Task 14 item 2: chat channels (telegram, web) use exact people[].identities.<channel> matching.
    if (e.source === 'chat') return resolveChatIdentity(e, installSettings().settings.people)
    if (e.source !== 'discord_voice' && e.source !== 'discord_text') return e
    const k = discordIdIleArkadas(this.kisiler, e.discordId)
    if (k) return { ...e, user: k.mc, dogrulandi: true }
    const displayName = e.displayName ?? (e.user && e.user.toLowerCase() !== 'misafir' ? e.user : undefined)
    return { ...e, user: undefined, displayName, dogrulandi: false }
  }

  pushEvent(e0: BotEvent): { accepted: boolean; merged?: boolean; dropped?: string; yonlendirme?: unknown; modelsizDur?: true } {
    this.zaman.sonOlay = Date.now()
    const e = this.kimlikBelirle(e0)
    // Ö2: doğrulanmış Discord arkadaşı insan isteğidir (saatlik sınırda da modele gider).
    if (e.dogrulandi === true) e.insan = true
    // Oyun içi yol (G2 kararı A06-3, P2a devri): MCP gönderen UUID'sini tab listesiyle doğruladıysa
    // (data.identityVerified === true, yalnız açık true) ve kişi kisiler.json arkadaşıysa pencere açılır.
    const oyunIciArkadas = this.oyunIciDogrulanmisArkadas(e)
    // Görev 15 EK 2: verified sender's role (owner/trusted/friend); permissions come from the role table.
    const dogrulanmis = (e.dogrulandi === true || oyunIciArkadas) && !!e.user
    if (dogrulanmis) e.rol = this.rolBul(e.user)
    // Görev 20 (G4) permissions.guests 'ignore': doğrulanmamış insan mesajı (misafir) modele hiç verilmez.
    if (!dogrulanmis && this.misafirOlayiMi(e) && guestPolicy() === 'ignore') {
      this.write({ t: 'olay', id: e.id, source: e.source, priority: e.priority, accepted: true, dogrulandi: false, dusen: 'misafir_yok_sayildi' })
      return { accepted: true, dropped: 'guest_ignored' }
    }
    const yetki = (p: 'command' | 'stop' | 'quit') => dogrulanmis && permissionsOf(e.rol as AccessRole, e.user).has(p)
    // İzin kilidi (A06-3/A03-10): pencereyi yalnız kimliği doğrulanmış ve 'command' yetkili kişi açar. Görev 31: eski
    // 5 dk küresel pencere yolu (MCMATE_PERMISSION_WINDOW_LEGACY=1, dur/selam dahil her mesaj yeniler) kaldırıldı.
    // Görev 20 C02: oyun içi fısıltı/anmada tanıyıcı MCP'nin etiketli metnine değil oyuncunun ham mesajına bakar.
    const komut = this.komutMetni(e)
    // Görev 13: doğrulanmış arkadaşın "oyundan çık"ı modelsiz acil çıkıştır (güvenli çıkış + süreç kapanışı).
    if (yetki('quit') && process.env.MCMATE_EMERGENCY_QUIT !== '0' && cikisIstegiMi(komut, [this.botAdi, ...durAdlari()]))
      return this.acilCikis(e)
    // Ö3: doğrulanmış arkadaşın (Discord ses/yazı ya da oyun içi doğrulanmış) "dur"u model turu açmaz.
    // Görev 31: eski "dur modele gider" yolu (MCMATE_STOP_TO_MODEL=1) kaldırıldı; bayrak tanımlı olsa da yok sayılır.
    if (yetki('stop') && durIstegiMi(komut, [this.botAdi, ...durAdlari()]))
      return this.modelsizDur(e)
    // Görev 20 C22b/C22c: pencereyi yalnız eylem isteği açar ("dur", "oyundan çık", sıradan selam açmaz) ve yalnız
    // Discord ses/yazı ya da sohbet kanalı. Görev 31: oyun içi hiçbir zaman açmaz (MCMATE_GAME_GRANT_WINDOW kaldırıldı).
    if (yetki('command') && this.pencereAcarMi(e, komut)) {
      // Görev 33 (D01): the grant request opens only with an explicit permission sentence (izinTalebiAcar); any other
      // request still opens the item window (give_item) as before. A place from memory it names binds the grant.
      const grant = isGrantSentence(komut) && izinTalebiAcar(e.source, komut, [this.botAdi, ...durAdlari()])
      const place = grant ? this.adlanmisYer(komut) : undefined
      noteHumanRequest(e.user, e.receivedAt, { olayId: e.id, source: e.source, grant, ...(place ? { place } : {}) })
      this.pencereOlaylari.set(e.id, { at: e.receivedAt, grant, ...(place ? { place } : {}) })
      if (this.pencereOlaylari.size > 200) this.pencereOlaylari.delete(this.pencereOlaylari.keys().next().value!)
    }
    // Görev 7 B': danışman gözlemi (yalnız doğrulanmış arkadaş sayılır; misafir/etiketsiz oyun sohbeti tetiklemez).
    // Görev 20 A2(1)/C20: rolün 'advisor' / 'research' izinleri uygulanır (Görev 31: MCMATE_ROLE_GATE_ADVISOR kaldırıldı).
    const izinler = dogrulanmis ? permissionsOf(e.rol as AccessRole, e.user) : undefined
    const danisma = this.danisman.insanIstegi({ text: e.text, user: e.user, dogrulandi: e.dogrulandi === true || oyunIciArkadas, source: e.source, izinler })
    // E6: doğrulanmış insan isteği deftere; başka arkadaşın işi sürüyorsa kısa ek (koordinatsız).
    const cakismaEki = e.dogrulandi || oyunIciArkadas ? this.istekDefteri.istek(e.user, e.text) : undefined
    if (e.source === 'game' && e.kind) return this.routeGameEvent(e)
    // Görev 31: the old stop-to-model branch (MCMATE_STOP_TO_MODEL=1: cancel + "acknowledge briefly" turn) is gone. A
    // verified "stop" with the 'stop' permission returned above (modelsizDur); one whose role lacks 'stop' no longer
    // cancels here either (that branch used to call /cancel for it): it is an ordinary message to the model.
    if (e.source === 'discord_voice' && this.sonMcpDurum && Date.now() - this.sonMcpDurum.ts < durumEkiTazelikMs()) {
      // [ses] olayına kısa canlı durum (A02-8): model ilk quick_status turunu atlayabilsin. Koordinat yok.
      const ozet = sesDurumOzeti(this.sonMcpDurum.d, Date.now() - this.sonMcpDurum.ts)
      if (ozet) e.ek = ozet
    }
    if (cakismaEki) e.ek = e.ek ? `${e.ek} ${cakismaEki}` : cakismaEki
    // Görev 8 demo bulgusu: danışman bu isteği araştırırken Haiku aynı işi kendi başına (ör. build_house) başlatıyordu
    // ve gelen planı uygulamıyordu. Danışma başladıysa olaya kısa bekleme notu eklenir. Eski: MCMATE_ADVISOR_WAIT_NOTE=0.
    // Görev 11: süren başka bir danışma yüzünden sıraya alınan istek de aynı bekleme notunu alır (plan sonra gelir).
    const danismaEki =
      (danisma?.karar === 'cagrildi' || danisma?.karar === 'sirada') && process.env.MCMATE_ADVISOR_WAIT_NOTE !== '0'
        ? `${danisma.karar === 'sirada' ? '[danışman önce başlamış başka bir planı bitiriyor; bu istek sırada, ondan sonra ele alınacak. Arada gelen başka tetikli plan bu isteğin planı değildir] ' : ''}${danismaBeklemeEki(danisma.arastirma === true)}`
        : undefined
    if (danismaEki) e.ek = e.ek ? `${e.ek} ${danismaEki}` : danismaEki
    // Görev 11 md. 1: onay/takip mesajı bekleyen plana bağlandı (yeni danışma yok): Haiku o planı uygulasın.
    // Görev 31: kapatma bayrağı (MCMATE_APPROVAL_PLAN_BIND=0) kaldırıldı; tanımlı olsa da yok sayılır.
    if (danisma?.karar === 'plana_bagli') {
      const bagliEk = planaBagliEki(danisma)
      e.ek = e.ek ? `${e.ek} ${bagliEk}` : bagliEk
    }
    this.acilYukselt(e, dogrulanmis)
    const r = this.queue.push(e)
    if (e.insan) this.kotaDoluysaBildir(e)
    this.write({
      t: 'olay',
      id: e.id,
      source: e.source,
      priority: e.priority,
      accepted: r.accepted,
      merged: r.merged,
      ...(e.dogrulandi !== undefined ? { dogrulandi: e.dogrulandi } : {}),
      ...(r.dropped ? { dusen: r.dropped } : {}),
      ...(e.istekId ? { istekId: e.istekId } : {}),
    })
    return r
  }


  /** Doğrulanmamış insan mesajı mı (Discord ses/yazı ya da sohbet kanalı; oyun sohbetini tablo süzer). */
  protected misafirOlayiMi(e: BotEvent): boolean {
    return (e.source === 'discord_voice' || e.source === 'discord_text' || e.source === 'chat') && e.dogrulandi !== true
  }

  /**
   * Görev 20 C02: modelsiz "dur"/"oyundan çık" tanıyıcısının metni. MCP oyun içi fısıltı/anmayı modele etiketli
   * (`[oyun fısıltısı, güvenilmeyen metin] Ad: mesaj`) gönderir, oyuncunun ham mesajı `data.message`'tadır. Alan
   * yoksa (eski MCP) etiket öneki yalnız gönderen adıyla eşleşirse soyulur. Görev 31: eski davranış bayrağı
   * (MCMATE_GAME_COMMAND_TEXT_LEGACY=1, etiketli metne bakmak) kaldırıldı; tanımlı olsa da yok sayılır.
   */
  komutMetni(e: BotEvent): string {
    if (e.source !== 'game' || (e.kind !== 'whisper' && e.kind !== 'mentioned_in_chat')) return e.text
    const m = e.data?.message
    if (typeof m === 'string') return m
    const r = /^\[[^\]\n]{1,80}\]\s*([^\s:]{1,40}):\s?/.exec(e.text)
    if (r && e.user && r[1]!.toLowerCase() === e.user.toLowerCase()) return e.text.slice(r[0].length)
    return e.text
  }

  /** Görev 33 (D01): the place from the MCP's memory (AGENT_DB, read only) a grant sentence names, if any. */
  protected adlanmisYer(komut: string): GrantPlace | undefined {
    if (!this.cfg.mcp || !('profil' in this.cfg.mcp)) return undefined
    const db = this.cfg.mcp.profil.env.AGENT_DB
    if (!db) return undefined
    try {
      const p = grantPlaceIn(komut, yerleriOku(db) ?? [])
      return p ? { name: p.name, x: p.x, y: p.y, z: p.z, dimension: p.dimension } : undefined
    } catch {
      return undefined
    }
  }

  /** C22b/C22c: bu doğrulanmış mesaj izin/eşya penceresi açar mı (kural: izinPenceresiAcar). */
  protected pencereAcarMi(e: BotEvent, komut: string): boolean {
    return izinPenceresiAcar(e.source, komut, [this.botAdi, ...durAdlari()])
  }

  /**
   * Task 26 C13: does this verified message ask for something new, so that it may re-open the stop gate inside the
   * still open turn? A greeting does not (the rule of the permission window, pencereAcarMi), and neither does
   * another "stop" or "leave the game" from someone whose role may command but not stop: after "stop" only a real
   * request gives the stopped turn its actions back. Görev 31: the old rule (MCMATE_STOP_GATE_ANY_MESSAGE_OPENS=1,
   * every message of a verified person who may command opened the gate) was removed; the variable is ignored.
   */
  protected stopGateRequest(e: BotEvent): boolean {
    const adlar = [this.botAdi, ...durAdlari()]
    const komut = this.komutMetni(e)
    return !selamMi(komut, adlar) && !durIstegiMi(komut, adlar) && !cikisIstegiMi(komut, adlar) && !istekDegilMi(komut, adlar)
  }

  /**
   * Görev 20 A2(2)(3)/C22a: olay modele verildi (jobs.ts modeleVerildi çağırır, tur durumu değişmeden önce).
   * Yeni tur başlıyorsa önceki turun göndericileri unutulur; doğrulanmış gönderici bu turun yetkilisi olur,
   * doğrulanmamış insan olayı turu misafir yapar. A15(d): danışman bağlamına yalnız güvenilir olaylar girer.
   */
  yetkiOlayVerildi(e: BotEvent): void {
    const yeniTur = (e.shouldQuery || process.env.MCMATE_TURN_SOURCE_LEGACY === '1') && this.state !== 'busy'
    if (yeniTur) turnBegin()
    const insan =
      e.source === 'discord_voice' || e.source === 'discord_text' || e.source === 'chat' ||
      (e.source === 'game' && (e.kind === 'whisper' || e.kind === 'mentioned_in_chat'))
    const dogrulanmis = (e.dogrulandi === true || this.oyunIciDogrulanmisArkadas(e)) && !!e.user
    // Task 26 C13: a new request after the stop, or a new turn, opens the stop gate (stop-gate.ts has the rules).
    const acildi = this.stopGate.eventGiven({
      id: e.id,
      receivedAt: e.receivedAt,
      opensTurn: e.shouldQuery === true,
      turnOpen: this.state === 'busy',
      verifiedCommand: insan && dogrulanmis && permissionsOf(this.rolBul(e.user), e.user).has('command') && this.stopGateRequest(e),
    })
    if (acildi) this.write({ t: 'stop_gate', state: 'open', reason: acildi, id: e.id })
    const pencere = this.pencereOlaylari.get(e.id)
    this.pencereOlaylari.delete(e.id)
    turnAddEvent({
      olayId: e.id,
      source: e.source,
      user: e.user,
      verified: dogrulanmis,
      human: insan,
      perms: dogrulanmis ? permissionsOf(this.rolBul(e.user), e.user) : undefined,
      window: pencere !== undefined,
      grant: pencere?.grant === true,
      ...(pencere?.place ? { place: pencere.place } : {}),
      at: pencere?.at ?? e.receivedAt,
    })
    if (!insan || dogrulanmis) {
      this.guvenilirRecent.push(`${e.source}${e.user ? ' ' + e.user : ''}: ${e.text.slice(0, 80)}`)
      if (this.guvenilirRecent.length > 30) this.guvenilirRecent.shift()
    }
  }

  /**
   * Görev 13 uzaktan acil çıkış: doğrulanmış arkadaş (Discord ses/yazı ya da oyun içi doğrulanmış) "oyundan çık" dedi.
   * Model turu açılmaz: süren iş iptal, kısa "çıkıyorum" bildirimi, sonra kapanış (güvenli çıkış savaş etiketini bekler).
   * Bot ancak bir insan yeniden başlatınca geri girer. Kapatma: MCMATE_EMERGENCY_QUIT=0.
   */
  acilCikis(e: BotEvent): { accepted: boolean; modelsizDur: true } {
    const kim = e.user ?? 'arkadaş'
    const kanal: Channel = e.source === 'discord_voice' ? 'voice' : 'text'
    this.write({ t: 'acil_cikis', id: e.id, source: e.source, kim })
    this.stopGateClose(e)
    this.istekDefteri.kapat()
    this.durKuyrukTemizle(e)
    void (async () => {
      try { await this.mcpIptal(e.id) } catch { /* kapanış yine sürer */ }
      try { await this.notifyVoice('Tamam, oyundan çıkıyorum.', kanal, e.istekId, e.replyTo) } catch { /* bildirim kapanışı engellemez */ }
      const neden = `acil çıkış (${kim}, ${e.source})`
      if (this.acilCikisKancasi) this.acilCikisKancasi(neden)
      else await this.stop()
    })()
    return { accepted: true, modelsizDur: true }
  }

  /**
   * Ö3 gerçek modelsiz "dur": MCP'ye iptal (kapı/kota beklemesinde bile), modelsiz kısa "Durdum." (sesli istekte
   * ses, yazılıda yazı; köprü kendi onay sesini çalmaz) ve modele YALNIZ bağlam (shouldQuery:false, tur açmaz).
   * Görev 5'te her dur bir model turu harcıyordu (eski yol bayrağı MCMATE_STOP_TO_MODEL Görev 31'de kaldırıldı).
   * Görev 31: cevap ve model notu kurulumun `language` ayarına uyar (tr → "Durdum.", diğerleri → "Stopped."; status.ts durCevabi).
   */
  modelsizDur(e: BotEvent): { accepted: boolean; merged?: boolean; modelsizDur: true } {
    const t0 = Date.now()
    this.stopGateClose(e)
    this.istekDefteri.kapat()
    const kanal: Channel = e.source === 'discord_voice' ? 'voice' : 'text'
    const dil = installSettings().settings.language
    const iptal = this.mcpIptal(e.id).then(async (r) => {
      const iptalMs = Date.now() - t0
      await this.notifyVoice(durCevabi(dil, r.ok).cevap, kanal, e.istekId, e.replyTo)
      this.write({ t: 'modelsiz_dur', id: e.id, source: e.source, ok: r.ok, iptalMs, ms: Date.now() - t0, kanal })
    })
    this.sonModelsizDur = iptal
    this.durKuyrukTemizle(e)
    const kim = e.user ?? 'arkadaş'
    const baglam: BotEvent = {
      ...e,
      priority: 'later',
      shouldQuery: false,
      ek: durCevabi(dil, true).not(kim),
    }
    const r = this.queue.push(baglam)
    this.write({ t: 'olay', id: e.id, source: e.source, priority: 'later', accepted: r.accepted, merged: r.merged, dogrulandi: true, modelsizDur: true })
    return { accepted: r.accepted, merged: r.merged, modelsizDur: true }
  }
  /**
   * Task 26 C13: a verified stop (or "leave the game") closes the stop gate: until the open turn has ended or a new
   * request arrives, the PreToolUse hook refuses action tools (base.ts). Callers have already checked the sender's
   * 'stop' / 'quit' permission; a guest's "stop" never gets here. The gate is always on (Görev 31 removed MCMATE_STOP_GATE=0).
   */
  protected stopGateClose(e: BotEvent): void {
    if (!this.stopGate.close({ at: e.receivedAt, eventId: e.id, by: e.user ?? 'a friend', source: e.source })) return
    this.write({ t: 'stop_gate', state: 'closed', id: e.id, source: e.source, turnOpen: this.state === 'busy' })
    if (!this.stopGate.actionAllowedWithin(STOP_GATE_RECANCEL_WINDOW_MS)) return
    const zamanlayici = setTimeout(() => {
      // Only while this very stop still holds the gate: once the turn has ended nothing of it can be on its way.
      if (!this.stopping && this.stopGate.closedBy?.eventId === e.id) void this.mcpIptal(e.id)
    }, STOP_GATE_RECANCEL_DELAY_MS)
    zamanlayici.unref?.()
  }

  /**
   * C riski 4: "dur" diyen kişinin kuyrukta bekleyen eski istekleri (aynı kullanıcı, dur'dan önce gelmiş, tur açan
   * Discord ya da oyun içi fısıltı/anma olayı) düşürülür ve loglanır (`dur_kuyruk_temizle`). Başkalarının istekleri,
   * sistem/iş olayları ve bağlam kalır. Çalışan model turu kesilmez (gerekçe: S1 raporu).
   * Görev 20 C13: sohbet kanalı (web/Telegram, source 'chat') istekleri de düşer; kimlik kimlikBelirle ile MC adına
   * çözülmüş, doğrulanmış kişiye göre eşleşir (kanaldan bağımsız).
   * Görev 31: kapatma bayrakları (MCMATE_STOP_QUEUE=0, MCMATE_STOP_QUEUE_CHAT=0) kaldırıldı; tanımlı olsalar da yok sayılır.
   */
  durKuyrukTemizle(e: BotEvent): string[] {
    if (!e.user) return []
    const kim = e.user.toLowerCase()
    const eski = (x: BotEvent) =>
      x.shouldQuery &&
      x.receivedAt <= e.receivedAt &&
      (x.user ?? '').toLowerCase() === kim &&
      (x.source === 'discord_voice' ||
        x.source === 'discord_text' ||
        (x.source === 'chat' && x.dogrulandi === true) ||
        (x.source === 'game' && (x.kind === 'whisper' || x.kind === 'mentioned_in_chat')))
    const dusen: string[] = []
    while (this.queue.has(eski)) {
      const x = this.queue.shift(eski)
      if (!x) break
      dusen.push(x.id)
    }
    if (dusen.length) this.write({ t: 'dur_kuyruk_temizle', id: e.id, user: e.user, dusen })
    return dusen
  }

  /**
   * Görev 15 EK 2: role of a name. The identity source is this.kisiler (settings people[] or a test kisiler.json):
   * its `rol`, a listed friend without a role → 'friend'; else the settings owner; anyone else → 'guest'.
   */
  rolBul(name: string | undefined): AccessRole {
    const n = name?.trim().toLowerCase()
    if (!n) return 'guest'
    const k = this.kisiler.find((x) => x.mc.toLowerCase() === n)
    if (k && k.arkadas !== false) return k.rol === 'owner' || k.rol === 'trusted' || k.rol === 'friend' ? k.rol : 'friend'
    return roleOf(name)
  }


  /**
   * Oyun içi fısıltı/anma: MCP kimliği doğruladı (açık true) ve gönderen kisiler.json arkadaşı.
   * DİKKAT (Görev 7 §10-7): identityVerified oyuncu UUID'sine dayanır. Çevrimdışı (offline-mode) yerel test
   * sunucusunda UUID addan türetildiği için ad taklidi de "doğrulanmış" görünür; bu kontrol yalnız gerçek
   * (online-mode, premium) sunucuda anlamlıdır. Yerel testte arkadaş adıyla giren herkes bu yolu açar.
   */
  /**
   * Görev 19 B1: tur sürerken gelen doğrulanmış arkadaş mesajı (Discord yazı, sohbet kanalı, oyun içi doğrulanmış
   * fısıltı/anma) 'next' yerine 'now' ile modele gider: SDK süren turu hemen bitirir (ölçüm: g19-sdk-priority.test).
   * 'next' ise mesajı ancak süren araç + model çağrısı bitince ekler (DeepSeek'te 5-60 sn). Yalnız tempo.acilKesme
   * (Anthropic dışı oyuncu varsayılanı; Haiku'da kapalı). Kapatma: MCMATE_URGENT_PREEMPT=0 ya da session.pace.
   */
  acilYukselt(e: BotEvent, dogrulanmisInsan: boolean): void {
    if (!this.tempo.acilKesme || !dogrulanmisInsan || e.priority !== 'next' || !e.shouldQuery || this.state !== 'busy') return
    e.priority = 'now'
    e.acil = true
    e.insan = true
    this.write({ t: 'acil_kesme', id: e.id, source: e.source, turSn: Math.round((Date.now() - this.turBaslangic) / 1000), turArac: this.turArac })
  }

  oyunIciDogrulanmisArkadas(e: BotEvent): e is BotEvent & { user: string } {
    if (e.source !== 'game' || (e.kind !== 'whisper' && e.kind !== 'mentioned_in_chat')) return false
    if (e.data?.identityVerified !== true || !e.user) return false
    const ad = e.user.toLowerCase()
    return this.kisiler.some((k) => k.arkadas !== false && k.mc.toLowerCase() === ad)
  }

  /** Oyun olayı (MCP itmesi): tabloya göre modelsiz bildirim + modele iletim. */
  routeGameEvent(e: BotEvent): { accepted: boolean; yonlendirme: unknown } {
    if (e.kind === 'death') this.danisman.olum()
    const isOlayi = e.kind === 'job_done' || e.kind === 'job_failed'
    if (isOlayi) {
      this.sonIsOlayi = Date.now()
      this.isSonucYaz({
        ok: e.data?.ok === true || (e.data?.ok === undefined && e.kind === 'job_done'),
        skill: typeof e.data?.skillId === 'string' ? e.data.skillId : undefined,
        code: typeof e.data?.code === 'string' ? e.data.code : undefined,
        sureSn: typeof e.data?.seconds === 'number' ? e.data.seconds : undefined,
        jobId: typeof e.data?.jobId === 'string' ? e.data.jobId : undefined,
        kaynak: 'mcp',
      })
      const jobId = typeof e.data?.jobId === 'string' ? e.data.jobId : undefined
      const isEski = process.env.MCMATE_JOB_DEDUP_LEGACY === '1'
      if (jobId) {
        // P9: sonuç, araç dönmeden geldi → araç sonucuna eklenir, ayrı uyandırma/olay yok.
        const teslim = this.isBekleyenler.get(jobId)
        if (teslim) {
          this.isBekleyenler.delete(jobId)
          this.isBildirildi(jobId)
          teslim(isOlayiMetni(e))
          this.write({ t: 'oyun_olayi', id: e.id, kind: e.kind, user: e.user, karar: 'arac_sonucuna_eklendi', jobId })
          return { accepted: true, yonlendirme: { karar: 'arac_sonucuna_eklendi' } }
        }
        // P9: aynı işin sonucu modele zaten verildi (yoklama uyandırdı) → ikinci kez gitme.
        if (this.bildirilenIsler.has(jobId)) {
          this.write({ t: 'oyun_olayi', id: e.id, kind: e.kind, user: e.user, karar: 'bastirildi', neden: 'is zaten bildirildi', jobId })
          return { accepted: true, yonlendirme: { karar: 'bastirildi', neden: 'is zaten bildirildi' } }
        }
        if (isEski) this.isBildirildi(jobId)
      }
      // Yoklama (isTakip) aynı işi az önce zaten bildirdiyse modele ikinci kez gitme (jobId'siz eski itme için yedek).
      // Görev 20 C25: iş kimliği varsa tekilleştirme yalnız kimlikle yapılır (yukarıda); 15 sn küresel susturma
      // art arda biten BAŞKA bir işin sonucunu da yutuyordu. Eski: MCMATE_JOB_DEDUP_LEGACY=1.
      if ((!jobId || isEski) && Date.now() - this.sonIsUyandirma < 15_000) {
        this.write({ t: 'oyun_olayi', id: e.id, kind: e.kind, user: e.user, karar: 'bastirildi', neden: 'yoklama zaten uyandırdı' })
        return { accepted: true, yonlendirme: { karar: 'bastirildi', neden: 'yoklama zaten uyandırdı' } }
      }
    }
    const y: YonlendirmeSonucu = this.router.yonlendir(e)
    let modele: { accepted: boolean; merged?: boolean } | undefined
    if (y.say) void this.notifyVoice(y.say.text, y.say.channel)
    // Ö2: oyun içi doğrulanmış arkadaş ve 'now' oyun olayı (oyuncu saldırısı) saatlik sınırda da modele gider.
    if (y.model && (this.oyunIciDogrulanmisArkadas(e) || y.model.priority === 'now')) y.model.insan = true
    // C riski 2: insan isteğiyle başlatılmış işin sonucu saatlik sınırda da modele gider (kota bildirimi yapılmaz).
    const insanIsi = isOlayi && y.model ? this.insanIsiIse(y.model, typeof e.data?.jobId === 'string' ? e.data.jobId : undefined) : false
    if (y.model) this.acilYukselt(y.model, this.oyunIciDogrulanmisArkadas(e))
    if (y.model) modele = this.queue.push(y.model)
    // C25: iş kimlikli sonuç ancak kuyruğa girince (ya da kuyruktakiyle birleşince) "bildirildi" sayılır; router modele
    // göndermezse işaretlenmez (yoklama uyandırması yedek kalır).
    const isKimligi = isOlayi && typeof e.data?.jobId === 'string' ? e.data.jobId : undefined
    if (isKimligi && process.env.MCMATE_JOB_DEDUP_LEGACY !== '1' && modele?.accepted) this.isBildirildi(isKimligi)
    // Aynı olay 5 sn içinde birleştirildiyse insan işaretini kuyruktakine taşı (C24: kuyrukla aynı anahtar).
    if (insanIsi && modele?.merged) for (const x of this.queue.snapshot()) if (ayniOlay(x, y.model!)) x.insan = true
    if (y.model?.insan && y.model.shouldQuery && !insanIsi) this.kotaDoluysaBildir(y.model)
    const ozet = {
      karar: y.karar,
      neden: y.neden,
      bildirim: y.say ? y.say.channel : null,
      model: y.model ? (y.model.shouldQuery ? y.model.priority : 'baglam') : null,
    }
    this.write({ t: 'oyun_olayi', id: e.id, kind: e.kind, user: e.user, ...ozet, kuyruk: modele?.accepted ?? null, ...(insanIsi ? { insanIsi: true } : {}) })
    return { accepted: true, yonlendirme: ozet }
  }

  /** İş olayı insan isteğiyle başlatılmış bir işe mi ait: öyleyse olayı insan say ve kök istek anını taşı. */
  protected insanIsiIse(olay: BotEvent, jobId: string | undefined): boolean {
    if (!jobId || process.env.MCMATE_HUMAN_JOB_RESULT === '0') return false
    const t = this.insanIsleri.get(jobId)
    if (t === undefined) return false
    olay.insan = true
    this.insanOlayZamani.set(olay.id, t)
    if (this.insanOlayZamani.size > 100) this.insanOlayZamani.delete(this.insanOlayZamani.keys().next().value!)
    return true
  }

  /** Tur insan isteğiyle (≤10 dk) başladıysa bu turda başlatılan işi insan işi olarak işaretle. */
  protected insanIsiKaydet(jobId: string, now = Date.now()): void {
    const t = this.aktifOlay?.insanZamani
    if (t === undefined || now - t > 10 * 60_000 || process.env.MCMATE_HUMAN_JOB_RESULT === '0') return
    this.insanIsleri.set(jobId, t)
    for (const [j, z] of this.insanIsleri) if (now - z > 60 * 60_000) this.insanIsleri.delete(j)
  }

  /** Durum ucuna POST /cancel (A02-9). MCP bu yolu desteklemiyorsa 404 döner (loglanır). */
  async mcpIptal(olayId?: string): Promise<{ ok: boolean; durum?: number; hata?: string }> {
    const port = this.statusPort
    let r: { ok: boolean; durum?: number; hata?: string }
    if (!port) r = { ok: false, hata: 'mcp_profili_yok' }
    else
      try {
        const res = await fetch(`http://127.0.0.1:${port}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...iptalBasliklari(this.iptalAnahtari) },
          body: JSON.stringify({ neden: 'discord_dur' }),
          signal: AbortSignal.timeout(1500),
        })
        r = { ok: res.ok, durum: res.status }
      } catch (err: any) {
        r = { ok: false, hata: err?.name === 'TimeoutError' ? 'zaman_asimi' : 'baglanti_yok' }
      }
    this.write({ t: 'modelsiz_iptal', id: olayId, ...r })
    return r
  }

  /** yerler.md (gercek) / yerler-<profil>.md üretimi; MCP SQLite salt-okunur. */
  exportYerler(): unknown {
    if (!this.cfg.mcp || !('profil' in this.cfg.mcp)) return { durum: 'atlandi', neden: 'mcp profili yok' }
    const db = this.cfg.mcp.profil.env.AGENT_DB
    if (!db) return { durum: 'atlandi', neden: 'AGENT_DB yok' }
    const hedef = path.join(this.cfg.ayarlar.hafizaKlasoru, yerlerDosyaAdi(this.cfg.mcp.profil.ad))
    let r: unknown
    try {
      r = yerlerDisaAktar({ dbYolu: db, hedef, profil: this.cfg.mcp.profil.ad })
    } catch (err: any) {
      r = { durum: 'hata', msg: String(err?.message ?? err).slice(0, 300) }
    }
    this.write({ t: 'yerler', hedef: path.basename(hedef), ...(r as object) })
    return r
  }

  /** Süpervizörün kendi bilgilendirmesi (modelsiz/sesli). */
  async notifyVoice(text: string, channel: Channel = 'voice', istekId?: string, replyTo?: string) {
    try {
      // Görev 20 C14: sohbet olayına bildirim olayın kendi hedefine (replyTo) gider; köprü süresi dolmuş hedefi reddeder.
      const hedef = replyTo && process.env.MCMATE_REPLY_FALLBACK_DISCORD !== '1' ? { replyTo } : {}
      await sayViaBridge({ url: this.cfg.ayarlar.sesKoprusu.url, timeoutMs: this.cfg.ayarlar.sesKoprusu.zamanAsimiMs }, text, channel, { istekId, ...hedef })
      this.write({ t: 'bildirim_say', channel, text: text.slice(0, 200) })
    } catch (e: any) {
      this.write({ t: 'ses_hata', msg: String(e?.message ?? e) })
    }
  }

  /**
   * Release fix 26 (Y10): a notice with two audiences (budget limit, ledger fault, identity trap).
   *  - `sahip` (amounts, technical detail) goes ONLY to the owner as a Discord private message, and only when an
   *    owner Discord id is configured (`people[]` role 'owner'). The bridge answers 'ozel' or 'ozel_basarisiz'.
   *  - `genel` (short, no amounts) goes to the shared channel as before.
   * A failed private message is logged (`ses_hata`); the owner text never falls back to the shared channel. The
   * amount stays in the local log (`calisma_siniri`) and in /health.
   * The owner text is sent only to a bridge that reports the 'say-dm' capability in /health: an older bridge does
   * not know `dmUserId` and would post the owner text to the shared channel. Without the capability (or without an
   * answer) only the public text goes out and `bildirim_ozel_yok` is logged.
   * MCMATE_OWNER_DM_CAPS_CHECK=0: no capability check (the behaviour before it existed).
   */
  async notifyOwner(genel: string, sahip: string, sahipDiscordId: string | undefined, channel: Channel = 'both'): Promise<void> {
    if (sahipDiscordId && process.env.MCMATE_OWNER_DM_CAPS_CHECK !== '0') {
      const caps = await this.bridgeCaps()
      if (!caps?.has(BRIDGE_CAP_SAY_DM)) {
        // durum: 'kopru_eski' = the bridge answered without the capability, 'kopru_yok' = no usable /health answer.
        this.write({ t: 'bildirim_ozel_yok', durum: caps ? 'kopru_eski' : 'kopru_yok', saglik: caps !== null, uzunluk: sahip.length })
        sahipDiscordId = undefined
      }
    }
    if (sahipDiscordId) {
      try {
        const r = await sayViaBridge({ url: this.cfg.ayarlar.sesKoprusu.url, timeoutMs: this.cfg.ayarlar.sesKoprusu.zamanAsimiMs }, sahip, 'text', { dmUserId: sahipDiscordId })
        if (r.durum === 'ozel') this.write({ t: 'bildirim_ozel', durum: 'ozel', uzunluk: sahip.length })
        else this.write({ t: 'ses_hata', msg: 'owner private message was not delivered', durum: r.durum ?? 'bilinmiyor' })
      } catch (e: any) {
        this.write({ t: 'ses_hata', msg: String(e?.message ?? e), durum: 'ozel_basarisiz' })
      }
    }
    await this.notifyVoice(genel, channel)
  }

  /**
   * Task 26 Y10: the capabilities the voice bridge reports in GET /health (`caps`, a list of strings). An answer is
   * kept for a minute; a failed request is not kept (the next notice asks again). Returns null when the bridge gave
   * no usable answer (down, timeout, not JSON); a bridge from before the field existed gives an empty set.
   */
  protected async bridgeCaps(now = Date.now()): Promise<ReadonlySet<string> | null> {
    const onbellek = this.kopruYetenekleri
    if (onbellek && now >= onbellek.at && now - onbellek.at <= BRIDGE_CAPS_TTL_MS) return onbellek.caps
    try {
      const k = this.cfg.ayarlar.sesKoprusu
      const res = await fetch(new URL('/health', k.url), { signal: AbortSignal.timeout(Math.min(k.zamanAsimiMs, BRIDGE_CAPS_TIMEOUT_MS)) })
      if (!res.ok) return null
      const govde = (await res.json()) as { caps?: unknown } | null
      if (!govde || typeof govde !== 'object') return null
      const caps = new Set(Array.isArray(govde.caps) ? govde.caps.filter((c): c is string => typeof c === 'string') : [])
      this.kopruYetenekleri = { at: now, caps }
      return caps
    } catch {
      return null
    }
  }

  systemNotice(text: string, priority: 'next' | 'later' = 'next') {
    this.pushEvent(parseEvent({ source: 'system', text, priority }, Date.now(), { internal: true }))
  }

  protected compactSummary(): string {
    const lines = [
      '[sistem] Bağlam sıkıştırıldı. Kısa durum özeti (süpervizör):',
      `- Profil: ${this.cfg.mcp ? ('profil' in this.cfg.mcp ? this.cfg.mcp.profil.ad : 'sahte') : 'mcp yok'}; saat: ${new Date().toLocaleString('tr-TR')}`,
      `- Bu saatteki tur: ${this.stats.currentTurns}; bekleyen olay: ${this.queue.size}`,
      '- Son olaylar:',
      ...this.recent.slice(-10).map((r) => `  - ${r}`),
      '- Önce quick_status ile durumu tazele; gerekirse notes_context ile istekler/kararlar notuna bak.',
    ]
    return lines.join('\n').slice(0, 3000)
  }

  /** grant_permission başarılıysa modelsiz Discord bildirimi (A06-3d); MCP'nin aynı olayı itmesi 30 sn bastırılır. */
  protected izinBildir(input: unknown, resp: unknown) {
    let o: any
    try {
      const metin = typeof resp === 'string' ? resp : Array.isArray(resp) ? resp.find((b: any) => b?.type === 'text')?.text : undefined
      o = metin !== undefined ? JSON.parse(metin) : resp
    } catch {
      return
    }
    if (!o?.ok || !o.permission) return
    const p = o.permission
    const g = (input ?? {}) as Record<string, unknown>
    const dk = typeof g.expiresInMinutes === 'number' ? g.expiresInMinutes : null
    const yer = p.kind === 'area' ? `alan ${p.x} ${p.y} ${p.z}, yarıçap ${p.radius}` : `kap ${p.x} ${p.y} ${p.z}`
    const text = `${yer}${p.dimension ? ` (${String(p.dimension).replace(/^minecraft:/, '')})` : ''}${dk ? `, ${dk} dk` : ''}`
    const e = parseEvent(
      { source: 'game', kind: 'permission_granted', user: String(p.grantedBy ?? g.grantedBy ?? '?'), text, data: { kind: p.kind, dakika: dk } },
      Date.now(),
      { internal: true },
    )
    this.routeGameEvent(e)
  }
}

/**
 * Release fix 26 (second review, stop gate only): a message that asks for nothing new. Only the bot's name, a short
 * acknowledgement ("tamam", "ok", "yes", "haha"), or a short phrase around a stop word that durIstegiMi does not
 * know ("stop right there", "just stop right there"). Such a message does not open the stop gate. A question
 * ("what are you doing") is not in this list: it is a new message the model answers.
 */
const ONAY_SOZ = new Set([
  'tamam', 'tamamdır', 'tamamdir', 'tmm', 'evet', 'hayır', 'hayir', 'yok', 'peki', 'olur', 'aynen', 'anladım', 'anladim', 'güzel', 'guzel', 'süper', 'super',
  'ok', 'okay', 'okey', 'k', 'kk', 'yes', 'yep', 'yeah', 'no', 'nope', 'sure', 'fine', 'nice', 'cool', 'great', 'haha', 'hahaha', 'lol', 'hmm', 'hm', 'oh', 'ah',
])
const DUR_SOZ = new Set(['dur', 'durdur', 'bekle', 'yeter', 'kes', 'bırak', 'birak', 'iptal', 'stop', 'wait', 'halt', 'enough', 'cancel', 'quit'])
const DOLGU_SOZ = new Set(['lütfen', 'lutfen', 'artık', 'artik', 'şimdi', 'simdi', 'hemen', 'bunu', 'şunu', 'sunu', 'onu', 'please', 'pls', 'it', 'that', 'now', 'just', 'right', 'there'])
export function istekDegilMi(metin: string, adlar: readonly string[] = []): boolean {
  let t = String(metin ?? '').toLocaleLowerCase('tr-TR')
  for (const a of adlar) if (a) t = t.split(a.toLocaleLowerCase('tr-TR')).join(' ')
  const tok = t.replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean)
  if (tok.length === 0) return true // only the bot's name, or nothing
  if (tok.length <= 3 && tok.every((x) => ONAY_SOZ.has(x))) return true
  return tok.length <= 5 && tok.some((x) => DUR_SOZ.has(x)) && tok.every((x) => DUR_SOZ.has(x) || DOLGU_SOZ.has(x) || ONAY_SOZ.has(x))
}

/**
 * Görev 31 (2a): does a verified message from a person who may command open the permission/item window? Only on
 * Discord (voice/text) or a chat channel; never in-game chat (whatever is set), a greeting, "stop" or "leave the
 * game". The plugin-mode MCP applies the same rule (plugin-mode-guard.ts opensGrantWindow; tools/test g31-yetki contract).
 */
export function izinPenceresiAcar(source: string, komut: string, adlar: readonly string[] = []): boolean {
  if (source !== 'discord_voice' && source !== 'discord_text' && source !== 'chat') return false
  return !selamMi(komut, adlar) && !durIstegiMi(komut, adlar) && !cikisIstegiMi(komut, adlar)
}

/**
 * Görev 33 (D01): does this verified message open a grant_permission request? Only an explicit permission sentence
 * (grant-intent.ts isGrantSentence: "sandığı kullanabilirsin", "izin veriyorum", "you can use the chest"), on the
 * channels of izinPenceresiAcar, never a greeting, "stop" or "leave the game". Nothing is asked back. Twin of the MCP's
 * opensGrantWindow (tools/test g31-yetki and g33-grant-intent contracts).
 */
export function izinTalebiAcar(source: string, komut: string, adlar: readonly string[] = []): boolean {
  return isGrantSentence(komut) && izinPenceresiAcar(source, komut, adlar)
}

/** Görev 20 C22b: yalnız selam/teşekkür (eylem isteği değil). "evet"/"tamam" gibi onaylar selam SAYILMAZ. */
const SELAM_SOZ = new Set([
  'selam', 'selamlar', 'merhaba', 'merhabalar', 'mrb', 'slm', 'sa', 'as', 'hey', 'hi', 'hello', 'yo', 'naber', 'nbr',
  'nasılsın', 'nasilsin', 'günaydın', 'gunaydin', 'tünaydın', 'iyi', 'akşamlar', 'aksamlar', 'geceler', 'günler', 'gunler',
  'teşekkürler', 'tesekkurler', 'teşekkür', 'tesekkur', 'ederim', 'sağol', 'sagol', 'sağ', 'sag', 'ol', 'eyvallah',
  'thanks', 'thx', 'good', 'morning', 'evening', 'kanka', 'abi', 'dostum',
])
export function selamMi(metin: string, adlar: readonly string[] = []): boolean {
  let t = String(metin ?? '').toLocaleLowerCase('tr-TR')
  for (const a of adlar) if (a) t = t.split(a.toLocaleLowerCase('tr-TR')).join(' ')
  const tok = t.replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean)
  return tok.length > 0 && tok.length <= 5 && tok.every((x) => SELAM_SOZ.has(x))
}
