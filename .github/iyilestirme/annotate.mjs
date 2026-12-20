#!/usr/bin/env node
// Step wrapper for the temporary iyilestirme workflow (Task 31). On the branch it lives at
// .github/iyilestirme/annotate.mjs; it never goes to main.
//
//   node .github/iyilestirme/annotate.mjs "<step title>" "<shell command>"
//
// Runs the command through the shell, streams its output unchanged (the log stays complete), and when it fails
// writes GitHub annotations that can be read without signing in (check-runs/<job>/annotations):
//   - one summary `::error` first (how many tests failed and their names, or the exit code),
//   - then one `::error` per failing test (node --test spec or TAP output): its name, file and first lines,
//   - for a command that is not a test run: the last error-looking lines of its output.
// GitHub keeps 10 error annotations per step and 50 per job, so at most 10 are written. A command that prints its
// own `::error` lines (scripts/npm-pack.mjs, scripts/package-smoke.mjs) gets only the summary. Nothing is written
// for a passing step except an optional `::notice` with the duration (--notice).
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_ANNOTATIONS = 10
const MAX_LINES = 12

export const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
export const escapeProp = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
const cleanName = (s) => s.replace(/\s*\(\d+(?:\.\d+)?m?s\)\s*$/, '').trim()
const isStack = (l) => /^\s*at\s/.test(l)
const isInternal = (l) => /node:internal|node_modules[\\/]/.test(l)

/**
 * Failing tests in node --test output. Prefers the "✖ failing tests:" section of the spec reporter (leaf tests
 * only, with "test at <file>:<line>" and the error); falls back to every ✖ line; understands TAP ("not ok").
 * Returns [{ name, location, lines }].
 */
export function parseTestFailures(text) {
  const lines = stripAnsi(text).replace(/\r/g, '').split('\n')
  const out = []
  // `npm test` runs several test processes: every one may print its own "failing tests" section.
  if (lines.some((l) => /^\s*✖ failing tests:\s*$/.test(l))) {
    let inSection = false
    let cur = null
    let location = ''
    for (const l of lines) {
      if (/^\s*✖ failing tests:\s*$/.test(l)) { inSection = true; cur = null; location = ''; continue }
      if (!inSection) continue
      const at = /^test at (.+)$/.exec(l)
      if (at) { location = at[1].trim(); cur = null; continue }
      const x = /^✖ (.+)$/.exec(l)
      if (x) {
        cur = { name: cleanName(x[1]), location, lines: [] }
        location = ''
        out.push(cur)
        continue
      }
      if (!l.trim()) continue
      // A line at column 0 that is neither "test at" nor "✖" ends the section (the next command's output).
      if (/^\S/.test(l)) { inSection = false; cur = null; continue }
      if (!cur) continue
      if (isStack(l)) {
        if (!isInternal(l) && !cur.lines.some(isStack)) cur.lines.push(l.trim())
        continue
      }
      if (/^\s*(generatedMessage|code|actual|expected|operator|diff):|^\s*[{}]\s*$/.test(l)) continue
      if (cur.lines.length < MAX_LINES) cur.lines.push(l.trim())
    }
    return out
  }
  // TAP: "not ok 3 - name" followed by an indented YAML block.
  for (let i = 0; i < lines.length; i++) {
    const tap = /^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(lines[i])
    if (tap) {
      const cur = { name: cleanName(tap[1]), location: '', lines: [] }
      for (let j = i + 1; j < lines.length && !/^\s*(?:not )?ok \d+/.test(lines[j]); j++) {
        const m = /^\s*(error|location|failureType):\s*(.*)$/.exec(lines[j])
        if (m && m[2] && m[2] !== '|-') cur.lines.push(`${m[1]}: ${m[2].replace(/^'|'$/g, '')}`)
        else if (/^\s{6,}\S/.test(lines[j]) && cur.lines.length < MAX_LINES && !isStack(lines[j])) cur.lines.push(lines[j].trim())
      }
      // Parent tests fail when a subtest fails; keep only tests whose error is their own.
      if (!cur.lines.some((l) => /subtests? failed|tests? failed/i.test(l))) out.push(cur)
    }
  }
  if (out.length) return out
  // Spec reporter without the summary section (interrupted run): every ✖ line that is not a parent of another.
  for (let i = 0; i < lines.length; i++) {
    const x = /^(\s*)✖ (.+)$/.exec(lines[i])
    if (!x) continue
    const name = cleanName(x[2])
    const detail = []
    for (let j = i + 1; j < lines.length && detail.length < MAX_LINES && /^\s+\S/.test(lines[j]) && !/✔|✖|▶/.test(lines[j]); j++) if (!isStack(lines[j])) detail.push(lines[j].trim())
    if (!out.some((o) => o.name === name)) out.push({ name, location: '', lines: detail })
  }
  return out
}

/** `ℹ fail N` (spec) or `# fail N` (TAP), summed over every test run in the output. */
export function failCount(text) {
  let n = 0
  let seen = false
  for (const m of stripAnsi(text).matchAll(/^\s*(?:ℹ|#) fail (\d+)\s*$/gm)) { n += Number(m[1]); seen = true }
  return seen ? n : null
}

/** The last error-looking lines of a failed command that is not a test run. */
export function errorTail(text, n = MAX_LINES) {
  const lines = stripAnsi(text).replace(/\r/g, '').split('\n').filter((l) => l.trim() && !l.startsWith('::'))
  const errs = lines.filter((l) => /error|ERR!|fail|not found|cannot|missing|denied|✖/i.test(l) && !isStack(l))
  const pick = errs.length ? errs.slice(-n) : lines.slice(-n)
  return pick.map((l) => l.trimEnd())
}

/** Annotation lines for a failed step (at most 10). */
export function annotationsFor(title, output, code) {
  const own = (output.match(/^::error\b/gm) ?? []).length
  const failures = parseTestFailures(output)
  const count = failCount(output)
  const out = []
  if (failures.length) {
    // The runner's own count includes parent tests and suites that fail because a subtest failed.
    const total = failures.length
    const names = failures.map((f) => `- ${f.name}${f.location ? ` (${f.location})` : ''}`)
    out.push(`::error title=${escapeProp(`${title}: ${total} failing test${total === 1 ? '' : 's'}${count && count !== total ? ` (runner count ${count} with parents)` : ''}`)}::${escapeData(names.slice(0, 40).join('\n') + (names.length > 40 ? `\n… ${names.length - 40} more` : ''))}`)
    for (const f of failures.slice(0, MAX_ANNOTATIONS - 1)) {
      out.push(`::error title=${escapeProp(`${title}: ${f.name}`.slice(0, 250))}::${escapeData([f.location ? `at ${f.location}` : '', ...f.lines].filter(Boolean).slice(0, MAX_LINES).join('\n'))}`)
    }
  } else if (own) {
    out.push(`::error title=${escapeProp(`${title}: exit ${code}`)}::${escapeData(`${own} error annotation(s) above from the command itself`)}`)
  } else {
    out.push(`::error title=${escapeProp(`${title}: exit ${code}`)}::${escapeData(errorTail(output).join('\n') || '(no output)')}`)
  }
  return out.slice(0, MAX_ANNOTATIONS)
}

async function main(argv) {
  const notice = argv.includes('--notice')
  const args = argv.filter((a) => a !== '--notice')
  const [title, command] = args
  if (!title || !command) {
    console.error('usage: node annotate.mjs "<step title>" "<shell command>" [--notice]')
    return 2
  }
  const t0 = Date.now()
  const chunks = []
  let size = 0
  const keep = (b) => {
    chunks.push(b)
    size += b.length
    while (size > 64 * 1024 * 1024 && chunks.length > 1) size -= chunks.shift().length
  }
  const code = await new Promise((resolve) => {
    const child = spawn(command, { shell: true, stdio: ['inherit', 'pipe', 'pipe'], env: process.env })
    child.stdout.on('data', (b) => { process.stdout.write(b); keep(b) })
    child.stderr.on('data', (b) => { process.stderr.write(b); keep(b) })
    child.on('error', (e) => { keep(Buffer.from(`spawn error: ${e.message}\n`)); resolve(127) })
    child.on('close', (c, sig) => resolve(c ?? (sig ? 128 : 1)))
  })
  const secs = ((Date.now() - t0) / 1000).toFixed(0)
  if (code === 0) {
    if (notice) console.log(`::notice title=${escapeProp(title)}::${escapeData(`passed in ${secs} s`)}`)
    return 0
  }
  const output = Buffer.concat(chunks).toString('utf8')
  for (const l of annotationsFor(`${title} (${process.env.RUNNER_OS ?? process.platform}, node ${process.versions.node.split('.')[0]})`, output, code)) console.log(l)
  return code
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}
