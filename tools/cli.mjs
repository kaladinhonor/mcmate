#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createI18n, detectLanguage } from './i18n.mjs'
import { readConfig, resolveConfigPath, resolveRoot } from './mcmate/config-store.mjs'
import { SetupError } from './mcmate/setup.mjs'
import PL from './platform.mjs'
import { migrateLegacyEnv } from './env-compat.mjs'
import { COMMANDS, suggest, UsageError, parseArgs, parseCommandArgs, helpText } from './cli-args.mjs'
import { loadDelegates, privateBridge, runDelegate, cmdDoctor, cmdLogs, cmdSetup, cmdConfig, cmdModels, cmdLogin, cmdService, cmdCreate, cmdMcp, cmdPlugin } from './cli-commands.mjs'
import { cmdColab } from './mcmate/colab.mjs'
import { cmdKnowledge } from './cli-commands.mjs'
import { cmdUpdate } from './mcmate/update.mjs'
import { cmdVoice } from './cli-commands.mjs'
import { packageVersion } from './install-kind.mjs'
import { firstRun } from './mcmate/first-run.mjs'

export { GLOBAL_FLAGS, COMMANDS, levenshtein, suggest, parseArgs, parseCommandArgs, helpText, SUPERVISOR_FLAGS, supervisorArgs } from './cli-args.mjs'

/**
 * Runs one CLI invocation; returns the exit code (0 ok, 1 failure, 2 usage error).
 * `io` is injectable for tests: out/err, env, cwd, platform, home, spawnSync, runCommand, prompter, now, interactive.
 */
/** CI set to anything but '', '0' or 'false' (GitHub Actions, GitLab, … set CI=true). */
export function isCi(env = process.env) {
  const v = String(env?.CI ?? '').trim().toLowerCase()
  return v !== '' && v !== '0' && v !== 'false'
}

export async function main(argv, io = {}) {
  const env = io.env ?? process.env
  const outLines = io.out ?? ((s) => process.stdout.write(`${s}\n`))
  const errLines = io.err ?? ((s) => process.stderr.write(`${s}\n`))
  // Görev 38: `mcmate --version` / `-v` as the first argument prints the package version (the usual npm CLI
  // convention: `npx mcmate --version`). After a command, --version stays that command's own flag.
  if (argv[0] === '--version' || argv[0] === '-v') {
    outLines(packageVersion(io.codeRoot) ?? 'unknown (source tree without a package version)')
    return 0
  }
  let parsed
  let t = createI18n(detectLanguage({ env, ...(io.localesDir ? { dir: io.localesDir } : {}) }), io.localesDir)
  try {
    parsed = parseArgs(argv)
  } catch (e) {
    if (e instanceof UsageError) { errLines(t(e.key, e.vars)); return 2 }
    throw e
  }
  const { global, command, rest } = parsed
  const cwd = io.cwd ?? process.cwd()
  const root = resolveRoot(global['--root'] ? path.resolve(cwd, global['--root']) : undefined, env)
  // The names warned here go to the supervisor that `start` runs in this terminal (ENV_WARNED_MARKER): one line each.
  const warnedEnv = new Set()
  migrateLegacyEnv(root, env, errLines, warnedEnv)
  const configExplicit = global['--config'] ? path.resolve(cwd, global['--config']) : undefined
  // Config path and the language read from it. Görev 29 Z03: `colab run` restores files (config.local.json among them)
  // after this point, so it calls ctx.refreshSettings() to resolve both again with the same priority
  // (--config, MCMATE_CONFIG, an existing config.local.json, config.json; --lang, MCMATE_LANG, the config's language).
  const resolveSettings = () => {
    const configFile = resolveConfigPath(root, configExplicit, env)
    let configLanguage
    try { configLanguage = readConfig(configFile).language } catch {}
    return { configFile, t: createI18n(detectLanguage({ explicit: global['--lang'], env, configLanguage, ...(io.localesDir ? { dir: io.localesDir } : {}) }), io.localesDir) }
  }
  const settings = resolveSettings()
  const configFile = settings.configFile
  t = settings.t

  const ctx = {
    t, env, cwd, root, configFile, configExplicit, warnedEnv,
    refreshSettings: () => Object.assign(ctx, resolveSettings()),
    out: outLines, err: errLines,
    platform: io.platform ?? process.platform,
    home: io.home ?? os.homedir(),
    uid: io.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501),
    user: io.user ?? (() => { try { return os.userInfo().username } catch { return '' } })(),
    execPath: io.execPath ?? process.execPath,
    spawnSync: io.spawnSync ?? spawnSync,
    runCommand: io.runCommand,
    prompter: io.prompter,
    // Görev 39: the terminal UI of the setup (tools/mcmate/ui.mjs); tests pass a scripted one.
    ui: io.ui,
    voiceReadiness: io.voiceReadiness,
    voicePython: io.voicePython,
    voiceSpawn: io.voiceSpawn,
    stdin: io.stdin ?? process.stdin,
    stdoutStream: io.stdoutStream ?? process.stdout,
    // Görev 40 (Codex 9 E04): questions only on a terminal and never in CI (a CI runner may give a pseudo-terminal
    // as stdin). `promptable` (the first-run offer of a bare `mcmate` / `start`) also needs stdout on a terminal.
    interactive: io.interactive ?? (Boolean((io.stdin ?? process.stdin).isTTY) && !isCi(env)),
    promptable: io.promptable ?? io.interactive ?? (Boolean((io.stdin ?? process.stdin).isTTY) && Boolean((io.stdoutStream ?? process.stdout).isTTY) && !isCi(env)),
    now: io.now ?? (() => new Date()),
    localesDir: io.localesDir,
    // Open-source layout helpers (all injectable for tests).
    delegates: io.delegates !== undefined ? io.delegates : await loadDelegates(),
    spawn: io.spawn ?? spawn,
    procs: io.procs ?? PL,
    fetch: io.fetch ?? ((...a) => globalThis.fetch(...a)),
    portCheck: io.portCheck,
    signal: io.signal,
    signals: io.signals ?? process,
    loadSchema: io.loadSchema,
    pollMs: io.pollMs,
    stopGraceMs: io.stopGraceMs,
    serviceWaitMs: io.serviceWaitMs,
    msAuth: io.msAuth,
    msLoginOptions: io.msLoginOptions,
    loginModule: io.loginModule,
    openUrl: io.openUrl ?? ((url) => PL.openUrl(url)),
    // mcmate colab (tools/mcmate/colab.mjs): state module, start step and timers are injectable for tests.
    colabState: io.colabState,
    colabStart: io.colabStart,
    // Görev 28: knowledge CLI runner (tests inject a fake; default spawns the MCP package's dist/knowledge/cli.js).
    knowledgeRun: io.knowledgeRun,
    timers: io.timers,
    // Görev 30: update notice and `mcmate update` overrides for tests ({ version, kind, codeRoot, hostEnv, fetch,
    // timeoutMs, voiceNative }); tools/mcmate/update.mjs updateContext.
    update: io.update,
    // Görev 38 EK: how the user calls mcmate ('mcmate' or 'npx mcmate'); tests set it, else first-run.mjs works it out.
    invocation: io.invocation,
  }

  // Görev 38 EK: `mcmate` / `npx mcmate` with no settings file in a terminal offers the setup (first-run.mjs).
  if (!command && !global['--help']) {
    const r = await firstRun(ctx, 'bare', (c) => cmdSetup(c, { flags: {} }))
    if (r !== null) return r
  }
  if (!command) { outLines(helpText(t)); return global['--help'] ? 0 : 2 }
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, command)) {
    const s = suggest(command, Object.keys(COMMANDS))
    errLines(t(s ? 'cli.unknownCommandSuggest' : 'cli.unknownCommand', { command, suggestion: s }))
    errLines(t('cli.seeHelp'))
    return 2
  }
  if (global['--help']) { outLines(helpText(t, command)); return 0 }
  try {
    const args = parseCommandArgs(command, rest)
    const spec = COMMANDS[command]
    if (command === 'help') {
      const target = args.positionals[0]
      if (target && !COMMANDS[target]) {
        const s = suggest(target, Object.keys(COMMANDS))
        errLines(t(s ? 'cli.unknownCommandSuggest' : 'cli.unknownCommand', { command: target, suggestion: s }))
        return 2
      }
      outLines(helpText(t, target))
      return 0
    }
    if (!spec.positional && !spec.subs && args.positionals.length) {
      throw new UsageError('cli.unexpectedArgument', { command, value: args.positionals[0] })
    }
    // Görev 38 EK: `mcmate start` without a settings file offers the setup (terminal) or says how to run it.
    // The private launcher of this checkout (private bridge) keeps its own start path.
    if (command === 'start' && !args.flags['--dry-run'] && !privateBridge(ctx, command, args.raw)) {
      const r = await firstRun(ctx, 'start', (c) => cmdSetup(c, { flags: {} }))
      if (r !== null) return r
    }
    if (spec.delegate) return await runDelegate(ctx, command, args)
    switch (command) {
      case 'doctor': return await cmdDoctor(ctx, args)
      case 'logs': return await cmdLogs(ctx, args)
      case 'setup': return await cmdSetup(ctx, args)
      case 'config': return await cmdConfig(ctx, args)
      case 'models': return await cmdModels(ctx, args)
      case 'login': return await cmdLogin(ctx, args)
      case 'service': return await cmdService(ctx, args)
      case 'create': return await cmdCreate(ctx, args)
      case 'mcp': return await cmdMcp(ctx, args)
      case 'plugin': return await cmdPlugin(ctx, args)
      case 'colab': return await cmdColab(ctx, args)
      case 'knowledge': return await cmdKnowledge(ctx, args)
      case 'update': return await cmdUpdate(ctx, args)
      case 'voice': return await cmdVoice(ctx, args)
    }
    return 2
  } catch (e) {
    // ctx.t: the language may have been resolved again (ctx.refreshSettings).
    if (e instanceof UsageError) {
      errLines(ctx.t(e.key, e.vars))
      errLines(ctx.t('cli.seeCommandHelp', { command }))
      return 2
    }
    if (e instanceof SetupError) {
      const lang = ctx.t.lang
      errLines(createI18n(lang, ctx.localesDir)(`setup.error.${e.code}`, e.vars))
      return e.code === 'exists' || e.code === 'schema' ? 1 : 2
    }
    errLines(ctx.t('cli.failed', { message: e?.message ?? String(e) }))
    return 1
  }
}

/** True when this file is the script node was started with, also through npm's bin symlink or a linked folder. */
export function isEntryPoint(argv1, selfUrl = import.meta.url) {
  if (!argv1) return false
  const self = fileURLToPath(selfUrl)
  if (path.resolve(argv1) === self) return true
  try { return fs.realpathSync(argv1) === fs.realpathSync(self) } catch { return false }
}

if (isEntryPoint(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code })
}
