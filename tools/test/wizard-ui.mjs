// Görev 39: a scripted stand-in for tools/mcmate/ui.mjs, for wizard tests (no terminal).
// `replies` is consumed in order by select / autocomplete / confirm / text / password:
//   ENTER         keep the default (select: initialValue, confirm: initialValue, text: defaultValue, password: '')
//   CTRL_C        throw UiCancelled (as Ctrl+C does)
//   anything else the value (select: an option value; confirm: true/false; text/password: the typed string)
// A text/password value refused by `validate` is recorded in `errors` and the next reply is used (re-asked), like the
// real prompt. Every question and line is recorded in `log` ({ kind, message }), so tests can check texts and that a
// secret never appears in what the user sees.
import assert from 'node:assert/strict'
import { UiCancelled } from '../mcmate/ui.mjs'

export const ENTER = Symbol('enter')
export const CTRL_C = Symbol('ctrl-c')

export function scriptedUi(replies, { strict = true } = {}) {
  const log = []
  const errors = []
  const next = (kind, message) => {
    log.push({ kind, message })
    if (!replies.length) {
      if (strict) assert.fail(`unexpected ${kind}: ${message}`)
      throw new UiCancelled()
    }
    const r = replies.shift()
    if (r === CTRL_C) throw new UiCancelled()
    return r
  }
  const line = (kind) => (m = '') => { log.push({ kind, message: String(m) }) }
  const ui = {
    kind: 'scripted',
    log, errors,
    shown: () => log.map((l) => l.message).join('\n'),
    keys: null,
    setKeys(k) { ui.keys = k },
    intro: line('intro'), outro: line('outro'), say: line('say'), info: line('info'), warn: line('warn'), success: line('success'), error: line('error'),
    step: (label, title, desc) => log.push({ kind: 'step', message: `${label}: ${title}${desc ? `\n${desc}` : ''}` }),
    note: (body, title) => log.push({ kind: 'note', message: `${title ?? ''}\n${body}` }),
    link: (u) => u,
    async select({ message, options, initialValue }) {
      log.push({ kind: 'options', message: options.map((o) => `${o.label ?? o.value}${o.hint ? ` (${o.hint})` : ''}`).join(' | ') })
      const r = next('select', message)
      const v = r === ENTER ? (initialValue !== undefined ? initialValue : options[0].value) : r
      assert.ok(options.some((o) => o.value === v), `"${String(v)}" is not an option of: ${message}`)
      return v
    },
    async autocomplete(o) { return ui.select(o) },
    async confirm({ message, initialValue = true }) {
      const r = next('confirm', message)
      return r === ENTER ? initialValue : Boolean(r)
    },
    async text({ message, defaultValue, validate }) {
      for (;;) {
        const r = next('text', message)
        const v = r === ENTER ? (defaultValue !== undefined ? String(defaultValue) : '') : String(r).trim()
        const err = validate ? validate(v === '' && defaultValue !== undefined ? String(defaultValue) : v) : undefined
        if (!err) return v === '' && defaultValue !== undefined ? String(defaultValue) : v
        errors.push(err)
        log.push({ kind: 'error', message: err })
      }
    },
    async password({ message, validate }) {
      for (;;) {
        const r = next('password', message)
        const v = r === ENTER ? '' : String(r).trim()
        const err = validate ? validate(v) : undefined
        if (!err) return v
        errors.push(err)
        log.push({ kind: 'error', message: err })
      }
    },
    spinner: () => ({ start: line('spinner'), stop: line('spinner'), error: line('spinner') }),
    progress: () => ({ update: (st) => log.push({ kind: 'progress', message: JSON.stringify(st) }), stop: line('progress'), fail: line('progress') }),
    async ask(q, def) { return ui.text({ message: q, defaultValue: def }) },
    async secret(q) { return ui.password({ message: q }) },
    close() {},
  }
  return ui
}

/** A fetch that answers the provider model list endpoints: `keys` = valid keys; anything else gets 401. */
export function fakeProviderFetch({ keys = [], models = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'], calls = [] } = {}) {
  return async (url, init = {}) => {
    const h = init.headers ?? {}
    const key = h['x-api-key'] ?? String(h.Authorization ?? '').replace(/^Bearer /, '')
    calls.push({ url: String(url), hasKey: Boolean(key) })
    const ok = keys.includes(key)
    return {
      status: ok ? 200 : 401,
      ok,
      json: async () => (ok ? { data: models.map((id) => ({ id })) } : { error: 'invalid x-api-key' }),
    }
  }
}
