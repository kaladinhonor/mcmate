#!/usr/bin/env node
// Checks that every documentation file has an up-to-date translation and a language switcher.
// Rules (docs/i18n.json):
//   - English is the primary language: `X.md`; each other language lives next to it as `X.<lang>.md`.
//   - The first non-empty line of every document is the language switcher, e.g.
//       EN: **English** | [Türkçe](README.tr.md)
//       TR: [English](README.md) | **Türkçe**
//   - Both language versions have the same heading level sequence (code blocks ignored).
//   - Relative .md links in a translated file point to the translated sibling when one exists.
//   - Files listed in `englishOnly` (globs) are exempt.
//   - `relocated` pairs a primary file with translations that live elsewhere, e.g. `.github/CONTRIBUTING.md`
//     (where GitHub looks for it) with `docs/tr/CONTRIBUTING.md`. Relocated files are checked even inside an
//     `englishOnly` folder, and their switcher links are relative paths between the two locations.
// Claim consistency (names a reader will type must be real, and the same in every language):
//   - Both language versions name the same environment variables, settings (`a.b.c` in backticks) and `--flags`.
//   - An environment variable named in a document occurs somewhere in the code (`codeRoots`).
//   - A setting named in a document is a row of the settings table (`settingsTable`, SETTINGS_FIELDS), a group of
//     rows or a field below a row; `claimIgnore` lists dotted names that are not settings.
//   - `<!-- claim: setting=a.b.c standalone=applied plugin=unapplied -->` pins what the text around it says about a
//     setting to the table: the check fails when the table says otherwise (statuses: applied, unapplied, n/a).
//   These run only where the code is present (a published tree or a clone); `--no-claims` turns them off.
// Warnings (exit 0, errors only with --strict): `<!-- i18n: outdated -->` marker, PR changed only one side.
// No dependencies, no network. Usage: node tools/docs-i18n-check.mjs [--root DIR] [--strict] [--json] [--no-claims]
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DEFAULT_CONFIG = Object.freeze({
  primary: 'en',
  languages: { en: 'English', tr: 'Türkçe' },
  englishOnly: ['LICENSE*', 'NOTICE*', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'docs/adr/**', '.github/**', 'node_modules/**', '**/node_modules/**', 'vendor-patches/**', 'prompts/**', 'packages/bot/**', 'plugin/skills/**'],
  // Community files live in .github/ (GitHub shows them there); their Turkish versions live in docs/tr/.
  relocated: {
    '.github/CONTRIBUTING.md': { tr: 'docs/tr/CONTRIBUTING.md' },
    '.github/SECURITY.md': { tr: 'docs/tr/SECURITY.md' },
    '.github/CODE_OF_CONDUCT.md': { tr: 'docs/tr/CODE_OF_CONDUCT.md' },
  },
  // Claim consistency: where the code lives, the settings table, and dotted names in backticks that are not settings.
  envPrefixes: ['MCMATE_', 'MCAI_'],
  // `.env.example` is not a code root: a name that occurs only there is read by nothing (K8: MCMATE_PLUGINS).
  codeRoots: ['packages', 'tools', 'plugin', 'scripts', 'docker', 'locales', '.github', 'vendor-patches'],
  settingsTable: 'packages/supervisor/src/settings/runtime.ts',
  claimIgnore: ['session.prompt'],
})

// Only a marker on a line of its own counts (a mention inside prose or backticks does not).
const OUTDATED = /^\s*<!--\s*i18n:\s*outdated\s*-->\s*$/im
// C39: .cache (vendor-stack work trees) and vendor/ hold upstream sources, not project documentation.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.runtime', 'data', '.cache', 'vendor'])

/** Minimal glob → RegExp: `**` any path, `*` any chars except `/`, `?` one char. */
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

export function loadConfig(root) {
  const p = path.join(root, 'docs', 'i18n.json')
  if (!fs.existsSync(p)) return { ...DEFAULT_CONFIG }
  const c = JSON.parse(fs.readFileSync(p, 'utf8'))
  return { ...DEFAULT_CONFIG, ...c, languages: { ...DEFAULT_CONFIG.languages, ...(c.languages ?? {}) } }
}

function walk(root, dir = '', out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(root, rel, out) } else if (e.name.toLowerCase().endsWith('.md')) out.push(rel)
  }
  return out
}

/** `docs/setup.tr.md` → { base: 'docs/setup', lang: 'tr' }; `README.md` → { base: 'README', lang: primary }. */
export function splitLang(rel, langs, primary) {
  const m = rel.match(/^(.*)\.([a-z]{2}(?:-[A-Za-z]{2})?)\.md$/i)
  if (m && langs.includes(m[2]) && m[2] !== primary) return { base: m[1], lang: m[2] }
  return { base: rel.replace(/\.md$/i, ''), lang: primary }
}

export const fileFor = (base, lang, primary) => (lang === primary ? `${base}.md` : `${base}.${lang}.md`)

/** Path of the `lang` version of `base`, honouring `cfg.relocated`. */
export function langPath(base, lang, cfg) {
  return cfg.relocated?.[`${base}.md`]?.[lang] ?? fileFor(base, lang, cfg.primary)
}

/** Reverse index of `cfg.relocated`: file → { base, lang } for every relocated file (primary and translations). */
export function relocatedIndex(cfg) {
  const out = new Map()
  for (const [primaryFile, byLang] of Object.entries(cfg.relocated ?? {})) {
    const base = primaryFile.replace(/\.md$/i, '')
    out.set(primaryFile, { base, lang: cfg.primary })
    for (const [l, f] of Object.entries(byLang)) out.set(f, { base, lang: l })
  }
  return out
}

/** Heading levels outside fenced code blocks, e.g. [1,2,2,3]. */
export function headingLevels(text) {
  const out = []
  let fence = null
  for (const line of text.split(/\r?\n/)) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (f) { if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = null; continue }
    if (fence) continue
    const h = line.match(/^(#{1,6})\s+\S/)
    if (h) out.push(h[1].length)
  }
  return out
}

export function firstLine(text) {
  for (const line of text.split(/\r?\n/)) if (line.trim()) return line.trim()
  return ''
}

/** Expected switcher line for `lang` given the language list. */
export function switcherLine(base, lang, cfg) {
  const here = path.posix.dirname(langPath(base, lang, cfg))
  return Object.keys(cfg.languages)
    .map((l) => (l === lang ? `**${cfg.languages[l]}**` : `[${cfg.languages[l]}](${path.posix.relative(here, langPath(base, l, cfg))})`))
    .join(' | ')
}

function mdLinks(text) {
  const out = []
  const re = /\]\(([^)\s#]+\.md)(#[^)]*)?\)/g
  let m
  while ((m = re.exec(text))) if (!/^[a-z]+:/i.test(m[1])) out.push(m[1])
  return out
}

const FILE_EXT = /\.(?:m?[jt]sx?|c[jt]s|json|md|py|ya?ml|toml|txt|sh|cmd|ps1|env|log|exe|html|css)$/i
const CODE_FILE = /\.(?:m?[jt]sx?|c[jt]s|py|json|ya?ml|sh|cmd|ps1|example)$|(?:^|\/)Dockerfile$/i

/** Names a document states: environment variables, dotted settings in backticks, command line flags. */
export function claimIds(text, cfg = DEFAULT_CONFIG) {
  const prefixes = (cfg.envPrefixes ?? []).map((p) => p.replace(/_$/, '')).join('|')
  const env = prefixes ? new Set([...text.matchAll(new RegExp(`\\b(?:${prefixes})_[A-Z0-9_]*[A-Z0-9]\\b`, 'g'))].map((m) => m[0])) : new Set()
  // A dotted name in backticks; file names (`server.ts`, `config.json`) are not settings.
  const settings = new Set([...text.matchAll(/`([a-z][A-Za-z]*(?:\.[a-z][A-Za-z]*)+)`/g)].map((m) => m[1]).filter((n) => !FILE_EXT.test(n)))
  const flags = new Set([...text.matchAll(/(?<![\w-])--[a-z][a-z0-9-]+/g)].map((m) => m[0]))
  return { env, settings, flags }
}

/** `<!-- claim: setting=a.b standalone=applied plugin=n/a -->` markers of a document. */
export function claimMarkers(text) {
  const out = []
  for (const m of text.matchAll(/<!--\s*claim:\s*([^>]*?)\s*-->/g)) {
    const o = Object.fromEntries(m[1].split(/\s+/).map((kv) => kv.split('=')).filter((kv) => kv.length === 2))
    out.push({ raw: m[1], setting: o.setting, standalone: o.standalone, plugin: o.plugin })
  }
  return out
}

/** Rows of SETTINGS_FIELDS read from the source text (no build needed): name -> { standalone, plugin }. */
export function parseSettingsTable(source) {
  const word = { A: 'applied', U: 'unapplied', NA: 'n/a' }
  const out = new Map()
  for (const m of source.matchAll(/^\s*(?:'([\w.$]+)'|([A-Za-z$][\w$]*)):\s*(both\(|\{\s*standalone:\s*(\w+),\s*plugin:\s*(\w+))/gm)) {
    out.set(m[1] ?? m[2], m[3] === 'both(' ? { standalone: 'applied', plugin: 'applied' } : { standalone: word[m[4]] ?? m[4], plugin: word[m[5]] ?? m[5] })
  }
  return out
}

function codeFacts(root, cfg) {
  let text = ''
  const add = (rel) => { if (CODE_FILE.test(rel)) { try { text += fs.readFileSync(path.join(root, rel), 'utf8') + '\n' } catch {} } }
  const walkCode = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walkCode(rel) } else add(rel)
    }
  }
  for (const r of cfg.codeRoots ?? []) {
    const full = path.join(root, r)
    if (!fs.existsSync(full)) continue
    if (fs.statSync(full).isDirectory()) walkCode(r); else text += fs.readFileSync(full, 'utf8') + '\n'
  }
  const tableFile = cfg.settingsTable ? path.join(root, cfg.settingsTable) : null
  const table = tableFile && fs.existsSync(tableFile) ? parseSettingsTable(fs.readFileSync(tableFile, 'utf8')) : null
  return { text, table: table && table.size ? table : null }
}

/** Claim consistency for one document group (see the header). Pushes into `errors`. */
function checkClaims(byLang, texts, cfg, facts, errors) {
  const ids = new Map([...texts].map(([l, t]) => [l, claimIds(t, cfg)]))
  const primary = ids.get(cfg.primary)
  if (primary) {
    for (const [l, mine] of ids) {
      if (l === cfg.primary) continue
      const diff = []
      for (const kind of ['env', 'settings', 'flags']) {
        for (const x of primary[kind]) if (!mine[kind].has(x)) diff.push(`missing ${x}`)
        for (const x of mine[kind]) if (!primary[kind].has(x)) diff.push(`extra ${x}`)
      }
      const a = JSON.stringify(claimMarkers(texts.get(cfg.primary)).map((m) => m.raw).sort())
      const b = JSON.stringify(claimMarkers(texts.get(l)).map((m) => m.raw).sort())
      if (a !== b) diff.push('claim markers differ')
      if (diff.length) errors.push({ file: byLang.get(l), rule: 'claim-mismatch', message: `names differ from ${byLang.get(cfg.primary)}: ${diff.slice(0, 8).join(', ')}${diff.length > 8 ? `, ... (${diff.length})` : ''}` })
    }
  }
  if (!facts) return
  const ignore = new Set(cfg.claimIgnore ?? [])
  const keys = facts.table ? [...facts.table.keys()] : []
  const sections = new Set(keys.filter((k) => k.includes('.')).map((k) => k.split('.')[0]))
  for (const [l, f] of byLang) {
    const mine = ids.get(l)
    if (facts.text) for (const e of mine.env) if (!facts.text.includes(e)) errors.push({ file: f, rule: 'claim-env', message: `environment variable ${e} is not read anywhere in the code` })
    if (!facts.table) continue
    for (const sName of mine.settings) {
      if (ignore.has(sName) || !sections.has(sName.split('.')[0])) continue
      const known = facts.table.has(sName) || keys.some((k) => k.startsWith(`${sName}.`) || sName.startsWith(`${k}.`))
      if (!known) errors.push({ file: f, rule: 'claim-setting', message: `setting ${sName} is not in the settings table (${cfg.settingsTable})` })
    }
    for (const m of claimMarkers(texts.get(l))) {
      const row = m.setting ? facts.table.get(m.setting) : null
      if (!row) { errors.push({ file: f, rule: 'claim-marker', message: `claim marker names an unknown setting: ${m.raw}` }); continue }
      for (const mode of ['standalone', 'plugin']) if (m[mode] && m[mode] !== row[mode]) errors.push({ file: f, rule: 'claim-marker', message: `${m.setting}: the document says ${mode}=${m[mode]}, the settings table says ${row[mode]}` })
    }
  }
}

export function check(root, opts = {}) {
  const cfg = opts.config ?? loadConfig(root)
  const langs = Object.keys(cfg.languages)
  const exempt = cfg.englishOnly.map(globToRegExp)
  const moved = relocatedIndex(cfg)
  const files = walk(root).filter((f) => moved.has(f) || !exempt.some((r) => r.test(f)))
  const errors = []
  const warnings = []
  const groups = new Map()
  // Code facts are read once; a tree without code (or --no-claims) skips the checks that need them.
  const claims = opts.claims !== false
  const facts = claims ? codeFacts(root, cfg) : null
  const haveFacts = facts && (facts.text || facts.table) ? facts : null
  for (const f of files) {
    const { base, lang } = moved.get(f) ?? splitLang(f, langs, cfg.primary)
    if (!groups.has(base)) groups.set(base, new Map())
    groups.get(base).set(lang, f)
  }
  for (const [base, byLang] of groups) {
    for (const l of langs) if (!byLang.has(l)) errors.push({ file: langPath(base, l, cfg), rule: 'missing-translation', message: `missing ${cfg.languages[l]} version of ${[...byLang.values()][0]}` })
    const texts = new Map([...byLang].map(([l, f]) => [l, fs.readFileSync(path.join(root, f), 'utf8')]))
    for (const [l, f] of byLang) {
      const t = texts.get(l)
      const want = switcherLine(base, l, cfg)
      if (firstLine(t) !== want) errors.push({ file: f, rule: 'switcher', message: `first line must be: ${want}` })
      if (OUTDATED.test(t)) warnings.push({ file: f, rule: 'outdated', message: 'marked <!-- i18n: outdated -->' })
      // The switcher line links to the other languages on purpose; missing targets are reported above.
      const body = firstLine(t) === want ? t.replace(want, '') : t
      for (const link of mdLinks(body)) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), link))
        if (!fs.existsSync(path.join(root, target))) { errors.push({ file: f, rule: 'broken-link', message: `link target not found: ${link}` }); continue }
        if (l !== cfg.primary) {
          const { base: tb, lang: tl } = moved.get(target) ?? splitLang(target, langs, cfg.primary)
          const translated = langPath(tb, l, cfg)
          if (tl === cfg.primary && fs.existsSync(path.join(root, translated))) errors.push({ file: f, rule: 'link-language', message: `link ${link} should point to the ${cfg.languages[l]} file ${path.posix.basename(translated)}` })
        }
      }
    }
    if (claims) checkClaims(byLang, texts, cfg, haveFacts, errors)
    const primaryText = texts.get(cfg.primary)
    if (primaryText) {
      const ref = headingLevels(primaryText).join(',')
      for (const [l, t] of texts) if (l !== cfg.primary && headingLevels(t).join(',') !== ref) errors.push({ file: byLang.get(l), rule: 'structure', message: `heading structure differs from ${byLang.get(cfg.primary)} (missing or extra sections)` })
    }
  }
  if (opts.changedFiles) {
    const changed = new Set(opts.changedFiles)
    for (const [, byLang] of groups) {
      const touched = [...byLang.values()].filter((f) => changed.has(f))
      if (touched.length && touched.length < byLang.size) warnings.push({ file: touched[0], rule: 'one-sided-change', message: 'only one language version changed in this PR' })
    }
  }
  return { errors, warnings, groups: groups.size }
}

function changedFilesFromGit(root) {
  const baseRef = process.env.GITHUB_BASE_REF
  if (!baseRef) return undefined
  try {
    return execFileSync('git', ['diff', '--name-only', `origin/${baseRef}...HEAD`], { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
  } catch { return undefined }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--root')
  const root = path.resolve(i >= 0 ? args[i + 1] : process.cwd())
  const r = check(root, { changedFiles: changedFilesFromGit(root), claims: !args.includes('--no-claims') })
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2))
  else {
    for (const e of r.errors) console.log(`error  ${e.file}: ${e.message} [${e.rule}]`)
    for (const w of r.warnings) console.log(`warn   ${w.file}: ${w.message} [${w.rule}]`)
    console.log(`docs-i18n-check: ${r.groups} documents, ${r.errors.length} errors, ${r.warnings.length} warnings`)
  }
  process.exitCode = r.errors.length || (args.includes('--strict') && r.warnings.length) ? 1 : 0
}
