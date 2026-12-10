import { describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { StateCreator } from 'zustand'
import { createLazyLinearIssueRead, createLazyZustandSlice } from './lazy-slice'
import { createLazyPreloadNamespace } from '../web/preload-api/lazy-preload-namespace'

type DemoSlice = {
  items: string[]
  count: number
  loadItems: (tag: string) => Promise<string[]>
  incrementLater: (delta: number) => void
  subscribeUpdates: (cb: (value: number) => void) => () => void
  readCachedCount: () => number
}

describe('createLazyZustandSlice', () => {
  it('keeps initial state synchronously and loads slice once on first action without clobbering state', async () => {
    const loader = vi.fn(async (): Promise<StateCreator<any, [], [], DemoSlice>> => {
      return (set, get) => ({
        items: ['should-not-overwrite'],
        count: 999,
        loadItems: async (tag: string) => {
          const next = [...get().items, tag]
          set({ items: next })
          return next
        },
        incrementLater: (delta: number) => {
          set((s: DemoSlice) => ({ count: s.count + delta }))
        },
        subscribeUpdates: (cb: (value: number) => void) => {
          cb(get().count)
          return () => {}
        },
        readCachedCount: () => get().count
      })
    })

    const store = createStore<DemoSlice>()(
      createLazyZustandSlice<DemoSlice>({
        initialState: { items: ['seed'], count: 10 },
        load: loader as any,
        asyncActions: ['loadItems'],
        syncVoidActions: ['incrementLater'],
        subscribeActions: ['subscribeUpdates'],
        syncOverrides: (_set, get) => ({
          readCachedCount: () => get().count
        })
      }) as any
    )

    expect(loader).not.toHaveBeenCalled()
    expect(store.getState().items).toEqual(['seed'])
    expect(store.getState().readCachedCount()).toBe(10)

    // Mutate state before lazy hydration; hydration must preserve it.
    store.setState({ count: 42 })

    const [a, b] = await Promise.all([
      store.getState().loadItems('first'),
      store.getState().loadItems('second')
    ])

    expect(loader).toHaveBeenCalledTimes(1)
    expect(a).toEqual(['seed', 'first'])
    expect(b).toEqual(['seed', 'first', 'second'])
    expect(store.getState().count).toBe(42)

    store.getState().incrementLater(8)
    expect(store.getState().count).toBe(50)
  })

  it('supports early unsubscribe on subscribeActions before chunk resolves', async () => {
    const unsubscribeReal = vi.fn()
    const subscribeReal = vi.fn(() => unsubscribeReal)
    let resolveLoad!: () => void
    const gate = new Promise<void>((r) => {
      resolveLoad = r
    })

    const store = createStore<DemoSlice>()(
      createLazyZustandSlice<DemoSlice>({
        initialState: { items: [], count: 0 },
        load: (async () => {
          await gate
          return () => ({
            items: [],
            count: 0,
            loadItems: async () => [],
            incrementLater: () => {},
            subscribeUpdates: subscribeReal,
            readCachedCount: () => 0
          })
        }) as any,
        subscribeActions: ['subscribeUpdates']
      }) as any
    )

    const cancel = store.getState().subscribeUpdates(() => {})
    cancel()
    resolveLoad()
    await Promise.resolve()
    await Promise.resolve()

    expect(subscribeReal).not.toHaveBeenCalled()
  })

  it('forwards LinearIssueRead lease lifecycle seamlessly across lazy chunk load', async () => {
    let listener: (() => void) | null = null
    let view: { kind: 'loading' | 'data'; data: string | null } = { kind: 'loading', data: null }
    const read = createLazyLinearIssueRead<string>(async () => ({
      acquire: () => ({
        currentView: () => view,
        subscribe: (fn) => {
          listener = fn
          return () => {
            listener = null
          }
        },
        commit: (v, prev, reduce) => (v.kind === 'data' ? reduce(prev, v.data) : prev),
        waitForCurrentTerminal: async () => {
          view = { kind: 'data', data: 'LIN-42' }
          listener?.()
          return view
        },
        release: () => {}
      })
    }))

    const lease = read.acquire()
    expect(lease.currentView()).toEqual({ kind: 'loading', data: null })
    const terminal = await lease.waitForCurrentTerminal()
    expect(terminal).toEqual({ kind: 'data', data: 'LIN-42' })
    expect(lease.currentView()).toEqual({ kind: 'data', data: 'LIN-42' })
    lease.release()
  })
})

describe('createLazyPreloadNamespace', () => {
  it('loads namespace on first RPC call and handles on* event subscriptions cleanly', async () => {
    const fired: string[] = []
    const realUnsub = vi.fn()
    const loader = vi.fn(async () => ({
      ping: async (msg: string) => `pong:${msg}`,
      onEvent: (cb: (ev: string) => void) => {
        cb('hello')
        return realUnsub
      }
    }))

    const ns = createLazyPreloadNamespace(loader)
    expect(loader).not.toHaveBeenCalled()

    const unsub = ns.onEvent((ev: string) => fired.push(ev))
    const reply = await ns.ping('harpia')

    expect(loader).toHaveBeenCalledTimes(1)
    expect(reply).toBe('pong:harpia')
    expect(fired).toEqual(['hello'])
    unsub()
    expect(realUnsub).toHaveBeenCalledTimes(1)
  })
})
