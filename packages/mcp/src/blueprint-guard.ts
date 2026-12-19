// Gorev 11 demo (2026-12-16 08:50:44-08:51:08Z, supervisor-2026-12-16.jsonl): schematic_build koken'i botun 2 blok dogusuna
// sabitledi; bot hazirlanmis duzlugun dogu kenarindaydi, yapinin taban katmani 30 blokluk bosluga dustu.
// building.place_blueprint_resilient bosluktaki hucrelere iskele sutunuyla (goto_with_scaffold / destek sutunu) ulasti,
// sonra temizlikte gecici destekleri yukaridan asagi kazdi; bot o sirada sutunun ustunde durdugu icin altindaki destek
// kazilinca dustu ve oldu (Grim: RotationPlace/AirLiquidPlace/PositionPlace dusus sirasinda). Iki koruma:
//  1) taban katmaninin (en alt y) cogunun altinda ZEMIN_DERINLIK blok icinde kati blok yoksa hareket etmeden
//     BLUEPRINT_NO_GROUND (yapi bosluga/ucuruma tasiyor; duz zeminde koken yeniden sabitlenmeli);
//  2) temizlikte botun ayak alanindaki (kutusunun altindaki) sutun desteklerini kazma, birak ve raporla.
// Eski davranis: MCAI_BLUEPRINT_GUARD_LEGACY=1.

export interface Nokta { x: number; y: number; z: number }

export const ZEMIN_DERINLIK = 3
/** Taban katmaninin bu orandan fazlasi zeminsizse insa baslamaz. */
export const ZEMINSIZ_ORAN = 0.25

export const korumaAcik = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_BLUEPRINT_GUARD_LEGACY !== '1'

const anahtar = (p: Nokta): string => `${p.x},${p.y},${p.z}`

/**
 * Taban katmani (yerlesimlerin en alt y'si) hucrelerinden altinda `derinlik` blok icinde kati blok olmayanlar.
 * `kati(x,y,z)`: o hucrede carpismali blok var mi. Ayni sutunda alttaki baska bir yerlesim de zemin sayilir.
 */
export function zeminsizTaban (yerlesimler: Nokta[], kati: (x: number, y: number, z: number) => boolean, derinlik = ZEMIN_DERINLIK): { taban: Nokta[], zeminsiz: Nokta[] } {
  if (!yerlesimler.length) return { taban: [], zeminsiz: [] }
  const enAlt = Math.min(...yerlesimler.map((p) => p.y))
  const plan = new Set(yerlesimler.map(anahtar))
  const gorulen = new Set<string>()
  const taban: Nokta[] = []
  for (const p of yerlesimler) {
    if (p.y !== enAlt || gorulen.has(anahtar(p))) continue
    gorulen.add(anahtar(p))
    taban.push(p)
  }
  const zeminsiz = taban.filter((p) => {
    for (let d = 1; d <= derinlik; d++) {
      const y = p.y - d
      if (plan.has(anahtar({ x: p.x, y, z: p.z })) || kati(p.x, y, p.z)) return false
    }
    return true
  })
  return { taban, zeminsiz }
}

/** Taban katmani botun ayak hizasinda ya da altinda mi (ust parcalar onceki parcalarin ustune kurulur; denetlenmez). */
export function tabanZemindeMi (yerlesimler: Nokta[], botY: number): boolean {
  if (!yerlesimler.length) return false
  return Math.min(...yerlesimler.map((p) => p.y)) <= Math.floor(botY + 0.01)
}

export function zeminYok (taban: number, zeminsiz: number, oran = ZEMINSIZ_ORAN): boolean {
  return taban > 0 && zeminsiz / taban > oran
}

/**
 * Destek botun ayak alaninin (0,3 yari genislikli kutunun izdusumu) altinda ve `derinlik` blok icinde mi:
 * kazilirsa bot duser. Vanilya oyuncu kutusu 0,6 genis.
 */
export function botunAltindaMi (destek: Nokta, bot: Nokta, derinlik = 4, yariGenislik = 0.3): boolean {
  const ayakY = Math.floor(bot.y + 0.01)
  if (destek.y >= ayakY || ayakY - destek.y > derinlik) return false
  const x0 = Math.floor(bot.x - yariGenislik + 1e-6), x1 = Math.floor(bot.x + yariGenislik - 1e-6)
  const z0 = Math.floor(bot.z - yariGenislik + 1e-6), z1 = Math.floor(bot.z + yariGenislik - 1e-6)
  return destek.x >= x0 && destek.x <= x1 && destek.z >= z0 && destek.z <= z1
}
