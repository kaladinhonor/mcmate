#!/usr/bin/env node
// Leak gate: refuses secrets, personal names, local paths, private addresses and forbidden files before they
// reach the public repository. Runs locally before an export and in CI on every push / PR.
//   node tools/leak-gate.mjs [--root DIR] [--ci] [--json] [--legacy=error]
//   node tools/leak-gate.mjs --make-denylist plain.txt [--root DIR]   (writes hashed lists; plain list stays private)
// Personal names are never stored in plain text here: `.leak-gate/denylist.sha256` holds sha256(lowercase(token)),
// `.leak-gate/denylist-cs.sha256` holds case-sensitive hashes for short names that are also English words.
// Findings never print the matched value: secrets show their first 4 characters, personal tokens only a list index.
// Deliberate test fakes are allowed by fingerprint in `.leak-gate/allow.txt` as `path:sha256(match)`.
// Developer checkout folders (the first folder under a drive root, e.g. `X:\<name>\...`) are matched against
// `.leak-gate/dev-roots.sha256`, hashed like the personal names so the folder names themselves stay private.
// Inside a git work tree only files that git would commit are read (tracked + untracked but not ignored), so your own
// ignored data, caches and build output are not findings; `MCMATE_LEAK_GATE_WALK=1` reads every file as before.
// Retired non-English command names (`.leak-gate/legacy-names.txt`) are warnings; `--legacy=error` makes them findings.
// No dependencies, no network.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex')

export const SECRET_PATTERNS = Object.freeze([
  ['anthropic-key', /sk-ant-[\w-]{20,}/g],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36}\b/g],
  ['github-pat', /\bgithub_pat_\w{40,}/g],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['google-key', /\bAIza[\w-]{35}\b/g],
  ['slack-token', /\bxox[baprs]-[\w-]{10,}/g],
  ['discord-token', /\b[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/g],
  ['jwt', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]*/g],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  // Providers and channels this project talks to (speech, chat models, model downloads, the Telegram channel).
  ['elevenlabs-key', /\bsk_[a-f0-9]{40,}\b/g],
  ['groq-key', /\bgsk_[A-Za-z0-9]{40,}\b/g],
  ['xai-key', /\bxai-[A-Za-z0-9]{40,}\b/g],
  ['huggingface-token', /\bhf_[A-Za-z0-9]{30,}\b/g],
  ['telegram-token', /(?<![\w.:-])\d{8,10}:AA[\w-]{33}(?![\w-])/g],
  ['assignment', /\b(?:password|passwd|secret|token|api[_-]?key|rcon\.password)\b["']?\s*[:=]\s*["']?(?!process\.env|\$\{|<|example|changeme|xxx|(?:string|number|boolean|unknown|undefined)\b)[^\s"'`,;)]{6,}/gi],
])

// Compound credential names: `DISCORD_TOKEN=...`, `client_secret: '...'`, `refreshToken = "..."`. The `assignment`
// pattern above needs a word boundary before its keyword, and neither `_` nor camelCase gives one, so the project's own
// variable names used to pass. Ordinary code is full of such names, so this rule is strict about the value instead:
// it must be an opaque literal (see opaqueValue). In code files the value must be a quoted string, or an
// `UPPER_NAME=value` line without spaces (an environment file written inside a string); an expression such as
// `cfg.refreshToken` is not read.
// `MCMATE_LEAK_GATE_NO_COMPOUND=1` switches the rule (and the bearer rule) off.
const CRED_ASSIGN = /(?<![A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_]*)(["'`]?)(\s*[:=]\s*)(["'`]?)([^\s"'`,;(){}[\]<>$\\]*)/g
const CRED_TAIL = /_(?:token|secret|password|passwd|credentials?|key|pat|anahtari?|sifre|parola)$/
const BEARER = /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/g
const QUOTED_ONLY_EXT = /\.(m?[jt]sx?|cjs|cts|mts|jsonl?|py|java|kts?|go|rs)$/i

const PLACEHOLDER = /example|placeholder|changeme|redacted|your|xxxx/i
const MIN_ENTROPY_BITS = 3 // per character: random hex has 4, base64 close to 6; a repeated pattern stays below 3

/** Shannon entropy of a string in bits per character. */
export function entropyBits(v) {
  const n = new Map()
  for (const c of v) n.set(c, (n.get(c) ?? 0) + 1)
  let h = 0
  for (const k of n.values()) h -= (k / v.length) * Math.log2(k / v.length)
  return h
}

/**
 * True for a value that reads as a real credential: 16+ characters, and a run of 8+ characters that mixes letters and
 * digits the way a random string does. Words and short numbers joined by dashes ("my-bridge-key-0001") are a label a
 * person wrote, not a key. Also not: a placeholder, the name of another variable, a URL or a path.
 */
export function opaqueValue(v) {
  if (v.length < 16 || PLACEHOLDER.test(v) || /^process\.env/.test(v)) return false
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return false // the name of another variable
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\.{0,2}[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(v)) return false // a URL or a path
  if (!v.split(/[-_.:~]+/).some((part) => part.length >= 8 && /[0-9]/.test(part) && /[A-Za-z]/.test(part))) return false
  return entropyBits(v) >= MIN_ENTROPY_BITS
}

// A password is short and written by a person, so the opaque test does not fit a name that ends in _PASSWORD
// (MCMATE_LOGIN_PASSWORD, RCON_PASSWORD, serverPassword): any literal of 8+ characters that is not a placeholder, a
// type word, the name of another variable, a URL or a path counts (shorter values are labels of tests, not passwords).
const PASSWORD_TAIL = /_(?:password|passwd|sifre|parola)$/
export function passwordValue(v) {
  if (v.length < 8 || PLACEHOLDER.test(v) || /^process\.env/.test(v)) return false
  if (/^(?:string|number|boolean|unknown|undefined|null|true|false|none|password|passwd|secret)$/i.test(v)) return false
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return false // the name of another variable
  return !/^(?:[a-z][a-z0-9+.-]*:\/\/|\.{0,2}[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(v) // not a URL or a path
}

/** Compound-name assignments and bearer headers on one line: [{ kind, match, hint }]. `skip` holds [start, end) spans already reported. */
export function credentialAssignments(line, rel, skip = []) {
  const out = []
  for (const m of line.matchAll(CRED_ASSIGN)) {
    const [, name, , sep, quote, value] = m
    const lowered = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    if (!CRED_TAIL.test(lowered)) continue
    const envLine = /^[A-Z][A-Z0-9_]*$/.test(name) && sep === '=' && !m[2]
    if (!quote && QUOTED_ONLY_EXT.test(rel) && !envLine) continue
    if (!(PASSWORD_TAIL.test(lowered) ? passwordValue(value) || opaqueValue(value) : opaqueValue(value))) continue
    const valueAt = m.index + m[0].length - value.length
    if (skip.some(([a, b]) => valueAt >= a && valueAt < b)) continue
    out.push({ kind: 'credential-assignment', match: m[0], hint: `${name.slice(0, 4)}…` })
  }
  for (const m of line.matchAll(BEARER)) if (opaqueValue(m[1])) out.push({ kind: 'bearer-token', match: m[0], hint: 'Bear…' })
  return out
}

const LOCAL_PATH = [
  ['windows-user-dir', /\b[A-Za-z]:[\\/]{1,4}Users[\\/]{1,4}(?!Public\b|<)[^\\/\s"'`]+/g],
  ['mac-user-dir', /\/Users\/(?!Shared\/|<)[^/\s"'`]+\//g],
  ['linux-home-dir', /\/home\/(?!runner\/|user\/|node\/|<)[^/\s"'`]+\//g],
]

// Where a checkout folder name can appear: `X:\name` (also with the backslashes escaped once or twice), `X:/name`,
// `/x/name` (Git Bash), `/mnt/x/name` (WSL), `~/name` and `X--name-sub` (a path
// flattened into one folder name). The captured name is only a finding when its hash is in dev-roots.sha256.
const DEV_ROOT = [
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/]{1,4}([^\\/\s"'`<>|:*?,;()]+)/g,
  /(?<![\w.:-])(?:\/mnt)?\/[A-Za-z]\/([\w.-]+)/g,
  /(?<![\w.:\/-])~\/([\w.-]+)/g,
]
const DEV_ROOT_FLAT = /(?<![A-Za-z0-9])[A-Za-z]--([\w.-]+)/g

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
// A sentence-final dot, a BigInt `n` suffix and a `user_` style prefix do not hide an id; a decimal fraction is not one.
const SNOWFLAKE = /(?<![A-Za-z0-9.])\d{17,20}(?=n?(?:[^\w.]|\.(?!\d)|$))/g
const EMAIL = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g
const EMAIL_OK = /^(?:example\.(?:com|org|net)|[\w.-]+\.(?:invalid|test|example|localhost)|users\.noreply\.github\.com)$/i

// B14: build caches, virtual environments and test output are not sources. Only vendor/packages (built tarballs) is
// skipped under vendor/: a real file placed elsewhere in vendor/ is still read.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.runtime', 'coverage', '.cache', '.venv', '__pycache__', 'test-results'])
const SKIP_PATHS = new Set(['vendor/packages'])
// A32 / C21: also the default data folder's private parts (Microsoft token cache, notes) and token cache files.
// Any `*.env` file (only `.env.example` templates are sources), credential stores of the supported command line
// clients, the local settings override, voice recordings and model weights.
const FORBIDDEN_FILE = /(^|\/)(gizli|secrets?|loglar|logs|test-sonuclari|ms-cache)\/|(^|\/)data\/notes\/|_(live|xbl|mca|msal)-cache\.json$|(^|\/)subscriptions\.json$|(^|\/)\.env(?!\.example$)[^/]*$|(^|\/)[^/]+\.env$|(^|\/)(auth|\.credentials|config\.local)\.json$|\.(pem|key|p12|pfx|jar|zip|exe|dll|sqlite\d?|db|log|wav|mp3|ogg|opus|flac|onnx|safetensors|gguf|pth?|ckpt)$|(^|\/)ms-profil|token[^/]*\.(json|txt)$/i
const TEXT_EXT = /\.(m?[jt]sx?|cjs|cts|mts|jsonl?|md|ya?ml|toml|txt|sh|cmd|bat|ps1|py|properties|cfg|ini|conf|html?|css|example|csv|tsv|xml|svg|env|java|kts?|gradle|lock)$|(^|\/)(Dockerfile|Makefile|LICENSE|NOTICE|CODEOWNERS|\.gitignore|\.gitattributes|\.dockerignore|\.npmrc|\.editorconfig|\.env\.example)$/i
// Formats that are never text. Every other file without a listed extension (or without one at all) is read when it is
// small and has no NUL byte, so a new file type is not a blind spot; `MCMATE_LEAK_GATE_EXT_ONLY=1` reads the listed
// extensions only, as before.
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|woff2?|ttf|otf|eot|mp4|webm|bin|gz|tgz|bz2|xz|7z|tar|nbt|schem|schematic|litematic|mca|dat|class|pyc|node|wasm)$/i
const SNIFF_MAX_BYTES = 256 * 1024
const CODE_EXT = /\.(m?[jt]sx?|cjs|cts|mts|json|ya?ml|toml|sh|cmd|bat|ps1|py)$/i
const MAX_BYTES = 1024 * 1024

function ipAllowed(ip, isTest) {
  const p = ip.split('.').map(Number)
  if (p.some((n) => n > 255)) return true // version numbers like 1.20.300.4 are not addresses
  if (p[0] === 127 || ip === '0.0.0.0' || ip === '255.255.255.255') return true
  if ((p[0] === 192 && p[1] === 0 && p[2] === 2) || (p[0] === 198 && p[1] === 51 && p[2] === 100) || (p[0] === 203 && p[1] === 0 && p[2] === 113)) return true // RFC 5737
  if (isTest && (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168))) return true
  if (isTest && ['169.254.169.254', '8.8.8.8', '1.1.1.1'].includes(ip)) return true
  return false
}

const readSet = (f) => (fs.existsSync(f) ? new Set(fs.readFileSync(f, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) : new Set())

export function loadLists(root) {
  const dir = path.join(root, '.leak-gate')
  return {
    denyCI: [...readSet(path.join(dir, 'denylist.sha256'))],
    denyCS: [...readSet(path.join(dir, 'denylist-cs.sha256'))],
    allow: readSet(path.join(dir, 'allow.txt')),
    // Public list of retired non-English command / tool / config names (EK 7: English names only, no aliases).
    legacyNames: readSet(path.join(dir, 'legacy-names.txt')),
    legacyExempt: [...readSet(path.join(dir, 'legacy-exempt.txt'))].map(globToRegExp),
    // False when the list file itself is missing: scan() then warns instead of silently switching the rule off.
    legacyConfigured: fs.existsSync(path.join(dir, 'legacy-names.txt')),
    devRoots: readSet(path.join(dir, 'dev-roots.sha256')),
  }
}

export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*' } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

function walk(root, dir = '', out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !SKIP_PATHS.has(rel)) walk(root, rel, out) } else out.push(rel)
  }
  return out
}

const skipped = (rel) => SKIP_PATHS.has(rel.split('/').slice(0, 2).join('/')) || rel.split('/').slice(0, -1).some((s) => SKIP_DIRS.has(s))

/**
 * Files to read. In a git work tree: what git would commit (tracked, plus untracked files that are not ignored), so
 * ignored local data is not a finding while a force-added file still is. Elsewhere (an export stage folder, a
 * tarball): every file. Falls back to the directory walk when git is not available.
 */
export function listFiles(root, env = process.env) {
  if (env.MCMATE_LEAK_GATE_WALK !== '1' && fs.existsSync(path.join(root, '.git'))) {
    try {
      const ls = (...a) => execFileSync('git', ['ls-files', '-z', ...a], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean)
      const files = [...new Set([...ls(), ...ls('-o', '--exclude-standard')])]
      return files.filter((f) => !skipped(f) && fs.existsSync(path.join(root, f))).sort()
    } catch { /* not a usable repository: read the folder */ }
  }
  return walk(root)
}

/** Folder names that follow a drive root on this line (see DEV_ROOT), with every `-` prefix of a flattened name. */
function devRootNames(line) {
  const out = []
  for (const re of DEV_ROOT) for (const m of line.matchAll(re)) out.push(m[1])
  for (const m of line.matchAll(DEV_ROOT_FLAT)) {
    const parts = m[1].split('-')
    for (let n = 1; n <= parts.length; n++) out.push(parts.slice(0, n).join('-'))
  }
  return out
}

const isTestFile = (rel) => /(^|\/)(test|tests|__tests__|fixtures?)\/|\.test\.[cm]?[jt]s$/i.test(rel)

/**
 * Scan one text. Returns findings without the matched value (except a 4-char prefix for secrets).
 * `lists.allowUsed` (a Set, optional) collects the allow.txt entries that exempted something.
 */
export function scanText(rel, text, lists, opts = {}) {
  const out = []
  const isTest = isTestFile(rel)
  const allowed = (m) => { const k = `${rel}:${sha(m)}`; if (!lists.allow.has(k)) return false; lists.allowUsed?.add(k); return true }
  const compound = (opts.env ?? process.env).MCMATE_LEAK_GATE_NO_COMPOUND !== '1'
  const denyCI = new Map(lists.denyCI.map((h, i) => [h, i + 1]))
  const denyCS = new Map(lists.denyCS.map((h, i) => [h, i + 1]))
  const devRoots = lists.devRoots ?? new Set()
  const checkLegacy = lists.legacyNames.size > 0 && CODE_EXT.test(rel) && !lists.legacyExempt.some((r) => r.test(rel))
  text.split(/\r?\n/).forEach((line, i) => {
    const at = `${rel}:${i + 1}`
    const plain = [] // spans the plain assignment rule matched (reported or allowed): not reported a second time below
    for (const [kind, re] of SECRET_PATTERNS) {
      for (const m of line.matchAll(re)) {
        if (kind === 'assignment') plain.push([m.index, m.index + m[0].length])
        if (!allowed(m[0])) out.push({ at, category: 'secret', kind, hint: `${m[0].slice(0, 4)}…` })
      }
    }
    if (compound) for (const c of credentialAssignments(line, rel, plain)) if (!allowed(c.match)) out.push({ at, category: 'secret', kind: c.kind, hint: c.hint })
    for (const [kind, re] of LOCAL_PATH) for (const m of line.matchAll(re)) if (!allowed(m[0])) out.push({ at, category: 'local-path', kind })
    if (devRoots.size) for (const name of new Set(devRootNames(line))) if (devRoots.has(sha(name.toLowerCase())) && !allowed(name)) out.push({ at, category: 'local-path', kind: 'dev-checkout-path' })
    for (const m of line.matchAll(IPV4)) if (!ipAllowed(m[0], isTest) && !allowed(m[0])) out.push({ at, category: 'network', kind: 'ipv4' })
    for (const m of line.matchAll(SNOWFLAKE)) if (!/^(\d)\1+$/.test(m[0]) && !allowed(m[0])) out.push({ at, category: 'discord-id', kind: 'snowflake' })
    for (const m of line.matchAll(EMAIL)) if (!EMAIL_OK.test(m[1]) && !allowed(m[0])) out.push({ at, category: 'email', kind: 'address' })
    for (const tok of line.match(/[\p{L}\p{N}._-]{3,}/gu) ?? []) {
      for (const t of new Set([tok, ...tok.split(/[._-]+/)])) {
        if (t.length < 3) continue
        const n = denyCI.get(sha(t.toLowerCase())) ?? denyCS.get(sha(t))
        if (n) out.push({ at, category: 'personal', kind: `denylist#${n}` })
      }
    }
    if (checkLegacy) for (const tok of line.match(/[A-Za-z_][\w-]*/g) ?? []) if (lists.legacyNames.has(tok)) out.push({ at, category: 'legacy-name', kind: tok })
  })
  return out
}

export function scan(root, opts = {}) {
  const lists = opts.lists ?? loadLists(root)
  const findings = []
  const warnings = []
  if (lists.legacyConfigured === false) warnings.push({ at: '.leak-gate/legacy-names.txt', category: 'config', kind: 'legacy-names-missing' })
  // Retired names are warnings unless the caller asks for errors (planned default from 0.2.0).
  const legacyAsError = (opts.legacy ?? 'warn') === 'error'
  const env = opts.env ?? process.env
  const used = new Set()
  const tracked = { ...lists, allowUsed: used }
  for (const rel of opts.files ?? listFiles(root, opts.env)) {
    if (rel.startsWith('.leak-gate/')) continue
    if (FORBIDDEN_FILE.test(rel)) { findings.push({ at: rel, category: 'file', kind: 'forbidden-path' }); continue }
    const full = path.join(root, rel)
    const size = fs.statSync(full).size
    if (size > MAX_BYTES) warnings.push({ at: rel, category: 'file', kind: 'large-file' })
    if (size > 4 * MAX_BYTES) continue
    if (!TEXT_EXT.test(rel)) {
      if (env.MCMATE_LEAK_GATE_EXT_ONLY === '1' || BINARY_EXT.test(rel)) continue
      // Unknown type: read it when it is small text; say so when it is not, so that it is a known gap and not a silent one.
      if (size > SNIFF_MAX_BYTES || !looksLikeText(full)) { warnings.push({ at: rel, category: 'file', kind: 'not-scanned' }); continue }
    }
    for (const f of scanText(rel, fs.readFileSync(full, 'utf8'), tracked, { env })) (f.category === 'legacy-name' && !legacyAsError ? warnings : findings).push(f)
  }
  // An allow.txt entry that exempted nothing is dead weight (the file moved or the fake value changed). Only judged
  // on a full scan: a caller that passes its own file list has not read the files the other entries belong to.
  if (!opts.files) for (const k of lists.allow) if (!used.has(k)) warnings.push({ at: '.leak-gate/allow.txt', category: 'allow', kind: 'unused-entry', entry: `${k.slice(0, k.lastIndexOf(':'))}:${k.slice(k.lastIndexOf(':') + 1, k.lastIndexOf(':') + 9)}` })
  return { findings, warnings }
}

/** No NUL byte in the first 8 KB: text for the purposes of this gate. */
function looksLikeText(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(8192)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    return !buf.subarray(0, n).includes(0)
  } finally { fs.closeSync(fd) }
}

export function makeDenylist(plainFile, root) {
  const lines = fs.readFileSync(plainFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  const ci = []
  const cs = []
  const roots = []
  for (const l of lines) {
    if (l.startsWith('root:')) roots.push(sha(l.slice(5).trim().toLowerCase()))
    else if (l.startsWith('cs:')) cs.push(sha(l.slice(3)))
    else ci.push(sha(l.toLowerCase()))
  }
  const dir = path.join(root, '.leak-gate')
  fs.mkdirSync(dir, { recursive: true })
  const head = '# sha256 hashes of private tokens; generated by tools/leak-gate.mjs --make-denylist. Do not add plain text.\n'
  fs.writeFileSync(path.join(dir, 'denylist.sha256'), head + [...new Set(ci)].sort().join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'denylist-cs.sha256'), head + [...new Set(cs)].sort().join('\n') + '\n')
  // `root:<folder>` lines are developer checkout folders. The file is only rewritten when the list has such lines, so
  // an older plain list without them cannot empty it by accident.
  if (roots.length) fs.writeFileSync(path.join(dir, 'dev-roots.sha256'), head + [...new Set(roots)].sort().join('\n') + '\n')
  return { ci: new Set(ci).size, cs: new Set(cs).size, ...(roots.length ? { roots: new Set(roots).size } : {}) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
  const root = path.resolve(opt('--root') ?? process.cwd())
  if (opt('--make-denylist')) {
    const r = makeDenylist(path.resolve(opt('--make-denylist')), root)
    console.log(`leak-gate: wrote ${r.ci} case-insensitive and ${r.cs} case-sensitive hashes`)
  } else {
    const r = scan(root, { legacy: args.includes('--legacy=error') ? 'error' : 'warn' })
    if (args.includes('--json')) console.log(JSON.stringify(r, null, 2))
    else {
      for (const f of r.findings) console.log(`${f.at}  ${f.category}  ${f.kind}${f.hint ? ` ${f.hint}` : ''}`)
      for (const w of r.warnings) console.log(`warn ${w.at}  ${w.category === 'legacy-name' ? 'legacy-name ' : ''}${w.kind}${w.entry ? ` ${w.entry}` : ''}`)
      console.log(`leak-gate: ${r.findings.length} findings, ${r.warnings.length} warnings`)
    }
    process.exitCode = r.findings.length ? 1 : 0
  }
}
