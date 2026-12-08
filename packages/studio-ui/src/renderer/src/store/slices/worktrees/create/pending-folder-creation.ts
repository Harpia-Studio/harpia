import type { WorktreeSlice } from '../worktree-slice-contract'
import type { WorktreeSliceGet, WorktreeSliceSet } from '../listing/worktree-slice-types'
import type { PendingFolderCreation } from '@/lib/workspace/creation/pending-folder-creation'
import { pendingCreationChatDraftScopeKey } from '@/lib/workspace/creation/pending-worktree-creation'
import { endWindowCreation } from '@/components/sidebar/sidebar-feed/sidebar-ended-creations'
import { deleteNativeChatComposerDraft } from '@/components/native-chat/drafts/native-chat-composer-draft-removal'
import { clearNativeChatPendingAttachments } from '@/components/native-chat/attachments/chips/native-chat-pending-attachment-cache'
import { releaseNativeChatStagedFiles } from '@/components/native-chat/drafts/native-chat-draft-attachment-staging'
import type { PendingFolderCreationPatch } from './pending-folder-slice-contract'

export function createBeginPendingFolderCreation(
  set: WorktreeSliceSet,
  _get: WorktreeSliceGet
): WorktreeSlice['beginPendingFolderCreation'] {
  return (entry, options) => {
    const logged = { ...entry, phaseLog: [{ phase: entry.phase, at: entry.startedAt }] }
    set((s) => ({
      pendingFolderCreations: { ...s.pendingFolderCreations, [entry.creationId]: logged },
      ...(options.activate ? { activePendingCreationId: entry.creationId } : {})
    }))
  }
}

function samePatchValue(
  key: keyof PendingFolderCreationPatch,
  patch: PendingFolderCreationPatch,
  entry: PendingFolderCreation
): boolean {
  if (key === 'progress') {
    return (
      patch.progress?.done === entry.progress?.done &&
      patch.progress?.total === entry.progress?.total
    )
  }
  return Object.is(patch[key], entry[key])
}

// A new startedAt is a fresh attempt (retry); a phase change within one attempt is a new step.
function nextPhaseLog(
  entry: PendingFolderCreation,
  patch: PendingFolderCreationPatch
): PendingFolderCreation['phaseLog'] {
  if (patch.startedAt !== undefined && patch.startedAt !== entry.startedAt) {
    return [{ phase: patch.phase ?? entry.phase, at: patch.startedAt }]
  }
  if (patch.phase !== undefined && patch.phase !== entry.phase) {
    return [...(entry.phaseLog ?? []), { phase: patch.phase, at: Date.now() }]
  }
  return entry.phaseLog
}

export function createUpdatePendingFolderCreation(
  set: WorktreeSliceSet,
  _get: WorktreeSliceGet
): WorktreeSlice['updatePendingFolderCreation'] {
  return (creationId, patch) => {
    set((s) => {
      const entry = s.pendingFolderCreations[creationId]
      if (!entry) {
        return s
      }
      const keys = Object.keys(patch).filter(
        (key): key is keyof PendingFolderCreationPatch => key in patch
      )
      // Main re-emits the same phase; skip no-op writes so the row and the panel do not re-render.
      if (keys.every((key) => samePatchValue(key, patch, entry))) {
        return s
      }
      return {
        pendingFolderCreations: {
          ...s.pendingFolderCreations,
          [creationId]: { ...entry, ...patch, phaseLog: nextPhaseLog(entry, patch) }
        }
      }
    })
  }
}

export function createRemovePendingFolderCreation(
  set: WorktreeSliceSet,
  _get: WorktreeSliceGet
): WorktreeSlice['removePendingFolderCreation'] {
  return (creationId) => {
    let removed = false
    set((s) => {
      if (!s.pendingFolderCreations[creationId]) {
        return s
      }
      removed = true
      const { [creationId]: _removed, ...rest } = s.pendingFolderCreations
      return {
        pendingFolderCreations: rest,
        // Only clear the active surface if it pointed here, so dismissing a background create does not yank the user away.
        ...(s.activePendingCreationId === creationId ? { activePendingCreationId: null } : {})
      }
    })
    if (removed) {
      endWindowCreation(creationId)
      const scope = pendingCreationChatDraftScopeKey(creationId)
      releaseNativeChatStagedFiles(scope)
      deleteNativeChatComposerDraft(scope)
      clearNativeChatPendingAttachments(scope)
    }
  }
}
