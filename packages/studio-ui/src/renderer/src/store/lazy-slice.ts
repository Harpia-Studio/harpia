import type { StateCreator, StoreApi } from 'zustand'
import type { AppState } from './types'
import type { LinearIssueLease, LinearIssueRead, LinearIssueView } from './slices/linear/linear-issue-read-lifecycle'

type AnyFn = (...args: never[]) => unknown

export type LazySliceSpec<TSlice extends Record<string, unknown>> = {
  /** Plain initial state values (never import heavy feature modules here). */
  initialState: Partial<TSlice>
  /** Dynamic importer returning the real Zustand StateCreator for this slice. */
  load: () => Promise<StateCreator<AppState, [], [], TSlice>>
  /** Keys whose real actions return Promises. */
  asyncActions?: readonly (keyof TSlice)[]
  /** Keys whose real actions are fire-and-forget void functions. */
  syncVoidActions?: readonly (keyof TSlice)[]
  /** Keys whose real actions return a subscribe/unsubscribe () => void teardown. */
  subscribeActions?: readonly (keyof TSlice)[]
  /** Optional lightweight synchronous implementations before hydration completes. */
  syncOverrides?: (
    set: Parameters<StateCreator<AppState, [], [], TSlice>>[0],
    get: Parameters<StateCreator<AppState, [], [], TSlice>>[1],
    store: StoreApi<AppState>,
    ensureLoaded: () => Promise<TSlice>
  ) => Partial<TSlice>
  /** Optional post-hydration hook to merge live sub-objects (e.g. caches) without overwriting mutated state. */
  mergeNonFunctionKeys?: readonly (keyof TSlice)[]
}

/**
 * Creates a Zustand slice that ships only plain initial state in the boot bundle and
 * dynamically loads the real slice chunk on first action invocation, hot-patching all
 * real actions into the live store so subsequent calls run natively without overhead.
 */
export function createLazyZustandSlice<TSlice extends Record<string, unknown>>(
  spec: LazySliceSpec<TSlice>
): StateCreator<AppState, [], [], TSlice> {
  return (set, get, store) => {
    let hydratedSlice: TSlice | null = null
    let loadPromise: Promise<TSlice> | null = null

    const ensureLoaded = (): Promise<TSlice> => {
      if (hydratedSlice) {
        return Promise.resolve(hydratedSlice)
      }
      if (!loadPromise) {
        loadPromise = spec
          .load()
          .then((creator) => {
            const real = creator(set, get, store)
            hydratedSlice = real
            const patch: Record<string, unknown> = {}
            const mergeExtra = new Set<keyof TSlice>(spec.mergeNonFunctionKeys ?? [])
            for (const [key, value] of Object.entries(real)) {
              if (typeof value === 'function' || mergeExtra.has(key as keyof TSlice)) {
                patch[key] = value
              }
            }
            set(patch as Partial<AppState>)
            return real
          })
          .catch((error) => {
            loadPromise = null
            throw error
          })
      }
      return loadPromise
    }

    const slice: Record<string, unknown> = { ...spec.initialState }

    for (const key of spec.asyncActions ?? []) {
      const prop = key as string
      slice[prop] = (...args: unknown[]) =>
        ensureLoaded().then((real) => {
          const fn = real[key] as unknown as AnyFn | undefined
          return fn ? fn(...(args as never[])) : undefined
        })
    }

    for (const key of spec.syncVoidActions ?? []) {
      const prop = key as string
      slice[prop] = (...args: unknown[]) => {
        if (hydratedSlice) {
          const fn = hydratedSlice[key] as unknown as AnyFn | undefined
          fn?.(...(args as never[]))
          return
        }
        void ensureLoaded()
          .then((real) => {
            const fn = real[key] as unknown as AnyFn | undefined
            fn?.(...(args as never[]))
          })
          .catch((err) => {
            console.error(`[lazy-slice] failed loading action "${prop}":`, err)
          })
      }
    }

    for (const key of spec.subscribeActions ?? []) {
      const prop = key as string
      slice[prop] = (...args: unknown[]) => {
        if (hydratedSlice) {
          const fn = hydratedSlice[key] as unknown as ((...a: unknown[]) => () => void) | undefined
          return fn ? fn(...args) : () => {}
        }
        let cancelled = false
        let teardown: (() => void) | null = null
        void ensureLoaded()
          .then((real) => {
            if (cancelled) return
            const fn = real[key] as unknown as ((...a: unknown[]) => () => void) | undefined
            if (fn) {
              teardown = fn(...args)
            }
          })
          .catch(() => {})
        return () => {
          cancelled = true
          teardown?.()
        }
      }
    }

    if (spec.syncOverrides) {
      Object.assign(slice, spec.syncOverrides(set, get, store, ensureLoaded))
    }

    return slice as TSlice
  }
}

/**
 * Lossless lazy adapter for LinearIssueRead<T> so Linear slice code stays out of the boot bundle
 * while callers immediately receive a valid LinearIssueLease<T> in loading state.
 */
export function createLazyLinearIssueRead<T>(
  loadRead: () => Promise<LinearIssueRead<T>>
): LinearIssueRead<T> {
  return {
    acquire(isLive?: () => boolean): LinearIssueLease<T> {
      let realLease: LinearIssueLease<T> | null = null
      let released = false
      let failedView: LinearIssueView<T> | null = null
      const listeners = new Set<() => void>()
      let realUnsub: (() => void) | null = null

      const notifyAll = (): void => {
        for (const listener of listeners) {
          listener()
        }
      }

      const terminalPromise = loadRead()
        .then((read) => {
          if (released) {
            return { kind: 'abandoned', data: null } as LinearIssueView<T>
          }
          const lease = read.acquire(isLive)
          realLease = lease
          realUnsub = lease.subscribe(notifyAll)
          notifyAll()
          return lease.waitForCurrentTerminal()
        })
        .catch((error: unknown) => {
          failedView = { kind: 'error', error, data: null }
          notifyAll()
          return failedView
        })

      return {
        currentView: () => {
          if (realLease) return realLease.currentView()
          if (released) return { kind: 'abandoned', data: null }
          if (failedView) return failedView
          return { kind: 'loading', data: null }
        },
        subscribe: (notify) => {
          listeners.add(notify)
          return () => {
            listeners.delete(notify)
          }
        },
        commit: (view, previous, reduce) => {
          if (realLease) return realLease.commit(view, previous, reduce)
          return view.kind === 'data' ? reduce(previous, view.data) : previous
        },
        waitForCurrentTerminal: () =>
          realLease ? realLease.waitForCurrentTerminal() : terminalPromise,
        release: () => {
          released = true
          realUnsub?.()
          realUnsub = null
          realLease?.release()
          listeners.clear()
        }
      }
    }
  }
}
