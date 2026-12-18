// Görev 20 C14: `say` cevap hedefi olay başına (eskiden turun tek `aktifOlay`ı: tur içinde gelen ikinci kişinin cevabı
// ilk kişinin kanalına gidiyordu; tur bitince hedef kayboluyor, köprü cevabı varsayılan Discord'a düşürüyordu).
// Modele verilen her sorgulu köprü olayı (Discord ses/yazı, sohbet kanalı) bir hedef kaydı açar. `say`:
//  - tek hedef (ya da hepsi aynı hedef) → o hedef; istekId + replyTo birlikte gider (köprü süresi dolmuş sohbet
//    hedefini reddeder, Discord'a düşürmez),
//  - farklı hedefler → `to` (kişi adı / kanal) zorunlu, yoksa hata (yanlış kişiye gitmez),
//  - hedef yok (dürtü / sistem turu) → eskisi gibi varsayılan kanal.
// Tur kapanınca (`result`) cevaplanan kayıtlar düşer; cevaplanmayanlar bir tur daha bekler (SDK tur içinde verilen
// mesajı sonraki turda işleyebilir), sonra düşer. Eski davranış (tek aktifOlay istekId): MCMATE_REPLY_FALLBACK_DISCORD=1.
import type { BotEvent } from '../event-queue.js'

export interface CevapHedefi {
  olayId: string
  istekId?: string
  replyTo?: string
  /** Doğrulanmış kişinin MC adı ya da misafirin görünen adı. */
  kim?: string
  userRef?: string
  kanal: string
  /** Aynı teslim yerini gösteren kayıtlar aynı anahtarı taşır. */
  anahtar: string
  cevaplandi: boolean
  /** Bu kayıt açıkken kapanan tur sayısı. */
  kapanan: number
}

export type HedefCozumu = { istekId?: string; replyTo?: string } | { hata: string }

const EN_COK = 20

export class CevapHedefleri {
  private list: CevapHedefi[] = []

  get boyut(): number {
    return this.list.length
  }

  /** Modele verilen olay (yalnız sorgulu köprü olayı hedef açar). */
  ekle(e: BotEvent): void {
    if (!e.shouldQuery) return
    if (e.source !== 'discord_voice' && e.source !== 'discord_text' && e.source !== 'chat') return
    if (!e.istekId && !e.replyTo) return
    const kanal = e.source === 'chat' ? (e.channel ?? 'chat') : 'discord'
    const anahtar = e.replyTo ? `r:${e.replyTo}` : e.source === 'chat' ? `u:${kanal}:${e.userRef ?? ''}` : 'discord'
    this.list.push({
      olayId: e.id,
      ...(e.istekId ? { istekId: e.istekId } : {}),
      ...(e.replyTo ? { replyTo: e.replyTo } : {}),
      ...(e.user || e.displayName ? { kim: e.user ?? e.displayName } : {}),
      ...(e.userRef ? { userRef: e.userRef } : {}),
      kanal,
      anahtar,
      cevaplandi: false,
      kapanan: 0,
    })
    if (this.list.length > EN_COK) this.list.shift()
  }

  /** Tur kapandı: cevaplanan kayıtlar ve ikinci turu da kapanan cevapsız kayıtlar düşer. */
  turKapandi(): void {
    this.list = this.list.filter((h) => !h.cevaplandi && ++h.kapanan < 2)
  }

  /** Tur çöktü / oturum sıfırlandı: hepsi düşer. */
  temizle(): void {
    this.list = []
  }

  /** `say` hedefi. Çözülen hedefin kayıtları cevaplandı sayılır. */
  coz(to?: string): HedefCozumu {
    if (!this.list.length) return to?.trim() ? { hata: `'${to.trim().slice(0, 40)}' için bekleyen bir istek yok; 'to' olmadan söyle` } : {}
    let aday = this.list
    if (to?.trim()) {
      const t = to.trim().toLowerCase()
      aday = this.list.filter((h) => this.adlar(h).includes(t))
      if (!aday.length) return { hata: `'${to.trim().slice(0, 40)}' bulunamadı; bekleyen: ${this.liste()}` }
    }
    const anahtarlar = new Set(aday.map((h) => h.anahtar))
    if (anahtarlar.size > 1) return { hata: `Bu turda birden çok kişi/kanal cevap bekliyor (${this.liste(aday)}); 'to' alanına kime cevap verdiğini yaz` }
    const h = aday[0]!
    for (const x of this.list) if (x.anahtar === h.anahtar) x.cevaplandi = true
    return { ...(h.istekId ? { istekId: h.istekId } : {}), ...(h.replyTo ? { replyTo: h.replyTo } : {}) }
  }

  private adlar(h: CevapHedefi): string[] {
    const k = h.kim?.toLowerCase()
    return [k, h.userRef?.toLowerCase(), h.kanal.toLowerCase(), k ? `${k}@${h.kanal.toLowerCase()}` : undefined].filter((x): x is string => !!x)
  }

  private liste(l: CevapHedefi[] = this.list): string {
    const goruldu = new Set<string>()
    const out: string[] = []
    for (const h of l) {
      if (goruldu.has(h.anahtar)) continue
      goruldu.add(h.anahtar)
      out.push(`${h.kim ?? h.userRef ?? '?'}@${h.kanal}`)
    }
    return out.join(', ').slice(0, 200)
  }
}
