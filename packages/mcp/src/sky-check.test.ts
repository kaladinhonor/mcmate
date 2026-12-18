import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outUnderSky } from './navigation-skills.js'

// Gorev 5 D5: tall dripstone cave, ceiling 12 blocks above the feet, sky light 0.
function bodyWith(solid: Set<string>): any {
  return {
    queryBlocks: async (q: any) => {
      const c = q.center
      const out: any[] = []
      for (const k of solid) {
        const [x, y, z] = k.split(',').map(Number) as [number, number, number]
        if (Math.abs(x - c.x) <= 1 && Math.abs(y - c.y) <= 1 && Math.abs(z - c.z) <= 1) out.push({ name: 'dripstone_block', position: { x, y, z }, collision: true })
      }
      return out
    }
  }
}
const floor = (): Set<string> => new Set(['0,63,0', '1,63,0', '-1,63,0', '0,63,1', '0,63,-1'])

test('outUnderSky: tavani 7 bloktan yuksek magara acik gok sayilmaz (sky 0)', async () => {
  const cave = floor(); cave.add('0,76,0')
  assert.equal(await outUnderSky(bodyWith(cave), { position: { x: 0.5, y: 64, z: 0.5 }, skyLight: 0 }), false)
  process.env.MCAI_SKY_LIGHT_LEGACY = '1'
  try {
    assert.equal(await outUnderSky(bodyWith(cave), { position: { x: 0.5, y: 64, z: 0.5 }, skyLight: 0 }), true, 'eski 7 blok taramasi hatayi yeniden uretir')
  } finally { delete process.env.MCAI_SKY_LIGHT_LEGACY }
})

test('outUnderSky: gercekten acik sutun, isik verisi gec gelse de (sky 0) acik sayilir', async () => {
  assert.equal(await outUnderSky(bodyWith(floor()), { position: { x: 0.5, y: 64, z: 0.5 }, skyLight: 0 }), true)
  assert.equal(await outUnderSky(bodyWith(floor()), { position: { x: 0.5, y: 64, z: 0.5 }, skyLight: 15 }), true)
})
