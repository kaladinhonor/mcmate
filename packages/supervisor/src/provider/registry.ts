// Minimal plugin API (TASARIM §15): manifest + one generic Registry<T> + defineProvider.
// No sandbox, no hot reload, no DI container. Core accepts the current API version and the previous one.
import type { ModelProvider, ProviderConfig } from './types.js'

export const PLUGIN_API_VERSION = 1

export type PluginKind = 'provider' | 'channel' | 'stt' | 'tts' | 'skills' | 'server-profile'

export interface Manifest {
  id: string
  kind: PluginKind
  apiVersion: number
  capabilities?: Record<string, unknown>
  stability?: 'stable' | 'experimental' | 'deprecated'
}

export class RegistryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RegistryError'
  }
}

/** Throws when the manifest targets an API version the core can't load (current or current-1 only). */
export function checkApiVersion(m: Pick<Manifest, 'id' | 'apiVersion'>, core = PLUGIN_API_VERSION): void {
  if (!Number.isInteger(m.apiVersion) || m.apiVersion > core || m.apiVersion < core - 1)
    throw new RegistryError(`plugin '${m.id}': apiVersion ${m.apiVersion} not supported (core ${core}, accepts ${core - 1}..${core})`)
}

export class Registry<T extends { manifest: Manifest }> {
  private readonly items = new Map<string, T>()
  constructor(
    readonly kind: PluginKind,
    private readonly coreVersion = PLUGIN_API_VERSION,
  ) {}

  register(item: T): T {
    const m = item.manifest
    if (!m || typeof m.id !== 'string' || !m.id.trim()) throw new RegistryError(`${this.kind}: manifest id missing`)
    if (m.kind !== this.kind) throw new RegistryError(`${m.id}: kind '${m.kind}' registered into '${this.kind}' registry`)
    checkApiVersion(m, this.coreVersion)
    if (this.items.has(m.id)) throw new RegistryError(`${this.kind} '${m.id}' already registered`)
    this.items.set(m.id, item)
    return item
  }

  get(id: string): T | undefined {
    return this.items.get(id)
  }

  /** Like get() but throws with the list of known ids. */
  require(id: string): T {
    const v = this.items.get(id)
    if (!v) throw new RegistryError(`${this.kind} '${id}' not registered (known: ${[...this.items.keys()].join(', ') || '-'})`)
    return v
  }

  list(): T[] {
    return [...this.items.values()]
  }
}

/** Provider plugin: manifest + factory building a ModelProvider from one `providers.<id>` config entry. */
export interface ProviderPlugin {
  manifest: Manifest & { kind: 'provider' }
  create(config: ProviderConfig & { id: string }): ModelProvider
}

export function defineProvider(
  manifest: Omit<Manifest, 'kind' | 'apiVersion'> & { apiVersion?: number },
  factory: (config: ProviderConfig & { id: string }) => ModelProvider,
): ProviderPlugin {
  return { manifest: { ...manifest, kind: 'provider', apiVersion: manifest.apiVersion ?? PLUGIN_API_VERSION }, create: factory }
}
