// Görev 38 EK: the first run. npm hides the output of install scripts and the package deliberately has none,
// so `npm i mcmate` ends without a word. The first `mcmate` / `npx mcmate` (no arguments) and a `mcmate start` without
// a settings file therefore offer the setup themselves:
//   interactive terminal  short welcome + "Start the setup now?" (one key, Enter = yes); yes runs `mcmate setup`, no prints
//                         the setup command of this install (`mcmate setup` after `npm i -g`, else `npx mcmate setup`)
//   no terminal           bare `mcmate`: the help text as before (exit 2); `start`: a clear error with the command (exit 1)
// A settings file that exists (config.local.json or config.json, or --config / MCMATE_CONFIG) skips all of this.
import fs from 'node:fs'
import { installKind } from '../install-kind.mjs'
import { childEnv } from '../child-env.mjs'
import { UiCancelled, createUi } from './ui.mjs'
import { updateKind } from './update.mjs'

/** Enter, y/yes, e/evet start the setup; anything else does not (line answers, e.g. scripts). */
export function wantsSetup(answer) {
  return /^(|y|yes|e|evet)$/i.test(String(answer ?? '').trim())
}

/**
 * How the user calls mcmate in this install: 'mcmate' after a global npm install (the bin is on PATH), else
 * 'npx mcmate' (npx cache, a folder install with `npm i mcmate`, a clone or an unpacked source tree).
 * `npmGlobal()` answers whether an 'npm' install is the global one (it asks `npm root -g`, so it runs only then).
 */
export function cliInvocation({ kind = installKind(), npmGlobal = () => false } = {}) {
  if (kind === 'npm') return npmGlobal() ? 'mcmate' : 'npx mcmate'
  return 'npx mcmate'
}

export function invocationOf(ctx) {
  if (ctx.invocation) return ctx.invocation
  return cliInvocation({
    npmGlobal: () => updateKind({ base: 'npm', platform: ctx.platform, spawnSyncImpl: ctx.spawnSync, env: childEnv('helper', ctx.env, { platform: ctx.platform }) }) === 'npm-global',
  })
}

/**
 * `mode` 'bare' (`mcmate` without a command) or 'start'. Returns null when nothing is to be done here (settings exist,
 * or a bare call without a terminal: the caller prints the help), else the exit code. `runSetup(ctx)` runs the wizard.
 */
export async function firstRun(ctx, mode, runSetup) {
  if (fs.existsSync(ctx.configFile)) return null
  const { t } = ctx
  // Görev 40 (E04): asked only when stdin and stdout are terminals and CI is not set (ctx.promptable, cli.mjs).
  if (!(ctx.promptable ?? ctx.interactive)) {
    if (mode === 'bare') return null
    ctx.err(t('firstRun.noConfig', { file: ctx.configFile, command: `${invocationOf(ctx)} setup` }))
    return 1
  }
  // Görev 39: the offer is a yes/no with one key (Enter = yes) in the same UI the wizard then uses.
  const own = !ctx.ui
  const ui = ctx.ui ?? await createUi({ input: ctx.stdin ?? process.stdin, output: ctx.stdoutStream ?? process.stdout, env: ctx.env })
  try {
    if (t.lang === 'tr') ui.setKeys?.({ yes: ['e'], no: ['h'] })
    ui.intro?.('mcmate')
    ui.say(t('firstRun.welcome'))
    let go
    try {
      go = await ui.confirm({ message: t('firstRun.offer'), initialValue: true, yesLabel: t('wiz.yes'), noLabel: t('wiz.no') })
    } catch (e) {
      if (e instanceof UiCancelled) { ctx.out(t('wiz.cancelled')); return 130 }
      throw e
    }
    if (!go) {
      ctx.out(t('firstRun.later', { command: `${invocationOf(ctx)} setup` }))
      return mode === 'bare' ? 0 : 1
    }
    // The wizard reuses this UI (one reader on the terminal).
    if (own) ctx.ui = ui
    return await runSetup(ctx)
  } finally {
    if (own) { ctx.ui = undefined; ui.close() }
  }
}
