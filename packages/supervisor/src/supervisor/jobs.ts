// Süpervizör iş takibi: arka plan işleri, durum yoklaması, otonom dürtü, kota okuma, ek bot araçları (supervisor.ts'ten bölündü).
import { parseEvent, type BotEvent } from '../event-queue.js'
import { durtuEngeli, durtuIpucu, isSuruyor, type McpDurum } from '../status.js'
import { kotaSatiri, subscriptionSignature } from './setup.js'
import { turTetigi } from '../advisor/player-turns.js'
import { SupervisorTurns } from './turns.js'
import { SupervisorBase } from './base.js'
import { olayBasliklari } from '../http-api.js'

export abstract class SupervisorJobs extends SupervisorTurns {
  protected isBildirildi(jobId: string, now = Date.now()): void {
    this.bildirilenIsler.set(jobId, now)
    if (this.bildirilenIsler.size > 200) for (const [j, t] of this.bildirilenIsler) if (now - t > 30 * 60_000) this.bildirilenIsler.delete(j)
  }

  /**
   * P9 (hızlı iş): background run_skill araç sonucu modele gitmeden önce iş `pencereMs` içinde biterse
   * sonucu araç sonucuna ekle. Döngü 1: işlerin 23/35'i ≤3 sn'de bitti; 11'inde model sonucu bir istek geç
   * gördü (7'sinde "bitince haber verilecek" deyip turu bitirdi, hemen yeni turla uyandırıldı).
   * Dönüş: modele eklenecek metin ya da null (iş sürüyor / zaten kuyrukta).
   */
  async hizliIsSonucu(jobId: string, pencereMs: number): Promise<string | null> {
    if (pencereMs <= 0 || this.bildirilenIsler.has(jobId)) return null
    return new Promise((resolve) => {
      const zaman = setTimeout(() => {
        if (this.isBekleyenler.get(jobId) === teslim) this.isBekleyenler.delete(jobId)
        resolve(null)
      }, pencereMs)
      const teslim = (metin: string) => {
        clearTimeout(zaman)
        resolve(metin)
      }
      this.isBekleyenler.set(jobId, teslim)
    })
  }

  /**
   * Arka plan iş sonucu jsonl satırı (P5 devri: tools/olcum-cekirdek.cjs `is_sonuc` + boolean `ok` sayar).
   * Alanlar: ok, skill, code, sureSn, jobId, kaynak ('mcp' itme | 'yoklama').
   */
  isSonucYaz(r: { ok: boolean; skill?: string; code?: string; sureSn?: number; jobId?: string; kaynak: 'mcp' | 'yoklama' }): void {
    if (r.jobId && r.jobId === this.sonIsSonucId) return
    if (r.jobId) this.sonIsSonucId = r.jobId
    this.write({ t: 'is_sonuc', ...r })
    // Görev 7 B': MCP itmesi ve yoklama ikisi de buradan geçer (tekilleştirmeden sonra; çift sayım yok).
    this.danisman.isSonucu({ ok: r.ok, skill: r.skill, code: r.code, sureSn: r.sureSn })
    // Görev 11: son plan parçası bitince aktif sema inşası biter (alan sınırı kalkar).
    this.semaInsa.isSonucu({ ok: r.ok, skill: r.skill })
  }

  /**
   * MCP durum ucu (STATUS_PORT): bağlı mı, arka plan işi sürüyor mu. Ulaşılamazsa null.
   * Görev 31 (C6): MCP envanter, yakındaki oyuncular, konum, can/açlık alanlarını yalnız olay anahtarlı isteğe verir;
   * süpervizör MCP'ye verdiği anahtarı (cfg.olayAnahtari) x-mcmate-event-key başlığıyla (Görev 31: bir sürüm eski x-mcai-olay da) gönderir.
   */
  async mcpDurum(): Promise<McpDurum | null> {
    const port = this.statusPort
    if (!port) return null
    try {
      const headers: Record<string, string> = this.cfg.olayAnahtari ? olayBasliklari(this.cfg.olayAnahtari) : {}
      const r = await fetch(`http://127.0.0.1:${port}/status`, { headers, signal: AbortSignal.timeout(1500) })
      return r.ok ? ((await r.json()) as McpDurum) : null
    } catch {
      return null
    }
  }

  /** Durum ucunu yoklar ve önbelleğe yazar (yalnız MCP profilinde). Bağlantı geri gelince dürtü geri çekilmesi sıfırlanır. */
  async durumYokla(now = Date.now()): Promise<McpDurum | null> {
    if (!this.mcpProfilli) return null
    const onceki = this.sonMcpDurum?.d
    const d = await this.mcpDurum()
    this.sonMcpDurum = { ts: now, d }
    if (d) this.mcpSonCevap = now
    if (d?.connected && onceki !== undefined && !onceki?.connected) {
      this.bosDurtuSerisi = 0
      this.write({ t: 'mcp_baglandi', connectionState: d.connectionState ?? null })
    }
    return d
  }

  /**
   * İş bitti uyandırması (A02-3): model işi background başlatıp turu bitirdiyse süpervizör durum ucunu
   * yoklayarak işin bittiğini görür ve modeli kısa bir olayla uyandırır (model waitJobSec ile beklemesin).
   * MCP job_done/job_failed olayı ittiyse (notifications.json) çift uyandırma yapılmaz.
   */
  isTakip(d: McpDurum | null, now = Date.now()): boolean {
    const suruyor = !!d?.connected && isSuruyor(d.activity) && d.activity !== 'reflex'
    if (suruyor) {
      const act = d!.activity!
      if (!this.isTakibi) this.isTakibi = { activity: act, since: now, modelBosGordu: false }
      else if (act.startsWith('job:') || !this.isTakibi.activity.startsWith('job:')) this.isTakibi.activity = act
      if (this.state === 'idle') this.isTakibi.modelBosGordu = true
      return false
    }
    if (d?.activity === 'reflex') return false // refleks süresince iş durumu korunur
    const bitti = this.isTakibi
    if (!bitti) return false
    this.isTakibi = undefined
    const sure = Math.round((now - bitti.since) / 1000)
    const lj = d?.lastJob && (d.lastJob.endedAt ?? now) >= bitti.since ? d.lastJob : undefined
    // İptal edilen/kesilen iş (yeni run_skill, cancel_action, /cancel, ölüm) sonuç sayılmaz (MCP de itmez).
    if (lj && bitti.activity.startsWith('job:') && lj.state !== 'cancelled' && lj.state !== 'interrupted')
      this.isSonucYaz({ ok: lj.ok !== false, skill: lj.skillId, code: lj.code, sureSn: sure, jobId: lj.id, kaynak: 'yoklama' })
    if (!bitti.modelBosGordu || this.state !== 'idle' || this.stopping || !d?.connected) return false
    // P9: bu işin sonucu modele zaten verildi (MCP itmesi / araç sonucu). Döngü 1'de 15 sn penceresi 1 sn farkla
    // kaçtı ve aynı iş için 4 istekli eylemsiz bir "İş bitti" turu açıldı.
    if (lj?.id && this.bildirilenIsler.has(lj.id)) return false
    if (now - this.sonIsOlayi < 15_000) return false
    if (lj?.id) this.isBildirildi(lj.id, now)
    const sonuc = lj ? ` sonuç: ${lj.ok === false ? 'BAŞARISIZ' : 'ok'}${lj.code ? ` ${lj.code}` : ''}` : ''
    const isOlay = parseEvent(
      {
        source: 'system',
        priority: 'next',
        // Sonuç biliniyorsa quick_status istenmez (gereksiz bir istek); bilinmiyorsa kontrol iste.
        text: `İş bitti: ${bitti.activity.replace(/^job:/, '')} (~${sure} sn)${sonuc}. ${lj ? 'Sıradaki adıma geç.' : 'Sonucu quick_status ile kontrol et ve sıradaki adıma geç.'}`,
      },
      now,
      { internal: true },
    )
    this.insanIsiIse(isOlay, lj?.id)
    this.pushEvent(isOlay)
    this.sonIsUyandirma = now
    this.write({ t: 'is_bitti_uyandirma', activity: bitti.activity, sureSn: sure })
    return true
  }

  atlamaOzetiYaz(now = Date.now(), zorla = false): void {
    if (!zorla && now - this.atlamaOzetZamani < 10 * 60_000) return
    const toplam = Object.values(this.atlamaSayaci).reduce((a, b) => a + b, 0)
    if (toplam > 0) this.write({ t: 'otonom_atla_ozet', sayac: this.atlamaSayaci, toplam, sureSn: Math.round((now - this.atlamaOzetZamani) / 1000) })
    this.atlamaSayaci = {}
    this.atlamaOzetZamani = now
  }

  /** Zamanlayıcıdan (5 sn): durum ucunu yokla, iş takibi, dürtü kararı. */
  async zamanlayici(now = Date.now()): Promise<void> {
    if (this.stopping) return
    this.atlamaOzetiYaz(now)
    const d = await this.durumYokla(now)
    this.isTakip(d, now)
    if (this.mcpProfilli) void this.mcpBekci.kontrol(now, { durumUcu: d, sonCevapMs: this.mcpSonCevap })
    this.istekDefteri.isDurumu(d, now)
    if (this.mcpProfilli) this.danisman.durumGozlem(d, now)
    this.danismaSaatDevret()
    await this.otonomKontrolEt(now, d)
  }

  /**
   * Durum ucuna bakıp dürtü kararı. Dürtü YOK: MCP profili var ama durum ucu cevapsız (MCP failed/başlamadı),
   * bağlantı stopped_* ya da kopuk, iş/refleks sürüyor (A05-10, A05-1c, A02-5b, A02-4).
   */
  async otonomKontrolEt(now = Date.now(), hazir?: McpDurum | null): Promise<boolean> {
    if (this.otonomKontrol) return false
    const o = this.cfg.ayarlar.otonom
    if (!o?.acik || this.stopping || this.state !== 'idle' || now - this.lastActivity < this.otonomBosluk()) return false
    this.otonomKontrol = true
    try {
      const d = hazir !== undefined ? hazir : this.mcpProfilli ? await this.durumYokla(now) : await this.mcpDurum()
      const neden = durtuEngeli(d, this.mcpProfilli)
      if (neden) {
        this.atlamaSayaci[neden] = (this.atlamaSayaci[neden] ?? 0) + 1
        if (neden !== this.sonAtlamaNedeni) this.write({ t: 'otonom_atla', neden })
        this.sonAtlamaNedeni = neden
        return false
      }
      this.sonAtlamaNedeni = ''
      return this.otonomTick(now, d)
    } finally {
      this.otonomKontrol = false
    }
  }

  /** Boşluk süresi: art arda eylemsiz dürtüde 2x, 4x, 8x (en çok). */
  otonomBosluk(): number {
    const o = this.cfg.ayarlar.otonom
    return (o?.boslukSn ?? 20) * 1000 * 2 ** Math.min(this.bosDurtuSerisi, 3)
  }

  /**
   * Dürtü metni (A02-1): kısa; hedef listesi sistem isteminde. İç olay olduğu için 600 karakter sınırına
   * takılmaz; talimat ve art arda eylemsiz uyarısı modele tam ulaşır. d: durum (A03-5 öncelik ipucu).
   */
  durtuMetni(d?: McpDurum | null): string {
    const parcalar = [
      `Boştasın, bekleyen istek yok (dürtü #${this.otonomSayac}). Otonom hedeflerinden ve "Sıfırdan survival planı"ndan sıradaki eksik adımı seç ve bu dürtüde somut bir eylem başlat (bekleyip bitirme).`,
      'Uzun işi background başlat ve turu bitir; iş bitince süpervizör haber verir. Sohbete yazma.',
    ]
    if (this.bosDurtuSerisi >= 2)
      parcalar.push(
        `Son ${this.bosDurtuSerisi} dürtüde oyunda hiçbir eylem yapmadın. Beklemek hedef değil: sıkıştıysan kazarak çık, gece ise yeraltında maden/depolama/üretim yap, yiyecek yoksa uzaklara keşfe çık.`,
      )
    const ipucu = durtuIpucu(d ?? null)
    if (ipucu) parcalar.push(ipucu)
    const plan = this.danisman.planOzeti()
    if (plan) parcalar.push(plan)
    return parcalar.join(' ')
  }

  otonomTick(now = Date.now(), d?: McpDurum | null): boolean {
    const o = this.cfg.ayarlar.otonom
    if (!o?.acik || this.stopping) return false
    if (this.state !== 'idle' || this.queue.size > 0 || this.gate.state().blocked) return false
    // Ö2: saatlik sınırda dürtü yok (yalnız insan isteği).
    if (this.saatlikInsanModu) return false
    if (now - this.lastActivity < this.otonomBosluk()) return false
    this.otonomSayac++
    this.lastActivity = now
    const e = parseEvent({ source: 'system', priority: 'next', text: this.durtuMetni(d) }, now, { internal: true })
    e.durtu = true
    this.pushEvent(e)
    this.write({ t: 'otonom_durtu', n: this.otonomSayac })
    return true
  }


  /**
   * Olay SDK'ya verildi (eventStream onYield; tek gözlem noktası). Ö5: turun kaynağı turun İLK sorgulu olayıdır;
   * tur içinde gelen olay (model meşgulken eklenen iş olayı, bağlam) etiketi ezmez. Tur `result` ile kapanır.
   * Görev 5 loglarında 344 sonucun 43'ü ilk olaydan farklı bir olayla etiketlenmişti. Eski: MCMATE_TURN_SOURCE_LEGACY=1.
   */
  modeleVerildi(e: BotEvent): void {
    this.yetkiOlayVerildi(e) // Görev 20 A2(3): izin kilitleri aktif tura bağlı (events.ts; tur durumu değişmeden önce)
    this.zaman.sonModeleOlay = Date.now()
    // shouldQuery:false bağlam turu açmaz ve `result` gelmez (sdk.d.ts: "appended to the transcript without
    // triggering an assistant turn"); eskiden state 'busy' kalıyor, dürtü/iş takibi sonraki sonuca kadar duruyordu.
    if (e.shouldQuery || process.env.MCMATE_TURN_SOURCE_LEGACY === '1') {
      // Görev 19 B: yeni tur (boştan meşgule) → tur sayaçları sıfırlanır.
      if (this.state !== 'busy') {
        this.turSifirla(this.zaman.sonModeleOlay)
        // Görev 22 D: danışman bağlamı için tur özeti (kaynak/tür; kişi adı ve metin yok).
        this.oyuncuTurlari.basla(
          turTetigi({ source: e.source, kind: e.kind, text: e.text, durtu: SupervisorBase.durtuMu(e), dogrulandi: e.dogrulandi === true || this.oyunIciDogrulanmisArkadas(e) }),
          this.zaman.sonModeleOlay,
        )
      }
      this.state = 'busy'
      this.lastActivity = this.zaman.sonModeleOlay
    }
    if (e.acil && e.priority === 'now') this.sonKasitliKesme = this.zaman.sonModeleOlay
    const durtu = SupervisorBase.durtuMu(e)
    if (durtu) {
      this.durtuTuru = true
      this.durtuEylem = 0
    }
    // C riski 2: doğrulanmış insan isteği (ya da insan işinin sonucu) ise kök istek anı; bu turda başlayan iş insan işi sayılır.
    const insanZamani =
      e.dogrulandi === true || this.oyunIciDogrulanmisArkadas(e) ? e.receivedAt : this.insanOlayZamani.get(e.id)
    const yeni = {
      id: e.id,
      kaynak: durtu ? 'durtu' : e.source,
      sorgulu: e.shouldQuery,
      ...(e.istekId ? { istekId: e.istekId } : {}),
      ...(insanZamani !== undefined ? { insanZamani } : {}),
    }
    const eski = process.env.MCMATE_TURN_SOURCE_LEGACY === '1'
    if (eski || !this.aktifOlay || (!this.aktifOlay.sorgulu && e.shouldQuery)) this.aktifOlay = yeni
    this.cevapHedefleri.ekle(e) // Görev 20 C14: cevap hedefi olay başına
    this.recent.push(`${e.source}${e.user ? ' ' + e.user : ''}: ${e.text.slice(0, 80)}`)
    if (this.recent.length > 30) this.recent.shift()
    this.write({ t: 'modele', id: e.id, priority: e.priority, shouldQuery: e.shouldQuery, ...(durtu ? { durtu: true } : {}), ...(e.istekId ? { istekId: e.istekId } : {}) })
  }

  /**
   * Ö6: asistan mesajının modeli ayarlı modelden farklıysa (yedek modele geçiş vb.) bir kez model_degisti yazılır.
   * Ayarlı ad sürüm ekli kimliğin öneki olabilir (claude-haiku-5-5 ~ claude-haiku-5-5-2026...).
   */
  modelGozle(model: string | undefined, kaynak: string): void {
    if (!model || model === this.sonGorulenModel) return
    const ayarli = this.cfg.ayarlar.model
    const onceki = this.sonGorulenModel
    this.sonGorulenModel = model
    const ayarliMi = model === ayarli || model.startsWith(ayarli + '-')
    if (!onceki && ayarliMi) return
    this.write({ t: 'model_degisti', kaynak, from: onceki || ayarli, to: model, ayarli: ayarliMi })
  }

  /**
   * Ö6: saatlik kota yüzdesi (SDK usage_EXPERIMENTAL_*; model çağrısı yapmaz, claude.ai usage ucunu okur). İlk
   * sonuçta ve sonra saatte bir. Alan yoksa/hata: sessiz (kota_hata satırı, en çok saatte bir). Kapalı: MCMATE_QUOTA_SDK=0.
   */
  async kotaOku(now = Date.now()): Promise<void> {
    if (process.env.MCMATE_QUOTA_SDK === '0' || now - this.sonKotaOkuma < 3600_000) return
    const q = this.q as unknown as { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (o: { skipBehaviors: boolean }) => Promise<any> } | undefined
    const f = q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
    if (typeof f !== 'function') return
    this.sonKotaOkuma = now
    try {
      const r = await Promise.race([f.call(q, { skipBehaviors: true }), new Promise((_, red) => setTimeout(() => red(new Error('zaman_asimi')), 10_000).unref())])
      this.write(kotaSatiri(r))
      // Release fix 26 (B1 layer 3): a key / gateway player whose usage answer looks like a subscription login.
      this.kimlikTuzagi('kota', subscriptionSignature('kota', r))
    } catch (e: any) {
      this.write({ t: 'kota_hata', kaynak: 'sdk', msg: String(e?.message ?? e).slice(0, 120) })
    }
  }

  /** Bot MCP sunucusuna eklenen araçlar: ask_advisor yalnız danışman açıkken (MCMATE_ADVISOR=0 / çağırıcısız: yok). */
  ekBotAraclari() {
    // Görev 8: schematic_info / schematic_build danışmandan bağımsız (indirilenler/ altındaki planlar için).
    return [...(this.danisman.acik ? [this.danisman.danismanAraciTanimi()] : []), ...this.semaInsa.araclar()]
  }
}
