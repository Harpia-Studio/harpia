import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarpiaTransport } from '@harpia/protocol'
import { installHarpiaStudioApi, resolveHarpiaRuntimeMode } from './install-harpia-api'
import { resolveActiveEnvironmentExecutionHostId } from '../renderer/src/web/runtime/client/web-runtime-calls'
import { handleTauriTitlebarMouseDown, shouldStartTauriWindowDrag } from './StudioAppRoot'
import { getAppWindowChrome, isWebRuntimeClient } from '../renderer/src/app-shell/chrome/app-window-chrome'
import {
  appendWsTicket,
  clearStoredAuthToken,
  probeAndAcquireWsConnection,
  readStoredAuthToken,
  resolveConnectWsUrl,
  resolveSafeWsUrl,
  storeAuthToken,
  wsUrlToTicketHttpUrl,
  type StorageLike
} from '../../../../apps/web/src/web-auth'

type TestWindow = typeof globalThis & {
  __HARPIA_RUNTIME_MODE__?: 'desktop' | 'web'
  __ORCA_WEB_CLIENT__?: boolean
  __TAURI_INTERNALS__?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> }
  location?: { origin: string; pathname?: string }
  api?: unknown
}

function createStubTransport(kind: 'tauri' | 'websocket'): HarpiaTransport {
  return {
    kind,
    endpointLabel: `test-${kind}`,
    call: async <TResult,>(): Promise<TResult> => ({}) as TResult,
    close: () => {}
  }
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    }
  }
}

describe('P-DESK-01: desktop vs web runtime identity and window chrome', () => {
  const g = globalThis as TestWindow
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    delete g.__HARPIA_RUNTIME_MODE__
    delete g.__ORCA_WEB_CLIENT__
    delete g.__TAURI_INTERNALS__
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    vi.restoreAllMocks()
  })

  it('resolves desktop mode from explicit runtime flag, Tauri internals, or tauri transport', () => {
    expect(resolveHarpiaRuntimeMode(createStubTransport('websocket'))).toBe('web')
    expect(resolveHarpiaRuntimeMode(createStubTransport('tauri'))).toBe('desktop')

    g.__TAURI_INTERNALS__ = {}
    expect(resolveHarpiaRuntimeMode(createStubTransport('websocket'))).toBe('desktop')
    delete g.__TAURI_INTERNALS__

    g.__HARPIA_RUNTIME_MODE__ = 'desktop'
    expect(resolveHarpiaRuntimeMode(createStubTransport('websocket'))).toBe('desktop')

    g.__HARPIA_RUNTIME_MODE__ = 'web'
    expect(resolveHarpiaRuntimeMode(createStubTransport('tauri'))).toBe('web')
  })

  it('installHarpiaStudioApi keeps __ORCA_WEB_CLIENT__ false in Tauri desktop mode', async () => {
    const fakeWindow: Record<string, unknown> = {
      location: { origin: 'tauri://localhost', pathname: '/' },
      localStorage: createMemoryStorage(),
      __TAURI_INTERNALS__: { invoke: vi.fn().mockResolvedValue(false) }
    }
    ;(globalThis as { window?: unknown }).window = fakeWindow
    g.__HARPIA_RUNTIME_MODE__ = 'desktop'

    installHarpiaStudioApi(createStubTransport('tauri'))

    expect(fakeWindow.__HARPIA_RUNTIME_MODE__).toBe('desktop')
    expect(fakeWindow.__ORCA_WEB_CLIENT__).toBe(false)
    expect(isWebRuntimeClient()).toBe(false)
    expect(resolveActiveEnvironmentExecutionHostId('harpia-local')).toBe('local')

    const api = fakeWindow.api as {
      runtimeEnvironments: {
        list: () => Promise<Array<{ id?: string }>>
        getStatusSnapshots: () => Promise<Array<{ environmentId?: string }>>
      }
    }
    const envs = await api.runtimeEnvironments.list()
    expect(envs.some((env) => env.id === 'harpia-local')).toBe(false)
    const snaps = await api.runtimeEnvironments.getStatusSnapshots()
    expect(snaps.some((snap) => snap.environmentId === 'harpia-local')).toBe(false)
  })

  it('installHarpiaStudioApi sets __ORCA_WEB_CLIENT__ true in web browser mode', () => {
    const fakeWindow: Record<string, unknown> = {
      location: { origin: 'http://127.0.0.1:4173', pathname: '/' },
      localStorage: createMemoryStorage()
    }
    ;(globalThis as { window?: unknown }).window = fakeWindow
    g.__HARPIA_RUNTIME_MODE__ = 'web'

    installHarpiaStudioApi(createStubTransport('websocket'))

    expect(fakeWindow.__HARPIA_RUNTIME_MODE__).toBe('web')
    expect(fakeWindow.__ORCA_WEB_CLIENT__).toBe(true)
    expect(isWebRuntimeClient()).toBe(true)
    expect(resolveActiveEnvironmentExecutionHostId('harpia-local')).toBe('runtime:harpia-local')
  })

  it('computes consistent chrome metrics for desktop vs web across macOS, Linux, and Windows', () => {
    const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    const linuxUa = 'Mozilla/5.0 (X11; Linux x86_64)'
    const winUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'

    const macWeb = getAppWindowChrome({ userAgent: macUa, isWebClient: true })
    expect(macWeb.hasCustomTitleBar).toBe(false)
    expect(macWeb.hasMacTrafficLights).toBe(false)
    expect(macWeb.macTrafficLightsWidth).toBe('0px')
    expect(macWeb.windowControlsWidth).toBe('0px')

    const linuxWeb = getAppWindowChrome({ userAgent: linuxUa, isWebClient: true })
    expect(linuxWeb.hasCustomTitleBar).toBe(false)
    expect(linuxWeb.windowControlsWidth).toBe('0px')

    const macDesktop = getAppWindowChrome({ userAgent: macUa, isWebClient: false })
    expect(macDesktop.hasCustomTitleBar).toBe(false)
    expect(macDesktop.hasMacTrafficLights).toBe(true)
    expect(macDesktop.macTrafficLightsWidth).toBe('80px')

    const linuxDesktop = getAppWindowChrome({ userAgent: linuxUa, isWebClient: false })
    expect(linuxDesktop.hasCustomTitleBar).toBe(true)
    expect(linuxDesktop.supportsLinuxTilingWindowMode).toBe(true)
    expect(linuxDesktop.windowControlsWidth).toBe('138px')
    expect(linuxDesktop.windowControlsHeight).toBe('36px')

    const winDesktop = getAppWindowChrome({ userAgent: winUa, isWebClient: false })
    expect(winDesktop.hasCustomTitleBar).toBe(true)
    expect(winDesktop.supportsLinuxTilingWindowMode).toBe(false)
    expect(winDesktop.windowControlsWidth).toBe('138px')
  })
})

describe('P-DESK-04: Tauri titlebar drag gating and double-click maximize', () => {
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    vi.restoreAllMocks()
  })

  function makeMockElement(matchedSelectors: string[], terminalFocused = false): Element {
    return {
      ownerDocument: {
        documentElement: {
          hasAttribute: (name: string) =>
            terminalFocused && name === 'data-regular-terminal-input-focused'
        }
      },
      closest: (selector: string) => {
        const parts = selector.split(',').map((s) => s.trim())
        return parts.some((part) => matchedSelectors.includes(part)) ? ({} as Element) : null
      }
    } as unknown as Element
  }

  it('never starts a drag inside dialogs, popovers, interactive controls, or non-drag elements', () => {
    expect(shouldStartTauriWindowDrag(makeMockElement(['.titlebar', '[role="dialog"]']))).toBe(false)
    expect(
      shouldStartTauriWindowDrag(
        makeMockElement(['.titlebar', '[data-radix-popper-content-wrapper]'])
      )
    ).toBe(false)
    expect(shouldStartTauriWindowDrag(makeMockElement(['.titlebar', 'button']))).toBe(false)
    expect(shouldStartTauriWindowDrag(makeMockElement(['.titlebar', '.window-controls']))).toBe(false)
    expect(
      shouldStartTauriWindowDrag(makeMockElement(['.titlebar', '[data-linux-tiling-window-mode]']))
    ).toBe(false)
    expect(shouldStartTauriWindowDrag(makeMockElement(['.titlebar'], true))).toBe(false)
    expect(shouldStartTauriWindowDrag(makeMockElement([]))).toBe(false)
  })

  it('starts drag on empty titlebar region and routes double-click through window.api.ui.maximize', () => {
    const invoke = vi.fn().mockResolvedValue(true)
    const maximize = vi.fn()
    ;(globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: { invoke },
      api: { ui: { maximize } }
    }

    const titlebarEl = makeMockElement(['.titlebar'])
    const preventSingle = vi.fn()
    const started = handleTauriTitlebarMouseDown({
      button: 0,
      detail: 1,
      target: titlebarEl,
      preventDefault: preventSingle
    })
    expect(started).toBe(true)
    expect(preventSingle).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('harpia_window_start_dragging')
    expect(maximize).not.toHaveBeenCalled()

    const preventDouble = vi.fn()
    const maximized = handleTauriTitlebarMouseDown({
      button: 0,
      detail: 2,
      target: titlebarEl,
      preventDefault: preventDouble
    })
    expect(maximized).toBe(true)
    expect(preventDouble).toHaveBeenCalledTimes(1)
    expect(maximize).toHaveBeenCalledTimes(1)
  })
})

describe('P-SEC-10: apps/web HARPIA_AUTH_TOKEN ticket exchange and URL validation', () => {
  it('validates safe auto-connect and user-entered WebSocket URLs', () => {
    const httpLoc = { protocol: 'http:', host: '127.0.0.1:4173' }
    const httpsLoc = { protocol: 'https:', host: 'studio.example.com' }

    expect(resolveSafeWsUrl('ws://127.0.0.1:4173/ws', httpLoc)).toBe('ws://127.0.0.1:4173/ws')
    expect(resolveSafeWsUrl('ws://evil.example.com/ws', httpLoc)).toBeUndefined()
    expect(resolveSafeWsUrl('ws://user:pass@127.0.0.1:4173/ws', httpLoc)).toBeUndefined()
    expect(resolveSafeWsUrl('ws://studio.example.com/ws', httpsLoc)).toBeUndefined()
    expect(resolveSafeWsUrl('wss://studio.example.com/ws', httpsLoc)).toBe(
      'wss://studio.example.com/ws'
    )

    expect(resolveConnectWsUrl('http://127.0.0.1:4173', httpLoc).ok).toBe(false)
    expect(resolveConnectWsUrl('ws://remote.example.com/ws', httpsLoc).ok).toBe(false)
    expect(resolveConnectWsUrl('wss://remote.example.com/ws', httpsLoc)).toEqual({
      ok: true,
      wsUrl: 'wss://remote.example.com/ws'
    })
    expect(wsUrlToTicketHttpUrl('ws://127.0.0.1:4173/ws?foo=1')).toBe(
      'http://127.0.0.1:4173/api/auth/ws-ticket'
    )
    expect(wsUrlToTicketHttpUrl('wss://studio.example.com/ws')).toBe(
      'https://studio.example.com/api/auth/ws-ticket'
    )
    expect(appendWsTicket('ws://127.0.0.1:4173/ws', 'abc123')).toBe(
      'ws://127.0.0.1:4173/ws?ticket=abc123'
    )
  })

  it('boots straight through when harpia serve runs without HARPIA_AUTH_TOKEN', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ticket: 'unused', expires_in_secs: 30 }), { status: 200 })
    )
    const result = await probeAndAcquireWsConnection({
      baseWsUrl: 'ws://127.0.0.1:4173/ws',
      token: null,
      fetchImpl: fetchMock
    })
    expect(result).toEqual({
      status: 'ready',
      wsUrl: 'ws://127.0.0.1:4173/ws',
      authRequired: false
    })
  })

  it('prompts for token on 401 and exchanges valid bearer token for single-use WS ticket', async () => {
    const unauthFetch = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }))
    const promptRes = await probeAndAcquireWsConnection({
      baseWsUrl: 'ws://127.0.0.1:4173/ws',
      token: null,
      fetchImpl: unauthFetch
    })
    expect(promptRes).toEqual({ status: 'auth-required', error: null })

    const invalidRes = await probeAndAcquireWsConnection({
      baseWsUrl: 'ws://127.0.0.1:4173/ws',
      token: 'wrong-token',
      explicitSubmit: true,
      fetchImpl: unauthFetch
    })
    expect(invalidRes.status).toBe('auth-required')
    if (invalidRes.status === 'auth-required') {
      expect(invalidRes.error).toContain('Invalid access token')
    }

    const validFetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined
      expect(headers?.Authorization).toBe('Bearer secret-token-123')
      return new Response(
        JSON.stringify({ ticket: 'a'.repeat(64), expires_in_secs: 30 }),
        { status: 200 }
      )
    })
    const okRes = await probeAndAcquireWsConnection({
      baseWsUrl: 'ws://127.0.0.1:4173/ws',
      token: 'secret-token-123',
      explicitSubmit: true,
      fetchImpl: validFetch
    })
    expect(okRes).toEqual({
      status: 'ready',
      wsUrl: `ws://127.0.0.1:4173/ws?ticket=${'a'.repeat(64)}`,
      authRequired: true
    })
  })

  it('stores and clears bearer token in session storage', () => {
    const storage = createMemoryStorage()
    expect(readStoredAuthToken(storage)).toBeNull()
    storeAuthToken('  tok-42  ', storage)
    expect(readStoredAuthToken(storage)).toBe('tok-42')
    clearStoredAuthToken(storage)
    expect(readStoredAuthToken(storage)).toBeNull()
  })
})
