// Görev 39: local voice set-up without typing commands (`mcmate setup` after the voice step, and `mcmate voice install`).
//   1. speech model   seda-v0.2 (speech-to-text and wake word), from Hugging Face at a fixed revision, size + sha256
//                     checked, with a progress bar. Licence CC BY-SA 4.0 (atasoglu/seda-v0.2; THIRD_PARTY_NOTICES).
//                     It is downloaded on the user's machine from its original place; mcmate does not ship it.
//   2. speech output  the Python environment of the text-to-speech server (venv + pip install of the locked
//                     requirements), when Python 3.10+ is on this computer. Without Python the user is told so.
// Folders come from the voice package's own readiness check (the same paths `mcmate doctor` and the bridge use).
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { downloadFile } from './download.mjs'
import { loadVoiceReadiness } from './doctor.mjs'
import { childEnv } from '../child-env.mjs'

export const SPEECH_MODEL = Object.freeze({
  id: 'seda-v0.2',
  repo: 'atasoglu/seda-v0.2',
  revision: '032365c4fbe10411e3ae367b5f2e8eabb0711a82',
  license: 'CC BY-SA 4.0',
  page: 'https://huggingface.co/atasoglu/seda-v0.2',
  files: Object.freeze([
    Object.freeze({ name: 'encoder.int8.onnx', size: 70478003, sha256: 'cae04ec40a7505a30c1cf1388b473023e8c8cc31201a34b6fee483383d675809' }),
    Object.freeze({ name: 'decoder.onnx', size: 2093081, sha256: 'd108635fa0d598ddfc62dfdbb052ce88b7a6622f1d03e09b02554a26d6872e91' }),
    Object.freeze({ name: 'joiner.int8.onnx', size: 259417, sha256: 'ed933990d058f3d1b8e2263459e87d4153e6eb74b8d4a55f26074065e67a6717' }),
    Object.freeze({ name: 'tokens.txt', size: 5203, sha256: 'f6e134fa357558d0c4ab56fbe380323c30e3d50a13fe402a68328d5a13c2236b' }),
  ]),
})
export const SPEECH_MODEL_BYTES = SPEECH_MODEL.files.reduce((n, f) => n + f.size, 0)
const fileUrl = (name) => `https://huggingface.co/${SPEECH_MODEL.repo}/resolve/${SPEECH_MODEL.revision}/${name}`

/**
 * What local voice still needs, for a config (or a draft of one). Returns
 *   { checked, model: { needed, dir, missing: [names], bytes }, tts: { needed, python, script, requirements, venv } }
 * checked=false when the voice package is not installed (then nothing can be set up here).
 */
export async function voicePlan({ config, root, env = process.env, platform = process.platform, readiness } = {}) {
  let fn = readiness
  let dir
  if (!fn) {
    const loaded = await loadVoiceReadiness(root)
    if (!loaded.fn) return { checked: false, reason: loaded.reason, model: { needed: false, missing: [] }, tts: { needed: false } }
    fn = loaded.fn
    dir = loaded.dir
  }
  const r = fn(config ?? {}, root, { env, platform, ...(dir ? { voiceDir: dir } : {}) })
  const missingModel = []
  let modelDir = null
  for (const part of [r?.stt, r?.kws]) {
    if (!part?.needed || part.ok || part.model !== SPEECH_MODEL.id || !part.path) continue
    modelDir = part.path
    for (const f of part.missing ?? []) if (!missingModel.includes(path.basename(f))) missingModel.push(path.basename(f))
  }
  const files = SPEECH_MODEL.files.filter((f) => missingModel.includes(f.name))
  const tts = r?.tts?.needed && !r.tts.ok && r.tts.scriptOk !== false
    ? { needed: true, python: r.tts.python, script: r.tts.script, requirements: path.join(path.dirname(r.tts.script), 'requirements.lock.txt'), venv: path.dirname(path.dirname(r.tts.python)) }
    : { needed: false }
  return { checked: true, model: { needed: files.length > 0, dir: modelDir, missing: files.map((f) => f.name), bytes: files.reduce((n, f) => n + f.size, 0) }, tts }
}

/** Downloads the missing model files with one progress line over all of them. */
export async function installSpeechModel({ dir, missing, fetchImpl, onProgress = () => {} }) {
  const files = SPEECH_MODEL.files.filter((f) => missing.includes(f.name))
  const grandTotal = files.reduce((n, f) => n + f.size, 0)
  let base = 0
  for (const f of files) {
    await downloadFile({ url: fileUrl(f.name), dest: path.join(dir, f.name), size: f.size, sha256: f.sha256, fetchImpl, onProgress, base, grandTotal })
    base += f.size
  }
  return { files: files.length, bytes: grandTotal }
}

/**
 * The Python launcher of this computer (3.10 or newer): ['py', ['-3']] on Windows, else python3 / python. null when none.
 */
export function findPython({ platform = process.platform, run = spawnSync, env = process.env } = {}) {
  const candidates = platform === 'win32' ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]]
  for (const [cmd, pre] of candidates) {
    try {
      const r = run(cmd, [...pre, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8', timeout: 15_000, windowsHide: true, env: childEnv('helper', env) })
      const m = /^(\d+)\.(\d+)/.exec(String(r?.stdout ?? '').trim())
      if (r?.status === 0 && m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 10))) return { cmd, pre, version: `${m[1]}.${m[2]}` }
    } catch {}
  }
  return null
}

/**
 * Creates the text-to-speech Python environment: `python -m venv <venv>`, then pip install of the locked requirements
 * (CPU PyTorch index). `onStep({ step, done, total, name })` reports packages as pip collects them.
 * Returns { ok, step, code }.
 */
export async function installSpeechOutput({ tts, python, platform = process.platform, spawnImpl = spawn, env = process.env, onStep = () => {} }) {
  const total = countRequirements(tts.requirements)
  const run = (cmd, args, onLine) => new Promise((resolve) => {
    let child
    try { child = spawnImpl(cmd, args, { windowsHide: true, env: childEnv('helper', env), stdio: ['ignore', 'pipe', 'pipe'] }) } catch { resolve(127); return }
    let buf = ''
    const feed = (d) => { buf += d; let i; while ((i = buf.search(/\r?\n/)) >= 0) { onLine?.(buf.slice(0, i)); buf = buf.slice(buf[i] === '\r' ? i + 2 : i + 1) } }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', () => resolve(127))
    child.on('close', (code) => resolve(code ?? 1))
  })
  onStep({ step: 'venv', done: 0, total })
  if (!fs.existsSync(tts.python)) {
    const code = await run(python.cmd, [...python.pre, '-m', 'venv', tts.venv])
    if (code !== 0) return { ok: false, step: 'venv', code }
  }
  let done = 0
  const code = await run(tts.python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--progress-bar', 'off', '--extra-index-url', 'https://download.pytorch.org/whl/cpu', '-r', tts.requirements], (line) => {
    const m = /^\s*Collecting\s+([A-Za-z0-9_.-]+)/.exec(line) ?? /^\s*Requirement already satisfied:\s+([A-Za-z0-9_.-]+)/.exec(line)
    if (m) onStep({ step: 'pip', done: Math.min(total, ++done), total, name: m[1] })
  })
  if (code !== 0) return { ok: false, step: 'pip', code }
  onStep({ step: 'done', done: total, total })
  void platform
  return { ok: true }
}

function countRequirements(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => /^[A-Za-z0-9]/.test(l.replace(/^﻿/, ''))).length || 1 } catch { return 1 }
}

/**
 * Runs the whole set-up for `plan` with the UI: model download (progress bar), then the speech output environment.
 * Returns { model: 'done'|'failed'|'skipped', tts: 'done'|'failed'|'noPython'|'skipped' }.
 */
export async function runVoiceInstall({ plan, ui, t, fetchImpl, spawnImpl, python, platform = process.platform, env = process.env }) {
  const res = { model: 'skipped', tts: 'skipped' }
  if (plan.model.needed) {
    ui.info(t('voice.install.model', { model: SPEECH_MODEL.id, size: Math.round(plan.model.bytes / 1048576), license: SPEECH_MODEL.license, page: SPEECH_MODEL.page }))
    const bar = ui.progress({ t })
    try {
      await installSpeechModel({ dir: plan.model.dir, missing: plan.model.missing, fetchImpl, onProgress: (st) => bar.update(st) })
      bar.stop(t('voice.install.modelDone', { dir: plan.model.dir }))
      res.model = 'done'
    } catch (e) {
      bar.fail(t('voice.install.modelFailed', { reason: String(e?.message ?? e).slice(0, 160) }))
      res.model = 'failed'
    }
  }
  if (plan.tts.needed) {
    const py = python === undefined ? findPython({ platform, env }) : python
    if (!py) { ui.warn(t('voice.install.noPython')); res.tts = 'noPython'; return res }
    ui.info(t('voice.install.tts', { version: py.version }))
    const bar = ui.progress({ t })
    const r = await installSpeechOutput({ tts: plan.tts, python: py, platform, spawnImpl, env, onStep: (s) => bar.update({ done: s.done, total: s.total, label: s.name ?? '', unit: 'count' }) })
    if (r.ok) { bar.stop(t('voice.install.ttsDone')); res.tts = 'done' }
    else { bar.fail(t('voice.install.ttsFailed', { step: r.step, code: r.code })); res.tts = 'failed' }
  }
  return res
}
