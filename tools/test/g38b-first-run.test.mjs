// Görev 38 EK: first run and the default language.
// (A) `mcmate` / `npx mcmate` without arguments, no settings file, interactive terminal: a short welcome and
//     "Start the setup now?" (one key, Enter = yes; Görev 39: the same UI as the wizard); yes runs the wizard, no prints the setup command for this install.
//     `mcmate start` without settings: the same offer when interactive, a clear error with the command otherwise.
// (B) English unless a language is chosen explicitly (--lang, MCMATE_LANG, `language` in the settings file); the
//     operating system language is not used any more.
// No network; temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'
import { detectLanguage } from '../i18n.mjs'
import { cliInvocation, wantsSetup } from '../mcmate/first-run.mjs'
import { ENTER, scriptedUi } from './wizard-ui.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g38b-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const locale = (lang) => JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))

const QUESTIONS = new Set(['select', 'confirm', 'text', 'password'])
async function cli(argv, { root = tmp(), env = {}, interactive = true, answers = [], invocation = 'npx mcmate', config } = {}) {
  if (config) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config))
  const out = [], err = []
  // Görev 39: a scripted UI; when its replies run out it acts like Ctrl+C, so a started wizard ends the run (exit 130).
  const ui = scriptedUi(answers, { strict: false })
  let code, error
  try {
    code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), env: { MCMATE_ROOT: root, ...env }, delegates: null, interactive, ui, invocation, portCheck: async () => true })
  } catch (e) { error = e }
  return { code, error, out: out.join('\n'), err: err.join('\n'), asked: ui.log.filter((l) => QUESTIONS.has(l.kind)).map((l) => ({ q: l.message })), ui, root }
}

// ---------------------------------------------------------------- (B) default language

test('language: English unless chosen; a Turkish operating system does not switch it', () => {
  assert.equal(detectLanguage({ env: {}, systemLocale: 'tr-TR' }), 'en')
  assert.equal(detectLanguage({ env: {} }), 'en', 'whatever this machine runs')
  assert.equal(detectLanguage({ env: { MCMATE_LANG: 'tr' } }), 'tr')
  assert.equal(detectLanguage({ env: {}, explicit: 'tr' }), 'tr')
  assert.equal(detectLanguage({ env: {}, configLanguage: 'tr' }), 'tr')
  assert.equal(detectLanguage({ env: { LANG: 'tr_TR.UTF-8', LC_ALL: 'tr_TR.UTF-8' } }), 'en', 'LANG / LC_ALL do not count')
})

test('language: mcmate without settings speaks English on any system; the wizard offers en as its default', async () => {
  const r = await cli([], { answers: [ENTER] })
  assert.equal(r.code, 130, 'the wizard was reached (the scripted replies ran out there)')
  assert.match(r.asked[0].q, /^Start the setup now\?$/)
  assert.match(r.asked[1].q, /^Language$/, 'the wizard started in English')
  assert.match(r.ui.shown(), /English \| Türkçe/, 'English first (the default)')
})

// ---------------------------------------------------------------- (A) mcmate without arguments

test('mcmate without arguments, no settings, interactive: welcome + offer; Enter starts the wizard', async () => {
  for (const yes of [ENTER, true]) {
    const r = await cli([], { answers: [yes] })
    assert.equal(r.code, 130, `answer ${String(yes)} starts the wizard`)
    assert.match(r.ui.shown(), /Welcome to mcmate/)
    assert.equal(r.asked.length, 2)
  }
})

test('mcmate without arguments: "no" prints the setup command of this install and writes nothing', async () => {
  for (const [invocation, command] of [['npx mcmate', 'npx mcmate setup'], ['mcmate', 'mcmate setup']]) {
    const r = await cli([], { answers: [false], invocation })
    assert.equal(r.error, undefined)
    assert.equal(r.code, 0)
    assert.ok(r.out.includes(`To start it later: ${command}`), r.out)
    assert.equal(fs.existsSync(path.join(r.root, 'config.json')), false)
  }
})

test('mcmate without arguments: settings present or no terminal: the help text, as before, no question', async () => {
  const withConfig = await cli([], { config: { version: 1, language: 'en' } })
  assert.equal(withConfig.code, 2)
  assert.deepEqual(withConfig.asked, [])
  assert.match(withConfig.out, /Usage: mcmate <command>/)
  const noTty = await cli([], { interactive: false })
  assert.equal(noTty.code, 2)
  assert.deepEqual(noTty.asked, [])
  assert.match(noTty.out, /Usage: mcmate <command>/)
  const help = await cli(['--help'])
  assert.equal(help.code, 0)
  assert.deepEqual(help.asked, [])
})

test('Turkish only when chosen: --lang tr asks "Kurulumu şimdi başlatayım mı?" with the e/h keys; "no" gives the Turkish hint', async () => {
  const r = await cli(['--lang', 'tr'], { answers: [false] })
  assert.equal(r.code, 0)
  assert.match(r.asked[0].q, /^Kurulumu şimdi başlatayım mı\?$/)
  assert.deepEqual(r.ui.keys, { yes: ['e'], no: ['h'] })
  assert.ok(r.out.includes('Daha sonra başlatmak için: npx mcmate setup'), r.out)
  const e = await cli([], { env: { MCMATE_LANG: 'tr' }, answers: [true] })
  assert.equal(e.code, 130)
  assert.match(e.asked[1].q, /^Dil$/)
})

// ---------------------------------------------------------------- (A) mcmate start without settings

test('mcmate start without settings, no terminal: a clear error with the setup command (no doctor list)', async () => {
  const r = await cli(['start'], { interactive: false, invocation: 'mcmate' })
  assert.equal(r.code, 1)
  assert.match(r.err, /No settings file yet/)
  assert.ok(r.err.includes('mcmate setup'), r.err)
  assert.doesNotMatch(r.err, /\[FAIL\]/)
  assert.deepEqual(r.asked, [])
})

test('mcmate start without settings, interactive: the same offer; no gives the hint and does not start', async () => {
  const yes = await cli(['start'], { answers: [ENTER] })
  // The wizard's first question was asked (the scripted replies run out there: Ctrl+C, exit 130).
  assert.equal(yes.asked.length, 2)
  assert.match(yes.asked[1].q, /^Language$/)
  assert.equal(yes.code, 130)
  const no = await cli(['start'], { answers: [false] })
  assert.equal(no.code, 1)
  assert.ok(no.out.includes('To start it later: npx mcmate setup'), no.out)
  // --dry-run only prints the command line, as before.
  const dry = await cli(['start', '--dry-run'], { interactive: false })
  assert.doesNotMatch(dry.err, /No settings file yet/)
})

test('mcmate start in the private checkout: the private launcher keeps its own start path (no offer, no error)', async () => {
  const root = tmp()
  const script = path.join(root, 'launcher.mjs')
  fs.writeFileSync(script, '')
  const calls = []
  const out = [], err = []
  const ui = scriptedUi([], { strict: false })
  const code = await main(['--root', root, 'start'], {
    out: (s) => out.push(s), err: (s) => err.push(s), env: { MCMATE_ROOT: root }, interactive: false, ui,
    delegates: { ROOT: root, translate: (command, raw) => ({ script, argv: [command, ...raw] }), MS_LOGIN: undefined },
    spawnSync: (cmd, args) => { calls.push(args); return { status: 0 } },
  })
  assert.equal(code, 0, err.join('\n'))
  assert.deepEqual(calls[0], [script, 'start'])
  assert.doesNotMatch(err.join('\n'), /No settings file yet/)
  assert.equal(ui.log.length, 0)
})

// ---------------------------------------------------------------- helpers and texts

test('the setup command follows the install kind: global npm -> mcmate, npx / folder install / clone -> npx mcmate', () => {
  assert.equal(cliInvocation({ kind: 'npx' }), 'npx mcmate')
  assert.equal(cliInvocation({ kind: 'npm', npmGlobal: () => true }), 'mcmate')
  assert.equal(cliInvocation({ kind: 'npm', npmGlobal: () => false }), 'npx mcmate')
  assert.equal(cliInvocation({ kind: 'git' }), 'npx mcmate')
  assert.equal(cliInvocation({ kind: 'source' }), 'npx mcmate')
  assert.equal(wantsSetup(''), true)
  for (const a of ['y', 'Y', 'yes', 'e', 'E', 'evet', 'Evet']) assert.equal(wantsSetup(a), true, a)
  for (const a of ['n', 'no', 'h', 'hayır', 'hayir', 'later', 'x']) assert.equal(wantsSetup(a), false, a)
})

test('first-run texts exist in English and Turkish', () => {
  for (const lang of ['en', 'tr']) {
    const L = locale(lang)
    for (const k of ['firstRun.welcome', 'firstRun.offer', 'firstRun.later', 'firstRun.noConfig']) assert.equal(typeof L[k], 'string', `${lang}: ${k}`)
  }
  assert.equal(locale('tr')['firstRun.offer'], 'Kurulumu şimdi başlatayım mı?')
  assert.equal(locale('en')['firstRun.offer'], 'Start the setup now?')
})
