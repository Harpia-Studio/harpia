import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarpiaTransport } from '@harpia/protocol'
import {
  createLazyPreloadNamespace,
  LAZY_PRELOAD_META,
  type LazyPreloadMeta
} from './lazy-preload-namespace'
import {
  getFallbackInvocations,
  resetFallbackInvocations,
  withFallback
} from './web-fallback-api'
import { createWebPreloadApi } from '../web-preload-api'
import { installHarpiaStudioApi } from '../../../../bridge/install-harpia-api'

function installFakeWindow(): { fakeWindow: Record<string, unknown>; restore: () => void } {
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
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  }
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('localStorage', fakeStorage)
  vi.stubGlobal('sessionStorage', fakeStorage)
  return {
    fakeWindow,
    restore: () => vi.unstubAllGlobals()
  }
}

describe('createLazyPreloadNamespace + withFallback contract', () => {
  beforeEach(() => {
    resetFallbackInvocations()
  })

  it('implements has/ownKeys/getOwnPropertyDescriptor so withFallback delegates declared methods', async () => {
    const loader = vi.fn(async () => ({
      get: async (x: number) => x * 2,
      onUpdate: (cb: (val: string) => void) => {
        cb('loaded')
        return () => {}
      },
      disabledHook: undefined as unknown as () => void
    }))

    const lazy = createLazyPreloadNamespace({
      keys: ['get', 'onUpdate', 'disabledHook'],
      undefinedKeys: ['disabledHook'],
      load: loader
    })
    const wrapped = withFallback({ demo: lazy }, [])

    // Declared keys are visible via `in` and Object.keys BEFORE module loads.
    expect('get' in wrapped.demo).toBe(true)
    expect('onUpdate' in wrapped.demo).toBe(true)
    expect('disabledHook' in wrapped.demo).toBe(true)
    expect('nonExistent' in wrapped.demo).toBe(false)
    expect(Object.keys(wrapped.demo)).toEqual(['get', 'onUpdate', 'disabledHook'])
    expect(loader).not.toHaveBeenCalled()

    // Explicit undefinedKeys stay undefined (not turned into fallback proxy).
    expect(wrapped.demo.disabledHook).toBeUndefined()

    // Declared async method invokes real loader and never hits fallback.
    await expect(wrapped.demo.get(21)).resolves.toBe(42)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(getFallbackInvocations()).toEqual([])

    // Undeclared method falls through to withFallback cleanly and records fallback hit.
    const missing = (wrapped.demo as unknown as Record<string, () => Promise<unknown>>).listMissing
    expect(typeof missing).toBe('function')
    await expect(missing()).resolves.toEqual([])
    expect(getFallbackInvocations()).toEqual([{ path: 'demo.listMissing', benign: true }])
  })

  it('supports synchronous unsubscribe on on* methods before lazy module resolves', async () => {
    const teardown = vi.fn()
    const received: string[] = []
    let resolveLoader!: (val: { onEvent: (cb: (s: string) => void) => () => void }) => void
    const lazy = createLazyPreloadNamespace({
      keys: ['onEvent'],
      load: () =>
        new Promise((resolve) => {
          resolveLoader = resolve
        })
    })

    const unsub = lazy.onEvent((s) => received.push(s))
    expect(typeof unsub).toBe('function')

    // Unsubscribe before load resolves cancels subscription cleanly.
    unsub()
    resolveLoader({
      onEvent: (cb) => {
        cb('should-not-deliver')
        return teardown
      }
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(received).toEqual([])
    expect(teardown).not.toHaveBeenCalled()
  })

  it('verifies 100% key and undefinedKeys parity for EVERY lazy namespace in createWebPreloadApi()', async () => {
    const { restore } = installFakeWindow()
    try {
      const rawApi = createWebPreloadApi() as unknown as Record<string, unknown>
      const lazyEntries: Array<[string, LazyPreloadMeta]> = []

      for (const [ns, value] of Object.entries(rawApi)) {
        if (value && typeof value === 'object' && LAZY_PRELOAD_META in value) {
          const meta = (value as Record<PropertyKey, unknown>)[LAZY_PRELOAD_META] as LazyPreloadMeta
          lazyEntries.push([ns, meta])
        }
      }

      // Ensure we actually audited all lazy namespaces (not an empty loop).
      expect(lazyEntries.length).toBeGreaterThanOrEqual(25)

      for (const [ns, meta] of lazyEntries) {
        const real = await meta.load()
        const realKeys = Object.keys(real).sort()
        const manifestKeys = [...meta.keys].sort()
        expect(manifestKeys, `Manifest keys mismatch for window.api.${ns}`).toEqual(realKeys)

        const realUndefinedKeys = realKeys.filter((k) => real[k] === undefined).sort()
        const manifestUndefinedKeys = [...meta.undefinedKeys].sort()
        expect(
          manifestUndefinedKeys,
          `undefinedKeys mismatch for window.api.${ns}`
        ).toEqual(realUndefinedKeys)

        // Verify pre-load proxy behavior matches real object.
        const proxy = rawApi[ns] as Record<string, unknown>
        for (const k of realKeys) {
          expect(k in proxy, `'${k}' in window.api.${ns} must be true`).toBe(true)
          if (real[k] === undefined) {
            expect(proxy[k], `window.api.${ns}.${k} must be undefined`).toBeUndefined()
          } else {
            expect(typeof proxy[k], `typeof window.api.${ns}.${k}`).toBe(typeof real[k])
          }
        }
        expect('__definitelyMissingMethod__' in proxy).toBe(false)
        expect(proxy.__definitelyMissingMethod__).toBeUndefined()
      }
    } finally {
      restore()
    }
  })

  it('composes installHarpiaStudioApi with ONE fallback wrapper and preserves has/overrides/rateLimits', async () => {
    const { fakeWindow, restore } = installFakeWindow()

    const transport: HarpiaTransport = {
      kind: 'websocket',
      endpointLabel: 'test',
      call: async <TResult,>(method: string) => {
        if (method === 'account.list') return [] as unknown as TResult
        return {} as TResult
      },
      echoBinaryFrame: async () => ({ channelId: 0, opcode: 0, payload: new Uint8Array() }),
      subscribe: () => () => {},
      systemInfo: async () => ({} as never),
      ping: async () => ({ ok: true } as never)
    }

    try {
      installHarpiaStudioApi(transport)
      const api = fakeWindow.api as Record<string, Record<string, unknown>>

      expect('rateLimits' in api).toBe(true)
      expect('get' in api.rateLimits).toBe(true)
      expect('onUpdate' in api.rateLimits).toBe(true)
      expect('managedSudo' in api).toBe(true)
      expect('agentPolicy' in api).toBe(true)
      expect('bundledPlan' in api.skills).toBe(true)
      expect('discover' in api.skills).toBe(true)
      expect('patchEntries' in api.session).toBe(true)
      expect(api.session.patchEntries).toBeUndefined()
      expect('beginRemovalSnapshotPruneBatch' in api.workspaceCleanup).toBe(true)
      expect(api.workspaceCleanup.beginRemovalSnapshotPruneBatch).toBeUndefined()

      // Calling rateLimits.get() MUST return a valid RateLimitState with .antigravity (never undefined).
      const rl = (await (api.rateLimits.get as () => Promise<Record<string, unknown>>)())
      expect(rl).toBeTruthy()
      expect(rl.claude).toBeDefined()
      expect(rl.codex).toBeDefined()
      expect(rl.antigravity).toBeDefined()
      expect(getFallbackInvocations().filter((i) => i.path.startsWith('rateLimits'))).toEqual([])

      // Patched function-proxy namespace (linear) must preserve both its override AND runtime RPC calls.
      expect('onLinkedIssueUpdated' in api.linear).toBe(true)
      expect('status' in api.linear).toBe(true)
      const linearStatusRes = (await (api.linear.status as () => Promise<Record<string, unknown>>)())
      expect(linearStatusRes).toEqual({ connected: false, authenticated: false })
      expect(getFallbackInvocations().filter((i) => i.path.startsWith('linear'))).toEqual([])
    } finally {
      restore()
    }
  })
})
