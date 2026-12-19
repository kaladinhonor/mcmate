#!/usr/bin/env node
// Hygiene gate: the source tree must not carry type-check escapes, unfinished-work markers, dynamic code execution
// or HTML injection sinks. It keeps four claims of the project true as the code grows (Task 31, item 24).
//   node tools/hygiene-gate.mjs [--root DIR] [--json]
// Rules (comments and string contents are told apart, so a word in a comment is not code):
//   ts-directive    `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`   in comments (that is where the directive lives)
//   work-marker     `TODO`, `FIXME`, `HACK`, `XXX`                      in comments
//   dynamic-code    `eval(`, `new Function(`                            in code (not in comments or strings)
//   html-sink       `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write(`   in code
// Scope: .ts .tsx .js .mjs .cjs and the <script> blocks of .html files. Left out: tests and fixtures, vendor-patches/
// (third-party patches), node_modules, dist and caches, and this file. Python is not scanned.
// A justified exception goes in `.leak-gate/hygiene-allow.txt`, one line each: `path:rule:sha256(trimmed source line)`
// (`#` starts a comment line). An entry that matches nothing any more is an error, so the list cannot rot.
// Exit code 1 on a finding. No dependencies, no network.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.runtime', '.cache', '.venv', '__pycache__', 'coverage', 'vendor-patches', 'vendor'])
const SCAN_EXT = /\.(?:[cm]?[jt]s|tsx|html)$/i
const MAX_BYTES = 2 * 1024 * 1024
const SELF = /(?:^|\/)tools\/hygiene-gate\.mjs$/
const isTestFile = (rel) => /(?:^|\/)(?:test|tests|__tests__|fixtures?)\//i.test(rel) || /\.test\.[cm]?[jt]sx?$/i.test(rel) || /-fixtures?\.[cm]?[jt]s$/i.test(rel)

const RULES = [
  { rule: 'ts-directive', on: 'comments', re: /@ts-(?:ignore|expect-error|nocheck)\b/g },
  { rule: 'work-marker', on: 'comments', re: /\b(?:TODO|FIXME|HACK|XXX)\b/g },
  { rule: 'dynamic-code', on: 'code', re: /(?<![.\w$])eval\s*\(|\bnew\s+Function\s*\(/g },
  { rule: 'html-sink', on: 'code', re: /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\s*\.\s*write(?:ln)?\s*\(/g },
]

// A `/` after one of these characters (or keywords) starts a regular expression, after anything else it divides.
const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^'.split(''))
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'instanceof', 'void', 'delete', 'throw', 'new', 'else', 'do', 'yield', 'await'])

/**
 * Splits JavaScript / TypeScript source into two strings of the same length and the same line breaks:
 * `code` (comments blank, string / template / regex contents blank, quotes kept) and `comments` (only comment text).
 */
export function separate(src) {
  const n = src.length
  const code = new Array(n).fill(' ')
  const comments = new Array(n).fill(' ')
  const keepNl = (i) => { if (src[i] === '\n') { code[i] = '\n'; comments[i] = '\n' } }
  const tpl = [] // brace depth of each open `${ ... }`
  let i = 0
  let prev = '' // last significant code character
  let prevWord = ''
  const scanTemplate = () => {
    // Positioned after the opening backtick or after the closing brace of a `${}`.
    while (i < n) {
      const c = src[i]
      if (c === '\\') { keepNl(i); i++; if (i < n) { keepNl(i); i++ } continue }
      if (c === '`') { code[i] = '`'; i++; prev = '`'; prevWord = ''; return }
      if (c === '$' && src[i + 1] === '{') { code[i] = '$'; code[i + 1] = '{'; i += 2; tpl.push(1); prev = '{'; prevWord = ''; return }
      keepNl(i)
      i++
    }
  }
  while (i < n) {
    const c = src[i]
    const d = src[i + 1]
    if (c === '\n') { code[i] = '\n'; comments[i] = '\n'; i++; continue }
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { comments[i] = src[i]; i++ }
      continue
    }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end < 0 ? n : end + 2
      for (; i < stop; i++) { if (src[i] === '\n') { code[i] = '\n'; comments[i] = '\n' } else comments[i] = src[i] }
      continue
    }
    if (c === '"' || c === "'") {
      code[i] = c
      i++
      while (i < n && src[i] !== c && src[i] !== '\n') { if (src[i] === '\\') { i++; if (i < n) keepNl(i) } i++ }
      if (i < n && src[i] === c) { code[i] = c; i++ }
      prev = c
      prevWord = ''
      continue
    }
    if (c === '`') { code[i] = '`'; i++; scanTemplate(); continue }
    if (c === '/' && (prev === '' || REGEX_AFTER_CHAR.has(prev) || (prevWord && REGEX_AFTER_WORD.has(prevWord)))) {
      code[i] = '/'
      i++
      let inClass = false
      while (i < n && src[i] !== '\n') {
        const r = src[i]
        if (r === '\\') { i += 2; continue }
        if (r === '[') inClass = true
        else if (r === ']') inClass = false
        else if (r === '/' && !inClass) break
        i++
      }
      if (i < n && src[i] === '/') { code[i] = '/'; i++ }
      while (i < n && /[a-z]/i.test(src[i])) { code[i] = src[i]; i++ } // flags
      prev = 'a'
      prevWord = ''
      continue
    }
    if (tpl.length) {
      if (c === '{') tpl[tpl.length - 1]++
      else if (c === '}' && --tpl[tpl.length - 1] === 0) { tpl.pop(); code[i] = '}'; i++; scanTemplate(); continue }
    }
    code[i] = c
    if (/[\w$]/.test(c)) {
      let j = i
      while (j < n && /[\w$]/.test(src[j])) { code[j] = src[j]; j++ }
      prevWord = src.slice(i, j)
      prev = 'a'
      i = j
      continue
    }
    if (!/\s/.test(c)) { prev = c; prevWord = '' }
    i++
  }
  return { code: code.join(''), comments: comments.join('') }
}

/** The part of an .html file that is JavaScript: <script> bodies (the rest is blanked), plus <!-- --> comments as comments. */
function separateHtml(src) {
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  let scripts = ''
  let comments = ''
  let last = 0
  const re = /<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi
  for (let m; (m = re.exec(src));) {
    const gap = blank(src.slice(last, m.index))
    scripts += gap
    comments += gap
    if (m[0].startsWith('<!--')) { scripts += blank(m[0]); comments += m[0] } else {
      const body = m[1]
      const head = m[0].slice(0, m[0].length - body.length - '</script>'.length)
      const sep = separate(body)
      scripts += blank(head) + sep.code + blank('</script>')
      comments += blank(head) + sep.comments + blank('</script>')
    }
    last = m.index + m[0].length
  }
  const tail = blank(src.slice(last))
  return { code: scripts + tail, comments: comments + tail }
}

function walk(root, dir = '', out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(root, rel, out) } else if (SCAN_EXT.test(e.name) && !isTestFile(rel) && !SELF.test(rel)) out.push(rel)
  }
  return out
}

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex')

export function loadAllow(root) {
  const file = path.join(root, '.leak-gate', 'hygiene-allow.txt')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const m = /^(.+):([a-z-]+):([0-9a-f]{64})$/.exec(l)
    return m ? { file: m[1], rule: m[2], hash: m[3] } : { invalid: l }
  })
}

/** Scans the tree. Returns { findings: [{ at, rule, text }], staleAllow, files }. `opts.allow` overrides the allow file. */
export function scan(root, opts = {}) {
  const files = walk(root)
  const allow = (opts.allow ?? loadAllow(root)).map((a) => ({ ...a, used: 0 }))
  const findings = []
  for (const rel of files) {
    const full = path.join(root, rel)
    if (fs.statSync(full).size > MAX_BYTES) continue
    const src = fs.readFileSync(full, 'utf8')
    const parts = /\.html$/i.test(rel) ? separateHtml(src) : separate(src)
    const srcLines = src.split('\n')
    for (const r of RULES) {
      const text = parts[r.on === 'code' ? 'code' : 'comments']
      const lines = text.split('\n')
      for (let ln = 0; ln < lines.length; ln++) {
        r.re.lastIndex = 0
        if (!r.re.test(lines[ln])) continue
        const original = (srcLines[ln] ?? '').trim()
        const hit = allow.find((a) => a.file === rel && a.rule === r.rule && a.hash === sha(original))
        if (hit) { hit.used++; continue }
        findings.push({ at: `${rel}:${ln + 1}`, rule: r.rule, text: original.slice(0, 120) })
      }
    }
  }
  const staleAllow = allow.filter((a) => a.invalid || a.used === 0).map((a) => (a.invalid ? { invalid: a.invalid } : { file: a.file, rule: a.rule }))
  return { findings, staleAllow, files: files.length }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--root')
  const root = path.resolve(i >= 0 ? args[i + 1] : process.cwd())
  const r = scan(root)
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2))
  else {
    for (const f of r.findings) console.log(`${f.at}  ${f.rule}  ${f.text}`)
    for (const a of r.staleAllow) console.log(`stale allow entry  ${a.invalid ?? `${a.file}  ${a.rule}`}`)
    console.log(`hygiene-gate: ${r.findings.length} findings, ${r.staleAllow.length} stale allow entries (${r.files} files)`)
  }
  process.exitCode = r.findings.length || r.staleAllow.length ? 1 : 0
}
