import { getFallbackResult } from './web-fallback-api'

type AnyFn = (...args: unknown[]) => unknown

export const LAZY_PRELOAD_META = Symbol('harpia.lazyPreloadMeta')

export interface LazyPreloadMeta<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly keys: readonly string[]
  readonly undefinedKeys: readonly string[]
  readonly load: () => Promise<T>
}

export interface LazyPreloadNamespaceOptions<T extends Record<string, unknown>> {
  /** Exact keys implemented by the loaded namespace (including explicit undefined overrides). */
  keys: readonly (keyof T & string)[]
  /** Subset of `keys` whose loaded value is intentionally `undefined` (blocks fallback proxy). */
  undefinedKeys?: readonly (keyof T & string)[]
  /** Dynamic importer returning the concrete namespace implementation. */
  load: () => Promise<T>
}

/**
 * Wraps a preload API namespace in a Proxy with an explicit key manifest so `in`,
 * `Object.keys`, `withFallback`, and feature-detection behave identically to the concrete
 * namespace before the module chunk is loaded.
 */
export function createLazyPreloadNamespace<T extends Record<string, unknown>>(
  options: LazyPreloadNamespaceOptions<T>
): T {
  const { keys, load } = options
  const undefinedKeys = options.undefinedKeys ?? []
  const keySet = new Set<string>(keys)
  const undefinedKeySet = new Set<string>(undefinedKeys)
  const meta: LazyPreloadMeta<T> = {
    keys,
    undefinedKeys,
    load
  }

  let resolved: T | null = null
  let pending: Promise<T> | null = null

  const ensure = (): Promise<T> => {
    if (resolved) return Promise.resolve(resolved)
    if (!pending) {
      pending = load()
        .then((ns) => {
          resolved = ns
          return ns
        })
        .catch((err) => {
          pending = null
          throw err
        })
    }
    return pending
  }

  const wrapperCache = new Map<string, AnyFn>()

  const getPropertyValue = (prop: string): unknown => {
    if (resolved) {
      if (!(prop in resolved)) {
        return undefined
      }
      const direct = resolved[prop as keyof T]
      if (typeof direct === 'function') {
        return (direct as AnyFn).bind(resolved)
      }
      return direct
    }

    if (!keySet.has(prop) || undefinedKeySet.has(prop)) {
      return undefined
    }

    const cached = wrapperCache.get(prop)
    if (cached) {
      return cached
    }

    let wrapper: AnyFn
    // Event subscription methods (`on*`) synchronously return an unsubscribe function.
    if (prop.length > 2 && prop.startsWith('on') && prop[2] === prop[2]?.toUpperCase()) {
      wrapper = (...args: unknown[]) => {
        let cancelled = false
        let unsubscribe: (() => void) | null = null
        void ensure()
          .then((ns) => {
            if (cancelled) return
            const fn = ns[prop as keyof T]
            if (typeof fn === 'function') {
              const teardown = (fn as AnyFn).apply(ns, args)
              if (typeof teardown === 'function') {
                unsubscribe = teardown as () => void
              }
            }
          })
          .catch(() => {})
        return () => {
          cancelled = true
          unsubscribe?.()
        }
      }
    } else {
      wrapper = (...args: unknown[]) =>
        ensure().then((ns) => {
          const fn = ns[prop as keyof T]
          if (typeof fn === 'function') {
            return (fn as AnyFn).apply(ns, args)
          }
          if (!(prop in ns)) {
            return getFallbackResult([prop], args)
          }
          return fn
        })
    }

    wrapperCache.set(prop, wrapper)
    return wrapper
  }

  return new Proxy({} as T, {
    has(_target, prop) {
      if (prop === LAZY_PRELOAD_META) {
        return true
      }
      if (typeof prop !== 'string') {
        return false
      }
      if (resolved) {
        return prop in resolved
      }
      return keySet.has(prop)
    },
    ownKeys() {
      if (resolved) {
        return Reflect.ownKeys(resolved)
      }
      return [...keys]
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (resolved) {
        const desc = Reflect.getOwnPropertyDescriptor(resolved, prop)
        if (!desc) return undefined
        return { ...desc, configurable: true }
      }
      if (typeof prop === 'string' && keySet.has(prop)) {
        return {
          configurable: true,
          enumerable: true,
          writable: false,
          value: getPropertyValue(prop)
        }
      }
      return undefined
    },
    get(_target, prop) {
      if (prop === LAZY_PRELOAD_META) {
        return meta
      }
      if (typeof prop === 'symbol' || prop === 'then') {
        return undefined
      }
      return getPropertyValue(prop)
    }
  })
}
