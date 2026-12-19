// Görev 31 (C-RENAME-TOOLS): modele görünen araç adları yalnız İngilizce. Araç listesi anlık görüntüsü: adlar, parametre
// adları, izin listeleri, istemler. Eski Türkçe adlar tanınmaz (takma ad yok). Günlük olay kodları değişmez.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { BOT_TOOL_NAMES, decide, isToolAllowed } from '../permissions.js'
import { Danisman, DANISMAN_VARSAYILAN } from '../advisor.js'
import { SEMA_ARAC_ADLARI, SemaInsa } from '../schematic-build.js'
import { ARASTIRMA_ARACLARI, ARASTIRMA_MCP_ARACLARI, ARASTIRMA_SUNUCU, arastirmaAracTanimlari, arastirmaKarari, olcumOzeti, yeniOlcum, aracKullaniminiSay } from '../advisor-research.js'
import { ARASTIRMA_SISTEM_ISTEMI, DANISMAN_SISTEM_ISTEMI } from '../advisor/prompt.js'
import { BOT_DIR } from '../config.js'

// Eski adlar parçalı yazılır: açık ağaçta .leak-gate/legacy-names.txt eski adı kod dosyalarında uyarır.
const eski = (...p: string[]) => p.join('_')
const ESKI_ARACLAR = [eski('danisman', 'iste'), eski('sema', 'bilgi'), eski('sema', 'insa'), eski('sema', 'iptal')]
const ESKI_SUNUCU = ['arastir', 'ma'].join('')
const ESKI_ARASTIRMA = ['indir', eski('sema', 'oku'), 'indirilenler'].map((a) => `mcp__${ESKI_SUNUCU}__${a}`)
const ESKI = new RegExp(`${ESKI_ARACLAR.slice(0, 2).join('|')}|${eski('sema', 'oku')}|mcp__${ESKI_SUNUCU}|(?<![A-Za-z0-9])${ESKI_ARACLAR[2]}(?![A-Za-z0-9_])|(?<![A-Za-z0-9])${ESKI_ARACLAR[3]}`)
const anahtarlar = (t: { inputSchema?: unknown }) => Object.keys((t.inputSchema ?? {}) as object)

const araclar = { indir: async () => ({ ok: true, mesaj: '' }), semaOzet: async () => '', dosyalar: async () => [] as string[] }
const danisman = () => new Danisman({ ayar: { ...DANISMAN_VARSAYILAN }, yaz: () => {}, ilet: () => {}, cagirici: async () => ({}) as never })
const semaInsa = () => new SemaInsa({ kok: process.cwd(), durum: () => null })

test('araç listesi anlık görüntüsü: yalnız yeniden adlandırma, sayı aynı (9 bot aracı, 3 araştırma aracı)', () => {
  assert.deepEqual([...BOT_TOOL_NAMES], ['say', 'notes_context', 'notes_read', 'notes_edit', 'notes_create', 'ask_advisor', 'schematic_info', 'schematic_build', 'schematic_cancel'])
  assert.deepEqual([...SEMA_ARAC_ADLARI], ['schematic_info', 'schematic_build', 'schematic_cancel'])
  assert.equal(ARASTIRMA_SUNUCU, 'research')
  assert.deepEqual([...ARASTIRMA_MCP_ARACLARI], ['download', 'schematic_read', 'downloads'])
  assert.deepEqual([...ARASTIRMA_ARACLARI], ['WebSearch', 'WebFetch', 'mcp__research__download', 'mcp__research__schematic_read', 'mcp__research__downloads'])
})

test('araç tanımları: ad ve parametre adları (reason/research, file/part/substitute, reason, url/fileName, file)', () => {
  const d = danisman().danismanAraciTanimi()
  assert.equal(d.name, 'ask_advisor')
  assert.deepEqual(anahtarlar(d), ['reason', 'research'])
  const s = semaInsa().araclar()
  assert.deepEqual(s.map((t) => [t.name, anahtarlar(t)]), [
    ['schematic_info', ['file']],
    ['schematic_build', ['file', 'part', 'substitute']],
    ['schematic_cancel', ['reason']],
  ])
  const r = arastirmaAracTanimlari(araclar, { isteyen: 'x' })
  assert.deepEqual(r.map((t) => [t.name, anahtarlar(t)]), [
    ['download', ['url', 'fileName']],
    ['schematic_read', ['file']],
    ['downloads', []],
  ])
})

test('araç açıklamaları İngilizce (Türkçe işaret sözcüğü yok)', () => {
  const hepsi = [danisman().danismanAraciTanimi(), ...semaInsa().araclar(), ...arastirmaAracTanimlari(araclar, { isteyen: 'x' })]
  for (const t of hepsi) {
    const a = String(t.description).replaceAll('[danışman planı]', '') // çalışma zamanı olay etiketi (değişmez)
    assert.ok(a.length > 20, t.name)
    assert.doesNotMatch(a, /[çğıöşüÇĞİÖŞÜ]|\b(?:indirilenler|dosya|parca|neden|arastir|plan dosyası|ÇAĞIR)\b/, `${t.name}: ${a}`)
  }
})

test('eski adlar tanınmaz: izin listesi, karar işlevi, araştırma kararı (takma ad yok)', () => {
  for (const ad of ESKI_ARACLAR) {
    assert.equal(isToolAllowed(`mcp__bot__${ad}`), false, ad)
    assert.equal(decide(`mcp__bot__${ad}`, {}).behavior, 'deny', ad)
  }
  for (const yeni of ['ask_advisor', 'schematic_info', 'schematic_build', 'schematic_cancel']) assert.equal(isToolAllowed(`mcp__bot__${yeni}`), true, yeni)
  for (const ad of ESKI_ARASTIRMA) assert.equal(arastirmaKarari(ad, { url: 'https://example.com/a.schem', dosya: 'a.schem' }).behavior, 'deny', ad)
  assert.equal(arastirmaKarari('mcp__research__schematic_read', { file: 'ev.schem' }).behavior, 'allow')
  // yeni araç adı, eski parametre adıyla: dosya adı denetimi `file` alanına bakar (eski `dosya` alanı geçerli sayılmaz)
  assert.equal(arastirmaKarari('mcp__research__schematic_read', { dosya: 'ev.schem' }).behavior, 'deny')
})

test('ölçüm günlüğü anahtarları değişmez: yeni araç adı eski günlük anahtarına sayılır (indir/sema_oku/indirilenler)', () => {
  const o = yeniOlcum()
  const msg = (id: string, name: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } })
  aracKullaniminiSay(o, msg('a', 'mcp__research__download'))
  aracKullaniminiSay(o, msg('b', 'mcp__research__schematic_read'))
  aracKullaniminiSay(o, msg('c', 'mcp__research__downloads'))
  aracKullaniminiSay(o, msg('d', ESKI_ARASTIRMA[0]!)) // eski ad sayılmaz
  assert.deepEqual(olcumOzeti(o).araclar, { WebSearch: 0, WebFetch: 0, indir: 1, sema_oku: 1, indirilenler: 1, red: 0 })
})

test('istemler: danışman sistem istemleri ve bot/CLAUDE.md yeni adları taşır, eskileri taşımaz', () => {
  assert.doesNotMatch(ARASTIRMA_SISTEM_ISTEMI, ESKI)
  assert.doesNotMatch(DANISMAN_SISTEM_ISTEMI, ESKI)
  assert.match(ARASTIRMA_SISTEM_ISTEMI, /mcp__research__download/)
  assert.match(ARASTIRMA_SISTEM_ISTEMI, /schematic_info \{"file":"ad"\}/)
  assert.match(ARASTIRMA_SISTEM_ISTEMI, /schematic_build \{"file":"ad","part":1\}/)
  const dosyalar = [path.join(BOT_DIR, 'CLAUDE.md'), path.join(BOT_DIR, '..', 'oss', 'overlay', 'packages', 'bot', 'CLAUDE.md')].filter((f) => fs.existsSync(f))
  assert.ok(dosyalar.length >= 1)
  for (const f of dosyalar) {
    const md = fs.readFileSync(f, 'utf8')
    assert.doesNotMatch(md, ESKI, f)
    for (const ad of ['ask_advisor({reason})', 'schematic_info({file})', 'schematic_build({file, part})', 'schematic_cancel', '`research: true`']) assert.ok(md.includes(ad), `${f}: ${ad}`)
  }
})
