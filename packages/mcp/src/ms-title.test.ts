import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMsTitleToClient, msTitleOptions } from './ms-title.js'

const titles = { MinecraftJava: 'java-id', MinecraftNintendoSwitch: 'switch-id' }

test('Gorev 13: bot uses the same Microsoft title as tools/ms-login.cjs (Java, no title auth) by default', () => {
  const o = msTitleOptions({}, titles)
  assert.deepEqual(o, { authTitle: 'java-id', deviceType: 'Win32', flow: 'live', doTitleAuth: false, title: 'java' })
  const s = msTitleOptions({ MCAI_MS_BASLIK: 'switch' }, titles)
  assert.equal(s.authTitle, 'switch-id')
  assert.equal(s.doTitleAuth, true)
  assert.equal(msTitleOptions({ MCMATE_MS_TITLE: 'switch' }, titles).title, 'switch')
})

test('Gorev 13: real prismarine-auth Titles resolve and doTitleAuth is applied to the client authflow', () => {
  const o = msTitleOptions({})
  assert.ok(o.authTitle && o.authTitle.length > 10)
  const client = { authflow: { doTitleAuth: true } }
  assert.equal(applyMsTitleToClient(client, o), true)
  assert.equal(client.authflow.doTitleAuth, false)
  assert.equal(applyMsTitleToClient({}, o), false)
})
