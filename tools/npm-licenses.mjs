#!/usr/bin/env node
// Prints a Markdown section listing production npm dependencies (name, version, license) from package-lock.json.
// Exits 1 when any listed package has an unknown or empty license.
// Usage: node tools/npm-licenses.mjs [package-lock.json] > npm-licenses.md
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

function licenseOf(entry) {
  const l = entry.license ?? entry.licenses
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : x?.type)).filter(Boolean).join(' OR ')
  if (l && typeof l === 'object') return String(l.type ?? '')
  return typeof l === 'string' ? l.trim() : ''
}

// Packages that declare no license field but whose terms are stated in THIRD_PARTY_NOTICES.md (section D).
const DECLARED = [[/^@anthropic-ai\/claude-agent-sdk(-|$)/, 'Proprietary (Anthropic PBC; see section D)']]

const UNKNOWN = /^(unknown|unlicensed|see license in .*|none)?$/i

/** @returns {{ rows: {name:string,version:string,license:string}[], unknown: string[] }} */
export function collect(lock) {
  const seen = new Map()
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key || entry.dev || entry.link || !key.includes('node_modules/')) continue
    const name = entry.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length)
    const version = entry.version ?? ''
    seen.set(`${name}@${version}`, { name, version, license: (UNKNOWN.test(licenseOf(entry)) ? '' : licenseOf(entry)) || (DECLARED.find(([re]) => re.test(name))?.[1] ?? '') })
  }
  const rows = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
  return { rows, unknown: rows.filter((r) => UNKNOWN.test(r.license)).map((r) => `${r.name}@${r.version}`) }
}

export function render(rows) {
  const esc = (s) => s.replace(/\|/g, '\\|')
  return ['## G. Full npm dependency list', '', 'Production dependencies from `package-lock.json` (development-only packages are not listed).', '',
    '| Package | Version | License |', '| --- | --- | --- |',
    ...rows.map((r) => `| ${esc(r.name)} | ${esc(r.version)} | ${esc(r.license || 'UNKNOWN')} |`), ''].join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? 'package-lock.json'
  const { rows, unknown } = collect(JSON.parse(fs.readFileSync(file, 'utf8')))
  process.stdout.write(render(rows))
  if (unknown.length) { console.error(`unknown or empty license: ${unknown.join(', ')}`); process.exit(1) }
}
