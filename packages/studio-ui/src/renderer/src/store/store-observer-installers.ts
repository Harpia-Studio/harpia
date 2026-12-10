import type { AppState } from './types'
import { installTerminalParkingInputs } from './terminals/parking/terminal-parking-input-transitions'
import { installTabGroupScopedStateRetirement } from '@/lib/workspace/tabs/tab-group-scoped-state'

export type StoreObserverHost = {
  getState: () => AppState
  subscribe: (listener: (state: AppState, previous: AppState) => void) => () => void
}

/** Observers installed once at store creation, before app consumers subscribe; none may wrap `set`. */
export type StoreObserverInstaller = (store: StoreObserverHost) => void

function scheduleDeferredStoreObserver(
  store: StoreObserverHost,
  load: () => Promise<(host: StoreObserverHost) => void>
): void {
  const install = (): void => {
    void load()
      .then((fn) => fn(store))
      .catch(() => {})
  }
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(install, { timeout: 2_000 })
  } else {
    setTimeout(install, 250)
  }
}

const installDeferredPRAutoRefreshCadenceObserver: StoreObserverInstaller = (store) =>
  scheduleDeferredStoreObserver(store, () =>
    import('./github/refresh/pr-auto-refresh-cadence-observer').then(
      (m) => m.installPRAutoRefreshCadenceObserver
    )
  )

const installDeferredDiffCommentFailureOwnerRetirement: StoreObserverInstaller = (store) =>
  scheduleDeferredStoreObserver(store, () =>
    import('./slices/diff-comments/diff-comment-failure-owners').then(
      (m) => m.installDiffCommentFailureOwnerRetirement
    )
  )

export const STORE_OBSERVER_INSTALLERS: readonly StoreObserverInstaller[] = [
  installTerminalParkingInputs,
  installDeferredPRAutoRefreshCadenceObserver,
  installTabGroupScopedStateRetirement,
  installDeferredDiffCommentFailureOwnerRetirement
]
