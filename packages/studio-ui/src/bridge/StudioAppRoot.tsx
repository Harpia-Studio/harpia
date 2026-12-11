import '../renderer/src/assets/main.css'

import { useEffect } from 'react'
import type {
  HarpiaTransport,
  UiCommandAckParams,
  UiCommandAction,
  UiCommandEvent
} from '@harpia/protocol'
import type { TopLevelView } from '../shared/ui-chrome/ui-chrome-types'
import { useAppStore } from '../renderer/src/store'
import { I18nProvider } from '../renderer/src/i18n/I18nProvider'
import { RecoverableRenderErrorBoundary } from '../renderer/src/components/error-boundaries/RecoverableRenderErrorBoundary'
import { installAppKeyboardRouter } from '../renderer/src/lib/keyboard/app-keyboard-router'
import { installOsFileDropCancellationGuard } from '../renderer/src/lib/files/drop/os-file-drop-cancellation-guard'
import { installBodyOverlayAttributes } from '../renderer/src/lib/overlay-interaction/body-overlay-attributes'
import { applyDocumentTheme } from '../renderer/src/app-shell/appearance/document-theme'
import {
  applyHarpiaPresetToDocument,
  readHarpiaThemePreferences,
  resolveActiveHarpiaPreset
} from '../renderer/src/app-shell/appearance/harpia-theme-presets'
import App from '../renderer/src/App'
import { DesktopSplashReadySignal } from './desktop-splash-handoff'
import { installHarpiaStudioApi } from './install-harpia-api'
import { HarpiaTransportProvider } from './transport-context'
import { StudioApprovalOverlay } from './StudioApprovalOverlay'
import { DevInstanceHeaderBadge, getHarpiaDevMeta } from './DevInstanceHeaderBadge'
import { harpiaTelemetry } from './harpia-telemetry'
import { setThirdPartyLicensesText } from '../renderer/src/components/settings/general/third-party-licenses-store'

let globalsInstalled = false

const TAURI_NO_DRAG_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'option',
  'label',
  'summary',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="slider"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[data-radix-popper-content-wrapper]',
  '[data-slot="dialog-overlay"]',
  '[data-slot="dialog-content"]',
  '[data-slot="sheet-overlay"]',
  '[data-slot="sheet-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="context-menu-content"]',
  '[data-slot="select-content"]',
  '[data-slot="command-dialog"]',
  '.window-controls',
  '.right-sidebar-header-no-drag',
  '[data-no-tauri-drag]',
  '[class*="[-webkit-app-region:no-drag]"]'
].join(', ')

const TAURI_DRAG_REGION_SELECTOR = [
  '[data-tauri-drag-region]',
  '.titlebar-drag-region',
  '.window-drag-region',
  '.app-drag-region',
  '.titlebar',
  '.titlebar-left',
  '.right-sidebar-header-drag',
  '[data-terminal-focus-release-surface="true"]',
  '[class*="[-webkit-app-region:drag]"]'
].join(', ')

export function shouldStartTauriWindowDrag(target: Element | null): boolean {
  if (!target) return false
  if (target.ownerDocument?.documentElement?.hasAttribute('data-regular-terminal-input-focused')) {
    return false
  }
  if (target.closest('[data-linux-tiling-window-mode]')) return false
  if (target.closest(TAURI_NO_DRAG_SELECTOR)) return false
  return target.closest(TAURI_DRAG_REGION_SELECTOR) !== null
}

export function handleTauriTitlebarMouseDown(
  event: Pick<MouseEvent, 'button' | 'detail' | 'target' | 'preventDefault'>
): boolean {
  if (event.button !== 0 || event.detail > 2) return false
  const rawTarget = event.target
  const target =
    rawTarget && typeof (rawTarget as Element).closest === 'function'
      ? (rawTarget as Element)
      : null
  if (!shouldStartTauriWindowDrag(target)) return false
  event.preventDefault()
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__?: { invoke?: (command: string) => Promise<unknown> }
    }
  ).__TAURI_INTERNALS__
  if (event.detail === 2) {
    if (typeof window.api?.ui?.maximize === 'function') {
      window.api.ui.maximize()
    } else {
      void internals?.invoke?.('harpia_window_toggle_maximize')?.catch(() => {})
    }
  } else {
    void internals?.invoke?.('harpia_window_start_dragging')?.catch(() => {})
  }
  return true
}

function installTauriTitlebarDrag(): void {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  document.addEventListener('mousedown', (event) => {
    handleTauriTitlebarMouseDown(event)
  })
}

function installTauriDesktopWindowFrame(): void {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  const root = document.documentElement
  root.setAttribute('data-harpia-desktop-window', '')
  const setMaximizedAttr = (maximized: boolean): void => {
    if (maximized) {
      root.setAttribute('data-harpia-window-maximized', 'true')
    } else {
      root.removeAttribute('data-harpia-window-maximized')
    }
  }
  const syncMaximized = (): void => {
    void window.api?.ui
      ?.isMaximized?.()
      .then((max) => setMaximizedAttr(Boolean(max)))
      .catch(() => {})
  }
  syncMaximized()
  window.api?.ui?.onMaximizeChanged?.((max) => setMaximizedAttr(Boolean(max)))
  let resizeTimer: number | null = null
  window.addEventListener('resize', () => {
    if (resizeTimer !== null) window.clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(syncMaximized, 80)
  })
}

function ensureRendererGlobals(): void {
  if (globalsInstalled) return
  globalsInstalled = true
  installOsFileDropCancellationGuard()
  installBodyOverlayAttributes()
  installAppKeyboardRouter()
  installTauriTitlebarDrag()
  installTauriDesktopWindowFrame()
  const initialThemePrefs = readHarpiaThemePreferences()
  const initialMode = initialThemePrefs.customModeActive ? initialThemePrefs.customDraft.mode : 'dark'
  applyDocumentTheme(initialMode, { disableTransitions: false })
  applyHarpiaPresetToDocument(resolveActiveHarpiaPreset(initialThemePrefs, initialMode), {
    syncDocumentMode: false
  })
  const devMeta = getHarpiaDevMeta()
  if (devMeta && devMeta.channel !== 'prod') {
    const label = devMeta.branch ?? devMeta.worktree ?? devMeta.channel
    const commit = devMeta.commit ? ` @ ${devMeta.commit}` : ''
    const slot = devMeta.slot > 1 ? ` (#${devMeta.slot})` : ''
    document.title = `Harpia ${devMeta.channel === 'dev' ? 'Dev' : 'Preview'} - ${label}${commit}${slot}`
  } else {
    document.title = 'Harpia Studio'
  }
}

const STUDIO_VIEW_ALIASES: Record<string, TopLevelView> = {
  workspace: 'terminal',
  terminal: 'terminal',
  dashboard: 'activity',
  activity: 'activity',
  diagnostics: 'settings',
  settings: 'settings',
  tasks: 'tasks',
  automations: 'automations',
  space: 'space',
  skills: 'skills',
  'ai-memory': 'ai-memory',
  'harpia-hub': 'harpia-hub',
  plugins: 'plugins',
  artifacts: 'artifacts',
  mobile: 'mobile'
}

const VALID_WORKBENCH_TABS = new Set(['chat', 'terminal', 'editor', 'overview'])

export interface StudioUiCommandStoreTarget {
  setActiveView: (view: TopLevelView) => void
  setActiveWorktree: (worktreeId: string | null) => void
  goBackWorktree?: () => void
  goForwardWorktree?: () => void
  setSidebarOpen: (open: boolean) => void
  setSidebarWidth: (width: number) => void
  openSettingsPage: () => void
  closeSettingsPage: () => void
  openModal: (modal: 'command-palette', data?: Record<string, unknown>) => void
  closeModal: () => void
}

export function executeStudioUiCommand(
  action: UiCommandAction,
  store: StudioUiCommandStoreTarget
): { ok: boolean; error?: string } {
  switch (action.kind) {
    case 'setActiveView': {
      const mapped = STUDIO_VIEW_ALIASES[action.view]
      if (!mapped) {
        return { ok: false, error: `invalid view '${action.view}'` }
      }
      store.setActiveView(mapped)
      return { ok: true }
    }
    case 'setWorkbenchTab': {
      if (!VALID_WORKBENCH_TABS.has(action.tab)) {
        return { ok: false, error: `invalid workbench tab '${action.tab}'` }
      }
      store.setActiveView('terminal')
      return { ok: true }
    }
    case 'selectWorkspace': {
      store.setActiveWorktree(action.workspaceId ?? null)
      return { ok: true }
    }
    case 'navigateBack': {
      store.goBackWorktree?.()
      return { ok: true }
    }
    case 'navigateForward': {
      store.goForwardWorktree?.()
      return { ok: true }
    }
    case 'setSidebar': {
      if (typeof action.open === 'boolean') {
        store.setSidebarOpen(action.open)
      }
      if (typeof action.width === 'number' && Number.isFinite(action.width)) {
        store.setSidebarWidth(action.width)
      }
      return { ok: true }
    }
    case 'setAppRail': {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent('harpia:ui:setAppRail', { detail: { visible: Boolean(action.visible) } })
        )
      }
      return { ok: true }
    }
    case 'openSettings': {
      store.openSettingsPage()
      return { ok: true }
    }
    case 'closeSettings': {
      store.closeSettingsPage()
      return { ok: true }
    }
    case 'openCommandPalette': {
      const mode = action.mode === 'workspaces' ? 'workspaces' : 'all'
      store.openModal('command-palette', { mode })
      return { ok: true }
    }
    case 'closeCommandPalette': {
      store.closeModal()
      return { ok: true }
    }
    case 'setLocale': {
      if (action.locale !== 'en' && action.locale !== 'pt-BR') {
        return { ok: false, error: `unsupported locale '${action.locale}'` }
      }
      const settingsSet = (
        window as unknown as { api?: { settings?: { set?: (p: Record<string, unknown>) => Promise<unknown> } } }
      )?.api?.settings?.set
      if (typeof settingsSet === 'function') {
        void settingsSet({ language: action.locale }).catch(() => {})
      }
      return { ok: true }
    }
    case 'toggleStatusBarWidget': {
      if (!action.key || typeof action.key !== 'string') {
        return { ok: false, error: 'invalid status bar widget' }
      }
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent('harpia:ui:toggleStatusBarWidget', { detail: { key: action.key } })
        )
      }
      return { ok: true }
    }
    case 'notify': {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent('harpia:ui:notify', {
            detail: {
              title: action.title,
              message: action.message,
              level: action.level ?? 'info'
            }
          })
        )
      }
      return { ok: true }
    }
    default:
      return { ok: false, error: 'unsupported UI command action' }
  }
}

export function attachStudioUiCommandBridge(
  transport: HarpiaTransport,
  getStore: () => StudioUiCommandStoreTarget = () => useAppStore.getState()
): () => void {
  if (!transport.subscribe) {
    return () => {}
  }
  return transport.subscribe('ui.command', (evt) => {
    const payload = evt?.payload as UiCommandEvent | null
    if (!payload || typeof payload.commandId !== 'string' || !payload.action) return
    const result = executeStudioUiCommand(payload.action, getStore())
    const ack: UiCommandAckParams = {
      commandId: payload.commandId,
      ok: result.ok,
      error: result.error ?? null
    }
    void transport.call('ui.command.ack', ack).catch(() => {
      // Best-effort command acknowledgement.
    })
  })
}

function StudioUiCommandBridge({ transport }: { transport: HarpiaTransport }): null {
  useEffect(() => attachStudioUiCommandBridge(transport), [transport])
  return null
}

export interface StudioAppRootProps {
  transport: HarpiaTransport
  thirdPartyLicensesText?: string
}

export function StudioAppRoot({
  transport,
  thirdPartyLicensesText
}: StudioAppRootProps): React.JSX.Element {
  // Install window.api and telemetry synchronously once per transport so <App /> mounts on frame 0.
  if (typeof thirdPartyLicensesText === 'string' && thirdPartyLicensesText.trim().length > 0) {
    setThirdPartyLicensesText(thirdPartyLicensesText)
  }
  harpiaTelemetry.init(transport)
  installHarpiaStudioApi(transport)
  ensureRendererGlobals()

  return (
    <HarpiaTransportProvider transport={transport}>
      <I18nProvider>
        <DesktopSplashReadySignal />
        <StudioUiCommandBridge transport={transport} />
        <RecoverableRenderErrorBoundary
          boundaryId="harpia.root"
          surface="app-root"
          title="Harpia Studio hit a renderer error."
          description="The workspace shell could not finish rendering. Retry to remount it."
        >
          <App />
          <DevInstanceHeaderBadge />
          <StudioApprovalOverlay transport={transport} />
        </RecoverableRenderErrorBoundary>
      </I18nProvider>
    </HarpiaTransportProvider>
  )
}
