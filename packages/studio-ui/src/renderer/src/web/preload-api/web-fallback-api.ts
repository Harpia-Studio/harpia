import { noopUnsubscribe } from './web-storage'

export type FallbackInvocation = {
  path: string
  benign: boolean
}

type FallbackObserver = (invocation: FallbackInvocation) => void

const fallbackInvocations: FallbackInvocation[] = []
let fallbackObserver: FallbackObserver | null = null

export function getFallbackInvocations(): readonly FallbackInvocation[] {
  return fallbackInvocations
}

export function resetFallbackInvocations(): void {
  fallbackInvocations.length = 0
  warnedFallbackNamespaces.clear()
}

export function setFallbackObserver(observer: FallbackObserver | null): void {
  fallbackObserver = observer
}

function isBenignFallbackMethod(name: string): boolean {
  return (
    name.startsWith('on') ||
    name.startsWith('publish') ||
    name.startsWith('sync') ||
    name.startsWith('list') ||
    name.startsWith('is') ||
    name.startsWith('has') ||
    name === 'desktopRelaysVersion'
  )
}

function recordFallbackInvocation(path: string[]): void {
  const name = path.at(-1) ?? ''
  const entry: FallbackInvocation = {
    path: path.join('.'),
    benign: isBenignFallbackMethod(name)
  }
  fallbackInvocations.push(entry)
  if (typeof window !== 'undefined') {
    const win = window as unknown as { __HARPIA_FALLBACK_CALLS__?: FallbackInvocation[] }
    if (!Array.isArray(win.__HARPIA_FALLBACK_CALLS__)) {
      win.__HARPIA_FALLBACK_CALLS__ = []
    }
    win.__HARPIA_FALLBACK_CALLS__.push(entry)
  }
  fallbackObserver?.(entry)
}

export function withFallback<T extends object>(target: T, path: string[]): T {
  return new Proxy(target, {
    has(current, property) {
      return Reflect.has(current, property)
    },
    ownKeys(current) {
      return Reflect.ownKeys(current)
    },
    getOwnPropertyDescriptor(current, property) {
      return Reflect.getOwnPropertyDescriptor(current, property)
    },
    get(current, property, receiver) {
      if (property in current) {
        // oxlint-disable-next-line anti-slop/no-reflect-get -- Proxy `get` trap: only Reflect.get forwards a raw string|symbol key with the proxy receiver.
        const value = Reflect.get(current, property, receiver) as unknown
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return withFallback(value as object, [...path, String(property)])
        }
        return value
      }
      if (typeof property === 'symbol' || property === 'then') {
        return undefined
      }
      return createFallbackProxy([...path, String(property)])
    }
  })
}

export function createFallbackProxy(
  path: string[],
  applyOverride?: (path: string[], args: unknown[]) => unknown
): never {
  const fn = () => undefined
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the proxy answers every property and call, so it stands in for any API member.
  return new Proxy(fn, {
    has(_target, property) {
      if (!applyOverride) {
        return false
      }
      return typeof property === 'string' && property !== 'then'
    },
    get(_target, property) {
      if (typeof property === 'symbol' || property === 'then') {
        return undefined
      }
      return createFallbackProxy([...path, String(property)], applyOverride)
    },
    apply(_target, _thisArg, args) {
      if (applyOverride) {
        return applyOverride(path, args)
      }
      recordFallbackInvocation(path)
      warnFallbackNamespaceOnce(path)
      return getFallbackResult(path, args)
    }
  }) as never
}

const warnedFallbackNamespaces = new Set<string>()

// Why: a missing web namespace otherwise fails silently with a default result (see #16802).
function warnFallbackNamespaceOnce(path: string[]): void {
  const name = path.at(-1) ?? ''
  if (isBenignFallbackMethod(name)) {
    return
  }
  const namespace = path[0] ?? ''
  if (warnedFallbackNamespaces.has(namespace)) {
    return
  }
  warnedFallbackNamespaces.add(namespace)
  console.debug(
    `[web] window.api.${path.join('.')} has no web implementation; returning a default result.`
  )
}

export function getFallbackResult(path: string[], args: unknown[]): unknown {
  const name = path.at(-1) ?? ''
  if (name.startsWith('on')) {
    return noopUnsubscribe
  }
  if (name.startsWith('is') || name.startsWith('has') || name === 'pathExists') {
    return Promise.resolve(false)
  }
  if (name.startsWith('list') || name.startsWith('detect')) {
    return Promise.resolve([])
  }
  if (name.startsWith('preview')) {
    return Promise.resolve({ found: false, diff: {}, unsupportedKeys: [] })
  }
  if (name.startsWith('get') && name.endsWith('Status')) {
    return Promise.resolve([])
  }
  if (name === 'write' || name === 'resize' || name === 'reportGeometry') {
    return undefined
  }
  if (args.length === 0 && (name === 'getZoomLevel' || name === 'declarePendingPaneSerializer')) {
    return 0
  }
  return Promise.resolve(undefined)
}
