import { restoreStructuredLaunchSurfaces } from '@/lib/agent-session/launch/structured-agent-session-launch-surface'

interface HarpiaBootBridge {
  setStage?: (step: number, label: string, progress: number) => void
  finish?: (label?: string) => void
}

function updateBootSplashStage(step: number, label: string, progress: number): void {
  if (typeof window === 'undefined') return
  const boot = (window as unknown as { __HARPIA_BOOT__?: HarpiaBootBridge }).__HARPIA_BOOT__
  if (boot?.setStage) {
    boot.setStage(step, label, progress)
    return
  }
  const root = document.getElementById('harpia-boot-splash')
  if (!root) return
  const fill = root.querySelector<HTMLElement>('.hb-fill')
  const stepEl = root.querySelector<HTMLElement>('.hb-step')
  const statusEl = root.querySelector<HTMLElement>('.hb-status')
  if (fill) {
    fill.style.transition = 'transform 220ms cubic-bezier(0.23, 1, 0.32, 1)'
    fill.style.transform = `scaleX(${Math.max(0.06, Math.min(1, progress)).toFixed(4)})`
  }
  if (stepEl) stepEl.textContent = `${Math.max(1, Math.min(4, Math.round(step)))}/4`
  if (statusEl) statusEl.textContent = label
}

function finishBootSplash(label = 'Ready'): void {
  if (typeof window === 'undefined') return
  const boot = (window as unknown as { __HARPIA_BOOT__?: HarpiaBootBridge }).__HARPIA_BOOT__
  if (boot?.finish) {
    boot.finish(label)
    return
  }
  const root = document.getElementById('harpia-boot-splash')
  if (!root) return
  root.classList.add('is-leaving')
  window.setTimeout(() => {
    root.remove()
    document.getElementById('harpia-boot-splash-style')?.remove()
    document.getElementById('harpia-boot-splash-theme')?.remove()
  }, 180)
}
import { useEffect, useRef } from 'react'
import { restoreLocalStructuredChatsAtStartup } from '@/runtime/native-chat/local-sessions/local-structured-chats'
import { syncZoomCSSVar } from '@/app-shell/chrome/ui-zoom'
import { recoverStrandedEditorDrafts } from '@/components/editor/model-lifetime/retention/stranded-editor-draft-recovery'
import { installCodexDetachedPaneRestartExecutor } from '@/components/terminal-pane/account-restart/detached/codex-detached-pane-restart-scheduler'
import { useAppStore } from '../../store/index'
import { reconcileHydratedWorkspaceTabModels } from './reconcile-hydrated-workspace-tab-models'
import { useStartupActions } from './use-app-startup-actions'
import { waitForNativeChatDraftsAtStartup } from '../../components/native-chat/drafts/native-chat-draft-startup'
import { WORKTREE_REFRESH_CONCURRENCY } from '../../store/slices/worktrees/listing/worktree-slice-constants'
import { sweepRestoredCodexPanesForStaleAccounts } from '../../lib/agent-session/accounts/codex/codex-stale-pane-sweep'
import { fetchWorkspaceSessionWithRuntimeHostOwners } from '../../lib/workspace/persistence/workspace-session-host-hydration'
import {
  collectFolderWorkspaceKeysFromSession,
  collectWorktreeHydrationRepoIdsFromSession
} from '../../lib/workspace/persistence/workspace-session-hydration-keys'
import { hydratePersistedUIAfterStartupRead } from './startup-ui-hydration'
import {
  logRendererStartupDiagnostic,
  timeRendererStartupStep,
  timeRendererStartupSyncStep
} from '../../startup/startup-diagnostics'
import { recoverFromDegradedStartup } from '../../startup/startup-degraded-recovery'
import { restoreSshConnectionsForStartup } from '../../startup/startup-ssh-connection-restore'
import { collectActiveWorkspaceSshTargetIds } from '../../startup/active-workspace-ssh-targets'
import { publishTerminalViewAttributesAtAppStart } from '../../components/terminal-pane/appearance/terminal-appearance'
import { getSystemPrefersDark } from '../../lib/terminal/appearance/terminal-theme'
import { refreshTerminalProviderSnapshotCapabilities } from '../../components/terminal/provider-snapshots/terminal-provider-snapshot-capability'
import { collectTerminalProviderSnapshotPtyIds } from '../../components/terminal/provider-snapshots/terminal-provider-snapshot-pty-inventory'
import { probeTerminalProviderGoneSessions } from '../../components/terminal/provider-snapshots/terminal-provider-gone-sessions'
import {
  getRepoExecutionHostId,
  isOwnedSshTargetId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { listRuntimeSessionHostsForStartup } from './startup-runtime-session-hosts'
import { mapWithConcurrency } from '../../../../shared/concurrency/map-with-concurrency'
import { collectWslMovedWorkspaceKeysFromSession } from '../../store/repos/wsl-moved-projects'
import { wslMovedSessionReadApi } from '../../store/repos/wsl-moved-local-session-rows'
import { ensureLocalRuntimeCapabilities } from '../../runtime/hosts/capabilities/local-runtime-capabilities'
import {
  finishStartupWorktreeHydration,
  refreshStartupWorktrees
} from '../../startup/startup-worktree-refresh'
import type { OnboardingState } from '../../../../shared/onboarding/onboarding-state-types'

/** Hydrate settings/UI/catalog/session, reconnect and restore terminals before unlocking saves. Failure boots in degraded no-save mode to protect disk state. */
export function useAppStartupHydration(onOnboardingLoaded: (state: OnboardingState) => void): void {
  const actions = useStartupActions()
  // Keep callback and action identities from restarting boot. Sync in preceding effects so discarded renders cannot publish updates.
  const onOnboardingLoadedRef = useRef(onOnboardingLoaded)
  useEffect(() => {
    onOnboardingLoadedRef.current = onOnboardingLoaded
  }, [onOnboardingLoaded])
  const actionsRef = useRef(actions)
  useEffect(() => {
    actionsRef.current = actions
  }, [actions])

  useEffect(() => installCodexDetachedPaneRestartExecutor(), [])

  useEffect(() => {
    // Ask static capabilities before gated session sync; "not asked" reads unsupported and would turn early creates into bare terminals (#19154).
    void ensureLocalRuntimeCapabilities()
    let cancelled = false
    // Cleanup must abort StrictMode’s discarded boot before it spawns more PTYs.
    const abortController = new AbortController()

    // Hydrate immediately after ui.get: persistedUIReady unlocks its writer, so a later fallback must not save defaults (#1158).
    let uiHydrated = false
    // Recovery must not repeat a partially completed reconnect and double-consume PTY/pending state (#1158).
    let reconnectStarted = false
    void (async () => {
      const startupStartedAt = performance.now()
      logRendererStartupDiagnostic('startup-chain-start')
      try {
        // Launch all independent startup IPC reads in parallel at t=0 to eliminate serial roundtrips.
        void actionsRef.current.fetchOrcaProfiles()
        updateBootSplashStage(3, 'Syncing workspace', 0.76)
        const settingsPromise = timeRendererStartupStep('fetch-settings', () =>
          actionsRef.current.fetchSettings({ deferOwnerWorktreeVisibilityDefaults: true })
        )
        const uiGetPromise = timeRendererStartupStep('ui-get', () => window.api.ui.get())
        uiGetPromise.catch(() => {})
        const keybindingsPromise = timeRendererStartupStep('fetch-keybindings', () =>
          actionsRef.current.fetchKeybindings()
        )
        keybindingsPromise.catch(() => {})
        const onboardingPromise = timeRendererStartupStep('onboarding-get', () =>
          window.api.onboarding.get()
        )
        onboardingPromise.catch(() => {})
        const runtimeHostsPromise = timeRendererStartupStep(
          'list-runtime-session-hosts',
          listRuntimeSessionHostsForStartup
        )
        runtimeHostsPromise.catch(() => {})
        // Before the session read: a moved project's local rows must leave before the host's merge in.
        const wslMovedProjectsPromise = useAppStore.getState().fetchWslMovedProjects()
        wslMovedProjectsPromise.catch(() => {})
        // Desktop-only read; must land before the first live host catalog so that answer can drop deleted projects.
        const hostCatalogSeedPromise = timeRendererStartupStep('seed-host-repo-catalogs', () =>
          useAppStore.getState().seedReposFromHostCatalogSnapshots()
        )
        hostCatalogSeedPromise.catch(() => {})

        await settingsPromise
        // Publish composed terminal appearance before panes mount so hidden startup PTYs can answer queries.
        const settings = useAppStore.getState().settings
        publishTerminalViewAttributesAtAppStart(settings, getSystemPrefersDark())
        // Hydrate saved view settings before catalog/session work so first paint reflects them.
        const persistedUI = await uiGetPromise
        uiHydrated = timeRendererStartupSyncStep('hydrate-persisted-ui', () =>
          hydratePersistedUIAfterStartupRead({
            persistedUI,
            cancelled,
            hydratePersistedUI: actionsRef.current.hydratePersistedUI
          })
        )
        finishBootSplash('Ready')
        // Skip remote catalogs for first paint; saved runtimes may wait a full connect timeout.
        await timeRendererStartupStep('fetch-repos-local', () =>
          actionsRef.current.fetchReposForAllHosts({ remoteHosts: 'skip' })
        )
        await timeRendererStartupStep('repo-catalog-settlement', () =>
          actionsRef.current.awaitLocalRepoCatalogSettlement()
        )
        // Folder workspaces depend on projectGroups; preserve that order while session hydration overlaps.
        const localCatalogChain = (async () => {
          await timeRendererStartupStep('fetch-project-groups-local', () =>
            actionsRef.current.fetchProjectGroupsForAllHosts({ remoteHosts: 'skip' })
          )
          await timeRendererStartupStep('fetch-folder-workspaces-local', () =>
            actionsRef.current.fetchFolderWorkspacesForAllHosts({ remoteHosts: 'skip' })
          )
        })()
        const sessionReadPromise = Promise.all([
          runtimeHostsPromise,
          wslMovedProjectsPromise,
          hostCatalogSeedPromise
        ]).then(([startupRuntimeHosts]) =>
          // Restore cached runtime-host partitions without network waits; skip unreadable ones.
          timeRendererStartupStep('session-get', () =>
            fetchWorkspaceSessionWithRuntimeHostOwners(
              // A moved workspace's retained rows share tab ids with its host's live ones.
              wslMovedSessionReadApi(useAppStore.getState().wslMovedProjects),
              useAppStore.getState().repos,
              startupRuntimeHosts.hostIds,
              startupRuntimeHosts.sshHostIdByRuntimeHostId
            )
          )
        )
        const hydrationSessionChain = sessionReadPromise.then(async (sessionRead) => {
          const hydrationRepoIds = collectWorktreeHydrationRepoIdsFromSession(
            sessionRead.session,
            sessionRead.runtimeHostIdByWorkspaceSessionKey
          )
          const hydrationRepoIdSet = new Set(hydrationRepoIds)
          const hydrationRepos = useAppStore.getState().repos.filter(
            (repo) =>
              hydrationRepoIdSet.has(repo.id) &&
              // Disconnected SSH restores local metadata; only runtime-owned repos need placeholders.
              parseExecutionHostId(getRepoExecutionHostId(repo))?.kind !== 'runtime'
          )
          // Git refresh needs shell PATH/WSL CLI readiness, not PTY/hook services. prepare-terminal-startup-restoration fences those later.
          await timeRendererStartupStep('git-environment-barrier-await', () =>
            window.api.app.awaitGitEnvironmentStartupBarrier()
          )
          await timeRendererStartupStep('fetch-hydration-worktrees', () =>
            mapWithConcurrency(hydrationRepos, WORKTREE_REFRESH_CONCURRENCY, (repo) =>
              actionsRef.current.fetchWorktrees(repo.id, {
                executionHostId: getRepoExecutionHostId(repo)
              })
            )
          )
          return sessionRead
        })
        // Settle hydration writers before recovery so no late writer mutates recovered state.
        const [sessionOutcome, catalogOutcome] = await Promise.allSettled([
          hydrationSessionChain,
          localCatalogChain,
          timeRendererStartupStep('native-chat-drafts', waitForNativeChatDraftsAtStartup)
        ])
        if (sessionOutcome.status === 'rejected') {
          throw sessionOutcome.reason
        }
        if (catalogOutcome.status === 'rejected') {
          throw catalogOutcome.reason
        }
        const sessionRead = sessionOutcome.value
        await keybindingsPromise
        await timeRendererStartupStep('repo-catalog-final-settlement', () =>
          actionsRef.current.awaitLocalRepoCatalogSettlement()
        )
        if (!cancelled) {
          const sessionHydrationOptions = {
            additionalValidWorkspaceKeys: collectFolderWorkspaceKeysFromSession(
              sessionRead.session
            ),
            wslMovedChatWorkspaceKeys: collectWslMovedWorkspaceKeysFromSession(
              sessionRead.session,
              useAppStore.getState().wslMovedProjects,
              sessionRead.runtimeHostIdByWorkspaceSessionKey
            )
          }
          timeRendererStartupSyncStep('hydrate-session-stores', () => {
            // The read's host-ownership fields are named as the hydration options it feeds.
            actionsRef.current.hydrateWorkspaceSession(sessionRead.session, {
              ...sessionRead,
              ...sessionHydrationOptions
            })
            actionsRef.current.hydrateTabsSession(sessionRead.session, sessionHydrationOptions)
            actionsRef.current.hydrateEditorSession(sessionRead.session, sessionHydrationOptions)
            actionsRef.current.hydrateBrowserSession(sessionRead.session, sessionHydrationOptions)
            reconcileHydratedWorkspaceTabModels(
              sessionRead.session,
              useAppStore.getState().reconcileWorktreeTabModels
            )
          })
          restoreStructuredLaunchSurfaces()
          recoverStrandedEditorDrafts()
          // Discovery must not wait for terminal or SSH restoration.
          const startupWorktreeRefresh = refreshStartupWorktrees(
            actionsRef.current,
            () => cancelled
          )
          await timeRendererStartupStep('prepare-terminal-startup-restoration', () =>
            window.api.app.prepareTerminalStartupRestoration()
          )
          if (cancelled) {
            return
          }
          // Prune after catalogs hydrate or valid visits disappear; seed missing active-workspace recency (docs/cmd-j-empty-query-ordering.md).
          timeRendererStartupSyncStep('visit-timestamp-prune', () => {
            actionsRef.current.pruneLastVisitedTimestamps()
            actionsRef.current.seedActiveWorktreeLastVisitedIfMissing()
          })
          // Browser profiles can take a 15s runtime RPC and do not gate restoration. Start here without awaiting; the action handles its own failure.
          void timeRendererStartupStep('fetch-browser-session-profiles', () =>
            actionsRef.current.fetchBrowserSessionProfiles()
          ).catch(() => {})
          // Why: local and SSH tabs use this desktop's profiles even when Settings shows a paired server.
          void actionsRef.current.fetchBrowserSessionProfiles(LOCAL_EXECUTION_HOST_ID)
          const onboardingState = await onboardingPromise
          if (!cancelled) {
            onOnboardingLoadedRef.current(onboardingState)
          }

          // Reconnect SSH before PTY attach; defer passphrase targets to focus. Never dial runtime-owned targets here: ssh.connect would dispose the runtime’s relay.
          const connectionIds = (sessionRead.session.activeConnectionIdsAtShutdown ?? []).filter(
            (targetId) => !isOwnedSshTargetId(targetId)
          )
          if (connectionIds.length > 0) {
            try {
              // Await only targets needed for immediately mounted panes; dead background hosts must not stall local restoration.
              const blockingConnectionIds = collectActiveWorkspaceSshTargetIds(
                useAppStore.getState()
              )
              await restoreSshConnectionsForStartup({
                connectionIds,
                blockingConnectionIds,
                setDeferredSshReconnectTargets: actionsRef.current.setDeferredSshReconnectTargets,
                removeDeferredSshReconnectTarget:
                  actionsRef.current.removeDeferredSshReconnectTarget,
                publishSshConnectionState: actionsRef.current.setSshConnectionState
              })
            } catch (err) {
              console.warn('SSH startup reconnect failed:', err)
            }
          } else {
            logRendererStartupDiagnostic('ssh-reconnect-skipped', { connectionIds: 0 })
          }

          // prepare-terminal-startup-restoration already fenced first-window services; main also awaits them here.
          await timeRendererStartupStep('recover-legacy-worker-terminals-pre-reconnect', () =>
            window.api.app.recoverLegacyWorkerTerminalsForRendererStartup()
          )
          const restoredPtyIds = collectTerminalProviderSnapshotPtyIds(useAppStore.getState())
          // Unawaited: liveness answers only widen parking later and must never delay reconnect.
          void probeTerminalProviderGoneSessions(restoredPtyIds)
          await timeRendererStartupStep('terminal-provider-snapshot-capabilities', () =>
            refreshTerminalProviderSnapshotCapabilities(restoredPtyIds)
          )
          reconnectStarted = true
          await timeRendererStartupStep('reconnect-terminals', () =>
            actionsRef.current.reconnectPersistedTerminals(abortController.signal)
          )
          await timeRendererStartupStep('recover-legacy-worker-terminals-post-reconnect', () =>
            window.api.app.recoverLegacyWorkerTerminalsForRendererStartup({ afterReconnect: true })
          )
          await restoreLocalStructuredChatsAtStartup(useAppStore.getState().settings, (restore) =>
            timeRendererStartupStep('project-structured-session-tabs', restore)
          )
          if (cancelled) {
            return
          }
          syncZoomCSSVar()
          // Unlock writes only after all hydration/dependent steps succeed; never save partially restored state (#1158).
          actionsRef.current.setHydrationSucceeded(true)
          actionsRef.current.setTerminalStartupRestorationReady(true)
          // Phase 2 post-paint background work: run on idle so newly revealed UI stays 60/120fps.
          const scheduleIdle = (work: () => void): void => {
            if (typeof window.requestIdleCallback === 'function') {
              window.requestIdleCallback(() => {
                if (!cancelled) work()
              }, { timeout: 1_500 })
            } else {
              window.setTimeout(() => {
                if (!cancelled) work()
              }, 120)
            }
          }
          // After reconnect publishes PTY IDs, re-offer stale Codex accounts even for tabs that never mount.
          scheduleIdle(() => sweepRestoredCodexPanesForStaleAccounts(useAppStore.getState()))
          void startupWorktreeRefresh.then((results) => {
            if (!cancelled) {
              finishStartupWorktreeHydration(results)
            }
          })
          // Require opt-in dev seeding so empty profiles can exercise onboarding without selection hijacking.
          if (
            import.meta.env.DEV &&
            String(import.meta.env.VITE_ACTIVITY_DEV_FIXTURE).toLowerCase() === 'true'
          ) {
            const { seedDevActivityFixture } =
              await import('../../components/activity/development/dev-activity-fixture')
            seedDevActivityFixture()
          }
          logRendererStartupDiagnostic('startup-hydration-done', {
            durationMs: Math.round(performance.now() - startupStartedAt)
          })
        }
      } catch (error) {
        finishBootSplash('Ready')
        await recoverFromDegradedStartup({
          error,
          uiHydrated,
          reconnectStarted,
          isCancelled: () => cancelled,
          hydratePersistedUI: actionsRef.current.hydratePersistedUI,
          reconnectPersistedTerminals: actionsRef.current.reconnectPersistedTerminals,
          abortSignal: abortController.signal
        })
      }
      if (!cancelled) {
        if (typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(() => {
            if (!cancelled) void actionsRef.current.initGitHubCache()
          }, { timeout: 2_000 })
        } else {
          window.setTimeout(() => {
            if (!cancelled) void actionsRef.current.initGitHubCache()
          }, 200)
        }
      }
    })()

    return () => {
      cancelled = true
      abortController.abort()
    }
  }, [])
}
