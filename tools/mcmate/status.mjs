// `mcmate status` (open-source layout, and the config summary in the private layout): recorded processes with an
// identity check, the supervisor's /health, the configured provider per role and the channels. No secrets: only
// provider ids, kinds, models and env var NAMES appear.
import fs from 'node:fs'
import { DEFAULT_EVENT_PORT, getHealth, readProcesses, verifyOwned } from './runtime.mjs'
import { SERVICE_NAME as HUB_SERVICE_NAME } from './event-hub.mjs'

function readCfg(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

/** Config-only part (roles, channels, server). */
const VOICE_BRIDGE_PORT = 47812

export function configSummary(cfg) {
  const roles = Object.entries(cfg?.roles ?? {}).map(([role, r]) => {
    const p = cfg?.providers?.[r?.provider] ?? {}
    return { role, provider: r?.provider ?? '-', model: r?.model ?? 'auto', kind: p.kind ?? (String(r?.provider).startsWith('fake') ? 'fake' : '-'), adapter: p.adapter ?? '-' }
  })
  const channels = Object.entries(cfg?.channels ?? {}).map(([name, c]) => ({ name, enabled: c?.enabled !== false, ...(c?.tokenEnv ? { tokenEnv: c.tokenEnv } : {}) }))
  const s = cfg?.server
  const server = s ? { host: s.host ?? '127.0.0.1', port: s.port ?? 25565, auth: s.auth ?? 'offline', ...(s.loginPlugin ? { loginPlugin: s.loginPlugin.kind ?? 'authme' } : {}) } : null
  return { roles, channels, server }
}

export async function gatherStatus({ root, configFile, procs, fetchImpl }) {
  const cfg = readCfg(configFile)
  const port = cfg?.eventApi?.port ?? DEFAULT_EVENT_PORT
  const answer = await getHealth(fetchImpl, port)
  // Görev 20 A21: the plugin-mode event hub answers /health on the same port; it is not the supervisor.
  const hubHealth = answer?.service === HUB_SERVICE_NAME ? answer : null
  const health = hubHealth ? null : answer
  const processes = []
  for (const [name, rec] of Object.entries(readProcesses(root))) {
    const v = await verifyOwned(rec, procs, { healthPid: name === 'supervisor' ? health?.pid : name === 'eventHub' ? hubHealth?.pid : undefined })
    // Release fix 26 (C34): a recorded bridge is asked now. "Running" used to mean only "the process exists": a bridge
    // that never came up, or another program answering on its port, looked the same as a working one.
    // `healthy`: true = /health answered (and, when it names a pid, with this pid); false = no answer or a foreign one.
    let healthy
    if (name === 'voiceBridge' && v.owned) {
      const h = await getHealth(fetchImpl, rec.port ?? VOICE_BRIDGE_PORT, 800)
      healthy = Boolean(h) && (h.pid === undefined || h.pid === null || h.pid === rec.pid)
    }
    processes.push({ name, pid: rec.pid, running: v.owned, reason: v.reason, startedAt: rec.startedAt, ...(rec.log ? { log: rec.log } : {}), ...(healthy !== undefined ? { healthy } : {}) })
  }
  const sup = health
    ? {
        port, up: true, ok: health.ok ?? null, state: health.state ?? null, model: health.model ?? null, pid: health.pid ?? null,
        botName: health.botName ?? health.botAdi ?? null, uptimeSec: health.uptimeSec ?? health.uptimeSn ?? null, queue: health.queue ?? null,
        turnsThisHour: health.turnsThisHour ?? null, usdThisHour: health.usdThisHour ?? null, problems: health.problems ?? health.sorunlar ?? [],
      }
    : { port, up: false }
  return { config: cfg ? configFile : null, processes, supervisor: sup, ...(hubHealth ? { eventHub: { port, up: true, pid: hubHealth.pid ?? null, events: hubHealth.events ?? null } } : {}), ...configSummary(cfg) }
}

export function formatConfigSummary(t, s) {
  const lines = []
  lines.push(t('status.roles'))
  if (!s.roles.length) lines.push(`  ${t('status.none')}`)
  for (const r of s.roles) lines.push(`  ${r.role.padEnd(11)} ${t('status.roleLine', r)}`)
  lines.push(t('status.channels'))
  if (!s.channels.length) lines.push(`  ${t('status.none')}`)
  for (const c of s.channels) lines.push(`  ${c.name.padEnd(11)} ${t(c.enabled ? 'status.channelOn' : 'status.channelOff', { env: c.tokenEnv ?? '-' })}`)
  if (s.server) lines.push(t('status.server', s.server))
  return lines
}

export function formatStatus(t, s) {
  const lines = []
  if (!s.config) lines.push(t('status.noConfig'))
  lines.push(t('status.processes'))
  if (!s.processes.length) lines.push(`  ${t('status.noProcesses')}`)
  for (const p of s.processes) {
    const key = !p.running ? (p.reason === 'dead' ? 'status.procGone' : 'status.procNotOurs') : p.healthy === false ? 'status.procNoHealth' : 'status.procRunning'
    lines.push(`  ${p.name.padEnd(11)} ${t(key, { pid: p.pid, at: p.startedAt ?? '-', log: p.log ?? '-' })}`)
  }
  const h = s.supervisor
  lines.push(h.up
    ? t('status.supUp', { port: h.port, ok: h.ok === false ? 'no' : 'yes', state: h.state ?? '-', model: h.model ?? '-', bot: h.botName ?? '-', pid: h.pid ?? '-', queue: h.queue ?? 0, problems: (h.problems ?? []).join(', ') || '-' })
    : t('status.supDown', { port: h.port }))
  lines.push(...formatConfigSummary(t, s))
  return lines
}
