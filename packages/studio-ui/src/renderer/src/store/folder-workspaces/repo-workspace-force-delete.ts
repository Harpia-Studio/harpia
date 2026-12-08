import type { StateCreator } from 'zustand'
import type { AppState } from '../types'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { getFolderWorkspaceHostId } from '../../../../shared/folder-workspaces/folder-workspace-host-id'
import { selectFolderWorkspaces } from '../workspaces/catalog/workspace-record-fields'

/**
 * A multi-repo workspace delete refused over unmerged work: the toast names what each checkout
 * holds, and its Force Delete deletes again, discarding that work.
 */
export async function showRepoWorkspaceForceDeleteToast(
  get: Parameters<StateCreator<AppState>>[1],
  folderWorkspaceId: string,
  ownerHostId: ExecutionHostId,
  error: string
): Promise<void> {
  const workspaceKey = folderWorkspaceKey(folderWorkspaceId)
  const state = get()
  const name =
    selectFolderWorkspaces(state).find(
      (workspace) =>
        workspace.id === folderWorkspaceId &&
        getFolderWorkspaceHostId(workspace, state.projectGroups) === ownerHostId
    )?.name ?? folderWorkspaceId
  const [{ showDeleteWorktreeFailureToast }, { deleteFolderWorkspaceUnlessUnsaved }] =
    await Promise.all([
      import('@/components/sidebar/workspace-actions/deletion/delete-worktree-failure-toast'),
      import('@/components/sidebar/workspace-actions/deletion/folder-workspace-delete')
    ])
  showDeleteWorktreeFailureToast({
    error,
    canForceDelete: true,
    forceDeleteReason: null,
    onViewChanges: () => get().setActiveWorktree(workspaceKey),
    onForceDelete: () => {
      void deleteFolderWorkspaceUnlessUnsaved(get, folderWorkspaceId, ownerHostId, { force: true })
    },
    onDeleteAnyway: () => {},
    worktreeId: workspaceKey,
    executionHostId: ownerHostId,
    worktreeName: name
  })
}
