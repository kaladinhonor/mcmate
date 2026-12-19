// Süpervizör: SDK query döngüsü, olay kuyruğu, kota kapısı, hook'lar, loglar.
import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { CODE_ROOT, PACKAGED, installSettings } from './config.js'
import { eventStream } from './event-queue.js'
import { createBotServer, sayToolDescription } from './bot-tools.js'
import { playerQuery } from './provider/harness/index.js'
import { guvenliCikis } from './safe-exit.js'
import { SupervisorJobs } from './supervisor/jobs.js'
import { buildOptions } from './supervisor/setup.js'
import { secretFreeEnv } from './env.js'

// Bölünmüş modüller: supervisor/setup.ts (yardımcılar), supervisor/base.ts → events.ts → turns.ts → jobs.ts (sınıf zinciri).
export { danismaBeklemeEki, indirMesaji, durumEkiTazelikMs, hizliIsPencereMs, ANLIK_BECERILER, EMAIL_GLOBAL, maskEmail, readBotInstructions, fillBotName, buildSystemPrompt, mcpEnv, buildMcpServers, buildOptions, EYLEM_ARACLARI, kotaSatiri, yerelGun, initHash } from './supervisor/setup.js'
export type { SupervisorConfig } from './supervisor/setup.js'

export class Supervisor extends SupervisorJobs {
  /** Ana döngü: query çöker/biterse üstel beklemeyle resume eder. */
  async run(): Promise<void> {
    const botServer = createBotServer({
      say: { url: this.cfg.ayarlar.sesKoprusu.url, timeoutMs: this.cfg.ayarlar.sesKoprusu.zamanAsimiMs },
      notes: { root: this.cfg.ayarlar.hafizaKlasoru, maxBytes: this.cfg.ayarlar.notBoyutSiniriBayt },
      // E7: say satırına tetikleyen olayın kimliği (olay → ilk say süresi jsonl'dan ölçülebilsin).
      onSay: (t, c, r) => {
        this.oyuncuTurlari.say(t) // Görev 22 D: tur özeti (kısaltılmış, koordinatsız)
        this.write({
          t: 'say',
          channel: c,
          text: t.slice(0, 200),
          ...(r?.durum ? { durum: r.durum } : {}),
          ...(r?.uyari ? { uyari: r.uyari } : {}),
          ...(r?.istekId ? { istekId: r.istekId } : this.aktifOlay?.istekId ? { istekId: this.aktifOlay.istekId } : {}),
          ...(this.aktifOlay ? { olayId: this.aktifOlay.id } : {}),
        })
      },
      istekId: () => this.aktifOlay?.istekId,
      // Görev 20 C14 / A37(2a): cevap hedefi olay başına (istekId + sohbet replyTo; reply-targets.ts).
      hedef: (to) => this.sayHedefi(to),
      // Görev 7 B': ask_advisor yalnız danışman açıkken (A kolunda araç yok, istem eski haliyle).
      ekAraclar: this.ekBotAraclari(),
      // Görev 37 B2: Discord'suz kurulumda say açıklaması kanalları doğru anlatır (Discord açıkken eski metin).
      sayDescription: sayToolDescription(installSettings().settings),
    })
    const aralik = this.cfg.yerlerAraligiMs ?? 3600_000
    if (aralik > 0) {
      this.yerlerTimer = setInterval(() => this.exportYerler(), aralik)
      this.yerlerTimer.unref()
    }
    if (this.cfg.ayarlar.otonom?.acik || this.mcpProfilli) {
      this.otonomTimer = setInterval(() => void this.zamanlayici(), 5_000)
      this.otonomTimer.unref()
    }
    // Release fix 26: with an hourly limit configured the hourly counters are written on every record, and a counter
    // file that could not be read at start is reported. MCMATE_HOURLY_FLUSH_LEGACY=1: the old 25 records / 60 s cadence.
    const poz = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0
    this.stats.strictFlush = process.env.MCMATE_HOURLY_FLUSH_LEGACY !== '1' && (poz(this.cfg.ayarlar.saatlikTurSiniri) || poz(this.cfg.ayarlar.saatlikUsdSiniri))
    if (this.stats.loadProblem) this.write({ t: 'saatlik_sayac_uyari', code: this.stats.loadProblem })
    // Görev 21 EK 4: kayıtlı oyuncu oturumu (süreç yeniden başladı) uygunsa resume edilir.
    this.oturumDevamHazirla()
    while (!this.stopping) {
      // Görev 20 A37(3b): stop() kapı beklemesini de bırakır (eskiden en çok 5 sn'lik dilim + kapı süresi beklenirdi).
      await this.gate.wait(this.durdurSinyali.signal)
      if (this.stopping) break
      const opts = buildOptions(this.cfg, {
        botServer,
        hooks: this.hooks(),
        resume: this.sessionId,
        stderr: (s) => this.write({ t: 'stderr', s: s.slice(0, 500) }),
        iptalAnahtari: this.iptalAnahtari,
      })
      if (!this.sessionId) {
        this.maliyet.yeniOturum()
        this.modelKullanim.yeniOturum()
      }
      this.write({ t: 'query_basla', resume: this.sessionId ?? null })
      this.zaman.queryBaslangic = Date.now()
      // A05-8: bu query'nin olay üreteci query bitince iptal edilir; ölü query kuyruktan olay çalmaz.
      const ac = new AbortController()
      try {
        // Görev 15 EK 1: roles.player on a harness adapter (opencode-serve, codex-app-server) → provider/harness; else SDK query.
        const sorgu = this.cfg.oyuncuSorgusu ?? playerQuery(this.cfg.ayarlar, (s) => this.write(s))
        this.q = sorgu({
          prompt: eventStream(
            this.queue,
            () => this.gate.wait(ac.signal),
            (e) => this.modeleVerildi(e),
            undefined,
            ac.signal,
            () => this.modeleFiltre(),
          ),
          options: opts,
        })
        let gotResult = false
        for await (const m of this.q) {
          if (m.type === 'result') gotResult = true
          this.handle(m)
        }
        if (gotResult) this.resumeFailures = 0
        if (this.stopping) break
        this.write({ t: 'query_bitti' })
        this.gate.failure('query bitti')
      } catch (e: any) {
        if (this.stopping) break
        const msg = String(e?.message ?? e)
        this.write({ t: 'query_hata', msg: msg.slice(0, 500) })
        if (/rate.?limit|usage limit|quota/i.test(msg)) this.gate.rateLimited(undefined, 'kota')
        else this.gate.failure('query hata')
        // Aynı oturum art arda 3 kez açılamazsa yeni oturuma geç (bozuk transcript döngüsünü kır).
        if (this.sessionId && ++this.resumeFailures >= 3) {
          this.write({ t: 'oturum_sifirla', eski: this.sessionId })
          this.sessionId = undefined
          this.resumeFailures = 0
          this.oturumKaydiSifirla()
        }
      } finally {
        ac.abort()
        this.q = undefined
        // Görev 20 A25(2): `result` gelmeden biten/çöken query turu kapatılır (state idle, aktif olay/dürtü turu temiz).
        if (!this.stopping) this.turKapat('query_bitti')
      }
    }
    this.state = 'stopped'
  }

  /** Görev 20 A37(3b): run() döngüsünün kapı beklemesi stop() ile biter. */
  private readonly durdurSinyali = new AbortController()

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.durdurSinyali.abort()
    this.write({ t: 'durduruluyor' })
    // Süren danışma iptal, geç plan iletilmez.
    this.danisman.kapat()
    try {
      await this.q?.interrupt()
    } catch {}
    // E1 (Görev 7): MCP sürecini kapatmadan önce güvenli çıkış (savaş etiketi bitene kadar ≤ maxBekleSn bekler).
    // Hata/404/zaman aşımında normal kapanışa devam; MCMATE_SAFE_QUIT=0 (eski adı MCAI_GUVENLI_CIKIS) atlar.
    const gc = await guvenliCikis({
      mcpProfilli: this.mcpProfilli,
      port: this.statusPort,
      anahtar: this.iptalAnahtari,
      bagli: this.sonMcpDurum ? (this.sonMcpDurum.d ? this.sonMcpDurum.d.connected : null) : null,
    })
    this.write({ t: 'guvenli_cikis', ...gc })
    this.queue.close()
    this.q?.close?.()
    if (this.yerlerTimer) clearInterval(this.yerlerTimer)
    if (this.otonomTimer) clearInterval(this.otonomTimer)
    this.exportYerler()
    this.atlamaOzetiYaz(Date.now(), true)
    this.danismaSaatDevret(true)
    this.stats.flush()
    await this.oturumOzeti()
    if (this.cfg.syncOnExit) await this.beyinSync()
    this.state = 'stopped'
    const log = this.log
    this.logKapandi = true
    if (log) await new Promise<void>((r) => log.end(r))
  }

  /**
   * Görev 13: oturum sonu özeti (tools/session-summary.cjs → loglar/oturumlar/<bas>-<profil>.md). Gerçek profilde
   * varsayılan açık; MCMATE_SESSION_SUMMARY=1 her profilde açar, =0 kapatır. En çok 40 sn; hata kapanışı engellemez.
   */
  oturumOzeti(): Promise<number | null> {
    const profil = this.cfg.mcp && 'profil' in this.cfg.mcp ? this.cfg.mcp.profil.ad : undefined
    const ayar = process.env.MCMATE_SESSION_SUMMARY
    if (ayar === '0' || !profil || (profil !== 'gercek' && ayar !== '1')) return Promise.resolve(null)
    // Görev 30: the tool is a program file; a packaged install root holds none, so the code checkout's copy is used.
    const arac = [installSettings().root, ...(PACKAGED ? [CODE_ROOT] : [])].map((r) => path.join(r, 'tools', 'session-summary.cjs')).find((f) => fs.existsSync(f))
    if (!arac) return Promise.resolve(null)
    this.write({ t: 'oturum_ozeti', faz: 'basla', profil })
    const p = this.yardimciSurec(process.execPath, [arac, '--profil', profil, '--bas', new Date(this.baslangic).toISOString(), '--sup-log', this.logDir, '--yaz'], installSettings().root)
    return zamanliSurecBekle(p, 40_000)
  }

  /**
   * Görev 21 EK 2: model çağırmayan yardımcı süreç (oturum özeti, hooks.onSessionEnd). Ortam secretFreeEnv'den geçer:
   * süpervizöre `node --env-file` ile gelen bot anahtarı ve diğer anahtar/tokenlar miras kalmaz.
   */
  protected yardimciSurec(command: string, args: string[], cwd: string): ChildProcess {
    return spawn(command, args, { cwd, stdio: 'ignore', windowsHide: true, env: secretFreeEnv(process.env) })
  }

  /** Session end: runs hooks.onSessionEnd once (e.g. a notes-vault sync). Nothing configured → no-op (null). */
  beyinSync(): Promise<number | null> {
    const h = this.cfg.ayarlar.oturumSonuKancasi
    if (!h) return Promise.resolve(null)
    let p: ChildProcess
    try {
      p = this.yardimciSurec(h.command, h.args, h.cwd ?? installSettings().root)
    } catch {
      this.write({ t: 'beyin_sync', code: 'spawn_hata' })
      return Promise.resolve(null)
    }
    let hata = false
    p.once('error', () => (hata = true))
    return zamanliSurecBekle(p, h.timeoutSec * 1000).then((code) => {
      this.write({ t: 'beyin_sync', code: hata ? 'spawn_hata' : code === null ? 'zaman_asimi' : code })
      return code
    })
  }
}

/**
 * Görev 20 A37(3a): çocuk süreç çıkışını en çok `ms` bekler. Süre dolunca SIGTERM, `killGraceMs` sonra SIGKILL ve
 * bekleme HEMEN null ile biter (eskiden yalnız `exit` olayında çözülüyordu; SIGTERM'i yok sayan süreç POSIX'te
 * stop()'u asılı bırakabiliyordu). Dönüş: çıkış kodu, zaman aşımı/başlatma hatasında null.
 */
export function zamanliSurecBekle(p: Pick<ChildProcess, 'kill' | 'once'>, ms: number, killGraceMs = 2000): Promise<number | null> {
  return new Promise((resolve) => {
    let bitti = false
    const son = (v: number | null) => {
      if (bitti) return
      bitti = true
      clearTimeout(t)
      resolve(v)
    }
    const t = setTimeout(() => {
      try { p.kill('SIGTERM') } catch {}
      const k = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, killGraceMs)
      k.unref?.()
      p.once('exit', () => clearTimeout(k))
      son(null)
    }, ms)
    p.once('exit', (code: number | null) => son(code))
    p.once('error', () => son(null))
  })
}
