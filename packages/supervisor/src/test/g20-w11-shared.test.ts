// Görev 20 W11: gizli bilgi / e-posta desenleri tek kaynakta (secret-patterns.ts); eski adlar aynı nesneyi gösterir.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as SP from '../secret-patterns.js'
import * as ENV from '../env.js'
import { API_ANAHTARI_KALIBI, DISCORD_TOKEN_KALIBI, EPOSTA_KALIBI } from '../advisor-research.js'
import { EMAIL_GLOBAL, maskEmail } from '../supervisor/setup.js'
import { gizliBilgiVar } from '../download/checks.js'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

test('W11 secret patterns: old names point at the one source', () => {
  assert.equal(EPOSTA_KALIBI, SP.EMAIL_PATTERN)
  assert.equal(DISCORD_TOKEN_KALIBI, SP.DISCORD_TOKEN_PATTERN)
  assert.equal(ENV.SECRET_VALUE_PATTERNS, SP.SECRET_VALUE_PATTERNS)
  assert.equal(ENV.maskSecrets, SP.maskSecrets)
  assert.equal(ENV.hasSecretValue, SP.hasSecretValue)
  assert.equal(EMAIL_GLOBAL.source, SP.EMAIL_PATTERN.source)
  assert.equal(EMAIL_GLOBAL.flags, 'g')
  assert.equal(SP.SECRET_VALUE_PATTERNS.at(-1)!.source, SP.DISCORD_TOKEN_PATTERN.source)
})

test('W11 secret patterns: behaviour unchanged (mask, detect, download check)', () => {
  assert.equal(maskEmail('yaz: a.b+c@example.com ve x' + '@y.io'), 'yaz: <e-posta-gizlendi> ve <e-posta-gizlendi>')
  assert.equal(maskEmail('ikon' + '@2x.png'), '<e-posta-gizlendi>', 'günlük maskesinde dosya adı istisnası yok (eskisi gibi)')
  const discord = `${'A'.repeat(24)}.${'b'.repeat(6)}.${'c'.repeat(27)}`
  assert.equal(SP.hasSecretValue(`token ${discord}`), true)
  assert.equal(SP.maskSecrets(`k=${discord}`), 'k=<gizli-gizlendi>')
  assert.equal(SP.hasSecretValue('düz metin'), false)
  assert.equal(gizliBilgiVar('https://x.example/a%40b.com'), true, 'yüzde kodlu e-posta')
  assert.equal(gizliBilgiVar('https://x.example/ikon' + '@2x.png'), false)
  assert.equal(gizliBilgiVar(`https://x.example/${discord}`), true)
  assert.equal(API_ANAHTARI_KALIBI.test('sk-ant-abcdefgh12'), true)
})

test('W11 secret patterns: no other supervisor source file declares its own e-mail / Discord token regex', () => {
  const email = '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}'
  const discord = '[\\w-]{24,}\\.[\\w-]{6}\\.[\\w-]{27,}'
  const found: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name !== 'test') walk(f); continue }
      if (!e.name.endsWith('.ts') || e.name === 'secret-patterns.ts') continue
      const t = fs.readFileSync(f, 'utf8')
      if (t.includes(`/${email}/`) || t.includes(`/${discord}/`)) found.push(path.relative(SRC, f))
    }
  }
  walk(SRC)
  assert.deepEqual(found, [])
})
