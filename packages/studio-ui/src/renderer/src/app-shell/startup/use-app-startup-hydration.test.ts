import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { createLazyZustandSlice } from '../../store/lazy-slice'
import { selectStartupActions, type StartupActions } from './startup-actions-selector'

type HookRuntimeState = {
  cursor: number
  refs: Array<{ current: unknown }>
  effects: Array<{
    deps: readonly unknown[] | undefined
    effect: () => void | (() => void)
    cleanup?: () => void
  }>
  pendingEffects: Array<() => void>
}

const hookRuntime: HookRuntimeState = {
  cursor: 0,
  refs: [],
  effects: [],
  pendingEffects: []
}

function resetHookRuntime(): void {
  for (const slot of hookRuntime.effects) {
    slot?.cleanup?.()
  }
  hookRuntime.cursor = 0
  hookRuntime.refs = []
  hookRuntime.effects = []
  hookRuntime.pendingEffects = []
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined
): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

vi.mock('react', () => ({
  useRef: <T,>(initial: T) => {
    const idx = hookRuntime.cursor++
    if (!(idx in hookRuntime.refs)) {
      hookRuntime.refs[idx] = { current: initial }
    }
    return hookRuntime.refs[idx] as { current: T }
  },
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = hookRuntime.cursor++
    const prev = hookRuntime.effects[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      hookRuntime.pendingEffects.push(() => {
        prev?.cleanup?.()
        const cleanup = effect()
        hookRuntime.effects[idx] = {
          deps,
          effect,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined
        }
      })
    }
  }
}))

type TestAppState = StartupActions & {
  settings: Record<string, unknown>
  repos: unknown[]
  wslMovedProjects: unknown[]
  githubTaskCache: { kind: 'stub' | 'real' }
  fetchWslMovedProjects: () => Promise<void>
  seedReposFromHostCatalogSnapshots: () => Promise<void>
  reconcileWorktreeTabModels: () => void
}

let activeStore: StoreApi<TestAppState>

const useAppStoreMock = Object.assign(
  <T,>(selector: (state: TestAppState) => T): T => selector(activeStore.getState()),
  {
    getState: () => activeStore.getState(),
    setState: (partial: Partial<TestAppState>) => activeStore.setState(partial)
  }
)

vi.mock('../../store/index', () => ({
  useAppStore: useAppStoreMock
}))

vi.mock('@/lib/agent-session/launch/structured-agent-session-launch-surface', () => ({
  restoreStructuredLaunchSurfaces: vi.fn()
}))
vi.mock('@/runtime/native-chat/local-sessions/local-structured-chats', () => ({
  restoreLocalStructuredChatsAtStartup: vi.fn(async () => {})
}))
vi.mock('@/app-shell/chrome/ui-zoom', () => ({
  syncZoomCSSVar: vi.fn()
}))
vi.mock('@/components/editor/model-lifetime/retention/stranded-editor-draft-recovery', () => ({
  recoverStrandedEditorDrafts: vi.fn()
}))
vi.mock(
  '@/components/terminal-pane/account-restart/detached/codex-detached-pane-restart-scheduler',
  () => ({
    installCodexDetachedPaneRestartExecutor: vi.fn(() => () => {})
  })
)
vi.mock('./reconcile-hydrated-workspace-tab-models', () => ({
  reconcileHydratedWorkspaceTabModels: vi.fn()
}))
vi.mock('../../components/native-chat/drafts/native-chat-draft-startup', () => ({
  waitForNativeChatDraftsAtStartup: vi.fn(async () => {})
}))
vi.mock('../../lib/agent-session/accounts/codex/codex-stale-pane-sweep', () => ({
  sweepRestoredCodexPanesForStaleAccounts: vi.fn()
}))
vi.mock('../../lib/workspace/persistence/workspace-session-host-hydration', () => ({
  fetchWorkspaceSessionWithRuntimeHostOwners: vi.fn(async () => ({
    session: { activeConnectionIdsAtShutdown: [] },
    runtimeHostIdByWorkspaceSessionKey: {}
  }))
}))
vi.mock('../../lib/workspace/persistence/workspace-session-hydration-keys', () => ({
  collectFolderWorkspaceKeysFromSession: vi.fn(() => []),
  collectWorktreeHydrationRepoIdsFromSession: vi.fn(() => [])
}))
vi.mock('./startup-ui-hydration', () => ({
  hydratePersistedUIAfterStartupRead: vi.fn(() => true)
}))
vi.mock('../../startup/startup-diagnostics', () => ({
  logRendererStartupDiagnostic: vi.fn(),
  timeRendererStartupStep: vi.fn((_name: string, fn: () => Promise<unknown>) => fn()),
  timeRendererStartupSyncStep: vi.fn((_name: string, fn: () => unknown) => fn())
}))
const recoverFromDegradedStartupMock = vi.fn(async () => {})
vi.mock('../../startup/startup-degraded-recovery', () => ({
  recoverFromDegradedStartup: recoverFromDegradedStartupMock
}))
vi.mock('../../startup/startup-ssh-connection-restore', () => ({
  restoreSshConnectionsForStartup: vi.fn(async () => {})
}))
vi.mock('../../startup/active-workspace-ssh-targets', () => ({
  collectActiveWorkspaceSshTargetIds: vi.fn(() => [])
}))
vi.mock('../../components/terminal-pane/appearance/terminal-appearance', () => ({
  publishTerminalViewAttributesAtAppStart: vi.fn()
}))
vi.mock('../../lib/terminal/appearance/terminal-theme', () => ({
  getSystemPrefersDark: vi.fn(() => true)
}))
vi.mock('../../components/terminal/provider-snapshots/terminal-provider-snapshot-capability', () => ({
  refreshTerminalProviderSnapshotCapabilities: vi.fn(async () => {})
}))
vi.mock('../../components/terminal/provider-snapshots/terminal-provider-snapshot-pty-inventory', () => ({
  collectTerminalProviderSnapshotPtyIds: vi.fn(() => [])
}))
vi.mock('../../components/terminal/provider-snapshots/terminal-provider-gone-sessions', () => ({
  probeTerminalProviderGoneSessions: vi.fn(async () => {})
}))
vi.mock('./startup-runtime-session-hosts', () => ({
  listRuntimeSessionHostsForStartup: vi.fn(async () => ({
    hostIds: [],
    sshHostIdByRuntimeHostId: {}
  }))
}))
vi.mock('../../store/repos/wsl-moved-projects', () => ({
  collectWslMovedWorkspaceKeysFromSession: vi.fn(() => [])
}))
vi.mock('../../store/repos/wsl-moved-local-session-rows', () => ({
  wslMovedSessionReadApi: vi.fn(() => ({}))
}))
vi.mock('../../runtime/hosts/capabilities/local-runtime-capabilities', () => ({
  ensureLocalRuntimeCapabilities: vi.fn(async () => {})
}))
vi.mock('../../startup/startup-worktree-refresh', () => ({
  finishStartupWorktreeHydration: vi.fn(),
  refreshStartupWorktrees: vi.fn(async () => [])
}))

const { useAppStartupHydration } = await import('./use-app-startup-hydration')

function renderHook(onOnboardingLoaded: (state: any) => void): void {
  hookRuntime.cursor = 0
  hookRuntime.pendingEffects = []
  useAppStartupHydration(onOnboardingLoaded)
  const pending = hookRuntime.pendingEffects.splice(0)
  for (const run of pending) {
    run()
  }
}

async function flushAsyncChain(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function createTestStore(options?: {
  onInitGitHubCache?: () => Promise<void>
  gateSettings?: Promise<void>
  onReconnectSignal?: (signal: AbortSignal) => void
}) {
  const realInitGitHubCache = vi.fn(async () => {
    await options?.onInitGitHubCache?.()
  })
  const realTaskCache = { kind: 'real' as const }
  const stubTaskCache = { kind: 'stub' as const }

  const lazyGitHubSlice = createLazyZustandSlice<{
    githubTaskCache: { kind: 'stub' | 'real' }
    initGitHubCache: () => Promise<void>
  }>({
    initialState: { githubTaskCache: stubTaskCache },
    mergeNonFunctionKeys: ['githubTaskCache'],
    load: (async () => () => ({
      githubTaskCache: realTaskCache,
      initGitHubCache: realInitGitHubCache
    })) as any,
    asyncActions: ['initGitHubCache']
  })

  const spies = {
    fetchSettings: vi.fn(async () => {
      if (options?.gateSettings) await options.gateSettings
    }),
    fetchReposForAllHosts: vi.fn(async () => {}),
    fetchKeybindings: vi.fn(async () => {}),
    reconnectPersistedTerminals: vi.fn(async (signal: AbortSignal) => {
      options?.onReconnectSignal?.(signal)
    }),
    setHydrationSucceeded: vi.fn(),
    setTerminalStartupRestorationReady: vi.fn(),
    realInitGitHubCache
  }

  const store = createStore<TestAppState>()((set, get, api) => ({
    ...(lazyGitHubSlice(set as any, get as any, api as any) as Pick<
      TestAppState,
      'githubTaskCache' | 'initGitHubCache'
    >),
    settings: {},
    repos: [],
    wslMovedProjects: [],
    fetchWslMovedProjects: vi.fn(async () => {}),
    seedReposFromHostCatalogSnapshots: vi.fn(async () => {}),
    reconcileWorktreeTabModels: vi.fn(),
    fetchReposForAllHosts: spies.fetchReposForAllHosts,
    awaitLocalRepoCatalogSettlement: vi.fn(async () => {}),
    fetchProjectGroupsForAllHosts: vi.fn(async () => {}),
    fetchFolderWorkspacesForAllHosts: vi.fn(async () => {}),
    fetchAllWorktrees: vi.fn(async () => []),
    fetchWorktrees: vi.fn(async () => {}),
    fetchWorktreeLineage: vi.fn(async () => {}),
    fetchOrcaProfiles: vi.fn(async () => {}),
    fetchSettings: spies.fetchSettings,
    awaitOwnerWorktreeVisibilityDefaultsHydration: vi.fn(async () => {}),
    fetchKeybindings: spies.fetchKeybindings,
    hydrateWorkspaceSession: vi.fn(),
    hydrateTabsSession: vi.fn(),
    hydrateEditorSession: vi.fn(),
    hydrateBrowserSession: vi.fn(),
    fetchBrowserSessionProfiles: vi.fn(async () => {}),
    reconnectPersistedTerminals: spies.reconnectPersistedTerminals,
    setTerminalStartupRestorationReady: spies.setTerminalStartupRestorationReady,
    setDeferredSshReconnectTargets: vi.fn(),
    removeDeferredSshReconnectTarget: vi.fn(),
    setSshConnectionState: vi.fn(),
    hydratePersistedUI: vi.fn(),
    setHydrationSucceeded: spies.setHydrationSucceeded,
    pruneLastVisitedTimestamps: vi.fn(),
    seedActiveWorktreeLastVisitedIfMissing: vi.fn()
  }))

  return { store, spies, realTaskCache }
}

describe('useAppStartupHydration lazy-slice stability (P-SYNC-01)', () => {
  const idleCallbacks: Array<() => void> = []

  beforeEach(() => {
    resetHookRuntime()
    idleCallbacks.length = 0
    recoverFromDegradedStartupMock.mockClear()
    vi.stubGlobal('document', {
      getElementById: vi.fn(() => null)
    })
    vi.stubGlobal('window', {
      requestIdleCallback: vi.fn((cb: () => void) => {
        idleCallbacks.push(cb)
        return idleCallbacks.length
      }),
      setTimeout: vi.fn((cb: () => void) => {
        idleCallbacks.push(cb)
        return idleCallbacks.length
      }),
      api: {
        ui: { get: vi.fn(async () => ({})) },
        onboarding: { get: vi.fn(async () => ({ completed: true })) },
        app: {
          awaitGitEnvironmentStartupBarrier: vi.fn(async () => {}),
          prepareTerminalStartupRestoration: vi.fn(async () => {}),
          recoverLegacyWorkerTerminalsForRendererStartup: vi.fn(async () => {})
        }
      }
    })
  })

  afterEach(() => {
    resetHookRuntime()
    vi.unstubAllGlobals()
  })

  it('keeps selectStartupActions shallow-equal when initGitHubCache resolves and runs startup hydration exactly once', async () => {
    const { store, spies, realTaskCache } = createTestStore()
    activeStore = store

    const onOnboardingLoaded = vi.fn()
    const actionsBeforeBoot = selectStartupActions(store.getState())
    const initBeforeBoot = store.getState().initGitHubCache

    // Mirror React re-rendering whenever the Zustand store publishes a state update.
    const unsubscribe = store.subscribe(() => {
      renderHook(onOnboardingLoaded)
    })

    try {
      renderHook(onOnboardingLoaded)
      await flushAsyncChain()

      expect(recoverFromDegradedStartupMock).not.toHaveBeenCalled()
      expect(spies.fetchSettings).toHaveBeenCalledTimes(1)
      expect(spies.setHydrationSucceeded).toHaveBeenCalledTimes(1)
      expect(idleCallbacks.length).toBeGreaterThan(0)

      // Execute idle callbacks including initGitHubCache(), which loads the lazy slice and
      // patches githubTaskCache via mergeNonFunctionKeys.
      const scheduled = idleCallbacks.splice(0)
      for (const cb of scheduled) {
        cb()
      }
      await flushAsyncChain()

      expect(spies.realInitGitHubCache).toHaveBeenCalledTimes(1)
      expect(store.getState().githubTaskCache).toBe(realTaskCache)
      expect(store.getState().initGitHubCache).toBe(initBeforeBoot)
      expect(selectStartupActions(store.getState())).toBe(actionsBeforeBoot)

      // Startup hydration must never abort and re-run after lazy slice resolution.
      expect(spies.fetchSettings).toHaveBeenCalledTimes(1)
      expect(spies.fetchReposForAllHosts).toHaveBeenCalledTimes(1)
      expect(spies.reconnectPersistedTerminals).toHaveBeenCalledTimes(1)
      expect(spies.setHydrationSucceeded).toHaveBeenCalledTimes(1)
      expect(spies.setTerminalStartupRestorationReady).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })

  it('does not abort or re-run in-flight hydration if a store action reference changes mid-boot, but still cancels on unmount', async () => {
    let releaseSettings!: () => void
    const gateSettings = new Promise<void>((resolve) => {
      releaseSettings = resolve
    })
    const reconnectSignals: AbortSignal[] = []
    const { store, spies } = createTestStore({
      gateSettings,
      onReconnectSignal: (signal) => reconnectSignals.push(signal)
    })
    activeStore = store

    const onOnboardingLoaded = vi.fn()
    renderHook(onOnboardingLoaded)
    await flushAsyncChain()

    expect(spies.fetchSettings).toHaveBeenCalledTimes(1)

    // Simulate an unrelated store action reference changing while boot is mid-flight.
    const replacedFetchKeybindings = vi.fn(async () => {})
    store.setState({ fetchKeybindings: replacedFetchKeybindings })
    renderHook(onOnboardingLoaded)

    releaseSettings()
    await flushAsyncChain()

    expect(recoverFromDegradedStartupMock).not.toHaveBeenCalled()
    expect(spies.fetchSettings).toHaveBeenCalledTimes(1)
    expect(spies.reconnectPersistedTerminals).toHaveBeenCalledTimes(1)
    expect(reconnectSignals).toHaveLength(1)
    expect(reconnectSignals[0].aborted).toBe(false)
    expect(spies.setHydrationSucceeded).toHaveBeenCalledTimes(1)

    // Unmounting must still abort and clean up so a real remount can re-hydrate cleanly.
    resetHookRuntime()
    expect(reconnectSignals[0].aborted).toBe(true)

    renderHook(onOnboardingLoaded)
    await flushAsyncChain()
    expect(spies.fetchSettings).toHaveBeenCalledTimes(2)
  })
})
