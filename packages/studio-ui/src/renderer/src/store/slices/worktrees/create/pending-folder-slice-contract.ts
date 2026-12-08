import type { PendingFolderCreation } from '@/lib/workspace/creation/pending-folder-creation'

/** Fields a status patch may change; the id and the phase log are owned by the slice. */
export type PendingFolderCreationPatch = Partial<
  Omit<PendingFolderCreation, 'creationId' | 'phaseLog'>
>

/** Session-only pending multi-repo workspace creates, apart from the worktree map because their request is not a worktree's. */
export type PendingFolderSlice = {
  pendingFolderCreations: Record<string, PendingFolderCreation>
  /** Register an in-flight multi-repo create; it becomes the active surface only when `activate` is set. */
  beginPendingFolderCreation: (entry: PendingFolderCreation, options: { activate: boolean }) => void
  /** Merge a status patch; a phase change appends to the phase log and an identical patch writes nothing. */
  updatePendingFolderCreation: (creationId: string, patch: PendingFolderCreationPatch) => void
  /** Drop the create, its active pointer and its unsent chat draft. */
  removePendingFolderCreation: (creationId: string) => void
}
