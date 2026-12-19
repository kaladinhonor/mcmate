// Gorev 10 (Gorev 9 SONRAYA md. 6): giris sessizligi (public_strict, 15 sn) suyun icinde dogan botun kacisini da
// engelliyordu; G7 A2'de bot boyle bogularak oldu. Hava 10 kabarcigin altina dusunce (0..20) sessizlik erken biter,
// refleks denetcisi normal su kacisini yapar. Hava dolu ya da kuru zeminde sessizlik aynen surer (anti-bot kurali).
// Kapatma: MCMATE_LOGIN_QUIET_WATER_ESCAPE=0 (eski adi MCAI_SESSIZLIK_SU_DELME). Saf; mcp-server.ts refleks tikinde cagirir.

export const LOGIN_QUIET_WATER_AIR = 10

export function loginQuietWaterBreak(input: { quietLeftMs: number; inWater: boolean; air?: number; lifeState?: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.MCMATE_LOGIN_QUIET_WATER_ESCAPE ?? env.MCAI_SESSIZLIK_SU_DELME) === '0') return false
  if (input.quietLeftMs <= 0 || !input.inWater) return false
  if (input.lifeState !== undefined && input.lifeState !== 'alive') return false
  return typeof input.air === 'number' && input.air < LOGIN_QUIET_WATER_AIR
}
