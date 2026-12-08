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

let globalsInstalled = false

function ensureRendererGlobals(): void {
  if (globalsInstalled) return
  globalsInstalled = true
  installOsFileDropCancellationGuard()
  installBodyOverlayAttributes()
  installAppKeyboardRouter()
  applyDocumentTheme('dark', { disableTransitions: false })
  document.title = 'Harpia Studio'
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
    <I18nProvider>
      <RecoverableRenderErrorBoundary
        boundaryId="harpia.root"
        surface="app-root"
        title="Harpia Studio hit a renderer error."
        description="The workspace shell could not finish rendering. Retry to remount it."
      >
        <App />
      </RecoverableRenderErrorBoundary>
    </I18nProvider>
  )
}
