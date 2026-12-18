// Görev 27 (B3): the process signals that start the supervisor's safe exit (leave the game, write the ledger and the
// session, stop children). SIGINT / SIGTERM / SIGBREAK as before; SIGHUP is new: a closed terminal, a lost SSH
// session or a hosted notebook that ends its process group sends SIGHUP, and without a handler Node exits at once
// (no safe exit, nothing saved). On Windows Node raises SIGHUP when the console window closes (Windows still ends the
// process about 10 s later), so the handler only starts the same shutdown earlier; it never blocks anything.
// Rollback (SIGHUP keeps the default "exit now"): MCMATE_SIGHUP_SHUTDOWN=0.

export const BASE_SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const

/** Signals that call the shutdown in this environment. */
export function shutdownSignals(env: NodeJS.ProcessEnv = process.env): NodeJS.Signals[] {
  const list: NodeJS.Signals[] = [...BASE_SHUTDOWN_SIGNALS]
  if (env.MCMATE_SIGHUP_SHUTDOWN !== '0') list.push('SIGHUP')
  return list
}

/** Binds every shutdown signal to `shutdown(signalName)`. Returns the bound names. */
export function bindShutdownSignals(
  proc: { on(event: NodeJS.Signals, listener: () => void): unknown },
  shutdown: (signal: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.Signals[] {
  const list = shutdownSignals(env)
  for (const sig of list) proc.on(sig, () => shutdown(sig))
  return list
}
