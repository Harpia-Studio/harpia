import { getFallbackResult } from './web-fallback-api'

type AnyFn = (...args: unknown[]) => unknown

/**
 * Wraps a preload API namespace in a lightweight Proxy that dynamically imports the
 * namespace implementation on first call. Event listeners (`on*`) immediately return an
 * unsubscribe handle and bind once the module loads.
 */
export function createLazyPreloadNamespace<T extends Record<string, unknown>>(
  load: () => Promise<T>
): T {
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

  return new Proxy({} as T, {
    has(_target, prop) {
      if (typeof prop === 'symbol' || prop === 'then') {
        return false
      }
      if (resolved) {
        return prop in resolved
      }
      return true
    },
    get(_target, prop) {
      if (typeof prop === 'symbol' || prop === 'then') {
        return undefined
      }
      if (resolved) {
        const direct = resolved[prop as keyof T]
        if (typeof direct === 'function') {
          return (direct as AnyFn).bind(resolved)
        }
        return direct
      }
      // Event subscription methods (`on*`) synchronously return an unsubscribe function.
      if (prop.length > 2 && prop.startsWith('on') && prop[2] === prop[2]?.toUpperCase()) {
        return (...args: unknown[]) => {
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
      }
      return (...args: unknown[]) =>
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
  })
}
