#!/usr/bin/env node
// Reference gate: a file that sources, scripts, workflows or documents point at must exist in the tree.
// It closes the "renamed on export, still referenced by the old name" class of bugs (a path built from string
// pieces compiles and passes unit tests, then fails at run time in a clean clone).
//   node tools/ref-gate.mjs [--root DIR] [--json]
// Two rules:
//   retired-name    a name that the export renamed or left out is still referenced. The list of retired names is
//                   passed in by the exporter (it is derived from the export manifest), so this rule runs at export
//                   time only. A folder that only moved (same name, new parent) counts when the reference starts at
//                   the repository root.
//   missing-target  a reference that can be resolved statically has no target: relative import / require /
//                   `new URL(..., import.meta.url)`, package.json `main` / `bin` / `files` / `exports` / script
//                   commands, paths in CI workflows, Dockerfiles and compose files, Markdown links, and repository
//                   paths (starting with a top-level folder of the tree) in code strings and inline code.
// Code that deliberately resolves both the old and the new layout is listed in `.leak-gate/ref-gate-allow.json`
// as { rule, file, ref, line?, reason }. `line` is an optional regular expression the source line must match.
// An entry that no longer matches anything is an error, so the list cannot rot.
// No dependencies, no network.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.runtime', '.cache', '.venv', '__pycache__', 'coverage', '.leak-gate'])
const CODE_EXT = /\.(?:m?[jt]sx?|c[jt]s|py|json|ya?ml|sh|cmd|bat|ps1)$|(?:^|\/)Dockerfile$/i
const JS_EXT = /\.(?:m?[jt]sx?|c[jt]s)$/i
const HASH_COMMENT_EXT = /\.(?:py|sh|ya?ml|ps1)$|(?:^|\/)Dockerfile$/i
const PATH_EXT = 'py|mjs|cjs|js|ts|json|md|sh|cmd|ps1|ya?ml|toml|txt'
const MAX_BYTES = 2 * 1024 * 1024

// Paths that exist only after an install, a build or a first run. Kept short on purpose: every entry is a blind spot.
const RUNTIME = [
  /(^|\/)(node_modules|dist|\.runtime|\.venv|\.cache|__pycache__)(\/|$)/,
  /^vendor\/packages(\/|$)/,
  /(^|\/)(data|logs|secrets|models)(\/|$)/,
  /^config(\.local)?\.json$/,
  /^\.env$/,
  /^package-lock\.json$/,
]

// Files that are copied over a file of another package at install time: their relative imports are resolved there.
const FOREIGN_BASE = [/^vendor-patches\//]
// A broken reference in a test fails that test in CI; test files also build fake legacy layouts on purpose. The
// retired-name rule therefore reads sources and documents only (missing-target still reads tests).
const isTestFile = (rel) => /(^|\/)(test|tests|__tests__|fixtures?)\/|\.test\.[cm]?[jt]s$/i.test(rel)

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const lineOf = (text, index) => { let n = 1; for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) n++; return n }

function walk(root, dir = '', files = [], dirs = new Set()) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || rel === 'vendor/packages') continue
      dirs.add(rel)
      walk(root, rel, files, dirs)
    } else files.push(rel)
  }
  return { files, dirs }
}

/**
 * Blanks out comments (keeps line breaks and string contents) so that a name mentioned in a comment is not a
 * reference. JavaScript / TypeScript: `//` and block comments, with strings, template literals and regular
 * expression literals skipped. Python, shell, YAML, Dockerfile: `#` to the end of the line.
 */
export function stripComments(text, rel) {
  if (HASH_COMMENT_EXT.test(rel)) return text.replace(/(^|[ \t])#[^\n]*/gm, (m, p) => p + ' '.repeat(m.length - p.length))
  if (/\.(?:cmd|bat)$/i.test(rel)) return text.replace(/^[ \t]*(?:@?rem\b|::)[^\n]*/gim, (m) => ' '.repeat(m.length))
  if (!JS_EXT.test(rel)) return text
  let out = ''
  let i = 0
  let lastSig = ''
  const n = text.length
  while (i < n) {
    const c = text[i]
    const d = text[i + 1]
    if (c === '/' && d === '/') { const e = text.indexOf('\n', i); const end = e < 0 ? n : e; out += ' '.repeat(end - i); i = end; continue }
    if (c === '/' && d === '*') {
      const e = text.indexOf('*/', i + 2)
      const end = e < 0 ? n : e + 2
      out += text.slice(i, end).replace(/[^\n]/g, ' ')
      i = end
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n && text[j] !== c) { if (text[j] === '\\') j++; else if (c !== '`' && text[j] === '\n') break; j++ }
      out += text.slice(i, Math.min(j + 1, n))
      i = Math.min(j + 1, n)
      lastSig = c
      continue
    }
    // A slash after an operator or an opening bracket starts a regular expression literal, not a division.
    if (c === '/' && (lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig) || /\b(?:return|typeof|case|of|in)$/.test(out.slice(-8)))) {
      let j = i + 1
      let cls = false
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === '[') cls = true
        else if (text[j] === ']') cls = false
        else if (text[j] === '/' && !cls) break
        j++
      }
      if (j < n && text[j] === '/') { out += text.slice(i, j + 1); i = j + 1; lastSig = '/'; continue }
    }
    out += c
    if (!/\s/.test(c)) lastSig = c
    i++
  }
  return out
}

/**
 * Regular expressions that find one retired name. `kind: 'dir'` only matches in a path context. `kind: 'moved'` is a
 * folder that kept its name under a new parent, so only a reference that starts at the repository root counts:
 * join(root, 'name', ...), a project path helper called with the name, a string that is a path beginning with the
 * name, such a path after a command, and the name right after a root variable in a template or a concatenation.
 * A path named inside a longer message is not read (too many labels), nor is one that goes through `..`.
 */
export function retiredPatterns(r) {
  const name = r.name
  if (r.kind === 'moved') {
    const n = escapeRe(name)
    const rootId = '(?:[\\w$.]*(?:root|kok)[\\w$]*|process\\.cwd\\(\\))'
    return [
      // join(root, 'name', ...), path.resolve(ROOT, 'name'), join(process.cwd(), 'name', ...)
      new RegExp(`\\b(?:join|resolve)\\(\\s*${rootId}\\s*,\\s*(['"\`])${n}\\1(?=\\s*[,)])`, 'gi'),
      // project helpers that join from the checkout root: y('name'), yol('name', ...)
      new RegExp(`(?<![\\w$.])(?:y|yol)\\(\\s*(['"\`])${n}\\1(?=\\s*[,)])`, 'g'),
      // a whole string or inline-code span: 'name/dist/index.js'
      new RegExp(`(['"\`])${n}[\\\\/]+[\\w@.\\\\/-]*[\\w@-]\\1`, 'g'),
      // a command argument: node name/dist/index.js
      new RegExp(`(?<=\\b(?:node|python3?|bash|sh|cd|call)\\s+(?:--?[\\w-]+(?:=\\S+)?\\s+)*["']?)${n}[\\\\/]+[\\w@.-]`, 'g'),
      // `${root}/name/...` and root + '/name/...'
      new RegExp(`(?:(?<=\\$\\{${rootId}\\}[\\\\/]+)|(?<=${rootId}\\s*\\+\\s*['"\`][\\\\/]+))${n}(?=[\\\\/'"\`])`, 'gi'),
    ]
  }
  if (r.kind === 'dir') {
    const segs = name.split('/')
    const text = segs.map(escapeRe).join('[\\\\/]+')
    // Path text: `ses/src/bridge.js`, `..\\ses\\tts\\`. A one-piece name must be followed by something that reads as a
    // path (a second separator, a file extension or a trailing separator), so prose such as "ses/yazi" is not a hit.
    const tail = segs.length > 1 ? '[\\\\/]+(?=[\\w.*${<-])' : '[\\\\/]+(?:[\\w@.-]+[\\\\/]|[\\w@-][\\w@.-]*\\.[A-Za-z]\\w{0,4}(?![\\w/\\\\-])|(?![\\w.-]))'
    const out = [new RegExp(`(?<![\\w@.-])${text}${tail}`, 'g')]
    // Quoted path pieces in an argument list: join(root, 'vendor', 'yamalar'). A one-piece plain word ('ses') is too
    // common as an ordinary string, so it only counts inside a join(...) / resolve(...) call.
    const q = segs.map((s, i) => `(['"\`])${escapeRe(s)}\\${i + 1}`).join('\\s*,\\s*')
    // An unmistakable name ('minecraft-agent-mcp') counts as any whole string literal (project helpers take path pieces too).
    const plainWord = segs.length === 1 && !(/[-_\d]/.test(name) && name.length >= 6)
    const lead = plainWord ? '(?<=\\b(?:join|resolve)\\((?:[^()\\n]*(?:\\([^()\\n]*\\)[^()\\n]*)*,)?\\s*)' : '(?<=[(,\\[]\\s*)'
    out.push(new RegExp(`${lead}${q}(?=\\s*[,)\\]])`, 'g'))
    return out
  }
  // File name; `*` in the manifest glob matches name characters. A TypeScript source is imported as `.js`.
  const body = name.split('*').map(escapeRe).join('[\\w-]*').replace(/\\\.ts$/, '\\.(?:ts|js)')
  const out = [new RegExp(`(?<![\\w.-])${body}(?![\\w-]|\\.\\w)`, 'g')]
  // Commands are also named without their extension ("run baslat-hepsi --flag"): only for unmistakable stems.
  const stem = name.replace(/\.[a-z]+$/i, '')
  if (!stem.includes('*') && stem.includes('-') && stem.length >= 8) out.push(new RegExp(`(?<![\\w.-])${escapeRe(stem)}(?![\\w.-])`, 'g'))
  return out
}

function scanRetired(rel, text, retired, push) {
  for (const r of retired) {
    const seen = new Set()
    for (const re of r.patterns) {
      for (const m of text.matchAll(re)) {
        const line = lineOf(text, m.index)
        if (seen.has(line)) continue
        seen.add(line)
        push({ at: `${rel}:${line}`, rule: 'retired-name', ref: r.kind === 'file' ? r.name : `${r.name}/`, kind: r.why ?? r.kind })
      }
    }
  }
}

function makeResolver(files, dirs) {
  const all = new Set([...files, ...dirs])
  const has = (p) => all.has(p)
  const runtime = (p) => RUNTIME.some((re) => re.test(p))
  const norm = (p) => path.posix.normalize(p).replace(/\/+$/, '')
  /** Module specifier relative to the importing file (TypeScript writes `./x.js` for `x.ts`). */
  const moduleExists = (from, spec) => {
    const p = norm(path.posix.join(path.posix.dirname(from), spec))
    if (p.startsWith('..')) return true // leaves the tree: not ours to judge
    const variants = [p, p.replace(/\.js$/, '.ts'), p.replace(/\.js$/, '.tsx'), p.replace(/\.mjs$/, '.mts'), p.replace(/\.cjs$/, '.cts'), p.replace(/\.d\.ts$/, '.ts')]
    for (const e of ['.js', '.ts', '.mjs', '.cjs', '.json']) variants.push(p + e)
    for (const e of ['index.js', 'index.ts', 'index.mjs']) variants.push(`${p}/${e}`)
    if (variants.some(has)) return true
    // Compiled output is not in a checkout: `dist/a.js` is built from `src/a.ts`.
    if (/(^|\/)dist(\/|$)/.test(p)) {
      const s = p.replace(/(^|\/)dist(\/|$)/, '$1src$2')
      return [s, s.replace(/\.js$/, '.ts'), s.replace(/\.d\.ts$/, '.ts')].some(has) || s === p
    }
    return runtime(p)
  }
  /** Path relative to the repository root, or to the referencing file when it starts with a dot. */
  const pathExists = (from, ref) => {
    const p = norm(/^\.{1,2}\//.test(ref) ? path.posix.join(path.posix.dirname(from), ref) : ref)
    if (p.startsWith('..') || p === '.') return true
    if (has(p) || runtime(p)) return true
    if (/(^|\/)dist(\/|$)/.test(p)) return true
    return false
  }
  return { has, runtime, moduleExists, pathExists, norm }
}

const hasWildcard = (s) => /[*?<>{}$%|]|\.\.\./.test(s)

function scanModules(rel, text, res, push) {
  const pats = [
    /\bfrom\s*(['"])(\.{1,2}\/[^'"\n]*)\1/g,
    /\bimport\s*(['"])(\.{1,2}\/[^'"\n]*)\1/g,
    /\bimport\(\s*(['"`])(\.{1,2}\/[^'"`\n]*)\1\s*\)/g,
    /\brequire(?:\.resolve)?\(\s*(['"`])(\.{1,2}\/[^'"`\n]*)\1\s*\)/g,
    /\bnew URL\(\s*(['"`])(\.{1,2}\/[^'"`\n]*)\1\s*,\s*import\.meta\.url/g,
  ]
  const seen = new Set()
  for (const re of pats) {
    for (const m of text.matchAll(re)) {
      const spec = m[2]
      if (hasWildcard(spec) || seen.has(`${m.index}`)) continue
      seen.add(`${m.index}`)
      if (!res.moduleExists(rel, spec.replace(/[?#].*$/, ''))) push({ at: `${rel}:${lineOf(text, m.index)}`, rule: 'missing-target', ref: spec, kind: 'module' })
    }
  }
}

function scanPackageJson(rel, raw, res, files, push) {
  let pkg
  try { pkg = JSON.parse(raw) } catch { return }
  const dir = path.posix.dirname(rel)
  const here = (p) => res.norm(path.posix.join(dir, p))
  const at = (needle) => `${rel}:${lineOf(raw, Math.max(0, raw.indexOf(needle)))}`
  const need = (p, kind) => {
    if (typeof p !== 'string' || !p || hasWildcard(p)) return
    const q = here(p)
    if (!res.has(q) && !res.runtime(q) && !/(^|\/)dist(\/|$)/.test(q)) push({ at: at(p), rule: 'missing-target', ref: p, kind })
  }
  need(pkg.main, 'package-main')
  if (typeof pkg.bin === 'string') need(pkg.bin, 'package-bin')
  else for (const v of Object.values(pkg.bin ?? {})) need(v, 'package-bin')
  const walkExports = (v) => { if (typeof v === 'string') need(v, 'package-exports'); else if (v && typeof v === 'object') Object.values(v).forEach(walkExports) }
  walkExports(pkg.exports)
  for (const f of Array.isArray(pkg.files) ? pkg.files : []) {
    if (typeof f !== 'string' || f.startsWith('!')) continue
    const q = here(f)
    if (res.runtime(q) || /(^|\/)dist(\/|$)/.test(q)) continue
    if (/[*?]/.test(f)) {
      const re = new RegExp('^' + q.split('*').map(escapeRe).join('[^/]*') + '$')
      if (!files.some((x) => re.test(x))) push({ at: at(f), rule: 'missing-target', ref: f, kind: 'package-files' })
    } else if (!res.has(q)) push({ at: at(f), rule: 'missing-target', ref: f, kind: 'package-files' })
  }
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    if (typeof cmd !== 'string') continue
    for (const m of cmd.matchAll(new RegExp(`\\b(?:node|python3?|bash|sh)\\s+(?:--?[\\w-]+(?:=\\S+)?\\s+)*["']?((?:\\.{1,2}/)*[\\w@.-]+(?:/[\\w@.-]+)*\\.(?:${PATH_EXT}))`, 'g'))) {
      const q = here(m[1])
      if (!res.has(q) && !res.runtime(q) && !/(^|\/)dist(\/|$)/.test(q)) push({ at: at(`"${name}"`), rule: 'missing-target', ref: m[1], kind: 'package-script' })
    }
  }
}

/** Workflows, Dockerfiles, compose files, shell scripts: every token that looks like a repository path. */
function scanOps(rel, text, res, roots, push) {
  const isCompose = /(^|\/)compose[^/]*\.ya?ml$/i.test(rel)
  const re = new RegExp(`(?<![\\w@./\\\\\${}-])((?:\\.{1,2}/)*[\\w@.-]+(?:/[\\w@.-]+)+(?:\\.(?:${PATH_EXT}))?)(?![\\w/*-])`, 'g')
  for (const m of text.matchAll(re)) {
    const ref = m[1]
    const first = ref.replace(/^(?:\.{1,2}\/)+/, '').split('/')[0]
    // Only tokens anchored at a top-level folder of the tree; container paths (/app/...), URLs and package names are not ours.
    if (!roots.has(first)) continue
    const before = text.slice(Math.max(0, m.index - 12), m.index)
    if (/[:/@]$/.test(before) && !/\s$/.test(before) && !/^\.{1,2}\//.test(ref)) continue
    // Compose paths are relative to the compose file; everything else runs from the repository root.
    const target = isCompose && /^\.{1,2}\//.test(ref) ? ref : ref.replace(/^(?:\.\/)+/, '')
    const from = /^\.\.\//.test(target) || isCompose ? rel : 'x'
    if (!res.pathExists(from, target)) push({ at: `${rel}:${lineOf(text, m.index)}`, rule: 'missing-target', ref, kind: 'ops-path' })
  }
}

/** String literals in code that name a repository path from the root, e.g. 'tools/session-summary.cjs'. */
function scanAnchored(rel, text, res, roots, push) {
  const re = new RegExp(`(['"\`])((?:\\./)?[\\w@.-]+(?:/[\\w@.-]+)+\\.(?:${PATH_EXT}))\\1`, 'g')
  for (const m of text.matchAll(re)) {
    const ref = m[2].replace(/^\.\//, '')
    if (m[2].startsWith('./')) continue // handled as a module specifier when it is one
    if (!roots.has(ref.split('/')[0])) continue
    if (!res.pathExists('x', ref)) push({ at: `${rel}:${lineOf(text, m.index)}`, rule: 'missing-target', ref, kind: 'repo-path' })
  }
}

function scanMarkdown(rel, text, res, roots, push) {
  // Links: [text](target) with a relative target (file or folder).
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>#]+)>?(?:#[^)]*)?(?:\s+"[^"]*")?\)/g)) {
    const t = m[1]
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(t) || hasWildcard(t)) continue
    let target
    try { target = res.norm(path.posix.join(path.posix.dirname(rel), decodeURI(t))) } catch { continue }
    if (target.startsWith('..')) continue
    if (!res.has(target) && !res.runtime(target) && target !== '.') push({ at: `${rel}:${lineOf(text, m.index)}`, rule: 'missing-target', ref: t, kind: 'doc-link' })
  }
  // Inline code and code blocks: repository paths that start with a top-level folder of the tree.
  const re = new RegExp(`(?<![\\w@./\\\\~\${}-])((?:[\\w@.-]+/)+[\\w@.-]+\\.(?:${PATH_EXT})|(?:[\\w@.-]+/)+)(?![\\w/*-])`, 'g')
  const code = []
  let fence = null
  let offset = 0
  for (const line of text.split('\n')) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (f) { fence = fence ? (f[1][0] === fence ? null : fence) : f[1][0] } else if (fence) code.push([offset, line])
    else for (const s of line.matchAll(/`([^`\n]+)`/g)) code.push([offset + s.index + 1, s[1]])
    offset += line.length + 1
  }
  for (const [base, chunk] of code) {
    for (const m of chunk.matchAll(re)) {
      const ref = m[1].replace(/\/+$/, '')
      if (!roots.has(ref.split('/')[0]) || hasWildcard(chunk.slice(m.index, m.index + m[1].length + 2))) continue
      const before = chunk.slice(Math.max(0, m.index - 3), m.index)
      if (/[:/@\\]$/.test(before)) continue
      if (!res.pathExists('x', ref)) push({ at: `${rel}:${lineOf(text, base + m.index)}`, rule: 'missing-target', ref: m[1], kind: 'doc-path' })
    }
  }
}

export function loadAllow(root) {
  const f = path.join(root, '.leak-gate', 'ref-gate-allow.json')
  if (!fs.existsSync(f)) return []
  const j = JSON.parse(fs.readFileSync(f, 'utf8'))
  return Array.isArray(j) ? j : (j.allow ?? [])
}

/**
 * Scans the tree. `opts.retired` is a list of { name, kind: 'file' | 'dir' | 'moved', why? } (retired-name rule; omitted in CI).
 * Returns { findings, staleAllow, files }: staleAllow lists allow entries that matched nothing (also a failure).
 */
export function scan(root, opts = {}) {
  const { files, dirs } = opts.files ? { files: opts.files, dirs: new Set(opts.files.flatMap((f) => { const s = f.split('/'); return s.slice(0, -1).map((_, i) => s.slice(0, i + 1).join('/')) })) } : walk(root)
  const res = makeResolver(files, dirs)
  const roots = new Set([...dirs].filter((d) => !d.includes('/')))
  // `MCMATE_REF_GATE_NO_MOVED=1`: the moved-folder rule is skipped, as before it existed.
  const noMoved = (opts.env ?? process.env).MCMATE_REF_GATE_NO_MOVED === '1'
  const retired = (opts.retired ?? []).filter((r) => !(noMoved && r.kind === 'moved')).map((r) => ({ ...r, patterns: retiredPatterns(r) }))
  const retiredRefs = new Set(retired.map((r) => (r.kind === 'file' ? r.name : `${r.name}/`)))
  const raw = []
  const lines = new Map()
  for (const rel of files) {
    const isCode = CODE_EXT.test(rel)
    const isDoc = /\.md$/i.test(rel)
    if (!isCode && !isDoc) continue
    const full = path.join(root, rel)
    if (fs.statSync(full).size > MAX_BYTES) continue
    const source = fs.readFileSync(full, 'utf8')
    const text = isCode ? stripComments(source, rel) : source
    lines.set(rel, text.split('\n'))
    const push = (f) => raw.push(f)
    if (retired.length && !isTestFile(rel)) scanRetired(rel, text, retired, push)
    if (isDoc) { scanMarkdown(rel, text, res, roots, push); continue }
    if (JS_EXT.test(rel)) {
      if (!FOREIGN_BASE.some((re) => re.test(rel))) scanModules(rel, text, res, push)
      scanAnchored(rel, text, res, roots, push)
    }
    if (/(^|\/)package\.json$/.test(rel)) scanPackageJson(rel, source, res, files, push)
    if (/\.(?:ya?ml|sh|cmd|bat|ps1)$|(?:^|\/)Dockerfile$/i.test(rel)) scanOps(rel, text, res, roots, push)
  }
  const allow = (opts.allow ?? loadAllow(root)).map((a) => ({ ...a, used: 0, re: a.line ? new RegExp(a.line) : null }))
  const findings = []
  const seen = new Set()
  for (const f of raw) {
    const key = `${f.at}|${f.rule}|${f.ref}`
    if (seen.has(key)) continue
    seen.add(key)
    const [file, ln] = [f.at.slice(0, f.at.lastIndexOf(':')), Number(f.at.slice(f.at.lastIndexOf(':') + 1))]
    const lineText = lines.get(file)?.[ln - 1] ?? ''
    const hit = allow.find((a) => a.rule === f.rule && a.file === file && a.ref === f.ref && (!a.re || a.re.test(lineText)))
    if (hit) { hit.used++; continue }
    findings.push(f)
  }
  // An allow entry for a name that was not looked for (no retired list in CI, a caller with a shorter list, the
  // moved-folder rule switched off) cannot be judged.
  const staleAllow = allow.filter((a) => a.used === 0 && (a.rule !== 'retired-name' || retiredRefs.has(a.ref))).map(({ rule, file, ref, line }) => ({ rule, file, ref, ...(line ? { line } : {}) }))
  return { findings, staleAllow, files: files.length }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--root')
  const root = path.resolve(i >= 0 ? args[i + 1] : process.cwd())
  const r = scan(root)
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2))
  else {
    for (const f of r.findings) console.log(`${f.at}  ${f.rule}  ${f.ref}  [${f.kind}]`)
    for (const a of r.staleAllow) console.log(`stale allow entry  ${a.file}  ${a.rule}  ${a.ref}`)
    console.log(`ref-gate: ${r.findings.length} findings, ${r.staleAllow.length} stale allow entries (${r.files} files)`)
  }
  process.exitCode = r.findings.length || r.staleAllow.length ? 1 : 0
}
