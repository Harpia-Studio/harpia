import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store/index'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import { activateAndRevealFolderWorkspace } from '@/lib/workspace/activation/worktree-activation'
import type { FolderWorkspace } from '../../../../../shared/folder-workspaces/folder-workspace-types'
import {
  folderCreationHeldMessage,
  isWorkspaceOfFolderCreation,
  type PendingFolderCreation
} from '@/lib/workspace/creation/pending-folder-creation'

/**
 * The workspace this attempt already created, when a failure arrived after the host made it: known from
 * main's progress events, or (for a remote create that outlived its client timeout) found by group and name.
 */
export function findCreatedFolderWorkspace(
  entry: Pick<PendingFolderCreation, 'folderWorkspaceId' | 'request' | 'startedAt'>
): Pick<FolderWorkspace, 'id'> | undefined {
  // Main reported the record: it exists whether or not this window's catalog has merged it yet.
  if (entry.folderWorkspaceId !== undefined) {
    return { id: entry.folderWorkspaceId }
  }
  const workspaces = selectFolderWorkspaces(useAppStore.getState()) ?? []
  return workspaces.find((workspace) => isWorkspaceOfFolderCreation(workspace, entry))
}

/** A held first message must reach the user when no chat will send it. */
export function keepHeldMessage(message: string | null): void {
  if (!message) {
    return
  }
  toast.warning(
    translate(
      'auto.lib.folderCreationFlow.heldMessageKept',
      'Your first message was not sent. Copy it from here:'
    ),
    { description: message, duration: Infinity }
  )
}

/**
 * Ends a creation whose workspace already exists: a later failure must never offer a Retry that creates a
 * second one. The entry goes away, the workspace lists normally, and the user hears what went wrong.
 */
export function settleCreatedWorkspace(
  creationId: string,
  workspace: Pick<FolderWorkspace, 'id'>,
  cause: unknown
): void {
  const store = useAppStore.getState()
  const entry = store.pendingFolderCreations[creationId]
  if (!entry) {
    return
  }
  const detail = cause instanceof Error ? cause.message : String(cause)
  console.error('folder workspace create: finishing failed after the workspace was created', cause)
  toast.warning(
    translate(
      'auto.lib.folderCreationFlow.createdWithProblem',
      'The workspace was created, but finishing it failed: {{detail}}',
      { detail }
    )
  )
  keepHeldMessage(folderCreationHeldMessage(entry))
  const selected = store.activePendingCreationId === creationId
  store.removePendingFolderCreation(creationId)
  if (selected) {
    activateAndRevealFolderWorkspace(workspace.id, {
      runtimeEnvironmentId: entry.request.runtimeEnvironmentId
    })
  }
}
