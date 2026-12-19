// Görev 30 REVIEW-A: defects found in the packaged-install (npm / npx) data-root changes. Fake layouts only.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { bridgeDepsInstalled, bridgePlan } from '../mcmate/plugin-service.mjs'

const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '')
const fakeFs = (files) => {
  const set = new Set(files.map(norm))
  return (p) => set.has(norm(p)) || [...set].some((f) => f.startsWith(`${norm(p)}/`))
}

// npx (npm exec) and a project install (`npm i mcmate`) hoist the package's dependencies next to it: discord.js is
// <...>/node_modules/discord.js, not <...>/node_modules/mcmate/node_modules/discord.js. Node finds it from the bridge
// script (resolution walks up the folders); the "dependencies installed" check must find it as well.
const LAYOUTS = [
  { name: 'npx cache (POSIX)', hoisted: '/home/user/.npm/_npx/0a1b2c/node_modules' },
  { name: 'npx cache (Windows)', hoisted: 'C:\\Users\\Public\\AppData\\Local\\npm-cache\\_npx\\9f8e\\node_modules' },
  { name: 'npm install inside a project', hoisted: '/home/user/proj/node_modules' },
// A Windows path only splits into folders with the Windows path rules: that layout runs on Windows only.
].filter((l) => process.platform === 'win32' || !l.hoisted.includes('\\'))

test('review-a: a packaged bridge finds discord.js hoisted beside the package (npx, project install)', () => {
  for (const l of LAYOUTS) {
    const code = path.join(l.hoisted, 'mcmate')
    const data = l.hoisted.includes('\\') ? 'C:\\Users\\Public\\AppData\\Roaming\\mcmate' : '/home/user/.local/share/mcmate'
    const script = path.join(code, 'packages', 'voice', 'src', 'bridge.js')
    const exists = fakeFs([script, path.join(l.hoisted, 'discord.js', 'package.json')])
    const opts = { packaged: true, codeRoot: code }
    assert.equal(bridgeDepsInstalled(data, script, exists, opts), true, l.name)
    const plan = bridgePlan({ root: data, config: { channels: { discord: { enabled: true } } }, env: {}, exists, code: opts })
    assert.doesNotMatch(plan.reason, /dependencies not installed/, `${l.name}: ${plan.reason}`)
  }
})

test('review-a: packaged bridge without discord.js anywhere up the tree still reports missing dependencies', () => {
  const code = '/home/user/.npm/_npx/0a1b2c/node_modules/mcmate'
  const script = path.join(code, 'packages', 'voice', 'src', 'bridge.js')
  assert.equal(bridgeDepsInstalled('/home/user/.local/share/mcmate', script, fakeFs([script]), { packaged: true, codeRoot: code }), false)
})

test('review-a: a checkout keeps the old rule (no search above the checkout for discord.js)', () => {
  const root = '/home/user/src/mcmate'
  const script = path.join(root, 'packages', 'voice', 'src', 'bridge.js')
  // discord.js in a folder above the checkout is not this checkout's install: unchanged answer (false).
  assert.equal(bridgeDepsInstalled(root, script, fakeFs([script, '/home/user/node_modules/discord.js/package.json']), { packaged: false }), false)
  assert.equal(bridgeDepsInstalled(root, script, fakeFs([script, path.join(root, 'node_modules', 'discord.js', 'package.json')]), { packaged: false }), true)
})
