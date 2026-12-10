import { useEffect } from 'react'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { lastVerifiedRuntimeStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import { useAppStore } from '@/store/index'
import {
  subscribeStoreWithStatuses,
  runtimeStatusSubscriptionsFor,
  type RuntimeStatuses
} from '@/store/slices/runtime-status/views/runtime-status-subscriptions'
import type { AppState } from '@/store/types'
import {
  forgetHostStructuredAgents,
  loadHostStructuredAgents,
  readHostStructuredAgentsForRuntime,
  retainHostStructuredAgents
} from './host-structured-agents'
import {
  ensureLocalRuntimeCapabilities,
  subscribeLocalRuntimeCapabilitiesKnown
} from '../../hosts/capabilities/local-runtime-capabilities'
import {
  localStructuredChatsInUse,
  newAgentLaunchesMayOpenChats
} from '../local-sessions/local-structured-chats'

// Older hosts install structured storage just to answer; ask only with chats in use so unused profiles avoid that cost.
function launchesMayOpenChats(state: Pick<AppState, 'settings'>): boolean {
  return newAgentLaunchesMayOpenChats(state.settings)
}

async function syncLocalHost(settings: AppState['settings']): Promise<void> {
  if (!(await localStructuredChatsInUse(settings))) {
    return
  }
  void useAppStore.getState().ensureNativeDetectedAgents()
  await loadHostStructuredAgents(
    LOCAL_EXECUTION_HOST_ID,
    await ensureLocalRuntimeCapabilities(),
    null
  )
}

function loadPairedHost(environmentId: string, statuses: RuntimeStatuses): void {
  const status = lastVerifiedRuntimeStatus(statuses.get(environmentId))
  if (status) {
    void loadHostStructuredAgents(
      toRuntimeExecutionHostId(environmentId),
      status.capabilities,
      status.runtimeId
    )
  }
}

function syncPairedHosts(statuses: RuntimeStatuses): void {
  const hostIds = new Set<string>([LOCAL_EXECUTION_HOST_ID])
  for (const environmentId of statuses.keys()) {
    hostIds.add(toRuntimeExecutionHostId(environmentId))
    loadPairedHost(environmentId, statuses)
  }
  retainHostStructuredAgents(hostIds)
}

/** Read registered agents when structured chat is in use and host capabilities arrive; paired runtime changes re-read. Local Chat | CLI choice and capability changes retry early unknown reads. Returns unsubscribe. */
export function installHostStructuredAgentsSync(): () => void {
  const initial = useAppStore.getState()
  const hostStatuses = runtimeStatusSubscriptionsFor(useAppStore)
  let initialSynced = false
  let scheduled = false
  let cancelled = false
  let idleHandle: number | null = null
  let timerHandle: number | null = null

  const runInitialSync = (): void => {
    if (cancelled || initialSynced) return
    initialSynced = true
    const current = useAppStore.getState()
    void syncLocalHost(current.settings)
    if (launchesMayOpenChats(current)) {
      syncPairedHosts(hostStatuses.readStatuses())
    }
  }

  const scheduleInitialSync = (): void => {
    if (scheduled || initialSynced || cancelled) return
    scheduled = true
    // Stagger past the initial persistedUIReady repo.list & layout burst so agentSession.agents doesn't collide with startup hydration.
    if (typeof window === 'undefined') {
      runInitialSync()
      return
    }
    const win = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    if (typeof win.requestIdleCallback === 'function') {
      idleHandle = win.requestIdleCallback(runInitialSync, { timeout: 600 })
    } else {
      timerHandle = window.setTimeout(runInitialSync, 300)
    }
  }

  if (initial.persistedUIReady) {
    scheduleInitialSync()
  }
  const stopLocal = subscribeLocalRuntimeCapabilitiesKnown(() => {
    if (initialSynced && !readHostStructuredAgentsForRuntime(LOCAL_EXECUTION_HOST_ID, null)) {
      void syncLocalHost(useAppStore.getState().settings)
    }
  })
  const stopStore = subscribeStoreWithStatuses(useAppStore, (state, previousState, statuses) => {
    if (!initialSynced && state.persistedUIReady) {
      scheduleInitialSync()
      return
    }
    if (state.settings === previousState.settings) {
      return
    }
    if (initialSynced && launchesMayOpenChats(state) && !launchesMayOpenChats(previousState)) {
      void syncLocalHost(state.settings)
      syncPairedHosts(statuses)
    }
  })
  // A status write re-reads only the hosts it touched; an unpaired host is forgotten without loading the rest.
  const stopStatuses = hostStatuses.subscribeStatusChanges((change) => {
    if (change.deleted.size > 0) {
      forgetHostStructuredAgents([...change.deleted].map(toRuntimeExecutionHostId))
    }
    const state = useAppStore.getState()
    if (!initialSynced || !launchesMayOpenChats(state)) {
      return
    }
    // Deleted ids have no status left, so loading them is a no-op.
    for (const environmentId of change.ids) {
      loadPairedHost(environmentId, hostStatuses.readStatuses())
    }
  })
  return () => {
    cancelled = true
    if (idleHandle !== null && typeof window !== 'undefined') {
      ;(window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(
        idleHandle
      )
    }
    if (timerHandle !== null && typeof window !== 'undefined') {
      window.clearTimeout(timerHandle)
    }
    stopLocal()
    stopStatuses()
    stopStore()
  }
}

export function useHostStructuredAgentsSync(): void {
  useEffect(() => installHostStructuredAgentsSync(), [])
}
