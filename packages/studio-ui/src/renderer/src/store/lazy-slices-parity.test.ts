import { describe, expect, it, vi } from 'vitest'
import type { StateCreator, StoreApi } from 'zustand'
import { LAZY_SLICE_META, type LazySliceMeta } from './lazy-slice'
import * as catalog from './lazy-slices-catalog'
import type { AppState } from './types'

function installMinimalBrowserGlobals(): () => void {
  const storage = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v)
    },
    removeItem: (k: string) => {
      storage.delete(k)
    }
  }
  const fakeWindow: Record<string, unknown> = {
    location: { origin: 'http://127.0.0.1:4173', href: 'http://127.0.0.1:4173/' },
    localStorage: fakeStorage,
    sessionStorage: fakeStorage,
    addEventListener: () => {},
    removeEventListener: () => {}
  }
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('localStorage', fakeStorage)
  return () => vi.unstubAllGlobals()
}

function runtimeShapeTag(val: unknown): string {
  if (val === null) return 'null'
  if (val === undefined) return 'undefined'
  if (Array.isArray(val)) return 'array'
  if (val instanceof Map) return 'Map'
  if (val instanceof Set) return 'Set'
  return typeof val
}

describe('17 Lazy Zustand slices parity audit', () => {
  it('matches every state key, action function, and initial value shape against the real slice', async () => {
    const restore = installMinimalBrowserGlobals()
    try {
      const entries = Object.entries(catalog).filter(
        ([name, fn]) => name.startsWith('createLazy') && typeof fn === 'function'
      ) as Array<[string, StateCreator<AppState, [], [], Record<string, unknown>>]>

      expect(entries.length).toBeGreaterThanOrEqual(17)

      for (const [sliceName, lazyCreator] of entries) {
        const meta = (lazyCreator as unknown as Record<PropertyKey, unknown>)[
          LAZY_SLICE_META
        ] as LazySliceMeta | undefined
        expect(meta, `${sliceName} missing LAZY_SLICE_META`).toBeDefined()

        let state: Record<string, unknown> = {}
        const set = ((partial: unknown) => {
          const next = typeof partial === 'function' ? partial(state) : partial
          if (next && typeof next === 'object') {
            state = { ...state, ...(next as Record<string, unknown>) }
          }
        }) as unknown as Parameters<typeof lazyCreator>[0]
        const get = (() => state) as unknown as Parameters<typeof lazyCreator>[1]
        const store = {
          getState: get,
          setState: set,
          subscribe: () => () => {}
        } as unknown as StoreApi<AppState>

        const lazyInstance = lazyCreator(set, get, store)
        const realCreator = await meta!.load()
        const realInstance = realCreator(set, get, store)

        const lazyKeys = Object.keys(lazyInstance).sort()
        const realKeys = Object.keys(realInstance).sort()
        expect(lazyKeys, `Key mismatch in ${sliceName}`).toEqual(realKeys)

        for (const key of realKeys) {
          const lazyVal = lazyInstance[key]
          const realVal = realInstance[key]
          const lazyTag = runtimeShapeTag(lazyVal)
          const realTag = runtimeShapeTag(realVal)
          expect(lazyTag, `Type mismatch for ${sliceName}.${key}`).toBe(realTag)

          if (
            realTag === 'boolean' ||
            realTag === 'number' ||
            realTag === 'string' ||
            realTag === 'null'
          ) {
            expect(lazyVal, `Initial primitive mismatch for ${sliceName}.${key}`).toEqual(realVal)
          } else if (realTag === 'array') {
            expect(
              (lazyVal as unknown[]).length,
              `Initial array length mismatch for ${sliceName}.${key}`
            ).toBe((realVal as unknown[]).length)
          }
        }
      }
    } finally {
      restore()
    }
  }, 30_000)
})
