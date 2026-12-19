// @ts-check
// Channel registry (Task 14 item 2, TASARIM §12). A channel is a manifest plus a factory that returns a
// ChannelAdapter. Built-in channels register in ./index.js with static imports; nothing is loaded dynamically.
//
// ChannelAdapter shape (see ./contract.js for the runtime checks):
//   { id, capabilities: {text, voiceNotes, liveVoice, dm, groups},
//     start(ctx), stop(), send(target, {kind:'text', text} | {kind:'audio', wav, text?}) → SendResult, health() }
// ctx: { emit(ChannelEvent), log(...), warn(...), secret(name) → string|null, stt? }
// ChannelEvent: { channel, route, userRef, displayName?, text?, audio?, isDirect, mentioned, replyTo }
import { CAPABILITY_KEYS, CHANNEL_ID } from './contract.js';

export const CHANNEL_API_VERSION = 1;

/** id → frozen { manifest, create } */
const REGISTRY = new Map();

/**
 * @param {{id:string, apiVersion:1, name:{en:string,tr?:string}, capabilities:object, secrets?:string[], experimental?:boolean}} manifest
 * @param {(config:object, deps:object) => object} create  adapter factory
 */
export function registerChannel(manifest, create) {
  if (!manifest || typeof manifest !== 'object') throw new Error('channel manifest required');
  if (typeof manifest.id !== 'string' || !CHANNEL_ID.test(manifest.id)) throw new Error('invalid channel id');
  if (manifest.apiVersion !== CHANNEL_API_VERSION) throw new Error(`unsupported channel apiVersion: ${manifest.apiVersion}`);
  if (typeof create !== 'function') throw new Error('channel factory required');
  const caps = manifest.capabilities;
  if (!caps || CAPABILITY_KEYS.some((k) => typeof caps[k] !== 'boolean')) throw new Error(`channel ${manifest.id}: capabilities must list ${CAPABILITY_KEYS.join(', ')}`);
  if (REGISTRY.has(manifest.id)) throw new Error(`channel already registered: ${manifest.id}`);
  const m = Object.freeze({ ...manifest, capabilities: Object.freeze({ ...caps }), secrets: Object.freeze([...(manifest.secrets ?? [])]) });
  REGISTRY.set(manifest.id, Object.freeze({ manifest: m, create }));
}

/** Registered channel definition or undefined (prototype keys never match: Map lookup). */
export function getChannel(id) {
  return typeof id === 'string' ? REGISTRY.get(id) : undefined;
}

/** Manifests of all registered channels. */
export function listChannels() {
  return [...REGISTRY.values()].map((d) => d.manifest);
}

/** Creates an adapter for a registered channel; the adapter's id and capabilities must match the manifest. */
export function createChannel(id, config = {}, deps = {}) {
  const d = getChannel(id);
  if (!d) throw new Error(`unknown channel: ${id}`);
  const a = d.create(config, deps);
  if (!a || a.id !== id) throw new Error(`channel ${id}: factory returned a wrong adapter`);
  for (const k of CAPABILITY_KEYS) if (a.capabilities?.[k] !== d.manifest.capabilities[k]) throw new Error(`channel ${id}: capability ${k} differs from manifest`);
  return a;
}

/** Tests only: forget a registration. */
export function _unregisterChannel(id) {
  REGISTRY.delete(id);
}
