import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeybindingFileSnapshot } from '../../../../../shared/keybindings/types'
import { getBrowserPlatform } from './web-storage'
import { createNotificationsApi } from './app/web-notifications-api'
import {
  openWebKeybindingFile,
  revealWebKeybindingFile
} from './keybindings/web-keybindings-api'

const mockCallRuntimeResult = vi.fn()
let mockActiveEnvironment: { id: string } | null = null

vi.mock('../runtime/client/web-runtime-calls', () => ({
  callRuntimeResult: (...args: unknown[]) => mockCallRuntimeResult(...args)
}))

vi.mock('../runtime/client/web-runtime-session', () => ({
  requireActiveEnvironmentOrNull: () => mockActiveEnvironment,
  webRuntimeState: {
    activeEnvironment: null,
    worktreeVisibilityDefaultsRuntimeEnvironmentId: null,
    worktreeVisibilityDefaultsRuntimeValue: null,
    worktreeCardV2RuntimeEnvironmentId: null,
    zcodePlanSiteRuntimeOwner: null,
    zcodePlanSiteRuntimeValue: null
  }
}))

import {
  getRuntimeBackedStoredSettings,
  syncRuntimeBackedSettings
} from './preferences/web-preferences-store'
import { createWebOrcaProfilesApi } from './app/web-orca-profiles-api'

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, String(value))
    }
  }
}

function setNavigatorStub(props: {
  userAgent?: string
  platform?: string
  userAgentData?: { platform?: string }
}): void {
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: props.userAgent ?? '',
      platform: props.platform ?? '',
      userAgentData: props.userAgentData
    },
    configurable: true,
    writable: true
  })
}

describe('Web preload Wave 3D fixes', () => {
  const originalNavigator = globalThis.navigator
  const originalWindow = (globalThis as { window?: unknown }).window
  const originalNotification = (globalThis as { Notification?: unknown }).Notification

  beforeEach(() => {
    mockCallRuntimeResult.mockReset()
    mockActiveEnvironment = null
    const localStorage = createMemoryStorage()
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true,
      writable: true
    })
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
      writable: true
    })
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true
    })
    Object.defineProperty(globalThis, 'Notification', {
      value: originalNotification,
      configurable: true,
      writable: true
    })
  })

  describe('getBrowserPlatform (P-DESK-06)', () => {
    it('detects Windows, macOS, and Linux from userAgentData, platform, and userAgent', () => {
      setNavigatorStub({ userAgentData: { platform: 'Windows' } })
      expect(getBrowserPlatform()).toBe('win32')

      setNavigatorStub({ userAgentData: { platform: 'macOS' } })
      expect(getBrowserPlatform()).toBe('darwin')

      setNavigatorStub({ userAgentData: { platform: 'Linux' } })
      expect(getBrowserPlatform()).toBe('linux')

      setNavigatorStub({ platform: 'darwin' })
      expect(getBrowserPlatform()).toBe('darwin')

      setNavigatorStub({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })
      expect(getBrowserPlatform()).toBe('win32')

      setNavigatorStub({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })
      expect(getBrowserPlatform()).toBe('linux')
    })

    it('defaults unknown user agents to linux rather than darwin', () => {
      setNavigatorStub({ userAgent: 'CustomHeadlessClient/1.0', platform: '' })
      expect(getBrowserPlatform()).toBe('linux')
    })
  })

  describe('createNotificationsApi (P-DESK-05)', () => {
    it('returns not-supported when browser Notification API is unavailable', async () => {
      Object.defineProperty(globalThis, 'Notification', {
        value: undefined,
        configurable: true,
        writable: true
      })
      const api = createNotificationsApi()
      expect(await api.getPermissionStatus()).toMatchObject({ supported: false, requested: false })
      expect(await api.probeDelivery()).toEqual({ state: 'unsupported', authoritative: false })
      expect(await api.dispatch({ source: 'test' })).toEqual({
        delivered: false,
        reason: 'not-supported'
      })
    })

    it('requests permission, dispatches a browser Notification, and closes it on dismiss', async () => {
      const closeSpy = vi.fn()
      const created: Array<{ title: string; options?: NotificationOptions }> = []
      class MockNotification {
        static permission: NotificationPermission = 'default'
        static requestPermission = vi.fn(async () => {
          MockNotification.permission = 'granted'
          return 'granted' as NotificationPermission
        })
        onclose: (() => void) | null = null
        close = closeSpy
        constructor(title: string, options?: NotificationOptions) {
          created.push({ title, options })
        }
      }
      Object.defineProperty(globalThis, 'Notification', {
        value: MockNotification,
        configurable: true,
        writable: true
      })

      const api = createNotificationsApi()
      expect(await api.getPermissionStatus()).toMatchObject({ supported: true, requested: false })
      expect(await api.probeDelivery()).toEqual({ state: 'awaiting-decision', authoritative: true })

      const dispatched = await api.dispatch({
        source: 'agent-task-complete',
        notificationId: 'notif-1',
        paneKey: 'tab:leaf',
        repoLabel: 'harpia',
        worktreeLabel: 'main',
        agentLastAssistantMessage: 'All tests passed'
      })
      expect(dispatched).toEqual({ delivered: true })
      expect(MockNotification.requestPermission).toHaveBeenCalledTimes(1)
      expect(created).toEqual([
        {
          title: 'harpia · main',
          options: { body: 'All tests passed', tag: 'notif-1' }
        }
      ])

      const dismissed = await api.dismiss(['notif-1'])
      expect(dismissed).toEqual({ dismissed: 1 })
      expect(closeSpy).toHaveBeenCalledTimes(1)
    })
  })

  describe('keybindings file open/reveal (P-IDE-15)', () => {
    const baseSnapshot: KeybindingFileSnapshot = {
      path: 'Browser local storage',
      platform: 'linux',
      exists: false,
      overrides: {},
      floatingWorkspaceShortcutsActive: false,
      generation: 1,
      defaultOverrides: {},
      commonOverrides: {},
      platformOverrides: {},
      diagnostics: []
    }

    it('returns explicit unsupported result for Browser local storage path', async () => {
      const openPath = vi.fn()
      const openInFileManager = vi.fn()
      ;(window as unknown as { api: unknown }).api = { shell: { openPath, openInFileManager } }

      expect(await openWebKeybindingFile(baseSnapshot)).toMatchObject({
        ok: false,
        unsupported: true
      })
      expect(await revealWebKeybindingFile(baseSnapshot)).toMatchObject({
        ok: false,
        unsupported: true
      })
      expect(openPath).not.toHaveBeenCalled()
      expect(openInFileManager).not.toHaveBeenCalled()
    })

    it('routes real disk paths through window.api.shell.openPath / openInFileManager', async () => {
      const openPath = vi.fn(async () => {})
      const openInFileManager = vi.fn(async () => ({ ok: true }))
      ;(window as unknown as { api: unknown }).api = { shell: { openPath, openInFileManager } }

      const diskSnapshot: KeybindingFileSnapshot = {
        ...baseSnapshot,
        path: '/home/dev/.harpia/keybindings.json'
      }
      expect(await openWebKeybindingFile(diskSnapshot)).toMatchObject({ ok: true })
      expect(openPath).toHaveBeenCalledWith('/home/dev/.harpia/keybindings.json', 'local')

      expect(await revealWebKeybindingFile(diskSnapshot)).toMatchObject({ ok: true })
      expect(openInFileManager).toHaveBeenCalledWith('/home/dev/.harpia/keybindings.json', 'local')
    })
  })

  describe('settings full sync & profiles RPC delegation (P-SYNC-02)', () => {
    it('syncs mutated settings beyond the legacy allowlist to settings.update and hydrates from settings.get', async () => {
      mockActiveEnvironment = { id: 'harpia-local' }
      mockCallRuntimeResult.mockImplementation(async (method: string, params?: unknown) => {
        if (method === 'settings.update') {
          return { settings: params }
        }
        if (method === 'settings.get') {
          return {
            settings: {
              theme: 'light',
              terminalFontSize: 15,
              uiLanguage: 'en'
            }
          }
        }
        return {}
      })

      const updated = await syncRuntimeBackedSettings({
        theme: 'light',
        terminalFontSize: 15
      })
      expect(mockCallRuntimeResult).toHaveBeenCalledWith(
        'settings.update',
        expect.objectContaining({ theme: 'light', terminalFontSize: 15 }),
        15_000
      )
      expect(updated.theme).toBe('light')
      expect(updated.terminalFontSize).toBe(15)

      const hydrated = await getRuntimeBackedStoredSettings()
      expect(hydrated.theme).toBe('light')
      expect(hydrated.terminalFontSize).toBe(15)
    })

    it('delegates orcaProfiles list, createLocal, and switchProfile to Rust profile.* RPCs', async () => {
      mockActiveEnvironment = { id: 'harpia-local' }
      const profiles = [{ id: 'default', name: 'Personal', createdAtMs: 100 }]
      let activeProfileId = 'default'

      mockCallRuntimeResult.mockImplementation(
        async (method: string, params?: Record<string, unknown>) => {
          if (method === 'profile.list') {
            return { activeProfileId, profiles: [...profiles] }
          }
          if (method === 'profile.create') {
            const entry = {
              id: String(params?.id ?? 'work'),
              name: String(params?.name ?? 'Work'),
              createdAtMs: 200
            }
            profiles.push(entry)
            return entry
          }
          if (method === 'profile.switch') {
            activeProfileId = String(params?.id ?? activeProfileId)
            return { activeProfileId, profiles: [...profiles] }
          }
          return {}
        }
      )

      const api = createWebOrcaProfilesApi().orcaProfiles!
      const listed = await api.list()
      expect(listed.multiProfileUi).toBe(true)
      expect(listed.activeProfileId).toBe('default')
      expect(listed.profiles).toHaveLength(1)

      const created = await api.createLocal({ name: 'Work' })
      expect(created.profile.name).toBe('Work')
      expect(created.profiles).toHaveLength(2)

      expect(await api.switchProfile({ profileId: 'default' })).toEqual({
        status: 'already-active'
      })
      expect(await api.switchProfile({ profileId: created.profile.id })).toEqual({
        status: 'relaunching'
      })
      expect(activeProfileId).toBe(created.profile.id)
    })
  })
})
