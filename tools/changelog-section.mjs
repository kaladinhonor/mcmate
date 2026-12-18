#!/usr/bin/env node
// Prints the CHANGELOG.md section for one version (Keep a Changelog 1.1.0 layout), for release notes.
// Usage: node tools/changelog-section.mjs 0.1.0 [CHANGELOG.md] [--require-released]
// --require-released (used by the release workflow) refuses to cut notes from a changelog that is not ready:
// entries still under [Unreleased] (they would be missing from the notes), a version heading without a date
// ("## [0.1.0] - unreleased"), an empty section or a "<!-- pending" marker left in it.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const headingRe = (version) => new RegExp(`^## \\[?${escapeRe(version)}\\]?(\\s|$)`)

function bounds(lines, version) {
  const start = lines.findIndex((l) => headingRe(version).test(l))
  if (start < 0) return null
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l))
  if (end < 0) end = lines.length
  return { start, end }
}

export function changelogSection(text, version) {
  const lines = text.split(/\r?\n/)
  const b = bounds(lines, version)
  if (!b) return null
  return lines.slice(b.start + 1, b.end).filter((l) => !/^\[[^\]]+\]:\s*\S+/.test(l)).join('\n').trim()
}

/** Reasons why `version` cannot be released from this changelog (empty list = ready). */
export function releaseProblems(text, version) {
  const lines = text.split(/\r?\n/)
  const out = []
  const b = bounds(lines, version)
  if (!b) return [`version ${version} has no section`]
  if (!/\s-\s\d{4}-\d{2}-\d{2}\s*$/.test(lines[b.start])) out.push(`the ${version} heading has no release date (expected "## [${version}] - YYYY-MM-DD")`)
  const body = changelogSection(text, version)
  if (!body.split('\n').some((l) => /^\s*[-*] \S/.test(l))) out.push(`the ${version} section has no entries`)
  if (/<!--\s*pending\b/i.test(body)) out.push(`the ${version} section still has a "<!-- pending" marker`)
  const unreleased = changelogSection(text, 'Unreleased')
  if (unreleased && unreleased.split('\n').some((l) => /^\s*[-*] \S/.test(l))) out.push('[Unreleased] still has entries: move them under the version being released')
  return out
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const strict = args.includes('--require-released')
  const [version, file = 'CHANGELOG.md'] = args.filter((a) => !a.startsWith('--'))
  if (!version) { console.error('usage: changelog-section.mjs <version> [CHANGELOG.md] [--require-released]'); process.exit(2) }
  const text = fs.readFileSync(file, 'utf8')
  const s = changelogSection(text, version)
  if (s === null) { console.error(`version ${version} not found in ${file}`); process.exit(1) }
  if (strict) {
    const problems = releaseProblems(text, version)
    if (problems.length) { for (const p of problems) console.error(`${file}: ${p}`); process.exit(1) }
  }
  console.log(s)
}
