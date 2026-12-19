// Görev 7 E2 (A05-1b): MCP bekçisi. MCP stdio süreci çökerse/failed kalırsa Haiku'nun araç listesinden
// mcp__minecraft__* düşer ve kimse toparlamaz (health() yalnız `mcp_cevapsiz_10dk` raporluyordu).
// Karar: durum ucu ≥ cevapsizEsikMs cevapsız VE SDK mcpServerStatus('minecraft') 'failed' ya da listede yok
// → q.reconnectMcpServer('minecraft'). Kayan saatte en çok 3 deneme, denemeler arası üstel bekleme 30 sn → 5 dk.
// stopped_* (duplicate_login, anticheat, real_server_locked, ...) görüldüyse ya da baglanti.json kalıcı
// durdurma diyorsa ASLA yeniden bağlanmaz (paylaşımlı hesapta karşı tarafı atmamak için; yeni MCP de aynı
// dosyaya bakar, bu ikinci kat). Log: {t:'mcp_bekci', olay, ...}. MCMATE_MCP_WATCHDOG=0 kapatır.
// Saf sınıf: SDK sorgusu, yeniden bağlanma, saat, log ve dosya okuma enjekte edilir (e2.test.ts).
import fs from 'node:fs'
import path from 'node:path'

export const BEKCI_CEVAPSIZ_ESIK_MS = 30_000
export const BEKCI_SAATTE_EN_COK = 3
export const BEKCI_ILK_BEKLEME_MS = 30_000
export const BEKCI_EN_UZUN_BEKLEME_MS = 5 * 60_000
const SAAT_MS = 60 * 60_000

/** mcpServerStatus'taki 'minecraft' durumu; 'yok' = listede yok; null = sorgu yok (query aralığı). */
export type SdkMcpDurumu = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled' | 'yok' | null

export interface McpBekciBagimlilik {
  /** SDK'dan 'minecraft' sunucusunun durumu (q.mcpServerStatus()). Sorgu yoksa null. */
  sdkDurum: () => Promise<SdkMcpDurumu>
  /** q.reconnectMcpServer('minecraft'); hata fırlatabilir. */
  yenidenBaglan: () => Promise<void>
  yaz: (satir: Record<string, unknown>) => void
  /** baglanti.json kalıcı durdurma durumu (ör. 'stopped_duplicate_login'); yoksa null. */
  kaliciDurdurma?: () => string | null
  env?: NodeJS.ProcessEnv
  /** Görev 20 A25(3): SDK durum sorgusu üst süresi (ms, varsayılan 10 sn). */
  sdkZamanAsimiMs?: number
  /** Görev 20 A25(3): yeniden bağlanma üst süresi (ms, varsayılan 30 sn); dolunca kilit bırakılır. */
  baglanZamanAsimiMs?: number
}

export const BEKCI_SDK_ZAMAN_ASIMI_MS = 10_000
export const BEKCI_BAGLAN_ZAMAN_ASIMI_MS = 30_000

/** Söz `ms` içinde bitmezse 'zaman_asimi' hatasıyla reddedilir (zamanlayıcı süreci ayakta tutmaz). */
function zamanli<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined
  return Promise.race([
    p,
    new Promise<never>((_, red) => {
      t = setTimeout(() => red(new Error('zaman_asimi')), ms)
      t.unref?.()
    }),
  ]).finally(() => clearTimeout(t))
}

export interface BekciGirdi {
  /** Bu turdaki durum ucu cevabı (null: cevapsız). */
  durumUcu: { connected?: boolean; connectionState?: string } | null
  /** Durum ucunun son cevap verdiği an (ms; 0: hiç). */
  sonCevapMs: number
}

export type BekciKarar =
  | { eylem: 'saglikli' }
  | { eylem: 'bekle'; neden: string }
  | { eylem: 'atla'; neden: string }
  | { eylem: 'yeniden_baglan'; neden: string }

export function bekciAcik(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCMATE_MCP_WATCHDOG !== '0'
}

/** stopped_* durumları bekçiyi kalıcı olarak durdurur (yeniden bağlanma kararı MCP'nin ve insanın). */
export function durdurmaMi(state: string | null | undefined): boolean {
  return typeof state === 'string' && state.startsWith('stopped')
}

/** n. denemeden sonraki bekleme: 30 sn, 60 sn, 120 sn, 240 sn, 300 sn... */
export function bekciBekleme(n: number): number {
  if (n <= 0) return 0
  return Math.min(BEKCI_EN_UZUN_BEKLEME_MS, BEKCI_ILK_BEKLEME_MS * 2 ** (n - 1))
}

/** MCP profil ortamından baglanti.json yolu (MCP connection-state.ts resolveStateFile ile aynı). */
export function baglantiDosyasi(profilEnv: Record<string, string | undefined>, cwd = process.cwd()): string {
  const acik = (profilEnv.MCMATE_STATE_FILE ?? profilEnv.MCAI_STATE_FILE)?.trim()
  if (acik) return path.resolve(cwd, acik)
  return path.resolve(cwd, `${profilEnv.AGENT_DB ?? './data/agent.sqlite'}.baglanti.json`)
}

/** baglanti.json'da kalıcı durdurma varsa durum adı; yoksa/okunamazsa null. Yalnız state/permanent okunur. */
export function kaliciDurdurmaOku(dosya: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(dosya, 'utf8')) as { state?: unknown; permanent?: unknown }
    if (typeof j?.state !== 'string') return null
    return j.permanent === true || durdurmaMi(j.state) ? j.state : null
  } catch {
    // Missing, half-written or locked file = "no recorded stop". Deliberately not fail-closed: the MCP server is
    // the one that enforces a permanent stop when it starts (it reads the same file), the watchdog only decides
    // whether a restart is worth trying and its attempts are bounded. Treating a briefly locked file as a
    // permanent stop would end the session for no reason.
    return null
  }
}

export class McpBekci {
  private denemeler: number[] = []
  /** Son başarısız/başarılı denemeden beri ardışık deneme sayısı (sağlıklıyken sıfırlanır). */
  private ardisik = 0
  private sonDeneme = 0
  private ucuyor = false
  /** Görev 20 A25(3): süren kontrol (SDK sorgusu dahil) varken yeni kontrol başlamaz (tek uçuş). */
  private kontrolde = false
  private sonDurdurma: string | null = null
  private sonAtlamaNedeni = ''
  readonly baslangic: number

  constructor(private readonly b: McpBekciBagimlilik, simdi = Date.now()) {
    this.baslangic = simdi
  }

  /** Test/health: kayan saatteki deneme sayısı. */
  saatlikDeneme(now = Date.now()): number {
    this.denemeler = this.denemeler.filter((t) => now - t < SAAT_MS)
    return this.denemeler.length
  }

  /** Saf karar (SDK sorgusu yapılmadan önceki kısım + SDK durumu verildiyse sonrası). */
  karar(now: number, g: BekciGirdi, sdk?: SdkMcpDurumu): BekciKarar {
    if (!bekciAcik(this.b.env)) return { eylem: 'atla', neden: 'kapali' }
    if (g.durumUcu) {
      // Durum ucu cevap veriyor: MCP süreci ayakta. Son bağlantı durumunu hatırla.
      this.sonDurdurma = durdurmaMi(g.durumUcu.connectionState) ? g.durumUcu.connectionState! : null
      return { eylem: 'saglikli' }
    }
    if (this.sonDurdurma) return { eylem: 'atla', neden: `durdurma:${this.sonDurdurma}` }
    const kalici = this.b.kaliciDurdurma?.() ?? null
    if (kalici) return { eylem: 'atla', neden: `kalici:${kalici}` }
    const cevapsiz = now - (g.sonCevapMs || this.baslangic)
    if (cevapsiz < BEKCI_CEVAPSIZ_ESIK_MS) return { eylem: 'bekle', neden: 'esik_alti' }
    if (this.ucuyor) return { eylem: 'bekle', neden: 'deneme_suruyor' }
    if (sdk === undefined) return { eylem: 'bekle', neden: 'sdk_sorulacak' }
    if (sdk === null) return { eylem: 'bekle', neden: 'sorgu_yok' }
    if (sdk !== 'failed' && sdk !== 'yok') return { eylem: 'bekle', neden: `sdk_${sdk}` }
    if (this.saatlikDeneme(now) >= BEKCI_SAATTE_EN_COK) return { eylem: 'atla', neden: 'saatlik_sinir' }
    if (this.ardisik > 0 && now - this.sonDeneme < bekciBekleme(this.ardisik)) return { eylem: 'bekle', neden: 'geri_cekilme' }
    return { eylem: 'yeniden_baglan', neden: `sdk_${sdk}` }
  }

  /**
   * Zamanlayıcıdan (5 sn) çağrılır; asla fırlatmaz. SDK yalnız durum ucu eşikten uzun cevapsızken sorulur.
   * Dönüş: verilen karar (test için).
   */
  async kontrol(now: number, g: BekciGirdi): Promise<BekciKarar> {
    if (this.kontrolde) return { eylem: 'bekle', neden: 'kontrol_suruyor' }
    this.kontrolde = true
    try {
      return await this.kontrolIc(now, g)
    } finally {
      this.kontrolde = false
    }
  }

  private async kontrolIc(now: number, g: BekciGirdi): Promise<BekciKarar> {
    let k = this.karar(now, g)
    if (k.eylem === 'saglikli') {
      if (this.ardisik > 0) this.b.yaz({ t: 'mcp_bekci', olay: 'saglikli', ardisik: this.ardisik, n: this.saatlikDeneme(now) })
      this.ardisik = 0
      this.sonAtlamaNedeni = ''
      return k
    }
    if (k.eylem === 'bekle' && k.neden === 'sdk_sorulacak') {
      let sdk: SdkMcpDurumu = null
      try {
        sdk = await zamanli(this.b.sdkDurum(), this.b.sdkZamanAsimiMs ?? BEKCI_SDK_ZAMAN_ASIMI_MS)
      } catch (e: any) {
        if (e?.message === 'zaman_asimi') this.b.yaz({ t: 'mcp_bekci', olay: 'zaman_asimi', adim: 'sdk_durum' })
        sdk = null
      }
      k = this.karar(now, g, sdk)
    }
    if (k.eylem === 'atla') {
      if (k.neden !== this.sonAtlamaNedeni) this.b.yaz({ t: 'mcp_bekci', olay: 'atla', neden: k.neden, n: this.saatlikDeneme(now) })
      this.sonAtlamaNedeni = k.neden
      return k
    }
    if (k.eylem !== 'yeniden_baglan') return k
    this.sonAtlamaNedeni = ''
    this.ucuyor = true
    this.denemeler.push(now)
    this.sonDeneme = now
    this.ardisik++
    const cevapsizSn = Math.round((now - (g.sonCevapMs || this.baslangic)) / 1000)
    this.b.yaz({ t: 'mcp_bekci', olay: 'yeniden_baglan', neden: k.neden, n: this.saatlikDeneme(now), ardisik: this.ardisik, cevapsizSn })
    const t0 = Date.now()
    try {
      await zamanli(this.b.yenidenBaglan(), this.b.baglanZamanAsimiMs ?? BEKCI_BAGLAN_ZAMAN_ASIMI_MS)
      this.b.yaz({ t: 'mcp_bekci', olay: 'basarili', ms: Date.now() - t0, n: this.saatlikDeneme(now) })
    } catch (e: any) {
      if (e?.message === 'zaman_asimi') this.b.yaz({ t: 'mcp_bekci', olay: 'zaman_asimi', adim: 'yeniden_baglan', ms: Date.now() - t0 })
      else this.b.yaz({ t: 'mcp_bekci', olay: 'hata', ms: Date.now() - t0, msg: String(e?.message ?? e).slice(0, 200) })
    } finally {
      this.ucuyor = false
    }
    return k
  }
}
