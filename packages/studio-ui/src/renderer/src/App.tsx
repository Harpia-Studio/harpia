import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConfirmationDialogProvider } from './components/dismiss/confirmation/confirmation-dialog'
import { LinkRoutingPreferenceDialogProvider } from './components/link-actions/link-routing-preference-dialog'
import { isWebClientLocation } from './app-shell/platform/web-client-location'
import { lazyWithRetry as lazy } from './app-shell/startup/lazy-with-retry'
import { WindowControls } from './app-shell/chrome/WindowControls'
import { getAppWindowChrome } from './app-shell/chrome/app-window-chrome'
import { useAppChromeLayout } from './app-shell/chrome/use-app-chrome-layout'
import { useAppSessionPersistence } from './app-shell/storage/use-app-session-persistence'
import { useAppStartupHydration } from './app-shell/startup/use-app-startup-hydration'
import { startNativeChatDraftLoad } from './components/native-chat/drafts/native-chat-draft-startup'
import { runWslMoveRendererStoreRewrites } from './lib/workspace/persistence/wsl-move-renderer-store-rewrites'
import { runWslDriveUncRendererStoreRewrites } from './lib/workspace/persistence/wsl-drive-unc-renderer-store-rewrites'
import { useDocumentAppearance } from './app-shell/appearance/use-document-appearance'
import {
  useFloatingWorkspacePanel
} from './components/floating-terminal/workspace/use-floating-workspace-panel'
import { useOnboardingAndFeatureTips } from './app-shell/startup/use-onboarding-and-feature-tips'
import { usePersistedUIWriter } from './app-shell/storage/use-persisted-ui-writer'
import { useRuntimeGraphSync } from './runtime/sync-runtime-graph/use-runtime-graph-sync'
import { useWindowVisibilityEffects } from './app-shell/chrome/use-window-visibility-effects'
import { SpaceWindowStatePublisher } from './components/workspace-space/SpaceWindowStatePublisher'
import { installActiveWorktreeRemovalSuccessor } from './lib/workspace/activation/active-worktree-removal-successor'
import { isManagedAuthBlocked } from '../../shared/orca-profiles/orca-managed-auth-gate'
import { useAppStore } from './store'

const AppWorkspaceShell = lazy(() =>
  import('./app-shell/AppWorkspaceShell').then((module) => ({
    default: module.AppWorkspaceShell
  }))
)
const AppShellServicesHost = lazy(() =>
  import('./app-shell/AppShellServicesHost').then((module) => ({
    default: module.AppShellServicesHost
  }))
)
const AppBackgroundServices = lazy(() =>
  import('./app-shell/AppBackgroundServices').then((module) => ({
    default: module.AppBackgroundServices
  }))
)
const AppRootSurfaces = lazy(() =>
  import('./app-shell/AppRootSurfaces').then((module) => ({
    default: module.AppRootSurfaces
  }))
)
const UnreadDockBadgeSync = lazy(() =>
  import('./attention/unread/UnreadDockBadgeSync').then((module) => ({
    default: module.UnreadDockBadgeSync
  }))
)
const ManagedSignInGate = lazy(() =>
  import('./components/orca-profiles/ManagedSignInGate').then((module) => ({
    default: module.ManagedSignInGate
  }))
)
const TeamCollabBridge = lazy(() =>
  import('./components/right-sidebar/team-collab/TeamCollabBridge').then((module) => ({
    default: module.TeamCollabBridge
  }))
)
const DeferredConfirmationDialogs = lazy(() =>
  import('./app-shell/DeferredAppDialogs').then((module) => ({
    default: module.DeferredConfirmationDialogs
  }))
)
const DeferredLinkRoutingDialogs = lazy(() =>
  import('./app-shell/DeferredAppDialogs').then((module) => ({
    default: module.DeferredLinkRoutingDialogs
  }))
)
const ManagedSudoApprovalDialog = lazy(() =>
  import('./components/settings/secrets-vault/ManagedSudoApprovalDialog').then((m) => ({
    default: m.ManagedSudoApprovalDialog
  }))
)
const AgentPolicyApprovalDialog = lazy(() =>
  import('./components/settings/agent-policy/AgentPolicyApprovalDialog').then((m) => ({
    default: m.AgentPolicyApprovalDialog
  }))
)
const DeferredPostConfirmationHosts = lazy(() =>
  import('./app-shell/DeferredAppDialogs').then((module) => ({
    default: module.DeferredPostConfirmationHosts
  }))
)
const DeferredGlobalDialogs = lazy(() =>
  import('./app-shell/DeferredAppDialogs').then((module) => ({
    default: module.DeferredGlobalDialogs
  }))
)
const AppGlobalKeybindings = lazy(() =>
  import('./app-shell/AppGlobalKeybindingsHost').then((module) => ({
    default: module.AppGlobalKeybindingsHost
  }))
)

function App(): React.JSX.Element {
  const chrome = getAppWindowChrome()
  // Only the macOS desktop app has a Dock badge.
  const showsDockBadge = chrome.isMac && !chrome.isWebClient && !isWebClientLocation()
  const layout = useAppChromeLayout()
  const persistedUIReady = useAppStore((s) => s.persistedUIReady)
  const [backgroundSurfacesReady, setBackgroundSurfacesReady] = useState(false)
  useEffect(() => {
    if (!persistedUIReady || backgroundSurfacesReady) {
      return
    }
    // Stagger background dialog/observer chunks past initial repo/session hydration so they don't stall startup RPCs.
    const timer = window.setTimeout(() => {
      setBackgroundSurfacesReady(true)
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [backgroundSurfacesReady, persistedUIReady])
  const tilingWindowMode = useAppStore(
    (s) => chrome.supportsLinuxTilingWindowMode && s.settings?.linuxTilingWindowMode === true
  )
  const managedAuthBlocked = useAppStore(
    (s) =>
      isManagedAuthBlocked(s.orcaProfileAuthStatus) ||
      (window.api.orcaProfiles?.initialManagedDevice === true && s.orcaProfileAuthStatus === null)
  )
  const windowControlsWidth = tilingWindowMode ? '46px' : chrome.windowControlsWidth
  const compactWorkspaceChrome = tilingWindowMode && layout.workspaceChromeActive
  const windowControlsHeight = compactWorkspaceChrome
    ? 'var(--workspace-tab-row-height)'
    : chrome.windowControlsHeight
  const layoutStyle = useMemo<React.CSSProperties & Record<`--${string}`, string>>(
    () => ({
      '--collapsed-sidebar-header-width': `${layout.collapsedSidebarHeaderWidth}px`,
      ...(compactWorkspaceChrome && { '--app-header-height': windowControlsHeight })
    }),
    [compactWorkspaceChrome, layout.collapsedSidebarHeaderWidth, windowControlsHeight]
  )
  const floatingWorkspace = useFloatingWorkspacePanel()
  const onboardingGate = useOnboardingAndFeatureTips()

  // Load drafts before the startup chain so no failed step can skip them.
  useEffect(startNativeChatDraftLoad, [])
  // Committed WSL moves only: the list is empty otherwise, and always with the internal gate closed.
  useEffect(() => void runWslMoveRendererStoreRewrites(), [])
  // A Windows-drive conversion's own stores, after the restart that converted the project.
  useEffect(() => void runWslDriveUncRendererStoreRewrites(), [])
  useAppStartupHydration(onboardingGate.applyStartupOnboardingState)
  useAppSessionPersistence()
  useRuntimeGraphSync()
  usePersistedUIWriter()
  useDocumentAppearance()
  useWindowVisibilityEffects()
  // App owns active-selection removal; the Space window only mirrors selection.
  useEffect(() => installActiveWorktreeRemovalSuccessor(), [])

  // Portaled sheets/dialogs live outside .app-layout and need root offsets to clear Windows/Linux controls.
  useLayoutEffect(() => {
    const root = document.documentElement.style
    root.setProperty('--window-controls-width', windowControlsWidth)
    root.setProperty('--window-controls-height', windowControlsHeight)
    root.setProperty('--mac-traffic-lights-width', chrome.macTrafficLightsWidth)
  }, [chrome.macTrafficLightsWidth, windowControlsHeight, windowControlsWidth])

  const { cancelReturnFocusFrame } = floatingWorkspace
  const setAppRootNode = useCallback(
    (node: HTMLDivElement | null): void => {
      // Cancel chrome cleanup work when the App root unmounts.
      if (!node) {
        cancelReturnFocusFrame()
      }
    },
    [cancelReturnFocusFrame]
  )

  return (
    <div
      ref={setAppRootNode}
      className="app-layout"
      data-linux-tiling-window-mode={tilingWindowMode || undefined}
      style={layoutStyle}
    >
      <TooltipProvider>
        {managedAuthBlocked ? (
          <Suspense fallback={null}>
            <ManagedSignInGate />
          </Suspense>
        ) : (
          <>
            <ConfirmationDialogProvider>
              {persistedUIReady ? (
                <Suspense fallback={null}>
                  <DeferredConfirmationDialogs />
                </Suspense>
              ) : null}
              <LinkRoutingPreferenceDialogProvider>
                {persistedUIReady ? (
                  <Suspense fallback={null}>
                    <AppBackgroundServices />
                  </Suspense>
                ) : null}
                {showsDockBadge && persistedUIReady ? (
                  <Suspense fallback={null}>
                    <UnreadDockBadgeSync floatingTerminalOpen={floatingWorkspace.open} />
                  </Suspense>
                ) : null}
                <SpaceWindowStatePublisher />
                <Suspense fallback={null}>
                  <AppShellServicesHost />
                </Suspense>
                <Suspense fallback={<div className="flex flex-1 min-h-0 bg-background" />}>
                  <AppWorkspaceShell layout={layout} floatingWorkspace={floatingWorkspace} />
                </Suspense>
                {persistedUIReady ? (
                  <Suspense fallback={null}>
                    <AppRootSurfaces
                      floatingWorkspace={floatingWorkspace}
                      onboardingGate={onboardingGate}
                    />
                  </Suspense>
                ) : null}
                {backgroundSurfacesReady ? (
                  <Suspense fallback={null}>
                    <DeferredLinkRoutingDialogs />
                    <ManagedSudoApprovalDialog />
                    <AgentPolicyApprovalDialog />
                  </Suspense>
                ) : null}
              </LinkRoutingPreferenceDialogProvider>
            </ConfirmationDialogProvider>
            {backgroundSurfacesReady ? (
              <Suspense fallback={null}>
                <DeferredPostConfirmationHosts />
              </Suspense>
            ) : null}
            {persistedUIReady ? (
              <Suspense fallback={null}>
                <TeamCollabBridge />
              </Suspense>
            ) : null}
          </>
        )}
        {createPortal(
          <Toaster closeButton toastOptions={{ className: 'font-sans text-sm' }} />,
          document.body
        )}
      </TooltipProvider>
      {!managedAuthBlocked && persistedUIReady && (
        <Suspense fallback={null}>
          {backgroundSurfacesReady ? <DeferredGlobalDialogs /> : null}
          {/* Mount last: key owners run in registration order, and the global handler must follow them. */}
          <AppGlobalKeybindings layout={layout} floatingWorkspace={floatingWorkspace} />
        </Suspense>
      )}
      {/* Electron drag hit-testing follows DOM order, ignoring z-index; render controls last to keep them clickable. */}
      {chrome.hasCustomTitleBar && <WindowControls closeOnly={tilingWindowMode} />}
    </div>
  )
}

export default App
