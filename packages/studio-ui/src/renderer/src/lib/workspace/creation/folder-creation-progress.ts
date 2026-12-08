import type { FolderWorkspaceCreateProgressEvent } from '../../../../../shared/folder-workspaces/folder-workspace-create'
import type { PendingFolderCreationPatch } from '@/store/slices/worktrees/create/pending-folder-slice-contract'

/** What a main-process phase event changes on its pending entry; every event clears the previous phase's counter. */
export function folderCreationProgressPatch(
  event: FolderWorkspaceCreateProgressEvent
): PendingFolderCreationPatch {
  switch (event.phase) {
    case 'creating-folder':
      return { phase: event.phase, progress: undefined }
    case 'creating-worktrees':
      return { phase: event.phase, progress: { done: event.done, total: event.total } }
    case 'running-setup':
      return {
        phase: event.phase,
        progress: undefined,
        folderWorkspaceId: event.folderWorkspaceId
      }
  }
}
