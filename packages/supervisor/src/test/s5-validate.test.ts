// Görev 7 S5: ayarlar.json `danisman` bloğu ve `saatlikInsan*` anahtarları için açılış uyarıları.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BOT_DIR } from '../config.js'
import { DanismanSemasi, ayarUyarilari, dogrulaHepsi } from '../validate-config.js'
import { danismanAyari } from '../advisor.js'

const AYAR_DOSYASI = path.join(BOT_DIR, 'ayarlar.json')
/** Private install file; absent in the open-source layout (settings live in config.json there). */
const OZEL_VAR = fs.existsSync(AYAR_DOSYASI)
const OZEL_YOK = 'private bot/ayarlar.json absent (open-source layout)'
/** Real private ayarlar.json, or (open-source layout) a minimal equivalent so the warning logic is still tested. */
const gercek = () =>
  OZEL_VAR
    ? JSON.parse(fs.readFileSync(AYAR_DOSYASI, 'utf8').replace(/^﻿/, ''))
    : {
        saatlikTurSiniri: 400,
        saatlikUsdSiniri: 0.5,
        saatlikInsanCagriSiniri: 600,
        saatlikInsanUsdSiniri: 0.75,
        danisman: { acik: true, saatlikEnCok: 15, aralikSn: 120, zamanAsimiSn: 45, periyodikDk: 30, planOmruDk: 20, sikismaDk: 10 },
      }

test('S5: gerçek ayarlar.json danisman/saatlikInsan uyarısı üretmez, hatasız', { skip: !OZEL_VAR && OZEL_YOK }, () => {
  assert.deepEqual(ayarUyarilari(gercek()), [])
  const r = dogrulaHepsi()
  assert.deepEqual(r.hatalar, [])
  assert.equal(r.uyarilar.filter((u) => /danisman|saatlikInsan/.test(u)).length, 0, r.uyarilar.join('\n'))
})

test('S5: danisman yanlış tip / aralık dışı → alan adıyla uyarı (hata değil)', () => {
  const a = gercek()
  a.danisman = { acik: 'false', model: '', effort: 'max', saatlikEnCok: 40, aralikSn: -1, zamanAsimiSn: 2, periyodikDk: 'x', planOmruDk: 0, sikismaDk: 1.5, ekAlan: 1 }
  const u = ayarUyarilari(a).join('\n')
  for (const k of ['acik', 'model', 'effort', 'saatlikEnCok', 'aralikSn', 'zamanAsimiSn', 'periyodikDk', 'planOmruDk', 'sikismaDk'])
    assert.match(u, new RegExp(`bot/ayarlar\\.json: danisman\\.${k}: .*varsayılan/sınır`), k)
  assert.doesNotMatch(u, /ekAlan/, 'bilinmeyen alan serbest')
  // Blok nesne değilse tek uyarı
  assert.match(ayarUyarilari({ ...gercek(), danisman: 'acik' }).join('\n'), /bot\/ayarlar\.json: danisman: /)
  // Blok yoksa bilgi uyarısı
  const yok = gercek()
  delete yok.danisman
  assert.match(ayarUyarilari(yok).join('\n'), /danisman bloğu yok/)
})

test('S5: saatlikInsan* eksik / yanlış tip / tabandan küçük → uyarı', () => {
  const a = gercek()
  a.saatlikInsanCagriSiniri = '600'
  a.saatlikInsanUsdSiniri = -1
  const u = ayarUyarilari(a).join('\n')
  assert.match(u, /saatlikInsanCagriSiniri: .*1,5 × saatlik sınır/)
  assert.match(u, /saatlikInsanUsdSiniri: .*1,5 × saatlik sınır/)

  const b = gercek()
  delete b.saatlikInsanCagriSiniri
  delete b.saatlikInsanUsdSiniri
  const ub = ayarUyarilari(b).join('\n')
  assert.match(ub, /saatlikInsanCagriSiniri yok \(çalışırken 1,5 × saatlikTurSiniri/)
  assert.match(ub, /saatlikInsanUsdSiniri yok \(çalışırken 1,5 × saatlikUsdSiniri/)

  const c = gercek()
  c.saatlikInsanCagriSiniri = 100
  c.saatlikTurSiniri = 400
  assert.match(ayarUyarilari(c).join('\n'), /saatlikInsanCagriSiniri 100 < saatlikTurSiniri 400/)

  const d = gercek()
  delete d.saatlikUsdSiniri
  assert.match(ayarUyarilari(d).join('\n'), /saatlikInsanUsdSiniri etkisiz/)
})

test('S5: dogrulaHepsi uyarıları içerir, açılışı durdurmaz (hatalar boş)', { skip: !OZEL_VAR && OZEL_YOK }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-s5-'))
  for (const f of ['ayarlar.json', 'kisiler.json', 'notifications.json', 'mcp-profiles.json']) fs.copyFileSync(path.join(BOT_DIR, f), path.join(dir, f))
  const a = gercek()
  a.danisman.saatlikEnCok = 99
  delete a.saatlikInsanCagriSiniri
  fs.writeFileSync(path.join(dir, 'ayarlar.json'), JSON.stringify(a))
  const r = dogrulaHepsi(dir)
  assert.deepEqual(r.hatalar, [])
  assert.ok(r.uyarilar.some((x) => /danisman\.saatlikEnCok/.test(x)), r.uyarilar.join('\n'))
  assert.ok(r.uyarilar.some((x) => /saatlikInsanCagriSiniri yok/.test(x)))
})

test('S5: şema sınırları danismanAyari kırpmasıyla aynı (uçta geçerli değer değişmez, dışı kırpılır)', () => {
  const sinir: Record<string, [number, number]> = {
    saatlikEnCok: [0, 30],
    aralikSn: [0, 3600],
    zamanAsimiSn: [5, 180],
    periyodikDk: [5, 240],
    planOmruDk: [1, 120],
    sikismaDk: [2, 120],
  }
  for (const [k, [min, max]] of Object.entries(sinir)) {
    for (const v of [min, max]) {
      assert.ok(DanismanSemasi.safeParse({ [k]: v }).success, `${k}=${v} geçerli`)
      assert.equal((danismanAyari({ [k]: v } as any, {}) as any)[k], v, `${k}=${v} kırpılmamalı`)
    }
    for (const v of [min - 1, max + 1]) {
      assert.ok(!DanismanSemasi.safeParse({ [k]: v }).success, `${k}=${v} geçersiz`)
      assert.notEqual((danismanAyari({ [k]: v } as any, {}) as any)[k], v, `${k}=${v} kırpılmalı`)
    }
  }
})

test('dogrulaHepsi (OSS): bot/ayarlar.json yokken config.json kaynağı yeterli; ikisi de yoksa "mcmate setup" hatası', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-dogrula-'))
  fs.writeFileSync(path.join(dir, 'mcp-profiles.json'), JSON.stringify({ varsayilan: 'yerel', komut: 'node', argumanlar: ['mcp/dist/mcp-server.js'], profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1' } } }))
  const ok = dogrulaHepsi(dir, () => 'file')
  assert.ok(!ok.hatalar.some((h) => /ayarlar\.json|no settings/.test(h)), ok.hatalar.join('\n'))
  assert.ok(dogrulaHepsi(dir, () => 'defaults').hatalar.some((h) => /mcmate setup/.test(h)))
  assert.ok(dogrulaHepsi(dir, () => 'error:bad json').hatalar.some((h) => /^config\.json: bad json/.test(h)))
})
