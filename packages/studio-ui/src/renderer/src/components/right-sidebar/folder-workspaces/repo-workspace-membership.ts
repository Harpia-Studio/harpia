import { useAppStore } from '@/store/index'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { runtimeTargetSupportsCapability } from '@/runtime/rpc/compatibility/runtime-target-capability'
import { translate } from '@/i18n/i18n'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { FolderWorkspace } from '../../../../../shared/folder-workspaces/folder-workspace-types'
import type { RepoWorkspaceMember } from '../../../../../shared/project/groups/project-group-repo-workspaces'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { getFolderWorkspaceHostId } from '../../../../../shared/folder-workspaces/folder-workspace-host-id'
import { PROJECT_GROUP_REPO_WORKSPACE_RUNTIME_CAPABILITY } from '../../../../../shared/remote-runtime/protocol/worktree-runtime-capabilities'
import { worktreeRemovalReplyTimeoutMs } from '../../../../../shared/worktree/removal/archive-hook-removal-gate'
import { folderWorkspaceOwnerTarget } from '@/store/folder-workspaces/folder-workspace-routing'

/** A worktree checkout plus the group's setup: the same budget a worktree removal gets. */
const ADD_REPO_REPLY_TIMEOUT_MS = worktreeRemovalReplyTimeoutMs(true)

/** The host that owns a multi-repo workspace, and the group as that host knows it. */
export function repoWorkspaceOwner(folderWorkspace: FolderWorkspace): {
  target: RuntimeClientTarget
  group: ProjectGroup | undefined
} {
  const state = useAppStore.getState()
  const hostId = getFolderWorkspaceHostId(folderWorkspace, state.projectGroups)
  const target = folderWorkspaceOwnerTarget(state, folderWorkspace.id, hostId)
  if (!target) {
    throw new Error(
      translate(
        'auto.components.rightSidebar.repoWorkspaceMembership.hostUnavailable',
        'The computer that owns this workspace is not connected.'
      )
    )
  }
  const group = state.projectGroups.find(
    (entry) =>
      entry.id === folderWorkspace.projectGroupId && getRepoExecutionHostId(entry) === hostId
  )
  return { target, group }
}

async function assertRemoteSupportsRepoWorkspaces(target: RuntimeClientTarget): Promise<void> {
  if (
    target.kind !== 'local' &&
    !(await runtimeTargetSupportsCapability(
      target,
      PROJECT_GROUP_REPO_WORKSPACE_RUNTIME_CAPABILITY
    ))
  ) {
    throw new Error(
      translate(
        'auto.components.rightSidebar.repoWorkspaceMembership.updateRemote',
        'Update Harpia on the computer that owns this workspace to add or remove its projects.'
      )
    )
  }
}

export async function addRepoOnOwner(
  target: RuntimeClientTarget,
  args: { folderWorkspaceId: string; repoId: string; runSetup: boolean }
): Promise<{ member: RepoWorkspaceMember; warning?: string }> {
  if (target.kind === 'local') {
    return window.api.folderWorkspaces.addRepo(args)
  }
  await assertRemoteSupportsRepoWorkspaces(target)
  return callRuntimeRpc(target, 'folderWorkspace.addRepo', args, {
    timeoutMs: ADD_REPO_REPLY_TIMEOUT_MS
  })
}

export async function removeRepoOnOwner(
  target: RuntimeClientTarget,
  args: { folderWorkspaceId: string; repoId: string; runHooks: boolean; force?: boolean }
): Promise<{ member: RepoWorkspaceMember }> {
  if (target.kind === 'local') {
    return window.api.folderWorkspaces.removeRepo(args)
  }
  await assertRemoteSupportsRepoWorkspaces(target)
  return callRuntimeRpc(target, 'folderWorkspace.removeRepo', args, {
    timeoutMs: worktreeRemovalReplyTimeoutMs(args.runHooks)
  })
}
