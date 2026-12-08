import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import { ensureHooksConfirmed } from '@/runtime/repo-hooks/ensure-hooks-confirmed'
import { useAppStore } from '@/store/index'
import { removeRepoOnOwner, repoWorkspaceOwner } from './repo-workspace-membership'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { FolderWorkspace } from '../../../../../shared/folder-workspaces/folder-workspace-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { projectGroupHookOwner } from '../../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import { isRepoWorkspaceWorkRefusal } from '../../../../../shared/project/groups/repo-workspace-removal-refusal'

const pendingRemovals = new Set<string>()
const pendingListeners = new Set<() => void>()
let pendingVersion = 0

function pendingKey(folderWorkspace: FolderWorkspace, repo: Repo): string {
  return [folderWorkspace.executionHostId ?? '', folderWorkspace.id, repo.id].join('\0')
}

function setPending(key: string, pending: boolean): void {
  if (pending) {
    pendingRemovals.add(key)
  } else {
    pendingRemovals.delete(key)
  }
  pendingVersion += 1
  pendingListeners.forEach((listener) => listener())
}

export function subscribeRepoWorkspaceRemovals(listener: () => void): () => void {
  pendingListeners.add(listener)
  return () => pendingListeners.delete(listener)
}

export function getRepoWorkspaceRemovalsVersion(): number {
  return pendingVersion
}

export function isRepoWorkspaceRemovalPending(
  folderWorkspace: FolderWorkspace,
  repo: Repo
): boolean {
  return pendingRemovals.has(pendingKey(folderWorkspace, repo))
}

/**
 * Takes one project out of a multi-repo workspace. The group's archive script runs first (once its
 * trust is confirmed) so it can release what it set up for that checkout; the host refuses, and
 * removes nothing, while the checkout holds work that is not in its base branch. That refusal offers
 * Force Remove, the user's explicit choice to discard the work.
 */
export async function removeRepoFromRepoWorkspace(
  folderWorkspace: FolderWorkspace,
  repo: Repo,
  options: { force?: boolean } = {}
): Promise<void> {
  const key = pendingKey(folderWorkspace, repo)
  if (pendingRemovals.has(key)) {
    return
  }
  setPending(key, true)
  try {
    const { target, group } = repoWorkspaceOwner(folderWorkspace)
    const owner = group ? projectGroupHookOwner(group) : null
    const runHooks =
      owner && group
        ? (await ensureHooksConfirmed(
            useAppStore.getState,
            owner.id,
            'archive',
            getRepoExecutionHostId(group)
          )) === 'run'
        : false
    await removeRepoOnOwner(target, {
      folderWorkspaceId: folderWorkspace.id,
      repoId: repo.id,
      runHooks,
      ...(options.force ? { force: true } : {})
    })
    toast.success(
      translate(
        'auto.components.rightSidebar.FolderRepoRemoveRows.removed',
        'Removed {{repo}} from {{name}}',
        { name: folderWorkspace.name, repo: repo.displayName }
      )
    )
  } catch (error) {
    const detail = readIpcErrorDetail(error)
    if (detail && isRepoWorkspaceWorkRefusal(detail)) {
      toast.error(detail, {
        // A destructive choice must not expire before the user reads what it discards.
        duration: Infinity,
        action: {
          label: translate(
            'auto.components.rightSidebar.FolderRepoRemoveRows.forceRemove',
            'Force Remove'
          ),
          onClick: () => void removeRepoFromRepoWorkspace(folderWorkspace, repo, { force: true })
        }
      })
      return
    }
    toast.error(
      detail ??
        translate(
          'auto.components.rightSidebar.FolderRepoRemoveRows.removeFailed',
          'Could not remove {{repo}} from this workspace.',
          { repo: repo.displayName }
        )
    )
  } finally {
    setPending(key, false)
  }
}
