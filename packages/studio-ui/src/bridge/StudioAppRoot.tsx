import '../renderer/src/assets/main.css'

import { useEffect, useState } from 'react'
import type { HarpiaTransport } from '@harpia/protocol'
import { I18nProvider } from '../renderer/src/i18n/I18nProvider'
import { RecoverableRenderErrorBoundary } from '../renderer/src/components/error-boundaries/RecoverableRenderErrorBoundary'
import { installAppKeyboardRouter } from '../renderer/src/lib/keyboard/app-keyboard-router'
import { installOsFileDropCancellationGuard } from '../renderer/src/lib/files/drop/os-file-drop-cancellation-guard'
import { installBodyOverlayAttributes } from '../renderer/src/lib/overlay-interaction/body-overlay-attributes'
import { applyDocumentTheme } from '../renderer/src/app-shell/appearance/document-theme'
import App from '../renderer/src/App'
import { installHarpiaStudioApi } from './install-harpia-api'
import { HarpiaTransportProvider } from './transport-context'
import { StudioApprovalOverlay } from './StudioApprovalOverlay'
import { DevInstanceHeaderBadge, getHarpiaDevMeta } from './DevInstanceHeaderBadge'

let globalsInstalled = false

function installTauriTitlebarDrag(): void {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
  document.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (!target) return
    if (
      target.closest(
        'button, a, input, textarea, select, [role="button"], [role="tab"], [role="menuitem"], [contenteditable="true"]'
      )
    ) {
      return
    }
    const isTopTitlebarBand = event.clientY <= 42
    const hasDragAttr =
      target.closest('[data-tauri-drag-region], .titlebar-drag-region, .window-drag-region, .app-drag-region') !==
      null
    if (!isTopTitlebarBand && !hasDragAttr) return
    event.preventDefault()
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: (command: string) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__
    if (event.detail === 2) {
      void internals?.invoke?.('harpia_window_toggle_maximize')?.catch(() => {})
    } else {
      void internals?.invoke?.('harpia_window_start_dragging')?.catch(() => {})
    }
  })
}

function ensureRendererGlobals(): void {
  if (globalsInstalled) return
  globalsInstalled = true
  installOsFileDropCancellationGuard()
  installBodyOverlayAttributes()
  installAppKeyboardRouter()
  installTauriTitlebarDrag()
  applyDocumentTheme('dark', { disableTransitions: false })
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

export interface StudioAppRootProps {
  transport: HarpiaTransport
  thirdPartyLicensesText?: string
}

export function StudioAppRoot({ transport }: StudioAppRootProps): React.JSX.Element {
  const [ready, setReady] = useState(false)

  // Install window.api synchronously before App renders.
  installHarpiaStudioApi(transport)
  ensureRendererGlobals()

  useEffect(() => {
    setReady(true)
  }, [])

  if (!ready) {
    return <div className="min-h-dvh bg-background" />
  }

  return (
    <HarpiaTransportProvider transport={transport}>
      <I18nProvider>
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
