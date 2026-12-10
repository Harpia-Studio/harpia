import { describe, expect, it, vi } from 'vitest'
import { createLazyPreloadNamespace } from './lazy-preload-namespace'
import { withFallback } from './web-fallback-api'

describe('createLazyPreloadNamespace wrapped by withFallback', () => {
  it('forwards calls through withFallback into the lazy namespace instead of returning fallback undefined', async () => {
    const get = vi.fn(async () => ({ antigravity: null, claude: null, codex: null }))
    const api = withFallback(
      {
        rateLimits: createLazyPreloadNamespace(async () => ({ get }))
      },
      []
    ) as unknown as {
      rateLimits: {
        get: () => Promise<Record<string, unknown>>
        listUnknown: () => Promise<unknown[]>
      }
    }

    const res = await api.rateLimits.get()
    expect(get).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ antigravity: null, claude: null, codex: null })

    // Missing desktop-only list* method still degrades safely to [] instead of throwing.
    const unknownList = await api.rateLimits.listUnknown()
    expect(unknownList).toEqual([])
  })
})
