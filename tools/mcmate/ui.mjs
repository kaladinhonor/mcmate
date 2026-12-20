// Terminal UI of `mcmate setup` and the first-run offer (Görev 39).
//
// One small interface, two implementations:
//   clack   @clack/prompts (arrow-key lists, single-key yes/no, a password field that shows one mask character per
//           typed or pasted character and stays masked after Enter, spinner, progress bar). Chosen after comparing
//           @clack/prompts, @inquirer/prompts, enquirer and prompts (report of Görev 39).
//   line    node:readline only: numbered lists, "Y/n" lines and a masked password line. Used when @clack/prompts is
//           not installed (a checkout without `npm install`) and as a reference for the scripted test UI.
// Both throw UiCancelled on Ctrl+C (or Esc in a list); the wizard then exits without writing anything.
// Colours follow node:util styleText, which drops them for NO_COLOR, FORCE_COLOR=0 and non-terminal output.
import readline from 'node:readline'
import { styleText } from 'node:util'
import { mayBeKey } from './key-check.mjs'

/** Ctrl+C / Esc in a prompt. */
export class UiCancelled extends Error {
  constructor() {
    super('cancelled')
    this.name = 'UiCancelled'
  }
}

const color = (fmt, s, stream) => {
  try { return styleText(fmt, s, { stream }) } catch { return s }
}

/** "1.5 MB" style size. */
export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '?'
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1048576).toFixed(1)} MB`
}

/**
 * One progress line: "42% · 31.0 / 73.4 MB · 4.2 MB/s · 10 s left" (total unknown: "31.0 MB · 4.2 MB/s").
 * `t(key, vars)` gives the words ("left"); without it English is used.
 */
export function formatProgress({ done = 0, total = 0, rate = 0, label = '', unit } = {}, t = null) {
  const parts = []
  if (unit === 'count') return `${total > 0 ? `${Math.min(100, Math.floor((done / total) * 100))}% · ${done}/${total}` : done}${label ? ` · ${label}` : ''}`
  if (total > 0) {
    parts.push(`${Math.min(100, Math.floor((done / total) * 100))}%`)
    parts.push(`${formatBytes(done).replace(/ MB$/, '')} / ${formatBytes(total)}`)
  } else parts.push(formatBytes(done))
  if (rate > 0) parts.push(`${formatBytes(rate)}/s`)
  if (total > 0 && rate > 0 && done < total) {
    const s = Math.max(1, Math.round((total - done) / rate))
    const left = s >= 90 ? `${Math.round(s / 60)} min` : `${s} s`
    parts.push(t ? t('ui.progress.left', { time: left }) : `${left} left`)
  }
  return `${label ? `${label} · ` : ''}${parts.join(' · ')}`
}

/** Can this terminal show OSC 8 links? Windows Terminal, VS Code, iTerm2, WezTerm, kitty, VTE. Legacy consoles: no. */
export function supportsLinks(env = process.env, stream = process.stdout) {
  if (env.MCMATE_LINKS === '1') return true
  if (env.MCMATE_LINKS === '0' || !stream?.isTTY) return false
  if (env.WT_SESSION || env.VTE_VERSION || env.KITTY_WINDOW_ID || env.WEZTERM_PANE) return true
  return ['vscode', 'iTerm.app', 'WezTerm', 'ghostty'].includes(env.TERM_PROGRAM ?? '')
}

/** A clickable link where the terminal supports OSC 8, else the plain URL (most terminals still make it clickable). */
export function hyperlink(url, text = url, { env = process.env, stream = process.stdout } = {}) {
  if (!supportsLinks(env, stream)) return text === url ? url : `${text} (${url})`
  return `\u001b]8;;${url}\u0007${text}\u001b]8;;\u0007`
}

let clackCache
/** @clack/prompts + @clack/core, or null when they are not installed. */
export async function loadClack() {
  if (clackCache !== undefined) return clackCache
  try {
    const [prompts, core] = await Promise.all([import('@clack/prompts'), import('@clack/core')])
    clackCache = { prompts, core }
  } catch {
    clackCache = null
  }
  return clackCache
}

/**
 * The UI for an interactive terminal. `yesKeys` / `noKeys`: extra single keys for yes/no (Turkish: e / h; y / n always
 * work). `kind: 'line'` forces the readline UI.
 */
export async function createUi({ input = process.stdin, output = process.stdout, env = process.env, kind } = {}) {
  const clack = kind === 'line' ? null : await loadClack()
  return clack ? clackUi(clack, { input, output, env }) : lineUi({ input, output, env })
}

/** Output-only UI for a run without a terminal (`mcmate voice install --yes` in a script): plain lines, no questions. */
export function printUi({ out, err = out }) {
  const ui = {
    kind: 'print',
    setKeys() {}, intro() {}, outro: (s) => out(s), step: (l, title) => out(`${l}: ${title}`), link: (u) => u,
    say: (s = '') => out(s), info: (s) => out(s), warn: (s) => err(s), success: (s) => out(s), error: (s) => err(s),
    note: (body, title) => { if (title) out(title); out(String(body)) },
    async confirm() { throw new UiCancelled() }, async select() { throw new UiCancelled() }, async text() { throw new UiCancelled() }, async password() { throw new UiCancelled() },
    spinner: () => ({ start: (m) => out(m), stop: (m) => out(m), error: (m) => err(m) }),
    progress({ t } = {}) {
      let last = 0
      return {
        update(st) { const now = Date.now(); if (now - last > 5000) { last = now; out(formatProgress(st, t)) } },
        stop: (m) => out(m), fail: (m) => err(m),
      }
    },
    close() {},
  }
  return ui
}

// ---------------------------------------------------------------- clack

function clackUi({ prompts: p, core }, { input, output, env }) {
  const common = { input, output }
  const done = (v) => {
    if (p.isCancel(v)) throw new UiCancelled()
    return v
  }
  let keys = { yes: ['y'], no: ['n'] }
  let opened = false
  // clack's log lines do not wrap: a long sentence would run past the frame line on a narrow console. Wrap to the
  // width that is left after the "│  " prefix (clack's own ANSI- and link-aware wrapper).
  const fit = (text) => String(text ?? '').split('\n')
    .map((line) => (core.wrapTextWithPrefix ? core.wrapTextWithPrefix(output, line, '   ', '', '').split('\n').map((l) => l.replace(/^ {3}/, '')).join('\n') : line))
    .join('\n')
  const ui = {
    kind: 'clack',
    setKeys(k) { keys = { yes: ['y', ...(k?.yes ?? [])], no: ['n', ...(k?.no ?? [])] } },
    // One frame per run: the first-run offer opens it, the wizard that follows only adds its title.
    intro(title) {
      if (opened) return p.log.message(color(['bold'], title, output), common)
      opened = true
      p.intro(color(['bold'], title, output), common)
    },
    outro(text) { p.outro(text, common) },
    step(label, title, desc) {
      p.log.step(`${color(['bold', 'cyan'], `${label}: ${title}`, output)}${desc ? `\n${color('dim', fit(desc), output)}` : ''}`, common)
    },
    link: (url, text) => hyperlink(url, text, { env, stream: output }),
    say(line = '') { p.log.message(fit(line), { ...common, symbol: color('gray', '│', output) }) },
    info(line) { p.log.info(fit(line), common) },
    warn(line) { p.log.warn(fit(line), common) },
    success(line) { p.log.success(fit(line), common) },
    error(line) { p.log.error(fit(line), common) },
    note(body, title) { p.note(body, title, { ...common, format: (l) => l }) },
    async select({ message, options, initialValue, maxItems }) {
      return done(await p.select({ ...common, message, options, initialValue, maxItems: maxItems ?? 12 }))
    },
    async autocomplete({ message, options, initialValue, placeholder, maxItems }) {
      return done(await p.autocomplete({ ...common, message, options, initialValue, placeholder, maxItems: maxItems ?? 10 }))
    },
    async confirm({ message, initialValue = true, yesLabel, noLabel }) {
      return done(await confirmPrompt({ p, core, input, output, message, initialValue, yesLabel, noLabel, keys }))
    },
    async text({ message, placeholder, defaultValue, validate, maskIf }) {
      // A name field where a key may be pasted by mistake: the value is masked while it looks like a key.
      if (maskIf) {
        const v = done(await maskedTextPrompt({ p, core, input, output, message, defaultValue, maskIf }))
        const s = String(v ?? '').trim()
        return s === '' && defaultValue !== undefined ? String(defaultValue) : s
      }
      const v = done(await p.text({
        ...common, message, placeholder: placeholder ?? (defaultValue ? String(defaultValue) : undefined), defaultValue: defaultValue !== undefined ? String(defaultValue) : undefined,
        validate: validate ? (raw) => validate(String(raw ?? '').trim() || (defaultValue !== undefined ? String(defaultValue) : '')) : undefined,
      }))
      const s = String(v ?? '').trim()
      return s === '' && defaultValue !== undefined ? String(defaultValue) : s
    },
    async password({ message, validate }) {
      const v = done(await p.password({ ...common, message, validate: validate ? (raw) => validate(String(raw ?? '').trim()) : undefined }))
      return String(v ?? '').trim()
    },
    spinner() {
      const s = p.spinner({ output })
      return { start: (m) => s.start(m), stop: (m) => s.stop(m), error: (m) => s.error(m) }
    },
    progress({ t } = {}) {
      let bar = null
      let last = 0
      return {
        update(st) {
          const total = st.total > 0 ? st.total : 0
          if (!bar) { bar = p.progress({ output, max: total > 0 ? total : 100, style: 'heavy' }); bar.start(formatProgress(st, t)) }
          const pos = total > 0 ? st.done : Math.min(99, last + 1)
          bar.advance(Math.max(0, pos - last), formatProgress(st, t))
          last = pos
        },
        stop(msg) { if (bar) bar.stop(msg); else p.log.success(msg, common) },
        fail(msg) { if (bar) bar.error(msg); else p.log.error(msg, common) },
      }
    },
    // Compatibility with the line prompter (first-run offer, overwrite question).
    async ask(question, def) {
      return ui.text({ message: question, defaultValue: def })
    },
    async secret(question) { return ui.password({ message: question }) },
    close() {},
  }
  return ui
}

/** A prompt title wrapped to the console width, the frame line kept on every line (clack's wrapper when present). */
function wrapMessage(core, output, message, prefix, first) {
  return core.wrapTextWithPrefix ? core.wrapTextWithPrefix(output, message, prefix, first) : `${first}${message}`
}

/** Yes/no with one key: y/n (and the language's own keys, e.g. e/h), Enter = the default, arrows switch. */
function confirmPrompt({ p, core, input, output, message, initialValue, yesLabel = 'Yes', noLabel = 'No', keys }) {
  const bar = (c) => color(c, '│', output)
  const prompt = new core.ConfirmPrompt({
    input, output, initialValue,
    render() {
      const head = `${bar('gray')}\n${wrapMessage(core, output, message, `${bar('gray')}  `, `${p.symbol(this.state)}  `)}\n`
      const value = this.value ? yesLabel : noLabel
      if (this.state === 'submit') return `${head}${bar('gray')}  ${color('dim', value, output)}`
      if (this.state === 'cancel') return `${head}${bar('gray')}  ${color(['strikethrough', 'dim'], value, output)}\n${bar('gray')}`
      const on = (label, active) => (active ? `${color('green', p.S_RADIO_ACTIVE, output)} ${label}` : color('dim', `${p.S_RADIO_INACTIVE} ${label}`, output))
      const hint = color('dim', `(${keys.yes[keys.yes.length - 1].toUpperCase()}/${keys.no[keys.no.length - 1]}, Enter = ${initialValue ? yesLabel : noLabel})`, output)
      return `${head}${bar('cyan')}  ${on(yesLabel, this.value)} ${color('dim', '/', output)} ${on(noLabel, !this.value)}  ${hint}\n${color('cyan', '└', output)}\n`
    },
  })
  prompt.on('key', (ch) => {
    const c = String(ch ?? '').toLowerCase()
    if (!c || c === 'y' || c === 'n') return
    if (keys.yes.includes(c)) prompt.emit('confirm', true)
    else if (keys.no.includes(c)) prompt.emit('confirm', false)
  })
  return prompt.prompt()
}

/** Text field that shows "••••" instead of the typed value while `maskIf(value)` is true (a key in a name field). */
function maskedTextPrompt({ p, core, input, output, message, defaultValue, maskIf }) {
  const bar = (c) => color(c, '│', output)
  const shown = (self, cursor) => {
    const raw = String(self.userInput ?? '')
    // Görev 40 (E01): also masked as soon as it starts like a key (AIza…, sk-…), not only once it is complete.
    if (raw && (maskIf(raw) || mayBeKey(raw))) return '•'.repeat(Math.min(raw.length, 40))
    if (!raw && defaultValue) return color('dim', String(defaultValue), output)
    return cursor ? self.userInputWithCursor : raw
  }
  const prompt = new core.TextPrompt({
    input, output, defaultValue: defaultValue !== undefined ? String(defaultValue) : undefined,
    render() {
      const head = `${bar('gray')}\n${wrapMessage(core, output, message, `${bar('gray')}  `, `${p.symbol(this.state)}  `)}\n`
      if (this.state === 'submit') return `${head}${bar('gray')}  ${color('dim', shown(this, false), output)}`
      if (this.state === 'cancel') return `${head}${bar('gray')}  ${color(['strikethrough', 'dim'], shown(this, false), output)}\n${bar('gray')}`
      return `${head}${bar('cyan')}  ${shown(this, true)}\n${color('cyan', '└', output)}\n`
    },
  })
  return prompt.prompt()
}

// ---------------------------------------------------------------- readline (no dependency)

function lineUi({ input, output, env }) {
  const rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) })
  let masked = false
  let typed = 0
  const origWrite = rl._writeToOutput?.bind(rl)
  if (origWrite) {
    rl._writeToOutput = (s) => {
      if (!masked) return origWrite(s)
      // Show one '*' per typed or pasted character; the prompt text itself is written before masking starts.
      if (/\r|\n/.test(s)) return origWrite(s)
      const now = rl.line.length
      if (now > typed) output.write('*'.repeat(now - typed))
      else if (now < typed) output.write('\b \b'.repeat(typed - now))
      typed = now
    }
  }
  let pendingReject = null
  rl.on('SIGINT', () => { const r = pendingReject; pendingReject = null; if (r) r(new UiCancelled()) })
  rl.on('close', () => { const r = pendingReject; pendingReject = null; if (r) r(new UiCancelled()) })
  const question = (q) => new Promise((resolve, reject) => {
    pendingReject = reject
    rl.question(q, (a) => { pendingReject = null; resolve(a) })
  })
  const w = (s) => output.write(`${s}\n`)
  let keys = { yes: ['y'], no: ['n'] }
  const ui = {
    kind: 'line',
    setKeys(k) { keys = { yes: ['y', 'yes', ...(k?.yes ?? [])], no: ['n', 'no', ...(k?.no ?? [])] } },
    intro(title) { w(`\n${color('bold', title, output)}`) },
    outro(text) { w(`\n${text}\n`) },
    step(label, title, desc) { w(`\n${color(['bold', 'cyan'], `${label}: ${title}`, output)}`); if (desc) w(color('dim', desc, output)) },
    link: (url, text) => hyperlink(url, text, { env, stream: output }),
    say(line = '') { w(line) },
    info(line) { w(line) },
    warn(line) { w(`! ${line}`) },
    success(line) { w(`✓ ${line}`) },
    error(line) { w(`x ${line}`) },
    note(body, title) { if (title) w(`\n${color('bold', title, output)}`); for (const l of String(body).split('\n')) w(`  ${l}`) },
    async select({ message, options, initialValue }) {
      const def = Math.max(0, options.findIndex((o) => o.value === initialValue))
      w(message)
      options.forEach((o, i) => w(`  ${String(i + 1).padStart(2)}. ${o.label ?? o.value}${o.hint ? color('dim', `  (${o.hint})`, output) : ''}`))
      for (;;) {
        const a = (await question(`> [${def + 1}] `)).trim()
        if (a === '') return options[def].value
        const n = Number(a)
        if (Number.isInteger(n) && options[n - 1]) return options[n - 1].value
        const hit = options.find((o) => String(o.value).toLowerCase() === a.toLowerCase())
        if (hit) return hit.value
        w(`  1-${options.length}`)
      }
    },
    async autocomplete(o) { return ui.select(o) },
    async confirm({ message, initialValue = true }) {
      const y = keys.yes[keys.yes.length - 1], n = keys.no[keys.no.length - 1]
      for (;;) {
        const a = (await question(`${message} (${initialValue ? y.toUpperCase() : y}/${initialValue ? n : n.toUpperCase()}) `)).trim().toLowerCase()
        if (a === '') return initialValue
        if (keys.yes.includes(a) || a === 'evet') return true
        if (keys.no.includes(a) || a === 'hayır' || a === 'hayir') return false
      }
    },
    async text({ message, defaultValue, validate, maskIf }) {
      for (;;) {
        const q = `${message}${defaultValue !== undefined && defaultValue !== '' ? ` [${defaultValue}]` : ''}: `
        let a
        if (maskIf) {
          // Görev 40 (Codex 9 E01): a name field where a key may be pasted by mistake. This line UI cannot redraw a
          // line, so the field is masked from the first character (one '*' per character), like the password line.
          output.write(q)
          masked = true
          typed = 0
          try { a = (await question('')).trim() } finally { masked = false }
        } else a = (await question(q)).trim()
        const v = a === '' && defaultValue !== undefined ? String(defaultValue) : a
        const err = validate ? validate(v) : undefined
        if (!err) return v
        w(`  ${err}`)
      }
    },
    async password({ message, validate }) {
      for (;;) {
        output.write(`${message}: `)
        masked = true
        typed = 0
        let a
        try { a = (await question('')).trim() } finally { masked = false }
        const err = validate ? validate(a) : undefined
        if (!err) return a
        w(`  ${err}`)
      }
    },
    spinner() { return { start: (m) => w(`… ${m}`), stop: (m) => w(`✓ ${m}`), error: (m) => w(`x ${m}`) } },
    progress({ t } = {}) {
      let lastLine = 0
      return {
        update(st) {
          const now = Date.now()
          if (output.isTTY) output.write(`\r${formatProgress(st, t)}   `)
          else if (now - lastLine > 5000) { lastLine = now; w(formatProgress(st, t)) }
        },
        stop(msg) { if (output.isTTY) output.write('\n'); w(`✓ ${msg}`) },
        fail(msg) { if (output.isTTY) output.write('\n'); w(`x ${msg}`) },
      }
    },
    async ask(q, def) { return ui.text({ message: q, defaultValue: def }) },
    async secret(q) { return ui.password({ message: q }) },
    close() { pendingReject = null; rl.close() },
  }
  return ui
}
