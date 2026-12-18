// Gorev 5 P12: 26.x'te (1.21.9+) set_entity_motion hizi "lpVec3" olarak gelir; minecraft-protocol onu zaten
// blok/tik cinsinden cozer, ama mineflayer entities.js eski kisa-tamsayi bicimi icin 1/8000 ile carpar.
// Oyuncunun kendi hizi her sunucu hiz paketinde (hasar "hurtMarked", vurulma, itilme) ~0'a yazilir: vanilya
// istemci hizi aynen alir (lerpMotion), Grim de oyle bekler -> AntiKB + Simulation, lavda her hasar tikinde
// (her 0,5 sn) geri cekme, bot lavdan cikamaz (dongu 4 olumu). Bu dinleyici mineflayer'inkinden SONRA calisir
// ve botun kendi hizini paketteki degerle duzeltir. MCAI_LP_VELOCITY_LEGACY=1 eski davranis.
export function installOwnVelocityFix(bot: any): boolean {
  if (process.env.MCAI_LP_VELOCITY_LEGACY === '1') return false
  if (!bot || typeof bot.once !== 'function') return false
  // Internal plugins (entities.js) attach their packet listeners when injected, before 'login'.
  bot.once('login', () => {
    const packet = bot.registry?.protocol?.play?.toClient?.types?.packet_entity_velocity
    if (!JSON.stringify(packet ?? '').includes('lpVec3')) return
    bot._client.on('entity_velocity', (p: any) => {
      const self = bot.entity
      if (!self || p?.entityId !== self.id || !p.velocity) return
      self.velocity.set(Number(p.velocity.x) || 0, Number(p.velocity.y) || 0, Number(p.velocity.z) || 0)
    })
  })
  return true
}
