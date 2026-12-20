// Tiny i18n loader for the mcmate CLI and setup wizard (TASARIM §5, §5.0).
// Locale files: <root>/locales/<lang>.json, flat `key -> template` with `{var}` placeholders, no ICU, no dependencies.
// Missing keys fall back to English; a key missing everywhere is returned as the key itself (visible, never a crash).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_LANGUAGE = 'en'
export const LOCALES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'locales')

const cache = new Map()
/** Locale names are language codes only (A35-4: no path segments reach path.join). */
export const LANGUAGE_CODE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/

/** Reads one locale file; a missing or unreadable file, or a name that is not a language code, is an empty table. */
export function loadLocale(lang, dir = LOCALES_DIR) {
  if (!LANGUAGE_CODE.test(String(lang))) return {}
  const file = path.join(dir, `${lang}.json`)
  if (cache.has(file)) return cache.get(file)
  let table = {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) table = raw
  } catch {}
  cache.set(file, table)
  return table
}

/** Languages that have a locale file. */
export function availableLanguages(dir = LOCALES_DIR) {
  try {
    return fs.readdirSync(dir).filter((f) => /^[a-z]{2,3}(-[A-Za-z]{2,4})?\.json$/.test(f)).map((f) => f.slice(0, -5)).sort()
  } catch {
    return [DEFAULT_LANGUAGE]
  }
}

/** Replaces `{name}` with vars.name; unknown placeholders stay as written. */
export function format(template, vars = {}) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m))
}

/**
 * Picks the interface language: explicit value (--lang), then MCMATE_LANG, then the settings file's `language`, else
 * English. Görev 38 EK: only an explicit choice gives another language; the operating system language
 * (LANG, LC_*, the Windows display language) is not used, so a Turkish Windows without settings sees English.
 * Only languages with a locale file are returned.
 */
export function detectLanguage({ explicit, env = process.env, configLanguage, dir = LOCALES_DIR } = {}) {
  const have = new Set(availableLanguages(dir))
  const norm = (v) => String(v || '').trim().toLowerCase().split(/[-_.]/)[0]
  for (const c of [explicit, env.MCMATE_LANG, configLanguage]) {
    const l = norm(c)
    if (l && have.has(l)) return l
  }
  return DEFAULT_LANGUAGE
}

/** Returns a translator bound to one language: t(key, vars). */
export function createI18n(lang = DEFAULT_LANGUAGE, dir = LOCALES_DIR) {
  if (!LANGUAGE_CODE.test(String(lang))) lang = DEFAULT_LANGUAGE
  const primary = loadLocale(lang, dir)
  const fallback = lang === DEFAULT_LANGUAGE ? primary : loadLocale(DEFAULT_LANGUAGE, dir)
  const t = (key, vars) => {
    const tpl = primary[key] ?? fallback[key]
    return tpl === undefined ? key : format(tpl, vars)
  }
  t.lang = lang
  t.has = (key) => primary[key] !== undefined || fallback[key] !== undefined
  return t
}
