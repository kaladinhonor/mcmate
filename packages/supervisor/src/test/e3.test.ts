// Görev 7 E3: public_strict'te GUI/ekonomi kilidi (permissions.ts). Gerçek model/MCP yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decide, noteHumanRequest, clearHumanRequests, setSikiProfil, sikiProfilMi, guiKilidiAktif } from '../permissions.js'

const RS = 'mcp__minecraft__run_skill'
const STRICT = { SERVER_PROFILE: 'public_strict' } as NodeJS.ProcessEnv
const LOCAL = { SERVER_PROFILE: 'local' } as NodeJS.ProcessEnv

test('E3: profil çözümü MCP kuralıyla aynı (tanınmayan + uzak host → strict)', () => {
  assert.equal(sikiProfilMi({ SERVER_PROFILE: 'public_strict' }), true)
  assert.equal(sikiProfilMi({ SERVER_PROFILE: 'strict' }), true)
  assert.equal(sikiProfilMi({ SERVER_PROFILE: 'local' }), false)
  assert.equal(sikiProfilMi({}), false)
  assert.equal(sikiProfilMi({ MINECRAFT_HOST: 'play.example.net' }), true)
  assert.equal(sikiProfilMi({ SERVER_PROFILE: 'yazim-hatasi', MINECRAFT_HOST: 'play.example.net' }), true)
  assert.equal(guiKilidiAktif({ ...STRICT, MCMATE_GUI_LOCK: '0' }), false)
  assert.equal(guiKilidiAktif({ ...LOCAL, MCMATE_GUI_LOCK: '1' }), true)
})

test('E3: strict, istek yokken gui.click_slot/transfer_item/take_slot/open_block reddedilir; gui.close serbest', () => {
  clearHumanRequests()
  for (const id of ['gui.click_slot', 'gui.transfer_item', 'gui.take_slot', 'gui.open_block']) {
    const r = decide(RS, { skillId: id, params: {} }, STRICT)
    assert.equal(r.behavior, 'deny', id)
    assert.match((r as { message: string }).message, /GUI/)
  }
  assert.equal(decide(RS, { skillId: 'gui.close', params: {} }, STRICT).behavior, 'allow')
  assert.equal(decide(RS, { skillId: 'resource.mine', params: {} }, STRICT).behavior, 'allow')
  // steps listesi ve params sarmalayıcısı da taranır
  assert.equal(decide(RS, { steps: [{ skillId: 'movement.goto' }, { skillId: 'gui.click_slot' }] }, STRICT).behavior, 'deny')
  assert.equal(decide(RS, { params: { skillId: 'GUI.Take_Slot' } }, STRICT).behavior, 'deny')
})

test('E3: son 5 dk doğrulanmış istek varsa geçer, eskiyse yine red; local profilde kilit yok', () => {
  clearHumanRequests()
  assert.equal(decide(RS, { skillId: 'gui.open_block', params: { x: 1, y: 2, z: 3 } }, LOCAL).behavior, 'allow')
  noteHumanRequest('Bobby', Date.now() - 6 * 60_000)
  assert.equal(decide(RS, { skillId: 'gui.open_block', params: { x: 1, y: 2, z: 3 } }, STRICT).behavior, 'deny')
  noteHumanRequest('Owner', Date.now() - 60_000)
  assert.equal(decide(RS, { skillId: 'gui.open_block', params: { x: 1, y: 2, z: 3 } }, STRICT).behavior, 'allow')
  clearHumanRequests()
})

test('E3: setSikiProfil süreç ortamını geçersiz kılar (süpervizör MCP profilini bildirir)', () => {
  clearHumanRequests()
  setSikiProfil({ SERVER_PROFILE: 'public_strict' })
  try {
    assert.equal(decide(RS, { skillId: 'gui.click_slot', params: {} }, {}).behavior, 'deny')
    assert.equal(decide(RS, { skillId: 'gui.click_slot', params: {} }, { MCMATE_GUI_LOCK: '0' }).behavior, 'allow')
    setSikiProfil({ SERVER_PROFILE: 'local' })
    assert.equal(decide(RS, { skillId: 'gui.click_slot', params: {} }, {}).behavior, 'allow')
  } finally {
    setSikiProfil(undefined)
  }
})
