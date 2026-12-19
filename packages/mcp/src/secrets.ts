// Never let a session token, refresh token or password reach a log, an event
// or an MCP result. Masking is applied to every string that leaves the
// connection layer; it is pattern based, so it also catches tokens embedded in
// library error messages.

import { AUTH_SECRET_COMMAND_NAMES, COMMAND_NAMESPACE, authCommandAlternation } from './auth-commands.js'

const jwtLike = /\bey[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g
const longEyToken = /\bey[A-Za-z0-9_-]{24,}/g
// Microsoft live/XBL tokens and refresh tokens (e.g. "M.C5xx_BAY.2.U.<...>", "EwB...").
const msaToken = /\bM\.[A-Z0-9]{2,}_[A-Z0-9]+\.[A-Za-z0-9!*$._-]{10,}/g
const ewToken = /\bEw[A-Za-z0-9+/=_-]{40,}/g
const bearer = /\b(Bearer|XBL3\.0 x=[^;\s]*;)\s*[A-Za-z0-9._~+/=-]{8,}/gi
// Gorev 20 A46(1): api keys and the mcmate hub/cancel keys (x-mcmate-event-key, x-mcmate-cancel-key; Gorev 31: the
// older header names x-mcai-olay, x-mcai-iptal) too.
const keyValue = /(["']?(?:access_?token|refresh_?token|id_?token|accessToken|clientToken|session(?:_?id)?|password|passwd|pass|şifre|sifre|token|authorization|x-xbl-contract-version|userhash|uhs|secret|api_?key|x-api-key|x-mcmate-(?:event|cancel)-key|x-mcai-(?:olay|iptal))["']?\s*[:=]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s,;}&]+|[^\s,;}&]+)/gi
// Same command list as the chat guard (auth-commands.ts), with an optional `/plugin:` namespace.
const loginCommand = new RegExp(String.raw`(\/${COMMAND_NAMESPACE}(?:${authCommandAlternation(AUTH_SECRET_COMMAND_NAMES)})\s+)(\S+)(\s+\S+)?`, 'gi')

export function maskSecrets(input: unknown): string {
  let text = typeof input === 'string' ? input : input instanceof Error ? input.message : safeString(input)
  text = text.replace(bearer, (_match, scheme: string) => `${scheme} ***`)
  text = text.replace(keyValue, (_match, key: string) => `${key}***`)
  text = text.replace(jwtLike, 'ey***')
  text = text.replace(longEyToken, 'ey***')
  text = text.replace(msaToken, 'M.***')
  text = text.replace(ewToken, 'Ew***')
  text = text.replace(loginCommand, (_match, command: string, _first: string, second?: string) => `${command}***${second ? ' ***' : ''}`)
  return text
}

function safeString(value: unknown): string {
  if (value == null) return String(value)
  if (typeof value === 'object') {
    try { return JSON.stringify(value) } catch { return String(value) }
  }
  return String(value)
}

let consoleMasked = false

/** Route console output through maskSecrets (idempotent). */
export function installConsoleMasking(target: Console = console): void {
  if (consoleMasked && target === console) return
  if (target === console) consoleMasked = true
  for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
    const original = target[method].bind(target)
    target[method] = (...args: unknown[]) => original(...args.map((arg) => {
      if (typeof arg === 'string') return maskSecrets(arg)
      if (arg instanceof Error) return maskSecrets(arg.stack ?? arg.message)
      if (arg && typeof arg === 'object') return maskSecrets(arg)
      return arg
    }))
  }
}
