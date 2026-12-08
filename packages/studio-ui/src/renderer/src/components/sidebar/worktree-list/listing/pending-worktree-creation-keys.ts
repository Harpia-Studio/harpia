import type { AppState } from '@/store/types'
import type { PendingCreationRef } from '../../../../../../shared/sidebar-list/row-types'
import { pendingWorktreeCreationIsVisible } from '@/lib/workspace/creation/pending-worktree-creation'
import { isWorkspaceOfFolderCreation } from '@/lib/workspace/creation/pending-folder-creation'
import type { FolderWorkspace } from '../../../../../../shared/folder-workspaces/folder-workspace-types'

// Why frozen: the sidebar row model is always mounted and this list is empty
// almost always, so one shared identity serves every read.
export const EMPTY_PENDING_WORKTREE_CREATION_KEYS: string[] = Object.freeze(
  []
) as unknown as string[]

const keysBySource = new WeakMap<object, { visible: string[]; hidden: string[] }>()

type FolderKeys = { visible: string[]; hidden: string[] }
type FolderCatalog = readonly Pick<
  FolderWorkspace,
  'id' | 'projectGroupId' | 'name' | 'createdAt'
>[]

const GROUP_SEPARATOR = '\0'
const folderKeysBySource = new WeakMap<object, WeakMap<object, FolderKeys>>()
const NO_FOLDER_CATALOG: FolderCatalog = []

// A multi-repo create sits under its project group's header; its first project is the fallback section.
// Once its workspace is in the catalog the real row owns the slot, so the pending row must not duplicate it.
function selectPendingFolderCreationKeys(
  pendingFolderCreations: AppState['pendingFolderCreations'],
  folderCatalog: FolderCatalog,
  visibility: 'visible' | 'hidden'
): string[] {
  let byCatalog = folderKeysBySource.get(pendingFolderCreations)
  if (!byCatalog) {
    byCatalog = new WeakMap()
    folderKeysBySource.set(pendingFolderCreations, byCatalog)
  }
  let cached = byCatalog.get(folderCatalog)
  if (!cached) {
    cached = { visible: [], hidden: [] }
    for (const creation of Object.values(pendingFolderCreations)) {
      // A remote create reports no id until it replies; while it runs, its listed row is found by
      // group and name. A local create always reports its id, so only that id counts for it.
      const listed =
        (creation.folderWorkspaceId !== undefined ||
          (creation.indeterminate && creation.status === 'creating')) &&
        folderCatalog.some((workspace) => isWorkspaceOfFolderCreation(workspace, creation))
      const visible = !listed && (creation.loaderVisible || creation.status === 'error')
      cached[visible ? 'visible' : 'hidden'].push(
        `${creation.creationId} ${creation.request.repoIds[0]}${GROUP_SEPARATOR}${creation.request.projectGroupId}`
      )
    }
    byCatalog.set(folderCatalog, cached)
  }
  return cached[visibility]
}

/** Cache creationId/repoId keys per slice; split on the first space because UUID creation IDs cannot contain spaces. */
export function selectPendingWorktreeCreationKeys(
  pendingWorktreeCreations: AppState['pendingWorktreeCreations'] | undefined,
  visibility: 'visible' | 'hidden' = 'visible',
  pendingFolderCreations?: AppState['pendingFolderCreations'],
  folderCatalog: FolderCatalog = NO_FOLDER_CATALOG
): string[] {
  const folderKeys = pendingFolderCreations
    ? selectPendingFolderCreationKeys(pendingFolderCreations, folderCatalog, visibility)
    : EMPTY_PENDING_WORKTREE_CREATION_KEYS
  const worktreeKeys = selectPendingWorktreeOnlyCreationKeys(pendingWorktreeCreations, visibility)
  if (folderKeys.length === 0) {
    return worktreeKeys
  }
  return worktreeKeys.length === 0 ? folderKeys : [...worktreeKeys, ...folderKeys]
}

function selectPendingWorktreeOnlyCreationKeys(
  pendingWorktreeCreations: AppState['pendingWorktreeCreations'] | undefined,
  visibility: 'visible' | 'hidden'
): string[] {
  if (!pendingWorktreeCreations) {
    return EMPTY_PENDING_WORKTREE_CREATION_KEYS
  }
  const cached = keysBySource.get(pendingWorktreeCreations)
  if (cached) {
    return cached[visibility]
  }
  const keys: { visible: string[]; hidden: string[] } = { visible: [], hidden: [] }
  for (const creation of Object.values(pendingWorktreeCreations)) {
    keys[pendingWorktreeCreationIsVisible(creation) ? 'visible' : 'hidden'].push(
      `${creation.creationId} ${creation.request.repoId}`
    )
  }
  if (keys.visible.length === 0) {
    keys.visible = EMPTY_PENDING_WORKTREE_CREATION_KEYS
  }
  if (keys.hidden.length === 0) {
    keys.hidden = EMPTY_PENDING_WORKTREE_CREATION_KEYS
  }
  keysBySource.set(pendingWorktreeCreations, keys)
  return keys[visibility]
}

const EMPTY_PENDING_CREATION_REFS: PendingCreationRef[] = []

/** The row plan's creation refs from selectPendingWorktreeCreationKeys keys. */
export function toPendingCreationRefs(keys: readonly string[]): PendingCreationRef[] {
  return keys.length === 0
    ? EMPTY_PENDING_CREATION_REFS
    : keys.map((key) => {
        const separator = key.indexOf(' ')
        const creationId = key.slice(0, separator)
        const [repoId, projectGroupId] = key.slice(separator + 1).split(GROUP_SEPARATOR)
        return projectGroupId === undefined
          ? { creationId, repoId }
          : { creationId, repoId, projectGroupId }
      })
}
