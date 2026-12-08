import type { AppState } from '@/store/types'
import {
  pendingCreationOpensNativeChat,
  pendingWorktreeCreationIsVisible
} from '@/lib/workspace/creation/pending-worktree-creation'
import { folderCreationOpensNativeChat } from '@/lib/workspace/creation/pending-folder-creation'

/** The folder map is optional here only because callers (and fixtures) read narrow slices of the store. */
export type PendingCreationState = Pick<AppState, 'pendingWorktreeCreations'> &
  Partial<Pick<AppState, 'pendingFolderCreations'>>

/** What every surface needs of a pending creation, whichever kind of workspace it will become. */
export type PendingCreationView = {
  kind: 'worktree' | 'folder'
  creationId: string
  status: 'creating' | 'error'
  /** The pending surface may take over the main area (and the sidebar row shows). */
  visible: boolean
  opensNativeChat: boolean
  /** The workspace whose chat replaces the pending one once the input was handed off. */
  handoffWorktreeId: string | null
}

/** A fresh object per call: read it outside render subscriptions, or through the primitive selectors below. */
export function selectPendingCreationView(
  state: PendingCreationState,
  creationId: string | null | undefined
): PendingCreationView | undefined {
  if (!creationId) {
    return undefined
  }
  const worktree = state.pendingWorktreeCreations[creationId]
  if (worktree) {
    return {
      kind: 'worktree',
      creationId,
      status: worktree.status,
      visible: pendingWorktreeCreationIsVisible(worktree),
      opensNativeChat: pendingCreationOpensNativeChat(worktree),
      handoffWorktreeId:
        worktree.chatInputHandedOff && worktree.worktreeId ? worktree.worktreeId : null
    }
  }
  const folder = state.pendingFolderCreations?.[creationId]
  if (!folder) {
    return undefined
  }
  return {
    kind: 'folder',
    creationId,
    status: folder.status,
    visible: folder.loaderVisible || folder.status === 'error',
    opensNativeChat: folderCreationOpensNativeChat(folder),
    handoffWorktreeId: folder.chatInputHandedOff && folder.worktreeId ? folder.worktreeId : null
  }
}

export function selectPendingCreationKind(
  state: PendingCreationState,
  creationId: string
): PendingCreationView['kind'] | undefined {
  return state.pendingWorktreeCreations[creationId]
    ? 'worktree'
    : state.pendingFolderCreations?.[creationId]
      ? 'folder'
      : undefined
}

export function selectPendingCreationOpensNativeChat(
  state: PendingCreationState,
  creationId: string
): boolean {
  return selectPendingCreationView(state, creationId)?.opensNativeChat ?? false
}

/** The active pending creation's handoff target, or null while it still owns its input. */
export function selectActivePendingHandoffWorktreeId(
  state: PendingCreationState & Pick<AppState, 'activePendingCreationId'>
): string | null {
  const creationId = state.activePendingCreationId
  if (!creationId) {
    return null
  }
  // Read on every store write by the chat host, so it reads two fields instead of building a view.
  const entry =
    state.pendingWorktreeCreations[creationId] ?? state.pendingFolderCreations?.[creationId]
  return entry?.chatInputHandedOff && entry.worktreeId ? entry.worktreeId : null
}
